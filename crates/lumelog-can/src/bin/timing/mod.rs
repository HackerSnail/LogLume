//! Summaries use only per-series state. Detailed events stream in file order,
//! and their output limit never stops the scan or changes the check result.
use super::{flag, output_status, selection::Selection, with_source};
use lumelog_can::frame::SourceStats;
use lumelog_can::timing::report::{
    write_event, write_event_header, write_series, write_series_header,
};
use lumelog_can::timing::{Limits, Timing};
use std::io::{self, Write};

pub(super) const OPTIONS: &[&str] = &[
    "--log",
    "--format",
    "--regex",
    "--id",
    "--channel",
    "--kind",
    "--id-format",
    "--min-us",
    "--max-us",
    "--events",
    "--out",
    "--check",
];

fn parse(args: &[String]) -> Result<(Selection, Limits), &'static str> {
    let number = |key: &str| flag(args, key).map(str::parse::<u64>).transpose();
    let min_us = number("--min-us").map_err(|_| "--min-us requires a non-negative integer")?;
    let max_us = number("--max-us").map_err(|_| "--max-us requires a non-negative integer")?;
    if min_us.zip(max_us).is_some_and(|(min, max)| min > max) {
        return Err("--min-us exceeds --max-us");
    }
    Ok((Selection::parse(args)?, Limits { min_us, max_us }))
}

fn finish(
    out: &mut impl Write,
    options: &Selection,
    stats: SourceStats,
    timing: &Timing,
    shown: u64,
) -> io::Result<()> {
    if !options.csv || options.events.is_none() {
        if options.csv {
            write_series_header(out)?;
        }
        for (&key, series) in timing.groups() {
            write_series(out, key, series, options.csv)?;
        }
    }
    let SourceStats { decoded, skipped } = stats;
    let selected = timing.frames();
    let groups = timing.groups().len();
    let intervals: u64 = timing.groups().values().map(|s| s.intervals).sum();
    let issues = timing.issues();
    if options.csv {
        out.flush()?;
        writeln!(io::stderr(), "# decoded={decoded} skipped={skipped} selected={selected} groups={groups} intervals={intervals} issues={issues} events={shown}")
    } else {
        writeln!(
            out,
            r#"{{"type":"totals","decoded":{decoded},"skipped":{skipped},"selected":{selected},"groups":{groups},"intervals":{intervals},"issues":{issues},"events":{shown}}}"#
        )?;
        out.flush()
    }
}

pub(super) fn run(args: &[String]) -> u8 {
    let (options, limits) = match parse(args) {
        Ok(opts) => opts,
        Err(e) => {
            eprintln!("timing: {e}");
            return 2;
        }
    };
    let mut timing = Timing::new(limits);
    let mut out = io::BufWriter::new(io::stdout().lock());
    let mut shown = 0;
    let scan = with_source("timing", args, |source| -> io::Result<()> {
        if options.csv && options.events.is_some() {
            write_event_header(&mut out)?;
        }
        while let Some(frame) = source.next_frame() {
            if !options.filter.matches(&frame) {
                continue;
            }
            if let Some(event) = timing.push(&frame) {
                if shown < options.events.unwrap_or(0) {
                    write_event(&mut out, &event, options.csv)?;
                    shown += 1;
                }
            }
        }
        Ok(())
    });
    let (output, stats) = match scan {
        Ok(result) => result,
        Err(code) => return code,
    };
    let failed = options.check
        && (timing.issues() != 0 || timing.groups().values().all(|s| s.intervals == 0));
    let result = output.and_then(|()| finish(&mut out, &options, stats, &timing, shown));
    // For a CI check, a consumer closing the pipe early must never turn
    // a partial scan into a pass. Plain previews retain the usual pipe exit.
    if options.check
        && result
            .as_ref()
            .is_err_and(|e| e.kind() == io::ErrorKind::BrokenPipe)
    {
        eprintln!("timing: output closed before the check completed");
        return 1;
    }
    output_status(result, if failed { 3 } else { 0 })
}
