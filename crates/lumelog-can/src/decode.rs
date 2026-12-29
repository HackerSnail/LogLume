//! Signal bit-order decoding (spec §7.2).
//!
//! Intel (`@1`, little-endian): `start_bit` is the LSB; bits run `start_bit + k`,
//! byte-major, into result bit `k`.
//!
//! Motorola (`@0`, big-endian / DBC "sawtooth"): `start_bit` is the MSB in DBC
//! numbering (`byte = start_bit/8`, within-byte bit `= start_bit%8`, where bit 7
//! is that byte's MSB). Bits walk *down* to bit 0 of the current byte, then jump
//! to bit 7 of the next *higher* byte. This is the highest-risk part of M2 and is
//! pinned bit-for-bit against the cantools-generated `golden_bitorder.json`
//! (`tests/bitorder_golden.rs`); the golden is the authority, this code conforms
//! to it.

use crate::dbc::{ByteOrder, Message, Mux, Signal, SignalType};
use crate::frame::SignalValue;

/// Extract the `sig.length` raw bits for `sig` from `data` as an unsigned value.
pub fn extract_raw(data: &[u8], sig: &Signal) -> u64 {
    // Defensive clamp: a validated DBC signal is already 1..=64, but this is
    // public API and a hand-built Signal must never shift a u64 by >= 64.
    let length = sig.length.min(64);
    match sig.byte_order {
        ByteOrder::LittleEndian => extract_intel(data, sig.start_bit, length),
        ByteOrder::BigEndian => extract_motorola(data, sig.start_bit, length),
    }
}

fn extract_intel(data: &[u8], start_bit: u32, length: u32) -> u64 {
    let mut raw = 0u64;
    for k in 0..length {
        let idx = (start_bit + k) as usize;
        let byte = idx / 8;
        if byte >= data.len() {
            break;
        }
        let bit = (idx % 8) as u32;
        raw |= (((data[byte] >> bit) & 1) as u64) << k;
    }
    raw
}

fn extract_motorola(data: &[u8], start_bit: u32, length: u32) -> u64 {
    let mut raw = 0u64;
    let mut byte = (start_bit / 8) as usize;
    let mut bit = (start_bit % 8) as i32;
    for k in 0..length {
        if byte >= data.len() {
            break;
        }
        let v = ((data[byte] >> (bit as u32)) & 1) as u64;
        // First bit walked is the signal's MSB.
        raw |= v << (length - 1 - k);
        if bit == 0 {
            bit = 7;
            byte += 1;
        } else {
            bit -= 1;
        }
    }
    raw
}

/// Interpret the low `length` bits of `raw` as a two's-complement signed value.
pub fn raw_to_signed(raw: u64, length: u32) -> i64 {
    if length == 0 || length >= 64 {
        return raw as i64;
    }
    let shift = 64 - length;
    // Move the sign bit to position 63, arithmetic-shift back to sign-extend.
    ((raw as i64) << shift) >> shift
}

fn unscaled(raw: i128, kind: SignalType) -> f64 {
    match kind {
        SignalType::Integer => raw as f64,
        SignalType::Float32 => f64::from(f32::from_bits(raw as u32)),
        SignalType::Float64 => f64::from_bits(raw as u64),
    }
}

/// DBC VAL_ uses the unscaled integer value. IEEE bit patterns are not
/// enumeration keys. A non-integral or non-finite float cannot have a label.
fn enum_key(raw: i128, kind: SignalType) -> Option<i128> {
    if kind == SignalType::Integer {
        return Some(raw);
    }
    let n = unscaled(raw, kind);
    (n.fract() == 0.0).then_some(n as i128)
}

impl SignalValue {
    /// Send an explicit key only when the signal's raw field stores IEEE bits.
    /// Integer signals already expose the exact key in raw/raw_exact.
    pub fn float_enum_code(&self) -> Option<i128> {
        if self.enum_text.is_none() || self.value_type == SignalType::Integer {
            return None;
        }
        enum_key(self.raw, self.value_type)
    }
}

