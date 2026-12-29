//! Follow completed source records and emit verified JSONL batches.
//! Keep stdout failures separate from transient input failures: retrying a
//! partial write would corrupt a consumer's stream or duplicate events.
use super::{Args, CliError, SIZE_LIMIT};
use lumelog_core::alerts::{AlertRule, AlertScan};
use lumelog_core::doc::{AppendOutcome, DocFile};
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::error::CoreError;
use serde_json::json;
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, Instant};

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "pattern",
    "regex",
    "ignore-case",
    "word",
    "min-level",
    "tail",
    "from-line",
    "all",
    "once",
    "wait",
    "interval-ms",
    "idle-ms",
    "timeout-ms",
    "max",
    "check",
];

#[derive(Clone, Copy)]
enum Start {
    Default,
    All,
    Tail(u64),
    FromLine(u64),
}

struct Options<'a> {
    path: &'a Path,
    encoding: Option<EncodingLabel>,
    rule: AlertRule,
    start: Start,
    once: bool,
    wait: bool,
    interval: Duration,
    idle: Option<Duration>,
    timeout: Option<Duration>,
    max: u64,
    check: bool,
}

fn usage(message: impl Into<String>) -> CliError {
    CliError::Usage(message.into())
}

fn number(args: &Args, name: &str, min: u64) -> Result<Option<u64>, CliError> {
    args.get(name)
        .map(|v| {
            v.parse::<u64>()
                .ok()
                .filter(|&n| n >= min)
                .ok_or_else(|| usage(format!("--{name} expects an integer >= {min}")))
        })
        .transpose()
}

impl<'a> Options<'a> {
    fn parse(args: &'a Args) -> Result<Self, CliError> {
        for &name in OPTIONS {
            if args.flags.iter().filter(|(key, _)| key == name).count() > 1 {
                return Err(usage(format!("do not repeat --{name}")));
            }
        }
        let path = Path::new(
            args.get("file")
                .filter(|s| !s.is_empty())
                .ok_or_else(|| usage("missing --file"))?,
        );
        let encoding = args
            .get("encoding")
            .map(|s| {
                EncodingLabel::from_label(s).ok_or_else(|| usage(format!("unknown encoding '{s}'")))
            })
            .transpose()?;
        let once = args.has("once");
        if once
            && ["wait", "interval-ms", "idle-ms", "timeout-ms"]
                .iter()
                .any(|name| args.has(name))
        {
            return Err(usage(
                "--once cannot be combined with waiting or polling options",
            ));
        }
        let start = match (
            args.has("all"),
            number(args, "tail", 0)?,
            number(args, "from-line", 1)?,
        ) {
            (false, None, None) => Start::Default,
            (true, None, None) => Start::All,
            (false, Some(n), None) => Start::Tail(n),
            (false, None, Some(n)) => Start::FromLine(n),
            _ => return Err(usage("choose one of --tail, --from-line or --all")),
        };
        let rule = if let Some(pattern) = args.get("pattern") {
            if args.has("min-level") {
                return Err(usage("choose either --pattern or --min-level"));
            }
            AlertRule::new(
                if args.has("regex") {
                    "regex"
                } else {
                    "literal"
                },
                pattern,
                !args.has("ignore-case"),
                args.has("word"),
            )
        } else {
            if args.has("regex") || args.has("word") || args.has("ignore-case") {
                return Err(usage("--regex, --word and --ignore-case require --pattern"));
            }
            let level = args.get("min-level").unwrap_or("error");
            if !matches!(level, "warn" | "error" | "fatal") {
                return Err(usage("--min-level expects warn, error or fatal"));
            }
            AlertRule::new(level, "", false, false)
        }
        .map_err(|error| usage(error.to_string()))?;
        let ms = number(args, "interval-ms", 25)?.unwrap_or(500);
        if ms > 60_000 {
            return Err(usage("--interval-ms must be at most 60000"));
        }
        Ok(Self {
            path,
            encoding,
            rule,
            start,
            once,
            interval: Duration::from_millis(ms),
            idle: number(args, "idle-ms", 1)?.map(Duration::from_millis),
            timeout: number(args, "timeout-ms", 1)?.map(Duration::from_millis),
            wait: args.has("wait"),
            max: number(args, "max", 1)?.unwrap_or(u64::MAX),
            check: args.has("check"),
        })
    }

