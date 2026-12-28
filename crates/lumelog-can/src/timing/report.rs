//! Stable column order and number formatting for desktop and command-line reports.
use super::{Event, FrameKind, Issue, Series, SeriesKey};
use std::io::{self, Write};

pub fn issue_name(issue: Issue) -> &'static str {
    match issue {
        Issue::NoTimestamp => "missing_time",
        Issue::Reversal => "reversal",
        Issue::TooShort => "too_short",
        Issue::TooLong => "too_long",
    }
}

pub fn kind_name(kind: FrameKind) -> &'static str {
    match kind {
        FrameKind::Classic => "classic",
        FrameKind::Fd => "fd",
        FrameKind::Remote => "remote",
        FrameKind::Error => "error",
    }
}

fn prefix(key: SeriesKey, csv: bool) -> String {
    let SeriesKey {
        channel,
        id,
        extended,
        kind,
    } = key;
    let name = kind_name(kind);
    if csv {
        format!("{channel},0x{id:X},{extended},{name}")
    } else {
        format!(r#""channel":{channel},"id":"0x{id:X}","extended":{extended},"kind":"{name}""#)
    }
}

fn value(x: Option<impl ToString>, csv: bool) -> String {
    x.map(|n| n.to_string())
        .unwrap_or_else(|| if csv { String::new() } else { "null".into() })
}

pub fn write_event(out: &mut impl Write, e: &Event, csv: bool) -> io::Result<()> {
    let key = prefix(e.key, csv);
    let issue = issue_name(e.issue);
    let previous = value(e.previous_line, csv);
    let delta = value(e.delta_us, csv);
    let line = e.line;
    if csv {
        writeln!(out, "{key},{previous},{line},{delta},{issue}")
    } else {
        writeln!(
            out,
            r#"{{"type":"event",{key},"previous_line":{previous},"line":{line},"delta_us":{delta},"issue":"{issue}"}}"#
        )
    }
}

pub fn write_series(out: &mut impl Write, key: SeriesKey, s: &Series, csv: bool) -> io::Result<()> {
    let prefix = prefix(key, csv);
    let mean = value(s.mean_us().map(|n| format!("{n:.3}")), csv);
    let min = value(s.shortest.map(|p| p.us), csv);
    let max = value(s.longest.map(|p| p.us), csv);
    let min_prev = value(s.shortest.map(|p| p.previous_line), csv);
    let min_at = value(s.shortest.map(|p| p.line), csv);
    let max_prev = value(s.longest.map(|p| p.previous_line), csv);
    let max_at = value(s.longest.map(|p| p.line), csv);
    if csv {
        writeln!(
            out, "{prefix},{},{},{mean},{min},{max},{min_prev},{min_at},{max_prev},{max_at},{},{},{},{},{},{}",
            s.frames, s.intervals, s.missing, s.reversals, s.zeros, s.too_short, s.too_long, s.dlc_changes,
        )
    } else {
        writeln!(
            out,
            concat!(
                r#"{{"type":"series",{},"frames":{},"intervals":{},"mean_us":{},"min_us":{},"max_us":{},"#,
                r#""min_previous_line":{},"min_line":{},"max_previous_line":{},"max_line":{},"#,
                r#""missing_time":{},"reversals":{},"zero_intervals":{},"too_short":{},"too_long":{},"dlc_changes":{}}}"#,
            ),
            prefix,
            s.frames,
            s.intervals,
            mean,
            min,
            max,
            min_prev,
            min_at,
            max_prev,
            max_at,
            s.missing,
            s.reversals,
            s.zeros,
            s.too_short,
            s.too_long,
            s.dlc_changes,
        )
    }
}

const KEY: &str = "channel,id,extended,kind";
const COLUMNS: &str = concat!(
    "frames,intervals,mean_us,min_us,max_us,min_previous_line,min_line,max_previous_line,max_line,",
    "missing_time,reversals,zero_intervals,too_short,too_long,dlc_changes"
);

pub fn write_event_header(out: &mut impl Write) -> io::Result<()> {
    writeln!(out, "{KEY},previous_line,line,delta_us,issue")
}

pub fn write_series_header(out: &mut impl Write) -> io::Result<()> {
    writeln!(out, "{KEY},{COLUMNS}")
}
