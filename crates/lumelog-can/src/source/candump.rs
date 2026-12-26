//! candump ASCII source (spec §7.3.1).
//!
//! Accepted line shapes (whitespace-separated):
//! - `(1.234567) can0 123#DEADBEEF` — optional `()` timestamp, iface, `id#data`
//! - `can0 735#DEADBEEF`            — no timestamp → `None`
//! - `can0 123#R8`                  — RTR (optional DLC, empty data)
//! - `can0 123##3112233...`         — FD: flags nibble + data (legacy byte also accepted)
//!
//! Anything else (error frames, `garbage`, non-hex payload) is skipped and
//! counted. Channel is the trailing digit run of the iface (`can2` → 2).

use super::{hex_to_bytes, FrameSource, Line};
use crate::frame::{Frame, FrameFlags, SourceStats};

pub struct CandumpSource<I> {
    lines: I,
    decoded: u64,
    skipped: u64,
}

impl<I: Iterator<Item = Line>> CandumpSource<I> {
    pub fn new(lines: I) -> Self {
        Self { lines, decoded: 0, skipped: 0 }
    }
}

impl<I: Iterator<Item = Line>> FrameSource for CandumpSource<I> {
    fn next_frame(&mut self) -> Option<Frame> {
        for (lineno, text) in self.lines.by_ref() {
            if let Some(frame) = parse_line(lineno, &text) {
                self.decoded += 1;
                return Some(frame);
            }
            // Blank lines are structural, not skipped frames; only count a real
            // line we failed to decode.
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

fn iface_channel(iface: &str) -> Option<u8> {
    let prefix = iface.trim_end_matches(|c: char| c.is_ascii_digit());
    let digits = &iface[prefix.len()..];
    if digits.is_empty() { Some(0) } else { digits.parse().ok() }
}

/// Dots are optional separators between whole bytes. Reject odd fragments
/// instead of turning a malformed "D.E" into a valid-looking "DE".
fn payload_bytes(text: &str) -> Option<Vec<u8>> {
    if !text.contains('.') {
        return hex_to_bytes(text);
    }
    let mut data = Vec::new();
    for part in text.split('.') {
        if part.is_empty() || part.len() > (64 - data.len()) * 2 {
            return None;
        }
        data.extend(hex_to_bytes(part)?);
    }
    Some(data)
}

fn parse_line(lineno: u64, text: &str) -> Option<Frame> {
    let toks: Vec<&str> = text.split_whitespace().collect();
    let pidx = toks.iter().position(|t| t.contains('#'))?;
    let payload = toks[pidx];

    let mut timestamp = None;
    for t in &toks[..pidx] {
        if let Some(inner) = t.strip_prefix('(') {
            if let Some(v) = inner.trim_end_matches(')').parse::<f64>().ok().filter(|v| v.is_finite()) {
                timestamp = Some(v);
                break;
            }
        }
    }

    let mut channel = 0u8;
    for t in toks[..pidx].iter().rev() {
        if !t.starts_with('(') {
            channel = iface_channel(t)?;
            break;
        }
    }

    let (id_hex, rest) = payload.split_once('#')?;
    let can_id = u32::from_str_radix(id_hex, 16).ok()?;
    if can_id > 0x1fff_ffff || !rest.is_ascii() || rest.len() > 194 {
        return None;
    }
    let mut flags = FrameFlags {
        is_extended: id_hex.len() == 8 || can_id > 0x7ff,
        ..Default::default()
    };
    let mut requested = None;
    let data: Vec<u8>;
    if let Some(fdrest) = rest.strip_prefix('#') {
        // Payload is always whole bytes. Parity distinguishes can-utils'
        // single flag nibble from the two-digit variant used by older logs.
        flags.is_fd = true;
        let digits = fdrest.bytes().filter(|&b| b != b'.').count();
        let width = if digits.is_multiple_of(2) { 2 } else { 1 };
        let fb = u8::from_str_radix(fdrest.get(..width)?, 16).ok()?;
        flags.brs = fb & 0x01 != 0;
        flags.esi = fb & 0x02 != 0;
        let body = &fdrest[width..];
        data = payload_bytes(body.strip_prefix('.').unwrap_or(body))?;
    } else if let Some(dlc) = rest.strip_prefix(['R', 'r']) {
        flags.is_remote = true;
        requested = Some(match dlc.as_bytes() {
            [] => 0,
            [b @ b'0'..=b'8'] => b - b'0',
            _ => return None,
        });
        data = Vec::new();
    } else {
        data = payload_bytes(rest)?;
    }

    if data.len() > 64 {
        return None;
    }
    let mut arr = [0u8; 64];
    arr[..data.len()].copy_from_slice(&data);
    Some(Frame {
        line_number: lineno,
        timestamp,
        channel,
        can_id,
        dlc: requested.unwrap_or(data.len() as u8),
        data: arr,
        flags,
    })
}
