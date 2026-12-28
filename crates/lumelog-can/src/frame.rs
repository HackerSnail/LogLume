//! Frame and decode-result data types (spec §7.3 / §7.4). Pure data holders;
//! line parsing lives in `source`, bit extraction in `decode` (Plan 2 Tasks 3+).

/// Per-frame flag bits carried through decode and on to the CanPanel (Plan 3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FrameFlags {
    pub is_extended: bool,
    pub is_fd: bool,
    pub brs: bool,
    pub esi: bool,
    pub is_remote: bool,
    pub is_error_frame: bool,
}

/// One decoded CAN/CAN-FD frame, tagged with the source line it came from so the
/// CanPanel can jump back into the editor (spec §7.3 / §7.4). `data` is
/// zero-padded past `dlc`.
#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub line_number: u64,
    /// Seconds; `None` when the source line carries no timestamp.
    pub timestamp: Option<f64>,
    pub channel: u8,
    pub can_id: u32,
    pub dlc: u8,
    pub data: [u8; 64],
    pub flags: FrameFlags,
}

impl Frame {
    /// Compact upper-case payload, with a single allocation for all bytes.
    pub fn data_hex(&self) -> String {
        const HEX: &[u8; 16] = b"0123456789ABCDEF";
        let bytes = self.payload();
        let mut s = String::with_capacity(bytes.len() * 2);
        for &b in bytes {
            s.push(HEX[usize::from(b >> 4)] as char);
            s.push(HEX[usize::from(b & 15)] as char);
        }
        s
    }

    /// RTR frames advertise a requested DLC, but contain no data bytes.
    /// Neither they nor error frames can be decoded as signal measurements.
    pub fn payload(&self) -> &[u8] {
        if self.flags.is_remote || self.flags.is_error_frame {
            &[]
        } else {
            &self.data[..usize::from(self.dlc).min(self.data.len())]
        }
    }
}

/// A single signal's decoded value within a frame.
#[derive(Debug, Clone, PartialEq)]
pub struct SignalValue {
    pub name: String,
    pub value_type: crate::dbc::SignalType,
    /// Signed/unsigned integer or the exact unsigned bits of an IEEE float.
    pub raw: i128,
    /// Unscaled numeric value times factor plus offset.
    pub physical: f64,
    /// Enum text when the raw value hits a `VAL_` table entry.
    pub enum_text: Option<String>,
    /// This decoded signal has a nonempty VAL_ table, but the value is absent.
    pub enum_missing: bool,
    pub unit: String,
}

impl SignalValue {
    /// Lossless text for the original IEEE value, including signed zero and
    /// non-finite values that JSON numbers cannot represent. The raw field
    /// remains the exact bit pattern, including NaN payloads.
    pub fn float_info(&self) -> Option<(&'static str, String)> {
        use crate::dbc::SignalType;
        match self.value_type {
            SignalType::Integer => None,
            SignalType::Float32 => Some(("f32", format!("{:?}", f32::from_bits(self.raw as u32)))),
            SignalType::Float64 => Some(("f64", format!("{:?}", f64::from_bits(self.raw as u64)))),
        }
    }

    /// JSON numbers preserve all integer digits on disk, but a JavaScript
    /// client rounds integers outside this range when parsing them.
    pub fn raw_exact(&self) -> Option<String> {
        const SAFE: i128 = (1_i128 << 53) - 1;
        (!(-SAFE..=SAFE).contains(&self.raw)).then(|| self.raw.to_string())
    }
}

/// A frame plus its (optional) DBC-driven signal decoding.
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedFrame {
    pub frame: Frame,
    pub message_name: Option<String>,
    pub signals: Vec<SignalValue>,
}

/// Running tallies for a `FrameSource`: frames emitted vs. lines skipped.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SourceStats {
    pub decoded: u64,
    pub skipped: u64,
}
