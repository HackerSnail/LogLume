//! Command-line adapter for the desktop line filter.
use super::{open_doc, Args, CliError};
use lumelog_core::doc::OutputTarget;
use lumelog_core::filter::{
    CondKind, CondMode, CondSpec, LineFilter, ScanOptions, TimeFormat, TimeSpec, MAX_CONTEXT,
};
use std::collections::HashSet;
use std::io::{BufWriter, Write};
use std::path::Path;

pub(super) const OPTIONS: &[&str] = &[
    "file",
    "encoding",
    "include",
    "include-regex",
    "exclude",
    "exclude-regex",
    "any",
    "ignore-case",
    "from-line",
    "to-line",
    "context",
    "before",
    "after",
    "out",
    "overwrite",
    "time-format",
    "time-pattern",
    "since",
    "until",
    "keep-untimed",
];

fn conditions(args: &Args) -> Result<Vec<CondSpec>, CliError> {
    let mut repeated = HashSet::new();
    let mut specs = Vec::new();
    for (name, value) in &args.flags {
        let (mode, kind) = match name.as_str() {
            "include" => (CondMode::Include, CondKind::Literal),
            "exclude" => (CondMode::Exclude, CondKind::Literal),
            "include-regex" => (CondMode::Include, CondKind::Regex),
            "exclude-regex" => (CondMode::Exclude, CondKind::Regex),
            _ => {
                if !repeated.insert(name) {
                    return Err(CliError::Usage(format!("duplicate --{name}")));
                }
                continue;
            }
        };
        let text = value.as_deref().unwrap_or_default();
        if text.is_empty() {
            return Err(CliError::Usage(format!("--{name} must not be empty")));
        }
        specs.push(CondSpec {
            mode,
            kind,
            text: text.to_owned(),
        });
    }
    Ok(specs)
}

fn timeline(args: &Args) -> Result<Option<TimeSpec>, CliError> {
    if !["time-format", "time-pattern", "since", "until"]
        .iter()
        .any(|s| args.has(s))
    {
        if args.has("keep-untimed") {
            return Err(CliError::Usage(
                "--keep-untimed requires a time filter".into(),
            ));
        }
        return Ok(None);
    }
    let format = match args.get("time-format").unwrap_or("iso") {
        "iso" => TimeFormat::Iso,
        "clock" => TimeFormat::Clock,
        "epoch_s" => TimeFormat::EpochSec,
        "epoch_ms" => TimeFormat::EpochMillis,
        value => return Err(CliError::Usage(format!("unknown --time-format '{value}'"))),
    };
    Ok(Some(TimeSpec {
        format,
        extract: args
            .get("time-pattern")
            .unwrap_or_else(|| format.default_extract())
            .to_owned(),
        from: args.get("since").map(str::to_owned),
        to: args.get("until").map(str::to_owned),
        keep_when_no_ts: args.has("keep-untimed"),
    }))
}

fn line_range(args: &Args) -> Result<Option<(u64, u64)>, CliError> {
    if !args.has("from-line") && !args.has("to-line") {
        return Ok(None);
    }
    let number = |key: &str, default| {
        args.get(key).map_or(Ok(default), |s| {
            s.parse::<u64>()
                .ok()
                .filter(|&n| n != 0)
                .ok_or_else(|| CliError::Usage(format!("--{key} must be a positive integer")))
        })
    };
    let from = number("from-line", 1)?;
    let to = number("to-line", u64::MAX)?;
    if from > to {
        return Err(CliError::Usage("--from-line exceeds --to-line".into()));
    }
    Ok(Some((from, to)))
}

fn options(args: &Args) -> Result<ScanOptions, CliError> {
    if args.has("context") && (args.has("before") || args.has("after")) {
        return Err(CliError::Usage(
            "choose --context or --before/--after".into(),
        ));
    }
    let number = |key: &str| {
        args.get(key).map_or(Ok(0), |s| {
            s.parse::<usize>()
                .ok()
                .filter(|&n| n <= MAX_CONTEXT)
                .ok_or_else(|| {
                    CliError::Usage(format!(
                        "--{key} must be an integer from 0 through {MAX_CONTEXT}"
                    ))
                })
        })
    };
    let both = number("context")?;
    Ok(ScanOptions {
        before: both.max(number("before")?),
        after: both.max(number("after")?),
        highlight_limit: 0,
    })
}

pub(super) fn run(args: &Args, out: &mut impl Write) -> Result<(), CliError> {
    let specs = conditions(args)?;
    let time = timeline(args)?;
    let range = line_range(args)?;
    let options = options(args)?;
    if specs.is_empty() && time.is_none() && range.is_none() {
        return Err(CliError::Usage(
            "filter requires a condition, time window or line range".into(),
        ));
    }
    if args.has("overwrite") && !args.has("out") {
        return Err(CliError::Usage("--overwrite requires --out".into()));
    }
    if args.get("out") == Some("") {
        return Err(CliError::Usage("--out must not be empty".into()));
    }
    let matcher =
        LineFilter::build(specs, !args.has("ignore-case"), time, range)?.with_any(args.has("any"));
    let mut source = open_doc(args)?.read_snapshot()?;
    let stats = if let Some(path) = args.get("out") {
        let path = Path::new(path);
        let target = OutputTarget::prepare(path)?;
        if target.disk_meta().is_some() {
            if same_file::is_same_file(source.path(), path)? {
                return Err(CliError::Usage("--out refers to the input file".into()));
            }
            if !args.has("overwrite") {
                return Err(CliError::Usage(
                    "output exists, choose another path or pass --overwrite".into(),
                ));
            }
        }
        let mut file = target.stage()?;
        let mut writer = BufWriter::with_capacity(256 * 1024, &mut file);
        let stats = lumelog_core::export::filtered(
            &mut source,
            &matcher,
            options,
            &mut writer,
            |_| {},
            || false,
        )?;
        writer.flush()?;
        drop(writer);
        target.publish(file)?;
        stats
    } else {
        matcher.scan(&mut source, options, |_| Ok(()), |_| {}, || false)?
    };
    writeln!(out, "{{\"scanned\":{},\"matched\":{},\"selected\":{},\"scanned_bytes\":{},\"encoding\":\"{}\"}}",
        stats.scanned, stats.matched, stats.selected, stats.bytes, source.encoding().as_str())?;
    Ok(())
}