/// Apply scaling after interpreting integer values or raw IEEE bits.
pub fn to_physical(raw: impl Into<i128>, sig: &Signal) -> f64 {
    let value = unscaled(raw.into(), sig.value_type);
    if sig.factor == 1.0 && sig.offset == 0.0 {
        value
    } else {
        value * sig.factor + sig.offset
    }
}

/// Minimum number of payload bytes needed to read every bit of `sig`.
/// The bit extractors stop at the end of `data` and leave missing bits as
/// zero, so a signal that reaches past the frame would otherwise produce a
/// plausible-looking but unfounded value.
pub fn signal_required_bytes(sig: &Signal) -> usize {
    let length = sig.length.min(64) as u64;
    match sig.byte_order {
        ByteOrder::LittleEndian => {
            let last_bit = sig.start_bit as u64 + length.saturating_sub(1);
            (last_bit / 8 + 1) as usize
        }
        ByteOrder::BigEndian => {
            // Sawtooth: the first byte supplies `start_bit % 8 + 1` bits,
            // then each further byte supplies eight.
            let start_byte = sig.start_bit as u64 / 8;
            let first_byte_bits = sig.start_bit as u64 % 8 + 1;
            let remaining = length.saturating_sub(first_byte_bits);
            (start_byte + 1 + remaining.div_ceil(8)) as usize
        }
    }
}

/// Decode every signal of `msg` from `data`. Signals whose bits do not fit in
/// `data` are skipped: a short DLC must not fabricate values from missing bits.
/// A simple multiplexer selects by raw bits, before scaling or enum lookup.
/// A missing, ambiguous or truncated selector cannot activate any branch.
pub fn decode_signals(msg: &Message, data: &[u8]) -> Vec<SignalValue> {
    indexed_signals(msg, data).map(|(_, value)| value).collect()
}

/// Keep each signal's position in the DBC through multiplexing and short
/// payloads. Signal names alone cannot identify a column in a wide export.
pub fn indexed_signals<'a>(
    msg: &'a Message,
    data: &'a [u8],
) -> impl Iterator<Item = (usize, SignalValue)> + 'a {
    let decoder = MessageDecoder::new(msg, data);
    msg.signals
        .iter()
        .enumerate()
        .filter_map(move |(index, sig)| decoder.decode(sig).ok().map(|value| (index, value)))
}

/// A reason why a declared signal has no value in a particular payload.
/// An active IEEE field with a non-finite value is still a decoded field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unavailable {
    NoSelector,
    MultipleSelectors,
    ShortSelector { needed: usize },
    Inactive { actual: u64, required: u32 },
    ShortPayload { needed: usize },
}

/// Resolve the multiplexor once for the frame. The browser can inspect
/// eligibility for every declaration without allocating off-page values.
pub struct MessageDecoder<'a> {
    data: &'a [u8],
    selector: Result<u64, Unavailable>,
}

impl<'a> MessageDecoder<'a> {
    pub fn new(msg: &Message, data: &'a [u8]) -> Self {
        let mut selectors = msg.signals.iter().filter(|s| s.mux == Mux::Selector);
        let selector = match selectors.next() {
            None => Err(Unavailable::NoSelector),
            Some(_) if selectors.next().is_some() => Err(Unavailable::MultipleSelectors),
            Some(sig) => {
                let needed = signal_required_bytes(sig);
                if needed > data.len() {
                    Err(Unavailable::ShortSelector { needed })
                } else {
                    Ok(extract_raw(data, sig))
                }
            }
        };
        Self { data, selector }
    }

    pub fn check(&self, sig: &Signal) -> Result<(), Unavailable> {
        if let Mux::Indexed(required) = sig.mux {
            let actual = self.selector?;
            if actual != u64::from(required) {
                return Err(Unavailable::Inactive { actual, required });
            }
        }
        let needed = signal_required_bytes(sig);
        if needed > self.data.len() {
            return Err(Unavailable::ShortPayload { needed });
        }
        Ok(())
    }

