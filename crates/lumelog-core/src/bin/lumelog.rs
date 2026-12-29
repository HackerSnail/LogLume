//! `lumelog` — M0 acceptance CLI over the pure-Rust core (no Tauri, no async).
//!
//! Subcommands (spec §3: heavy logic lives in the crate so a thin CLI can reuse
//! it and be smoke-tested):
//!
//! ```text
//! lumelog open   --file PATH [--encoding LABEL] [--line-count | --head N | --tail N]
//! lumelog search --file PATH --pattern STR [--encoding LABEL] [--regex] [--ignore-case] [--max N]
//! lumelog find   --dir PATH --pattern STR [--include GLOB] [--exclude GLOB] [--word]
//! lumelog filter --file PATH [--include TEXT] [--exclude TEXT] [--context N] [--out PATH]
//! lumelog diff   --file PATH --against PATH [--head N] [--out PATH] [--check]
//! lumelog fields --file PATH [--input auto|jsonl|logfmt|text|regex] [--pattern RE] [--field KEY]... [--out PATH]
//! lumelog issues --file PATH [--min-level warn|error|fatal] [--group message|exact|fold] [--top N]
//! lumelog watch  --file PATH [--tail N | --from-line N | --all] [--pattern STR | --min-level warn|error|fatal]
//! lumelog table  --file PATH [--where 2:ge:10] [--sort 2] [--head N] [--out PATH]
//! lumelog save   --file PATH [--encoding LABEL] [--eol LF|CRLF] [--out PATH]   (new text on stdin)
//! ```
//!
//! `open` prints a single JSON summary object. `search` prints newline-delimited
//! JSON (one object per hit, then a stats object). Exit codes: `0` ok, `1` a
//! runtime/engine error, `2` a usage error, `3` differences with `diff --check` or matches with `watch --check`.

#[path = "lumelog/diff.rs"]
mod diff;
#[path = "lumelog/fields.rs"]
mod fields;
#[path = "lumelog/filter.rs"]
mod filter;
#[path = "lumelog/issues.rs"]
mod issues;
#[path = "lumelog/find.rs"]
mod find;
#[path = "lumelog/watch.rs"]
mod watch;
#[path = "lumelog/table.rs"]
mod table;
#[path = "lumelog/output.rs"]
mod output;

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use lumelog_core::doc::{save_text, DocFile, EolStyle, OverwritePolicy, SaveOptions};
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::error::CoreError;
use lumelog_core::search::{search_stream_capped, Match, Mode, SearchQuery};

use lumelog_core::doc::file::MAX_DOCUMENT_BYTES as SIZE_LIMIT;

