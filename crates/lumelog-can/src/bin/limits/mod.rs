//! Scan the entire input even if the caller only requests a few examples.
use super::{flag, has, output_status, selection::Selection, with_source};
use lumelog_can::dbc::{parse, parse_lenient, Database};
use lumelog_can::frame::SourceStats;
use lumelog_can::limits::report::{write_event_header, write_series_header, Writer};
use lumelog_can::limits::{Bounds, Options, Report, Scan};
use std::io::{self, Write};

pub(super) const OPTIONS: &[&str] = &[
    "--log",
    "--format",
    "--regex",
    "--dbc",
    "--lenient",
    "--id",
    "--channel",
    "--kind",
    "--id-format",
    "--first",
    "--last",
    "--signal",
    "--signal-index",
    "--lower",
    "--upper",
    "--min-frames",
    "--min-span-us",
    "--max-gap-us",
    "--events",
    "--out",
    "--check",
];

fn options(args: &[String]) -> Result<(Selection, Options), String> {
    let selection = Selection::parse(args)?;
    let integer = |key| {
        flag(args, key)
            .map(str::parse::<u64>)
            .transpose()
            .map_err(|_| format!("{key} requires a non-negative integer"))
    };
    let bound = |key| {
        flag(args, key)
            .map(|s| {
                s.parse::<f64>()
                    .ok()
                    .filter(|x| {
                        x.is_finite()
                            && (*x != 0.0
                                || !s
                                    .split(['e', 'E'])
                                    .next()
                                    .unwrap_or("")
                                    .bytes()
                                    .any(|b| matches!(b, b'1'..=b'9')))
                    })
                    .ok_or_else(|| format!("{key} requires a finite decimal number"))
            })
            .transpose()
    };
    let lower = bound("--lower")?;
    let upper = bound("--upper")?;
    let opts = Options {
        filter: selection.filter,
        first: integer("--first")?,
        last: integer("--last")?,
        min_frames: integer("--min-frames")?,
        min_span_us: integer("--min-span-us")?,
        max_gap_us: integer("--max-gap-us")?,
        signal: flag(args, "--signal").map(str::to_owned),
        position: flag(args, "--signal-index")
            .map(str::parse::<usize>)
            .transpose()
            .map_err(|_| "--signal-index requires a positive integer")?,
        bounds: (lower.is_some() || upper.is_some()).then_some(Bounds { lower, upper }),
    };
    Ok((selection, opts))
}

fn database(path: &str, lenient: bool) -> Result<Database, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read {path}: {e}"))?;
    if !lenient {
        return parse(&text)
            .map_err(|e| format!("{e} (use --lenient to skip malformed definitions)"));
    }
    let parsed = parse_lenient(&text);
    if !parsed.errors.is_empty() {
        eprintln!(
            "limits: skipped {} malformed DBC declarations",
            parsed.errors.len()
        );
    }
    Ok(parsed.database)
}

fn summaries(
    out: &mut impl Write,
    writer: &Writer<'_>,
    selection: &Selection,
    stats: SourceStats,
    report: Report,
    shown: u64,
) -> io::Result<u8> {
    if !writer.csv || selection.events.is_none() {
        if writer.csv {
            write_series_header(out)?;
        }
        for s in &report.series {
            writer.series(out, s)?;
        }
    }
    let t = report.totals;
    let totals = [
        ("decoded", stats.decoded),
        ("skipped", stats.skipped),
        ("selected", t.selected),
        ("unmatched", t.unmatched),
        ("no_bounds", t.no_bounds),
        ("definitions", t.definitions as u64),
        ("ignored_bounds", t.ignored_bounds as u64),
        ("groups", report.series.len() as u64),
        ("readings", t.readings),
        ("inactive", t.inactive),
        ("short", t.short),
        ("bad_selector", t.bad_selector),
        ("non_finite", t.non_finite),
        ("below", t.below),
        ("above", t.above),
        ("events", t.events),
        ("shown", shown),
        ("excluded", t.excluded),
        ("excluded_frames", t.excluded_frames),
        ("splits", t.splits),
        ("unknown_span", t.unknown_span),
    ];
    if writer.csv {
        out.flush()?;
        let mut err = io::stderr().lock();
        write!(err, "#")?;
        for (key, value) in totals {
            write!(err, " {key}={value}")?;
        }
        writeln!(err)?;
    } else {
        write!(out, "{{\"type\":\"totals\"")?;
        for (key, value) in totals {
            write!(out, ",\"{key}\":{value}")?;
        }
        writeln!(out, "}}")?;
        out.flush()?;
    }
    Ok(if selection.check && t.fails_check() {
        3
    } else {
        0
    })
}

pub(super) fn run(args: &[String]) -> u8 {
    let Some(path) = flag(args, "--dbc").filter(|p| *p != "-") else {
        eprintln!("limits: --dbc PATH is required (UTF-8 file)");
        return 2;
    };
    let (selection, options) = match options(args) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("limits: {e}");
            return 2;
        }
    };
    let db = match database(path, has(args, "--lenient")) {
        Ok(db) => db,
        Err(e) => {
            eprintln!("limits: {e}");
            return 1;
        }
    };
    let mut scan = match Scan::new(&db, options.clone()) {
        Ok(scan) => scan,
        Err(e) => {
            eprintln!("limits: {e}");
            return 2;
        }
    };
    let mut out = io::BufWriter::new(io::stdout().lock());
    let writer = Writer {
        db: &db,
        options: &options,
        csv: selection.csv,
    };
    let mut shown = 0;
    let limit = selection.events.unwrap_or(0);
    let mut emit = |out: &mut io::BufWriter<_>, event| {
        if shown < limit {
            writer.event(out, &event)?;
            shown += 1;
        }
        Ok(())
    };
    let (result, stats) = match with_source("limits", args, |source| -> io::Result<()> {
        if writer.csv && selection.events.is_some() {
            write_event_header(&mut out)?;
        }
        while let Some(frame) = source.next_frame() {
            scan.push(&frame, &mut |e| emit(&mut out, e))?;
        }
        Ok(())
    }) {
        Ok(value) => value,
        Err(code) => return code,
    };
    let result = result
        .and_then(|()| scan.finish(&mut |e| emit(&mut out, e)))
        .and_then(|report| summaries(&mut out, &writer, &selection, stats, report, shown));
    match result {
        Ok(code) => code,
        Err(e) if selection.check && e.kind() == io::ErrorKind::BrokenPipe => {
            eprintln!("limits: output closed before the check completed");
            1
        }
        Err(e) => output_status(Err(e), 0),
    }
}