    fn open(&self) -> Result<DocFile, CoreError> {
        if !self.path.metadata()?.is_file() {
            return Err(
                io::Error::new(io::ErrorKind::InvalidInput, "expected a regular log file").into(),
            );
        }
        match self.encoding {
            Some(label) => DocFile::open_with_encoding(self.path, SIZE_LIMIT, label),
            None => DocFile::open(self.path, SIZE_LIMIT),
        }
    }
}

#[derive(Default)]
struct Totals {
    scanned: u64,
    matched: u64,
    skipped: u64,
    invalid: bool,
}

struct Source {
    doc: DocFile,
    next: u64,
    generation: u64,
}

impl Source {
    fn open(options: &Options<'_>, generation: u64, waited: bool) -> Result<Self, CoreError> {
        let doc = options.open()?;
        // Wait for the first readable snapshot before applying a requested
        // range. A subsequent rotation always starts a new sequence.
        let next = if generation > 1 {
            1
        } else {
            match options.start {
                Start::Default if !options.once && !waited => doc.line_count() as u64,
                Start::Default | Start::All => 1,
                // Completing a pre-existing tail counts as new input.
                Start::Tail(0) if !options.once => doc.line_count() as u64,
                Start::Tail(n) => (doc.record_count() as u64).saturating_sub(n) + 1,
                Start::FromLine(line) => line,
            }
        };
        Ok(Self {
            doc,
            next,
            generation,
        })
    }

    fn end(&self, once: bool) -> u64 {
        if once {
            self.doc.record_count() as u64
        } else {
            self.doc.line_count() as u64 - 1
        }
    }
}

#[derive(Default)]
struct Watch {
    source: Option<Source>,
    waiting: bool,
    total: Totals,
}

enum Update {
    Opened(&'static str),
    Growth,
    Unchanged,
}

impl Watch {
    fn generation(&self) -> u64 {
        self.source.as_ref().map_or(0, |s| s.generation)
    }

    fn poll(&mut self, options: &Options<'_>) -> Result<Update, CoreError> {
        let Some(source) = self.source.as_mut() else {
            self.source = Some(Source::open(options, 1, self.waiting)?);
            return Ok(Update::Opened("ready"));
        };
        if !source.doc.tail_probe()?.changed()? && !self.waiting {
            return Ok(Update::Unchanged);
        }
        let empty = source.doc.size() == 0;
        let label = source.doc.encoding();
        match source.doc.try_append()? {
            AppendOutcome::NoChange => Ok(Update::Unchanged),
            AppendOutcome::Appended { .. } if empty => Ok(Update::Opened("first_write")),
            AppendOutcome::Appended { .. } if source.doc.encoding() != label => {
                Ok(Update::Opened("encoding_changed"))
            }
            AppendOutcome::Appended { .. } => Ok(Update::Growth),
            AppendOutcome::Rotated => {
                *source = Source::open(options, source.generation + 1, false)?;
                Ok(Update::Opened("rotation"))
            }
        }
    }

    fn announce(&self, event: &str, out: &mut impl Write) -> io::Result<()> {
        let Some(src) = &self.source else {
            return Ok(());
        };
        writeln!(
            out,
            "{}",
            json!({
                "event":event,"generation":src.generation,"encoding":src.doc.encoding().as_str(),
                "first_line":src.next,"records":src.doc.record_count(),"size":src.doc.size(),
            })
        )?;
        out.flush()
    }

    fn scan(
        &mut self,
        options: &Options<'_>,
        out: &mut impl Write,
        started: Instant,
    ) -> Result<(), Failure> {
        let Some(src) = &mut self.source else {
            return Ok(());
        };
        let end = src.end(options.once);
        while src.next <= end && self.total.matched < options.max {
            let (stats, hits) = AlertScan::batch(
                &src.doc,
                &options.rule,
                src.next,
                end,
                options.max - self.total.matched,
            )?;
            if stats.scanned == 0 {
                return Err(CoreError::LineOutOfRange.into());
            }
            let invalid = stats.invalid || stats.invalid_tail;
            for hit in hits {
                writeln!(
                    out,
                    "{}",
                    json!({
                        "event":"match","generation":src.generation,"line":hit.line,
                        "column":hit.column,"length":hit.length,"level":hit.level.map(|v|v.label()),
                        "text":hit.text,"mark":hit.mark,"partial":hit.line==stats.last_line,
                    })
                )?;
            }
            if stats.skipped > 0 || invalid {
                writeln!(
                    out,
                    "{}",
                    json!({
                        "event":"warning","generation":src.generation,"first_line":src.next,
                        "last_line":src.next+stats.scanned-1,"skipped":stats.skipped,"invalid":invalid,
                    })
                )?;
            }
            self.total.scanned += stats.scanned;
            self.total.matched += stats.matched;
            self.total.skipped += stats.skipped;
            self.total.invalid |= invalid;
            src.next += stats.scanned;
            out.flush()?;
            // Always consume one batch from the last poll, even when a
            // short timeout falls before the normal polling interval.
            if options
                .timeout
                .is_some_and(|limit| started.elapsed() >= limit)
            {
                break;
            }
        }
        Ok(())
    }