const USAGE: &str = "usage: lumelog <open|search|filter|diff|fields|issues|watch|table|save> --file PATH [options]\n\
       lumelog find --dir PATH --pattern STR [--regex] [--ignore-case] [--word] [--encoding LABEL]\n\
              [--include GLOB]... [--exclude GLOB]... [--no-recursive] [--hidden-dirs] [--max N] [--max-mib N]\n\
              JSONL, first hit per line, 1-based lines and UTF-16 columns. Default cap 10000 lines.\n\
              Separate masks with ';'. Use * or ? for names and **/ for zero or more directories.\n\
       open   [--encoding LABEL] [--line-count | --head N | --tail N]\n\
       search --pattern STR [--encoding LABEL] [--regex] [--ignore-case] [--max N]\n\
       filter [--include STR | --include-regex RE]... [--exclude STR | --exclude-regex RE]...\n\
              [--any] [--ignore-case] [--encoding LABEL] [--from-line N] [--to-line N]\n\
              [--context N | --before N --after N] [--out PATH [--overwrite]]\n\
              [--time-format iso|clock|epoch_s|epoch_ms] [--time-pattern RE]\n\
              [--since TIME] [--until TIME] [--keep-untimed]\n\
              Prints JSON counts. --out writes original records. Time regex requires (?<ts>...).\n\
       diff   --against PATH [--encoding LABEL] [--against-encoding LABEL] [--left-range START:END]\n\
              [--right-range START:END] [--ignore-case] [--ignore-space] [--head N] [--check]\n\
              [--out PATH [--context N] [--overwrite]]\n\
              JSON counts and optional change ranges. --out writes UTF-8 LF unified diff.\n\
              Inclusive 1-based ranges, up to 1 million lines and 64 MiB per side. --check exits 3 if different.\n\
       fields [--encoding LABEL] [--input auto|jsonl|logfmt|text|regex] [--pattern RE] [--field KEY]... [--strict | --errors-only] [--head N]\n\
              [filter conditions, line and time bounds] [--out PATH [--format csv|tsv|jsonl] [--overwrite]]\n\
              Prints field names and totals. --head previews JSON rows. --out exports all parsed rows.\n\
              --pattern implies regex input. First match per line must be nonempty, columns from (?<name>...).\n\
              --errors-only selects unparsed lines with reason and text. Blank lines are always skipped.\n\
              Nested JSON keys use dots. Repeat --field to select and order columns. Values remain strings.\n\
       issues [--encoding LABEL] [--min-level warn|error|fatal] [--group message|exact|fold] [--top N]\n\
              [filter conditions, line and time bounds] [--out report.csv [--overwrite]]\n\
              JSONL groups by frequency and final counts. Default top 50, --top 0 for counts only.\n\
              Message ignores leading timestamps. Fold also merges varying sequence, request and timing fields.\n\
       watch  [--encoding LABEL] [--pattern STR [--regex] [--ignore-case] [--word] | --min-level warn|error|fatal]\n\
              [--tail N | --from-line N | --all] [--max N] [--check] [--once | --wait] [--interval-ms N] [--idle-ms N] [--timeout-ms N]\n\
              Follow new complete lines, default level error. JSONL ready, match, rotation and status events.\n\
              --once scans existing records including an unfinished last line. --wait also retries an absent input.\n\
              --from-line is inclusive (1-based). Explicit ranges apply on first read. A rotation starts at line 1.\n\
              --interval-ms defaults to 500. --max stops at N matches. --check exits 3 if matches were found.\n\
       table  [--encoding LABEL] [--delimiter auto|comma|tab|semicolon|pipe|CHAR] [--skip N] [--no-header]\n\
              [--where COLUMN:OP:VALUE]... [--ignore-case] [--sort COLUMN [--desc] [--text-sort]]\n\
              [--head N] [--columns 3,1] [--out PATH [--format csv|tsv] [--line-numbers] [--no-bom] [--overwrite]]\n\
              Columns start at 1. Use * to match any cell. Multiple conditions must all match.\n\
              Operators: contains, excludes, equals, regex, not-regex, empty, nonempty, lt, le, gt, ge, eq (numeric).\n\
              Prints JSON counts. --head previews JSON rows. --out exports every matching record.\n\
       save   [--encoding LABEL] [--eol LF|CRLF] [--out PATH]   (reads new text from stdin)\n\
       search --max 0 counts matches without printing them. --tail ignores a trailing line terminator.\n\
       Use --pattern=-text or --include=-text for a leading dash. Search byte offsets start at 0.\n\
       Use -h or --help for help. Exit status: 0 success, 1 file/engine error, 2 usage error.\n";

/// A CLI failure. `Usage` is a bad or missing argument (exit code 2, the M0
/// acceptance contract for usage errors); `Engine` is a runtime error surfaced
/// by the core crate or the filesystem (exit code 1).
enum CliError {
    Usage(String),
    Engine(CoreError),
    Differences,
    Matched,
}

impl From<CoreError> for CliError {
    fn from(e: CoreError) -> Self {
        CliError::Engine(e)
    }
}

impl From<std::io::Error> for CliError {
    fn from(e: std::io::Error) -> Self {
        CliError::Engine(e.into())
    }
}

/// A parsed command line: a flat key/value bag plus the subcommand.
struct Args {
    sub: String,
    flags: Vec<(String, Option<String>)>,
}

