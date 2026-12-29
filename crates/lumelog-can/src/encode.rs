//! Encode a single declared field into an in-memory sample. Callers choose
//! the declaration and check its multiplexing state before applying a change.
use crate::dbc::{ByteOrder, Signal, SignalType};
use crate::decode::signal_required_bytes;

/// Bits are the unsigned representation for either kind of signal. The two
/// unscaled variants distinguish signed decimal input from IEEE values.
#[derive(Debug, Clone, Copy)]
pub enum Input {
    Integer(i128),
    Float(f64),
    Bits(u64),
    Physical(f64),
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum EncodeError {
    InvalidLayout,
    ShortPayload(usize),
    WrongType,
    OutOfRange,
    NonFinite,
    InvalidScale,
    Precision,
}

fn integer_bits(s: &Signal, raw: i128) -> Result<u64, EncodeError> {
    if s.value_type != SignalType::Integer {
        return Err(EncodeError::WrongType);
    }
    let end = 1_i128 << s.length;
    let range = if s.is_signed {
        -(end / 2)..end / 2
    } else {
        0..end
    };
    if !range.contains(&raw) {
        return Err(EncodeError::OutOfRange);
    }
    Ok((raw & (end - 1)) as u64)
}

fn float_bits(s: &Signal, raw: f64) -> Result<u64, EncodeError> {
    if !raw.is_finite() {
        return Err(EncodeError::NonFinite);
    }
    match s.value_type {
        SignalType::Float32 => {
            let n = raw as f32;
            if !n.is_finite() || (n == 0.0 && raw != 0.0) {
                return Err(EncodeError::OutOfRange);
            }
            Ok(u64::from(n.to_bits()))
        }
        SignalType::Float64 => Ok(raw.to_bits()),
        SignalType::Integer => Err(EncodeError::WrongType),
    }
}

fn bits(s: &Signal, input: Input) -> Result<u64, EncodeError> {
    match input {
        Input::Integer(raw) => integer_bits(s, raw),
        Input::Float(raw) => float_bits(s, raw),
        Input::Bits(n) if s.length == 64 || n < (1_u64 << s.length) => Ok(n),
        Input::Bits(_) => Err(EncodeError::OutOfRange),
        Input::Physical(value) => {
            if !value.is_finite() {
                return Err(EncodeError::NonFinite);
            }
            if s.factor == 0.0 || !s.factor.is_finite() || !s.offset.is_finite() {
                return Err(EncodeError::InvalidScale);
            }
            let raw = (value - s.offset) / s.factor;
            if !raw.is_finite() || (raw == 0.0 && value != s.offset) {
                return Err(EncodeError::OutOfRange);
            }
            if s.value_type == SignalType::Integer {
                // Use exact unscaled integers for counters outside the
                // consecutive integer range of a double. Never saturate.
                let rounded = raw.round();
                if rounded.abs() >= (1_u64 << 53) as f64 {
                    return Err(EncodeError::Precision);
                }
                integer_bits(s, rounded as i128)
            } else {
                float_bits(s, raw)
            }
        }
    }
}

/// Replace only the signal's bits. Reject invalid values or an incomplete
/// payload before writing anything. Integer physical values quantize to
/// the nearest code, with exact ties rounded away from zero.
pub fn encode_signal(data: &mut [u8], s: &Signal, input: Input) -> Result<(), EncodeError> {
    let valid = match s.value_type {
        SignalType::Integer => (1..=64).contains(&s.length),
        SignalType::Float32 => s.length == 32,
        SignalType::Float64 => s.length == 64,
    };
    let needed = signal_required_bytes(s);
    if !valid || needed > 64 || data.len() > 64 {
        return Err(EncodeError::InvalidLayout);
    }
    if needed > data.len() {
        return Err(EncodeError::ShortPayload(needed));
    }
    let raw = bits(s, input)?;
    let mut pos = s.start_bit as usize;
    for i in 0..s.length {
        let shift = match s.byte_order {
            ByteOrder::LittleEndian => i,
            ByteOrder::BigEndian => s.length - 1 - i,
        };
        let mask = 1_u8 << (pos % 8);
        let dest = &mut data[pos / 8];
        *dest = if raw & (1_u64 << shift) == 0 {
            *dest & !mask
        } else {
            *dest | mask
        };
        pos = match s.byte_order {
            ByteOrder::LittleEndian => pos + 1,
            ByteOrder::BigEndian if pos.is_multiple_of(8) => pos + 15,
            ByteOrder::BigEndian => pos - 1,
        };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dbc::parse;
    use crate::decode::{extract_raw, raw_to_signed};

    fn field() -> Signal {
        parse("BO_ 1 Lab: 64 Test\n SG_ S : 3|12@1- (0.5,-4) [-2|2] \"\" PC\n")
            .unwrap()
            .messages
            .remove(0)
            .signals
            .remove(0)
    }

    #[test]
    fn every_intel_and_motorola_layout_round_trips_and_leaves_other_bits_intact() {
        let mut s = field();
        let source = std::array::from_fn::<_, 64, _>(|i| (0xab ^ (i * 73)) as u8);
        for order in [ByteOrder::BigEndian, ByteOrder::LittleEndian] {
            s.byte_order = order;
            for pos in 0..512 {
                s.start_bit = pos;
                for width in 1..=64 {
                    s.length = width;
                    let mask = u64::MAX >> (64 - width);
                    let value = 0xf82d_36ab_d76c_4309 & mask;
                    let mut data = source;
                    if signal_required_bytes(&s) > 64 {
                        assert_eq!(
                            encode_signal(&mut data, &s, Input::Bits(value)),
                            Err(EncodeError::InvalidLayout)
                        );
                        assert_eq!(data, source);
                        continue;
                    }
                    let original = extract_raw(&source, &s);
                    encode_signal(&mut data, &s, Input::Bits(value)).unwrap();
                    assert_eq!(extract_raw(&data, &s), value);
                    assert_eq!(
                        data.iter()
                            .zip(source)
                            .map(|(a, b)| (a ^ b).count_ones())
                            .sum::<u32>(),
                        (original ^ value).count_ones()
                    );
                    encode_signal(
                        &mut data,
                        &s,
                        Input::Integer(i128::from(raw_to_signed(original, width))),
                    )
                    .unwrap();
                    assert_eq!(data, source);
                }
            }
        }
    }

    #[test]
    fn signed_unsigned_and_hex_limits_are_checked_before_writing() {
        let mut s = field();
        let mut data = [0xf5; 9];
        for width in [1, 7, 12, 31, 53, 63, 64] {
            s.length = width;
            for signed in [false, true] {
                s.is_signed = signed;
                let end = 1_i128 << (width - u32::from(signed));
                let low = if signed { -end } else { 0 };
                for raw in [low, end - 1] {
                    encode_signal(&mut data, &s, Input::Integer(raw)).unwrap();
                    let bits = extract_raw(&data, &s);
                    let value = if signed {
                        i128::from(raw_to_signed(bits, width))
                    } else {
                        i128::from(bits)
                    };
                    assert_eq!(value, raw);
                }
                for invalid in [low - 1, end, i128::MAX, i128::MIN] {
                    let before = data;
                    assert_eq!(
                        encode_signal(&mut data, &s, Input::Integer(invalid)),
                        Err(EncodeError::OutOfRange)
                    );
                    assert_eq!(data, before);
                }
                if width < 64 {
                    assert_eq!(
                        encode_signal(&mut data, &s, Input::Bits(1_u64 << width)),
                        Err(EncodeError::OutOfRange)
                    );
                }
            }
        }
        assert_eq!(
            encode_signal(&mut data, &s, Input::Physical(1e17)),
            Err(EncodeError::Precision)
        );
    }

    #[test]
    fn quantization_with_a_negative_scale_and_zero_scale_rejection() {
        let mut s = field();
        s.factor = -0.5;
        let mut data = [0xa5; 2];
        for (physical, raw) in [(-4.0, 0), (-4.24, 0), (-4.25, 1), (-3.75, -1), (-3.01, -2)] {
            encode_signal(&mut data, &s, Input::Physical(physical)).unwrap();
            assert_eq!(raw_to_signed(extract_raw(&data, &s), 12), raw);
        }
        s.factor = 0.0;
        assert_eq!(
            encode_signal(&mut data, &s, Input::Physical(-4.0)),
            Err(EncodeError::InvalidScale)
        );
        assert!(encode_signal(&mut data, &s, Input::Integer(100)).is_ok());
        assert_eq!(
            encode_signal(&mut data, &s, Input::Float(3.0)),
            Err(EncodeError::WrongType)
        );
    }

    #[test]
    fn float_payloads_and_signed_zero_keep_their_exact_bits() {
        let mut s = field();
        let mut data = [0; 9];
        s.byte_order = ByteOrder::BigEndian;
        for (kind, width, bits) in [
            (SignalType::Float32, 32, 0x7fc0_0012),
            (SignalType::Float64, 64, 0xfff8_0000_0000_0102),
        ] {
            s.value_type = kind;
            s.length = width;
            encode_signal(&mut data, &s, Input::Bits(bits)).unwrap();
            assert_eq!(extract_raw(&data, &s), bits);
            encode_signal(&mut data, &s, Input::Float(-0.0)).unwrap();
            assert_eq!(extract_raw(&data, &s), 1_u64 << (width - 1));
            encode_signal(&mut data, &s, Input::Physical(-10.25)).unwrap();
            let raw = if width == 32 {
                u64::from((-12.5_f32).to_bits())
            } else {
                (-12.5_f64).to_bits()
            };
            assert_eq!(extract_raw(&data, &s), raw);
            assert_eq!(
                encode_signal(&mut data, &s, Input::Float(f64::INFINITY)),
                Err(EncodeError::NonFinite)
            );
            assert_eq!(
                encode_signal(&mut data, &s, Input::Integer(2)),
                Err(EncodeError::WrongType)
            );
        }
        s.value_type = SignalType::Float32;
        s.length = 32;
        for v in [1e60, 1e-80] {
            assert_eq!(
                encode_signal(&mut data, &s, Input::Float(v)),
                Err(EncodeError::OutOfRange)
            );
        }
    }

    #[test]
    fn rejects_short_frames_and_invalid_signal_layouts_without_partial_writes() {
        let mut s = field();
        let mut data = [0xa5; 64];
        assert_eq!(
            encode_signal(&mut data[..1], &s, Input::Integer(0)),
            Err(EncodeError::ShortPayload(2))
        );
        for (width, pos) in [(0, 0), (65, 3), (64, 449), (1, u32::MAX)] {
            s.length = width;
            s.start_bit = pos;
            assert_eq!(
                encode_signal(&mut data, &s, Input::Integer(0)),
                Err(EncodeError::InvalidLayout)
            );
        }
        s.start_bit = 0;
        s.value_type = SignalType::Float32;
        assert_eq!(
            encode_signal(&mut data, &s, Input::Bits(0)),
            Err(EncodeError::InvalidLayout)
        );
        assert_eq!(data, [0xa5; 64]);
    }
}