    /// Numeric analyses need neither copied labels nor an enum lookup per sample.
    pub fn reading(&self, sig: &Signal) -> Result<(i128, f64), Unavailable> {
        self.check(sig)?;
        let raw_u = extract_raw(self.data, sig);
        let raw = if sig.value_type == SignalType::Integer && sig.is_signed {
            i128::from(raw_to_signed(raw_u, sig.length))
        } else {
            i128::from(raw_u)
        };
        Ok((raw, to_physical(raw, sig)))
    }

    pub fn decode(&self, sig: &Signal) -> Result<SignalValue, Unavailable> {
        let (raw, physical) = self.reading(sig)?;
        let enum_text = if sig.value_table.is_empty() {
            None
        } else {
            let value = enum_key(raw, sig.value_type);
            sig.value_table
                .iter()
                .find(|(v, _)| Some(*v) == value)
                .map(|(_, t)| t.clone())
        };
        Ok(SignalValue {
            name: sig.name.clone(),
            value_type: sig.value_type,
            raw,
            physical,
            enum_missing: !sig.value_table.is_empty() && enum_text.is_none(),
            enum_text,
            unit: sig.unit.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dbc::parse_lenient;

    const SAMPLE: &str = include_str!("../tests/data/sample.dbc");

    fn message(name: &str) -> Message {
        parse_lenient(SAMPLE)
            .database
            .messages
            .into_iter()
            .find(|m| m.name == name)
            .expect("sample message")
    }

    #[test]
    fn classification_keeps_plain_fields_when_the_selector_is_missing_or_ambiguous() {
        let mut m = message("EngineData");
        let mut branch = m.signals[0].clone();
        branch.mux = Mux::Indexed(1);
        let data = [1; 8];
        let d = MessageDecoder::new(&m, &data);
        assert_eq!(d.check(&branch), Err(Unavailable::NoSelector));
        let mut first = m.signals[0].clone();
        first.mux = Mux::Selector;
        m.signals.extend([first.clone(), first]);
        let d = MessageDecoder::new(&m, &data);
        assert_eq!(d.check(&branch), Err(Unavailable::MultipleSelectors));
        assert!(d.decode(&m.signals[0]).is_ok());
        m.signals.push(branch);
        assert_eq!(indexed_signals(&m, &data).count(), m.signals.len() - 1);
    }

    #[test]
    fn dlc_zero_yields_no_signals() {
        let eng = message("EngineData");
        assert!(decode_signals(&eng, &[]).is_empty());
    }

    #[test]
    fn short_payload_keeps_only_signals_that_fit() {
        let eng = message("EngineData");
        // EngineSpeed needs bytes 0..1; CoolantTemp starts at byte 2.
        let sigs = decode_signals(&eng, &[0x01, 0x02]);
        let names: Vec<&str> = sigs.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["EngineSpeed"]);
        assert_eq!(sigs[0].raw, 0x0201);
    }

    #[test]
    fn full_payload_still_decodes_all_signals() {
        let eng = message("EngineData");
        let sigs = decode_signals(&eng, &[0xDE, 0xAD, 0xBE, 0xEF, 0, 0, 0, 0]);
        let names: Vec<&str> = sigs.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["EngineSpeed", "CoolantTemp"]);
        assert_eq!(sigs[0].raw, 0xADDE, "Intel @1 is little-endian: DE AD -> 0xADDE");
        assert_eq!(sigs[1].raw, -66, "0xBE sign-extends to -66");
    }

    #[test]
    fn motorola_short_payload_is_skipped() {
        let ext = message("ExtFrame");
        // SignalA is 7|16@0-, so it needs two bytes even though start_bit is 7.
        assert!(decode_signals(&ext, &[0x12]).is_empty());
        assert_eq!(decode_signals(&ext, &[0x12, 0x34]).len(), 1);
    }
}