    fn step(
        &mut self,
        options: &Options<'_>,
        out: &mut impl Write,
        started: Instant,
    ) -> Result<bool, Failure> {
        let update = self.poll(options)?;
        if let Update::Opened(event) = update {
            self.announce(event, out)?;
        } else if self.waiting {
            self.announce("resumed", out)?;
        }
        // Opening the path ends the previous wait. If the producer moves
        // it again during this scan, the consumer needs a fresh event.
        self.waiting = false;
        self.scan(options, out, started)?;
        Ok(!matches!(update, Update::Unchanged))
    }

    fn wait_for_input(&mut self, out: &mut impl Write, error: &CoreError) -> io::Result<()> {
        if !self.waiting {
            writeln!(
                out,
                "{}",
                json!({"event":"waiting","generation":self.generation(),"error":error.to_string()})
            )?;
            out.flush()?;
            self.waiting = true;
        }
        Ok(())
    }

    fn finish(self, out: &mut impl Write, reason: &str, check: bool) -> Result<(), CliError> {
        let pending = self
            .source
            .as_ref()
            .is_some_and(|s| s.next <= s.doc.record_count() as u64);
        let incomplete =
            reason == "timeout" && self.source.as_ref().is_some_and(|s| s.next <= s.end(false));
        writeln!(
            out,
            "{}",
            json!({
                "event":"summary","reason":reason,"generation":self.generation(),
                "next_line":self.source.as_ref().map(|s| s.next),
                "scanned":self.total.scanned,"matched":self.total.matched,
                "skipped":self.total.skipped,"invalid":self.total.invalid,
                "pending":pending,"waiting":self.waiting,"incomplete":incomplete
            })
        )?;
        out.flush()?;
        if self.waiting {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "input still unavailable when the watch ended",
            )
            .into());
        }
        if check && self.total.matched != 0 {
            return Err(CliError::Matched);
        }
        if check && (incomplete || self.total.skipped > 0 || self.total.invalid) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "incomplete log check, see summary",
            )
            .into());
        }
        Ok(())
    }
}

enum Failure {
    Input(CoreError),
    Output(io::Error),
}
impl From<CoreError> for Failure {
    fn from(e: CoreError) -> Self {
        Self::Input(e)
    }
}
impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        Self::Output(e)
    }
}

fn retryable(e: &CoreError) -> bool {
    let CoreError::Io(err) = e else {
        return false;
    };
    matches!(
        err.kind(),
        io::ErrorKind::NotFound
            | io::ErrorKind::PermissionDenied
            | io::ErrorKind::Interrupted
            | io::ErrorKind::WouldBlock
            | io::ErrorKind::UnexpectedEof
            | io::ErrorKind::InvalidData
            | io::ErrorKind::ResourceBusy
    ) || (cfg!(windows) && matches!(err.raw_os_error(), Some(32 | 33)))
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let options = Options::parse(args)?;
    let mut watch = Watch::default();
    let start = Instant::now();
    let mut last = start;
    let reason = loop {
        match watch.step(&options, out, start) {
            Ok(true) => last = Instant::now(),
            Ok(false) => {}
            Err(Failure::Output(err)) => return Err(err.into()),
            Err(Failure::Input(e))
                if !options.once && (options.wait || watch.source.is_some()) && retryable(&e) =>
            {
                watch.wait_for_input(out, &e)?;
            }
            Err(Failure::Input(e)) => return Err(e.into()),
        }
        if watch.total.matched >= options.max {
            break "max";
        }
        if options.once {
            break "once";
        }
        let mut pause = options.interval;
        if let Some(bound) = options.timeout {
            let remaining = bound.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                break "timeout";
            }
            pause = pause.min(remaining);
        }
        if let Some(bound) = options.idle {
            let remaining = bound.saturating_sub(last.elapsed());
            if remaining.is_zero() {
                break "idle";
            }
            pause = pause.min(remaining);
        }
        std::thread::sleep(pause);
    };
    watch.finish(out, reason, options.check)
}
