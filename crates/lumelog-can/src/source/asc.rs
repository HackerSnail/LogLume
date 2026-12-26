//! Vector ASC source (spec §7.3.2).
//!
//! Accepted frame-line shape (whitespace-separated):
//! - `1.000000 1 123 Rx d 8 DE AD BE EF ...` — `<base> <chan> <ID> <Rx|Tx> <type> ...`
//! - `2.500000 2 1A7x Rx d 4 11 22 33 44`     — id `x` suffix marks an extended frame
//! - `3.000000 1 321 Tx r 3`                  — `r` type → remote (declared dlc, no bytes)
//! - `4.000000 CANFD 1 Rx 123 [Name] 1 0 9 12 ...` — BRS, ESI, DLC, decimal length, data
//!
//! A line is a frame candidate only when its first token parses as an `f64` base
//! timestamp and its direction token is `Rx`/`Tx`. `boe`/`bcs`/`error` and any
//! other type token, plus headers (`date`/`base`) and non-frame lines, are skipped
//! and counted. ASC has many dialects; only the shapes above are guaranteed —
//! see the CHANGELOG known-limitations note.

use super::{FrameSource, Line};
use crate::frame::{Frame, FrameFlags, SourceStats};

pub struct AscSource<I> {
    lines: I,
    radix: u32,
    decoded: u64,
    skipped: u64,
}

impl<I: Iterator<Item = Line>> AscSource<I> {
    pub fn new(lines: I) -> Self {
        Self { lines, radix: 16, decoded: 0, skipped: 0 }
    }
}

impl<I: Iterator<Item = Line>> FrameSource for AscSource<I> {
    fn next_frame(&mut self) -> Option<Frame> {
        for (lineno, text) in self.lines.by_ref() {
            let mut tokens = text.split_whitespace();
            if tokens.next().is_some_and(|s| s.eq_ignore_ascii_case("base")) {
                match tokens.next() {
                    Some(s) if s.eq_ignore_ascii_case("dec") => self.radix = 10,
                    Some(s) if s.eq_ignore_ascii_case("hex") => self.radix = 16,
                    _ => {}
                }
                self.skipped += 1;
                continue;
            }
            if let Some(frame) = parse_line(lineno, &text, self.radix) {
                self.decoded += 1;
                return Some(frame);
            }
            if !text.trim().is_empty() {
                self.skipped += 1;
            }
        }
        None
    }

    fn stats(&self) -> SourceStats {
        SourceStats { decoded: self.decoded, skipped: self.skipped }
    }
}

fn parse_line(lineno: u64, text: &str, radix: u32) -> Option<Frame> {
    let mut fields = text.split_whitespace();
    let timestamp = fields.next()?.parse::<f64>().ok()?;
    let second = fields.next()?;
    let fd_record = second.eq_ignore_ascii_case("CANFD");
    let channel = if fd_record { fields.next()? } else { second }.parse::<u8>().ok()?;
    let (id, direction) = if fd_record {
        let direction = fields.next()?;
        (fields.next()?, direction)
    } else {
        (fields.next()?, fields.next()?)
    };
    if !matches!(direction, "Rx" | "Tx" | "rx" | "tx") {
        return None;
    }
    let can_id = u32::from_str_radix(id.trim_end_matches(['x', 'X']), radix).ok()?;
    if !timestamp.is_finite() || can_id > 0x1fff_ffff {
        return None;
    }

    let mut flags = FrameFlags {
        is_extended: id.ends_with(['x', 'X']) || can_id > 0x7ff,
        ..Default::default()
    };
    let dlc = if fd_record {
        // ASC may insert a symbolic message name between ID and BRS.
        let field = fields.next()?;
        let brs = if matches!(field, "0" | "1") { field } else { fields.next()? };
        let esi = fields.next()?;
        if !matches!(brs, "0" | "1") || !matches!(esi, "0" | "1") {
            return None;
        }
        let code = u8::from_str_radix(fields.next()?, radix).ok()?;
        let len = fields.next()?.parse::<u8>().ok()?;
        if code > 15 || len > 64 {
            return None;
        }
        flags.is_remote = len == 0 && code != 0;
        flags.is_fd = !flags.is_remote;
        flags.brs = brs == "1";
        flags.esi = esi == "1";
        if flags.is_remote { code } else { len }
    } else {
        flags.is_remote = match fields.next()? {
            "d" | "D" | "data" | "DATA" => false,
            "r" | "R" | "remote" | "REMOTE" => true,
            _ => return None,
        };
        fields.next()?.parse::<u8>().ok()?
    };
    let mut data = [0u8; 64];
    let payload = data.get_mut(..usize::from(dlc))?;
    if !flags.is_remote {
        // Consume exactly the data fields, leaving optional timing/CRC columns.
        for byte in payload {
            *byte = u8::from_str_radix(fields.next()?, radix).ok()?;
        }
    }
    Some(Frame { line_number: lineno, timestamp: Some(timestamp), channel, can_id, dlc, data, flags })
}
