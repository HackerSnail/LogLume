//! A frame per line with required hex `id` and `data` captures. Optional bus,
//! format and timing fields travel with the frame to DBC decoding and timing.
//! Unmatched optional fields use the legacy defaults. Malformed metadata is
//! counted as a skipped record instead of assigning it to an unrelated bus.

use super::{FrameSource, Line};
use crate::error::CanError;
use crate::frame::{Frame, FrameFlags, SourceStats};
use regex::{Captures, Regex};

const TIMES: [(&str, f64); 4] = [("ts", 1.0), ("ts_ms", 1e3), ("ts_us", 1e6), ("ts_ns", 1e9)];

#[derive(Debug)]
pub struct RegexSource<I> {
    lines: I,
    re: Regex,
    time: Option<(&'static str, f64)>,
    decoded: u64,
    skipped: u64,
}

impl<I: Iterator<Item = Line>> RegexSource<I> {
    pub fn new(lines: I, pattern: &str) -> Result<Self, CanError> {
        let re = Regex::new(pattern).map_err(|e| CanError::RegexCompile(e.to_string()))?;
        let has = |field| re.capture_names().flatten().any(|name| name == field);
        if !has("id") || !has("data") {
            return Err(CanError::BadRegex(
                "pattern must define named groups `id` and `data`".to_string(),
            ));
        }
        let mut times = TIMES.into_iter().filter(|(name, _)| has(name));
        let time = times.next();
        if times.next().is_some() {
            return Err(CanError::BadRegex(
                "choose one timestamp group: ts, ts_ms, ts_us or ts_ns".to_string(),
            ));
        }
        Ok(Self {
            lines,
            re,
            time,
            decoded: 0,
            skipped: 0,
        })
    }
}

impl<I: Iterator<Item = Line>> FrameSource for RegexSource<I> {
    fn next_frame(&mut self) -> Option<Frame> {
        for (lineno, text) in self.lines.by_ref() {
            if let Some(frame) = self
                .re
                .captures(&text)
                .and_then(|caps| parse_frame(caps, lineno, self.time))
            {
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
        SourceStats {
            decoded: self.decoded,
            skipped: self.skipped,
        }
    }
}

/// Decode directly into the fixed-size payload. A permissive `.*` capture
/// must not allocate a second, potentially multi-megabyte input string.
fn payload(text: &str, data: &mut [u8; 64]) -> Option<u8> {
    let mut n = 0;
    let mut high = None;
    for byte in text.bytes() {
        let nibble = match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            b'A'..=b'F' => byte - b'A' + 10,
            b' ' | b'\t' | b':' | b',' | b'-' | b'.' => continue,
            _ => return None,
        };
        if let Some(first) = high.take() {
            *data.get_mut(n)? = first << 4 | nibble;
            n += 1;
        } else {
            high = Some(nibble);
        }
    }
    high.is_none().then_some(n as u8)
}

fn channel(value: &str) -> Option<u8> {
    let digits = value.trim_start_matches(|c: char| c.is_ascii_alphabetic());
    let prefix = &value[..value.len() - digits.len()];
    if !prefix.is_empty()
        && !prefix.eq_ignore_ascii_case("can")
        && !prefix.eq_ignore_ascii_case("vcan")
    {
        return None;
    }
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn flag(value: &str, on: &[&str], off: &[&str]) -> Option<bool> {
    if value == "1"
        || value.eq_ignore_ascii_case("true")
        || on.iter().any(|s| value.eq_ignore_ascii_case(s))
    {
        Some(true)
    } else if value == "0"
        || value.eq_ignore_ascii_case("false")
        || off.iter().any(|s| value.eq_ignore_ascii_case(s))
    {
        Some(false)
    } else {
        None
    }
}

fn parse_frame(caps: Captures<'_>, line_number: u64, time: Option<(&str, f64)>) -> Option<Frame> {
    let field = |name: &str| caps.name(name).map(|m| m.as_str().trim());
    let raw = field("id")?;
    let id = raw
        .strip_prefix("0x")
        .or_else(|| raw.strip_prefix("0X"))
        .unwrap_or(raw);
    if id.starts_with('+') {
        return None;
    }
    let can_id = u32::from_str_radix(id, 16).ok()?;
    if can_id > 0x1fff_ffff {
        return None;
    }
    let channel = channel(field("channel").unwrap_or("0"))?;
    let is_extended = match field("extended") {
        None => can_id > 0x7ff,
        Some(s) => flag(
            s,
            &["ext", "extended", "x", "29"],
            &["std", "standard", "11"],
        )?,
    };
    if !is_extended && can_id > 0x7ff {
        return None;
    }

    let mut data = [0; 64];
    let mut dlc = payload(caps.name("data")?.as_str(), &mut data)?;
    let brs = flag(field("brs").unwrap_or("0"), &["brs"], &[])?;
    let esi = flag(field("esi").unwrap_or("0"), &["esi"], &[])?;
    let mut is_remote = false;
    let mut is_error_frame = false;
    let kind_fd = match field("kind") {
        None => None,
        Some(s) if s.eq_ignore_ascii_case("rtr") || s.eq_ignore_ascii_case("remote") => {
            is_remote = true;
            Some(false)
        }
        Some(s) if s.eq_ignore_ascii_case("error") => {
            is_error_frame = true;
            Some(false)
        }
        Some(s) if s.eq_ignore_ascii_case("fd") || s.eq_ignore_ascii_case("canfd") => Some(true),
        Some(s) if s.eq_ignore_ascii_case("can") || s.eq_ignore_ascii_case("classic") => {
            Some(false)
        }
        Some(_) => return None,
    };
    let is_fd = match field("fd") {
        Some(s) => flag(s, &["fd", "canfd"], &["can", "classic"])?,
        None => kind_fd.unwrap_or(dlc > 8 || brs || esi),
    };
    if kind_fd.is_some_and(|kind| kind != is_fd) || (!is_fd && (dlc > 8 || brs || esi)) {
        return None;
    }
    if (is_remote || is_error_frame) && dlc != 0 {
        return None;
    }
    if is_remote {
        let length = field("dlc").unwrap_or("0");
        if !length.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        dlc = length.parse().ok()?;
        if dlc > 8 {
            return None;
        }
    }
    // A missing or invalid time still yields a frame. Timing needs that
    // missing sample to break the interval chain for the correct bus.
    let timestamp = time.and_then(|(name, scale)| {
        let seconds = field(name)?.parse::<f64>().ok()? / scale;
        seconds.is_finite().then_some(seconds)
    });
    Some(Frame {
        line_number,
        timestamp,
        channel,
        can_id,
        dlc,
        data,
        flags: FrameFlags {
            is_extended,
            is_fd,
            brs,
            esi,
            is_remote,
            is_error_frame,
        },
    })
}
