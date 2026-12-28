//! Summaries use only per-series state. Detailed events stream in file order,
//! and their output limit never stops the scan or changes the check result.
use super::{flag, has, output_status, with_source};
use lumelog_can::frame::SourceStats;
use lumelog_can::timing::report::{
    write_event, write_event_header, write_series, write_series_header,
};
use lumelog_can::timing::{FrameKind, Limits, SeriesFilter, Timing};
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

struct Options {
    filter: SeriesFilter,
    limits: Limits,
    events: Option<u64>,
    csv: bool,
    check: bool,
}

impl Options {
    fn parse(args: &[String]) -> Result<Self, &'static str> {
        let number = |key: &str| flag(args, key).map(str::parse::<u64>).transpose();
        let min_us = number("--min-us").map_err(|_| "--min-us requires a non-negative integer")?;
        let max_us = number("--max-us").map_err(|_| "--max-us requires a non-negative integer")?;
        if min_us.zip(max_us).is_some_and(|(min, max)| min > max) {
            return Err("--min-us exceeds --max-us");
        }
        let events = match flag(args, "--events") {
            Some("all") => Some(u64::MAX),
            _ => {
                number("--events").map_err(|_| "--events requires a non-negative integer or all")?
            }
        };
        let id = flag(args, "--id")
            .map(|s| {
                let value = match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                    Some(hex) => u32::from_str_radix(hex, 16),
                    None => s.parse::<u32>(),
                };
                value
                    .ok()
                    .filter(|&n| n <= 0x1fff_ffff)
                    .ok_or("--id must be 0..0x1FFFFFFF (decimal or 0x-prefixed)")
            })
            .transpose()?;
        let channel = flag(args, "--channel")
            .map(str::parse::<u8>)
            .transpose()
            .map_err(|_| "--channel must be 0..255")?;
        let kind = match flag(args, "--kind") {
            None => None,
            Some("classic") => Some(FrameKind::Classic),
            Some("fd") => Some(FrameKind::Fd),
            Some("remote") => Some(FrameKind::Remote),
            Some("error") => Some(FrameKind::Error),
            _ => return Err("--kind must be classic, fd, remote or error"),
        };
        let extended = match flag(args, "--id-format") {
            None => None,
            Some("standard") => Some(false),
            Some("extended") => Some(true),
            _ => return Err("--id-format must be standard or extended"),
        };
        let csv = match flag(args, "--out") {
            None | Some("jsonl") => false,
            Some("csv") => true,
            _ => return Err("--out must be csv or jsonl"),
        };
        Ok(Self {
            filter: SeriesFilter {
                id_from: id,
                id_to: id,
                channel,
                extended,
                kind,
            },
            limits: Limits { min_us, max_us },
            events,
            csv,
            check: has(args, "--check"),
        })
    }
}

fn finish(
    out: &mut impl Write,
    options: &Options,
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
    let options = match Options::parse(args) {
        Ok(opts) => opts,
        Err(e) => {
            eprintln!("timing: {e}");
            return 2;
        }
    };
    let mut timing = Timing::new(options.limits);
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
