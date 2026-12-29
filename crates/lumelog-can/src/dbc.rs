//! DBC data model (spec §7.1). The subset parser lives in `dbc::parse` (Task 2);
//! this module holds only the shared types for the rest of the crate and, later,
//! the IPC layer.

pub mod check;
pub mod parse;
pub use parse::{parse, parse_lenient, parse_lenient_with_lines, MessageLines, ParseOutcome, SignalSource};

/// Signal bit order, from the DBC `@` field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteOrder {
    /// Intel / little-endian (`@1`): `start_bit` is the LSB.
    LittleEndian,
    /// Motorola / big-endian (`@0`): `start_bit` is the MSB in DBC sawtooth
    /// numbering. Algorithm pinned against cantools in Task 3.
    BigEndian,
}

/// Multiplexing role of a signal within its message (spec §7.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mux {
    /// Plain signal, always present.
    NonMuxed,
    /// `M` — carries the multiplexor selector value.
    Selector,
    /// `m<n>` — present only when the selector equals `n`.
    Indexed(u32),
}

/// Encoding of a DBC signal before applying its scale and offset.
/// Float types reinterpret all extracted bits, regardless of the SG_ sign.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SignalType {
    #[default]
    Integer,
    Float32,
    Float64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Signal {
    pub name: String,
    pub start_bit: u32,
    pub length: u32,
    pub byte_order: ByteOrder,
    pub is_signed: bool,
    pub value_type: SignalType,
    pub factor: f64,
    pub offset: f64,
    pub minimum: f64,
    pub maximum: f64,
    pub unit: String,
    pub receivers: Vec<String>,
    /// `VAL_` enum entries `(raw, text)`; empty when the signal has none.
    pub value_table: Vec<(i128, String)>,
    pub mux: Mux,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub id: u32,
    pub name: String,
    pub dlc: u8,
    pub transmitter: String,
    /// Set when the raw DBC id had bit31 raised; `id` is the masked 29-bit value.
    pub is_extended: bool,
    pub signals: Vec<Signal>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Database {
    pub version: String,
    pub nodes: Vec<String>,
    pub messages: Vec<Message>,
}

impl Message {
    /// DBC stores the extended-frame bit separately from the bus identifier.
    pub fn dbc_id(&self) -> u32 {
        self.id | if self.is_extended { 0x8000_0000 } else { 0 }
    }
}

impl Database {
    /// Prefer the frame format when the same low ID exists twice. Text logs
    /// sometimes omit the extended marker, so keep the historical fallback
    /// for an unmarked ID when the database only has an extended definition.
    pub fn message_for(&self, frame: &crate::frame::Frame) -> Option<&Message> {
        if frame.flags.is_error_frame {
            return None;
        }
        let mut fallback = None;
        for m in self.messages.iter().filter(|m| m.id == frame.can_id) {
            if (m.is_extended || m.id > 0x7ff) == (frame.flags.is_extended || frame.can_id > 0x7ff)
            {
                return Some(m);
            }
            if !frame.flags.is_extended && fallback.is_none() {
                fallback = Some(m);
            }
        }
        fallback
    }
}

/// Reusable lookup for a stream. Each key stores the original position in
/// the DBC, including the first definition when the input repeats an ID.
#[derive(Debug)]
pub struct MessageIndex<'a> {
    db: &'a Database,
    keys: std::collections::HashMap<(u32, bool), usize>,
}

impl Database {
    pub fn message_index(&self) -> MessageIndex<'_> {
        let mut keys = std::collections::HashMap::with_capacity(self.messages.len());
        for (i, msg) in self.messages.iter().enumerate() {
            keys.entry((msg.id, msg.is_extended || msg.id > 0x7ff))
                .or_insert(i);
        }
        MessageIndex { db: self, keys }
    }
}

impl<'a> MessageIndex<'a> {
    /// Same ID and low-ID extended fallback as Database::message_for.
    pub fn lookup(&self, frame: &crate::frame::Frame) -> Option<(usize, &'a Message)> {
        if frame.flags.is_error_frame {
            return None;
        }
        self.lookup_id(frame.can_id, frame.flags.is_extended)
    }

    pub(crate) fn lookup_id(&self, id: u32, extended: bool) -> Option<(usize, &'a Message)> {
        let extended = extended || id > 0x7ff;
        let &i = self.keys.get(&(id, extended)).or_else(|| {
            if extended {
                None
            } else {
                self.keys.get(&(id, true))
            }
        })?;
        Some((i, &self.db.messages[i]))
    }
}

#[cfg(test)]
mod lookup_tests {
    use super::*;
    use crate::frame::{Frame, FrameFlags};

    #[test]
    fn lookup_agrees_with_first_matching_definition_and_extended_fallback() {
        let mut db = parse("BO_ 2147483939 Ext: 8 ECU\nBO_ 291 Std: 8 ECU\nBO_ 291 Other: 8 ECU\nBO_ 2147483940 Fallback: 8 ECU\nBO_ 293 OnlyStd: 8 ECU\n").unwrap();
        db.messages.push(Message {
            id: 0x1000,
            ..db.messages[1].clone()
        });
        let index = db.message_index();
        let mut count = 0;
        for id in [0, 291, 292, 293, 0x1000, 0x1fff_ffff] {
            for flags in 0..8 {
                let frame = Frame {
                    line_number: 1,
                    timestamp: None,
                    channel: 0,
                    can_id: id,
                    dlc: 0,
                    data: [0; 64],
                    flags: FrameFlags {
                        is_extended: flags & 1 != 0,
                        is_remote: flags & 2 != 0,
                        is_error_frame: flags & 4 != 0,
                        ..Default::default()
                    },
                };
                let expected = db.message_for(&frame);
                let found = index.lookup(&frame);
                assert_eq!(found.map(|(_, msg)| msg), expected);
                if let Some((i, msg)) = found {
                    assert!(std::ptr::eq(msg, &db.messages[i]));
                    assert!(std::ptr::eq(msg, expected.unwrap()));
                    count += 1;
                }
            }
        }
        assert_eq!(count, 14);
    }
}
