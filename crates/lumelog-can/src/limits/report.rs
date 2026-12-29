//! Shared, streamable event and series reports. CSV keeps the exact raw
//! decimal digits. JSONL uses strings for raw fields and microsecond times
//! so a JavaScript consumer can also read large integers without rounding.
use super::{Bounds, Clock, Direction, Event, Options, Series, SignalKey};
use crate::dbc::Database;
use crate::timing::report::kind_name;
use std::fmt::Display;
use std::io::{self, Write};

const KEY: &str = concat!(
    "channel,id,extended,kind,dbc_extended,message,signal_index,signal,unit,",
    "lower,upper,min_frames,min_span_us,max_gap_us"
);

pub fn write_series_header(out: &mut impl Write) -> io::Result<()> {
    writeln!(out, "{KEY},frames,readings,inactive,short,bad_selector,non_finite,min,min_line,max,max_line,below,above,events,excluded,excluded_frames,splits,unknown_span")
}

pub fn write_event_header(out: &mut impl Write) -> io::Result<()> {
    writeln!(out, "{KEY},direction,first_line,peak_line,last_line,frames,peak,peak_raw,excess,start_us,peak_us,end_us,span_us,clock")
}

pub fn clock_name(c: Clock) -> &'static str {
    match c {
        Clock::Valid => "valid",
        Clock::Missing => "missing_time",
        Clock::Reversed => "reversal",
    }
}

pub fn direction_name(d: Direction) -> &'static str {
    match d {
        Direction::Below => "below",
        Direction::Above => "above",
    }
}

struct Row<'a, W> {
    out: &'a mut W,
    csv: bool,
}

impl<W: Write> Row<'_, W> {
    fn key(&mut self, key: &'static str) -> io::Result<()> {
        if self.csv {
            self.out.write_all(b",")
        } else {
            write!(self.out, ",\"{key}\":")
        }
    }

    fn value(&mut self, key: &'static str, value: impl Display) -> io::Result<()> {
        self.key(key)?;
        write!(self.out, "{value}")
    }

    fn optional(&mut self, key: &'static str, value: Option<impl Display>) -> io::Result<()> {
        if let Some(value) = value {
            self.value(key, value)
        } else {
            self.value(key, if self.csv { "" } else { "null" })
        }
    }

    fn exact(&mut self, key: &'static str, value: Option<impl Display>) -> io::Result<()> {
        if let (false, Some(v)) = (self.csv, &value) {
            self.value(key, format_args!("\"{v}\""))
        } else {
            self.optional(key, value)
        }
    }

    fn text(&mut self, key: &'static str, value: &str) -> io::Result<()> {
        if self.csv {
            if value.contains([',', '"', '\r', '\n']) {
                self.value(key, format_args!("\"{}\"", value.replace('"', "\"\"")))
            } else {
                self.value(key, value)
            }
        } else {
            self.key(key)?;
            self.out.write_all(b"\"")?;
            let mut start = 0;
            for (i, b) in value.bytes().enumerate() {
                if matches!(b, b'"' | b'\\' | 0..=31) {
                    self.out.write_all(&value.as_bytes()[start..i])?;
                    write!(self.out, "\\u{b:04x}")?;
                    start = i + 1;
                }
            }
            self.out.write_all(&value.as_bytes()[start..])?;
            self.out.write_all(b"\"")
        }
    }

    fn end(self) -> io::Result<()> {
        self.out.write_all(if self.csv { b"\n" } else { b"}\n" })
    }
}

pub struct Writer<'a> {
    pub db: &'a Database,
    pub options: &'a Options,
    pub csv: bool,
}

impl Writer<'_> {
    fn row<'a, W: Write>(
        &self,
        out: &'a mut W,
        key: SignalKey,
        bounds: Bounds,
        kind: &'static str,
    ) -> io::Result<Row<'a, W>> {
        let m = self
            .db
            .messages
            .get(key.message)
            .ok_or(io::ErrorKind::InvalidData)?;
        let s = m
            .signals
            .get(key.position)
            .ok_or(io::ErrorKind::InvalidData)?;
        let k = key.series;
        if self.csv {
            write!(out, "{},0x{:X}", k.channel, k.id)?;
        } else {
            write!(
                out,
                "{{\"type\":\"{kind}\",\"channel\":{},\"id\":\"0x{:X}\"",
                k.channel, k.id
            )?;
        }
        let mut row = Row { out, csv: self.csv };
        row.value("extended", k.extended)?;
        row.text("kind", kind_name(k.kind))?;
        row.value("dbc_extended", m.is_extended || m.id > 0x7ff)?;
        row.text("message", &m.name)?;
        row.value("signal_index", key.position + 1)?;
        row.text("signal", &s.name)?;
        row.text("unit", &s.unit)?;
        row.optional("lower", bounds.lower)?;
        row.optional("upper", bounds.upper)?;
        row.value("min_frames", self.options.min_frames.unwrap_or(1))?;
        row.exact("min_span_us", self.options.min_span_us)?;
        row.exact("max_gap_us", self.options.max_gap_us)?;
        Ok(row)
    }

    pub fn event(&self, out: &mut impl Write, e: &Event) -> io::Result<()> {
        let mut r = self.row(out, e.key, e.bounds, "event")?;
        r.text("direction", direction_name(e.direction))?;
        r.value("first_line", e.first_line)?;
        r.value("peak_line", e.peak.line)?;
        r.value("last_line", e.last_line)?;
        r.value("frames", e.frames)?;
        r.value("peak", e.peak.value)?;
        r.exact("peak_raw", Some(e.peak.raw))?;
        r.optional("excess", e.excess())?;
        r.exact("start_us", e.start_us)?;
        r.exact("peak_us", e.peak.us)?;
        r.exact("end_us", e.end_us)?;
        r.exact("span_us", e.span_us())?;
        r.text("clock", clock_name(e.clock))?;
        r.end()
    }

    pub fn series(&self, out: &mut impl Write, s: &Series) -> io::Result<()> {
        let mut r = self.row(out, s.key, s.bounds, "series")?;
        r.value("frames", s.frames())?;
        r.value("readings", s.readings)?;
        r.value("inactive", s.inactive)?;
        r.value("short", s.short)?;
        r.value("bad_selector", s.bad_selector)?;
        r.value("non_finite", s.non_finite)?;
        r.optional("min", s.minimum.map(|p| p.value))?;
        r.optional("min_line", s.minimum.map(|p| p.line))?;
        r.optional("max", s.maximum.map(|p| p.value))?;
        r.optional("max_line", s.maximum.map(|p| p.line))?;
        r.value("below", s.below)?;
        r.value("above", s.above)?;
        r.value("events", s.events)?;
        r.value("excluded", s.excluded)?;
        r.value("excluded_frames", s.excluded_frames)?;
        r.value("splits", s.splits)?;
        r.value("unknown_span", s.unknown_span)?;
        r.end()
    }
}