impl Args {
    fn get(&self, key: &str) -> Option<&str> {
        self.flags
            .iter()
            .find(|(k, _)| k == key)
            .and_then(|(_, v)| v.as_deref())
    }
    fn has(&self, key: &str) -> bool {
        self.flags.iter().any(|(k, _)| k == key)
    }

    /// Reject options the subcommand does not know instead of silently ignoring
    /// them (B22: `--mode fuzzy` used to exit 0). Valid positional values and
    /// encoding aliases are unaffected — only flag names are checked.
    fn validate(&self) -> Result<(), String> {
        let allowed: &[&str] = match self.sub.as_str() {
            "diff" => diff::OPTIONS,
            "fields" => fields::OPTIONS,
            "filter" => filter::OPTIONS,
            "find" => find::OPTIONS,
            "issues" => issues::OPTIONS,
            "watch" => watch::OPTIONS,
            "table" => table::OPTIONS,
            "open" => &["file", "encoding", "line-count", "head", "tail"],
            "search" => &[
                "file",
                "pattern",
                "encoding",
                "regex",
                "ignore-case",
                "max",
            ],
            // `--stdin` is accepted for compatibility: save always reads the new
            // text from stdin, and older scripts pass the flag explicitly.
            "save" => &["file", "encoding", "eol", "out", "stdin"],
            // An unknown subcommand is reported by the dispatcher.
            _ => return Ok(()),
        };
        for (key, value) in &self.flags {
            if !allowed.contains(&key.as_str()) {
                return Err(format!(
                    "unknown option '--{key}' for subcommand '{}'",
                    self.sub
                ));
            }
            let switch = matches!(key.as_str(), "line-count" | "regex" | "ignore-case" | "stdin" | "any" | "keep-untimed" | "overwrite"
                | "strict" | "errors-only" | "no-header" | "desc" | "text-sort" | "line-numbers" | "no-bom" | "word" | "no-recursive" | "hidden-dirs"
                | "check" | "ignore-space" | "once" | "wait" | "all");
            if switch && value.is_some() {
                return Err(format!("--{key} does not take a value"));
            }
            if !switch && value.is_none() {
                return Err(format!("--{key} requires a value"));
            }
        }
        if ["line-count", "head", "tail"].iter().filter(|k| self.has(k)).count() > 1 {
            return Err("choose only one of --line-count, --head and --tail".into());
        }
        Ok(())
    }
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.is_empty() {
        eprint!("{USAGE}");
        return ExitCode::from(2);
    }
    if matches!(argv[0].as_str(), "help" | "-h" | "--help")
        || (matches!(argv[0].as_str(), "open" | "search" | "find" | "filter" | "diff" | "fields" | "issues" | "watch" | "table" | "save")
            && argv[1..].iter().any(|s| matches!(s.as_str(), "-h" | "--help")))
    {
        print!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    let args = match parse(&argv) {
        Some(a) => a,
        None => {
            eprint!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    if let Err(msg) = args.validate() {
        eprintln!("lumelog: {msg}\n{USAGE}");
        return ExitCode::from(2);
    }
    let out = std::io::stdout();
    let mut lock = out.lock();
    let result = match args.sub.as_str() {
        "open" => cmd_open(&args, &mut lock),
        "search" => cmd_search(&args, &mut lock),
        "diff" => diff::run(&args, &mut lock),
        "fields" => fields::run(&args, &mut lock),
        "filter" => filter::run(&args, &mut lock),
        "find" => find::run(&args, &mut lock),
        "issues" => issues::run(&args, &mut lock),
        "watch" => watch::run(&args, &mut lock),
        "table" => table::run(&args, &mut lock),
        "save" => cmd_save(&args, &mut lock),
        other => {
            eprintln!("lumelog: unknown subcommand '{other}'\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(CliError::Differences | CliError::Matched) => ExitCode::from(3),
        Err(CliError::Usage(msg)) => {
            eprintln!("lumelog: {msg}\n{USAGE}");
            ExitCode::from(2)
        }
        Err(CliError::Engine(e)) => {
            eprintln!("lumelog: {e}");
            ExitCode::from(1)
        }
    }
}

/// Split `argv` into a subcommand plus `-flag [value]` pairs. A flag takes the
/// following token as its value unless that token is itself a flag (starts with
/// `-`) or is absent, in which case the flag is boolean. A negative integer is
/// a value, not a flag: `--max -1` should reach the range check instead of
/// being reported as an unknown option.
fn parse(argv: &[String]) -> Option<Args> {
    let sub = argv[0].clone();
    let mut flags = Vec::new();
    let mut i = 1;
    while i < argv.len() {
        let tok = &argv[i];
        if !tok.starts_with('-') {
            return None; // stray positional argument
        }
        if let Some((key, value)) = tok.strip_prefix("--").and_then(|v| v.split_once('=')) {
            flags.push((key.to_owned(), Some(value.to_owned())));
            i += 1;
            continue;
        }
        let key = tok.trim_start_matches('-').to_string();
        match argv.get(i + 1) {
            Some(next) if !next.starts_with('-') || is_negative_integer(next) => {
                flags.push((key, Some(next.clone())));
                i += 2;
            }
            _ => {
                flags.push((key, None));
                i += 1;
            }
        }
    }
    Some(Args { sub, flags })
}

fn is_negative_integer(s: &str) -> bool {
    s.strip_prefix('-')
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

fn open_doc(args: &Args) -> Result<DocFile, CliError> {
    open_named_doc(args, "file", "encoding")
}

fn open_named_doc(args: &Args, file: &str, label: &str) -> Result<DocFile, CliError> {
    let path = args
        .get(file)
        .ok_or_else(|| CliError::Usage(format!("missing --{file}")))?;
    if path.is_empty() {
        return Err(CliError::Usage(format!("--{file} must not be empty")));
    }
    let encoding = args.get(label).map(|label| {
        EncodingLabel::from_label(label)
            .ok_or_else(|| CliError::Usage(format!("unknown encoding '{label}'")))
    }).transpose()?;
    // Streaming commands derive line numbers while scanning. Skipping the initial index
    // pass also keeps count-only runs independent of the number of lines.
    let doc = if matches!(args.sub.as_str(), "search" | "filter" | "diff" | "fields" | "issues" | "table") {
        let mut doc = DocFile::open_deferred(Path::new(path), SIZE_LIMIT)?;
        if let Some(label) = encoding {
            doc.set_encoding(label)?;
        }
        doc
    } else if let Some(label) = encoding {
        DocFile::open_with_encoding(Path::new(path), SIZE_LIMIT, label)?
    } else {
        DocFile::open(Path::new(path), SIZE_LIMIT)?
    };
    Ok(doc)
}

fn cmd_open(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    // Validate the preview before writing anything, so a bad value leaves no
    // half-finished summary JSON on stdout.
    let preview = if args.has("tail") { "tail" } else { "head" };
    let count = args.get(preview).map(|s| {
        s.parse::<usize>().map_err(|_| CliError::Usage(format!("--{preview} must be a number")))
    }).transpose()?;
    let mut doc = open_doc(args)?;
    if args.has("line-count") {
        writeln!(out, "{}", doc.line_count())?;
        return Ok(());
    }
    writeln!(
        out,
        "{{\"size\":{},\"lines\":{},\"encoding\":\"{}\",\"eol\":\"{}\"}}",
        doc.size(),
        doc.line_count(),
        doc.encoding().as_str(),
        eol_token(doc.eol_style()),
    )?;
    if let Some(n) = count {
        // The editor counts the empty caret line after a final LF. A tail
        // preview should still end with the last actual record.
        let (start, end) = if preview == "tail" {
            let end = doc.record_count();
            (end.saturating_sub(n), end)
        } else {
            (0, n.min(doc.line_count()))
        };
        if start < end {
            let mut pending_cr = false;
            let mut written = 0;
            doc.stream_text(start, end - start, |part| {
                if part.is_empty() { return Ok(()); }
                if pending_cr && !part.starts_with('\n') {
                    out.write_all(b"\r")?;
                }
                pending_cr = part.ends_with('\r');
                let body = part.strip_suffix('\r').unwrap_or(part);
                for segment in body.split_inclusive('\n') {
                    if let Some(line) = segment.strip_suffix('\n') {
                        writeln!(out, "{}", line.strip_suffix('\r').unwrap_or(line))?;
                        written += 1;
                    } else {
                        out.write_all(segment.as_bytes())?;
                    }
                }
                Ok(())
            })?;
            // The final record can be unterminated. --head also counts the
            // editor's empty last line when the file ends with an LF.
            for _ in written..end - start {
                writeln!(out)?;
            }
        }
    }
    Ok(())
}

fn cmd_search(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let pattern_text = args
        .get("pattern")
        .ok_or_else(|| CliError::Usage("missing --pattern".to_string()))?
        .to_string();
    let mut doc = open_doc(args)?;
    let encoding = doc.encoding();
    let mode = if args.has("regex") {
        Mode::Regex
    } else {
        Mode::Literal
    };
    let case_sensitive = !args.has("ignore-case");
    let max: Option<u64> = match args.get("max") {
        Some(v) => Some(v.parse().map_err(|_| {
            CliError::Usage("--max must be a non-negative integer".to_string())
        })?),
        None => None,
    };
    let q = SearchQuery {
        pattern_text,
        mode,
        encoding,
        case_sensitive,
    };

    let failed = std::cell::Cell::new(false);
    let mut output = Ok(());
    let stats = search_stream_capped(
        &mut doc,
        &q,
        max,
        |m: Match| {
            if failed.get() {
                return;
            }
            output = writeln!(
                out,
                "{{\"line\":{},\"byte_in_line\":{},\"len\":{},\"snippet\":\"{}\"}}",
                m.line,
                m.byte_in_line,
                m.len,
                json_escape(&m.snippet),
            );
            failed.set(output.is_err());
        },
        |_| !failed.get(),
    )?;
    output?;
    // The scan always reports the exact total hit count; `truncated` means the
    // output was capped below that total (a cap of 0 still prints nothing).
    let truncated = max.is_some_and(|cap| stats.matches > cap);
    writeln!(
        out,
        "{{\"matches\":{},\"scanned_bytes\":{},\"cancelled\":{},\"truncated\":{}}}",
        stats.matches,
        stats.scanned_bytes,
        stats.cancelled,
        truncated,
    )?;
    Ok(())
}

fn cmd_save(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let mut doc = open_doc(args)?;
    let meta = doc.disk_meta(); // before the &mut borrow of doc in save_text
    let encoding = doc.encoding();
    let eol = match args.get("eol") {
        Some(v) => match v.to_ascii_lowercase().as_str() {
            "lf" => EolStyle::Lf,
            "crlf" => EolStyle::Crlf,
            other => {
                return Err(CliError::Usage(format!("unknown --eol '{other}'")));
            }
        },
        None => doc.eol_style(),
    };
    let path = args.get("out").map(PathBuf::from);
    let opts = SaveOptions {
        path,
        encoding,
        eol,
        overwrite_policy: OverwritePolicy::SafetyConfirm,
    };
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    let report = save_text(&mut doc, &text, &opts, meta)?;
    writeln!(
        out,
        "{{\"saved\":true,\"replace_count\":{},\"conflict\":{}}}",
        report.replace_count, report.conflict
    )?;
    Ok(())
}

fn eol_token(eol: EolStyle) -> &'static str {
    match eol {
        EolStyle::Lf => "lf",
        EolStyle::Crlf => "crlf",
        EolStyle::Mixed => "mixed",
    }
}

/// Escape a Rust string into a JSON string body (no surrounding quotes). Log
/// snippets can carry quotes, backslashes and control bytes.
fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}
