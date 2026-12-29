//! Fixed-width records preserve all raw bits, signed timestamps and absent
//! values. Message and signal positions identify the original declarations.
use super::super::{failed, spool, IpcError};
use lumelog_can::limits::{Bounds, Clock, Direction, Event, Extreme, SignalKey};
use lumelog_can::timing::{FrameKind, SeriesKey};
use serde::Deserialize;

const ROW: usize = 112;
pub(super) type Collector = spool::Collector<Event, ROW>;
pub(super) type Runs = spool::Events<Event, ROW>;

#[derive(Debug, Deserialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Below,
    Above,
}

#[derive(Debug, Deserialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Time {
    Valid,
    Missing,
    Reversed,
    Unknown,
}

#[derive(Debug, Copy, Clone, Default, PartialEq, Eq)]
pub(crate) struct Filter {
    pub key: Option<SignalKey>,
    pub direction: Option<Side>,
    pub clock: Option<Time>,
}

impl spool::Record<ROW> for Event {
    type Filter = Filter;

    fn matches(self, filter: Filter) -> bool {
        filter.key.is_none_or(|k| k == self.key)
            && filter.direction.is_none_or(|d| {
                matches!(
                    (d, self.direction),
                    (Side::Below, Direction::Below) | (Side::Above, Direction::Above)
                )
            })
            && filter.clock.is_none_or(|c| match c {
                Time::Valid => self.clock == Clock::Valid,
                Time::Missing => self.clock == Clock::Missing,
                Time::Reversed => self.clock == Clock::Reversed,
                Time::Unknown => self.clock != Clock::Valid,
            })
    }

    fn encode(self) -> [u8; ROW] {
        let mut row = [0; ROW];
        let k = self.key.series;
        row[0] = k.channel;
        row[1] = u8::from(k.extended)
            | (u8::from(k.kind == FrameKind::Fd) << 1)
            | (u8::from(self.direction == Direction::Below) << 2);
        row[2] = match self.clock {
            Clock::Valid => 0,
            Clock::Missing => 1,
            Clock::Reversed => 2,
        };
        row[3] = u8::from(self.start_us.is_some())
            | (u8::from(self.peak.us.is_some()) << 1)
            | (u8::from(self.end_us.is_some()) << 2)
            | (u8::from(self.bounds.lower.is_some()) << 3)
            | (u8::from(self.bounds.upper.is_some()) << 4);
        row[4..8].copy_from_slice(&k.id.to_le_bytes());
        row[8..12].copy_from_slice(&(self.key.message as u32).to_le_bytes());
        row[12..16].copy_from_slice(&(self.key.position as u32).to_le_bytes());
        row[16..24].copy_from_slice(&self.first_line.to_le_bytes());
        row[24..32].copy_from_slice(&self.peak.line.to_le_bytes());
        row[32..40].copy_from_slice(&self.last_line.to_le_bytes());
        row[40..48].copy_from_slice(&self.frames.to_le_bytes());
        row[48..56].copy_from_slice(&self.start_us.unwrap_or_default().to_le_bytes());
        row[56..64].copy_from_slice(&self.peak.us.unwrap_or_default().to_le_bytes());
        row[64..72].copy_from_slice(&self.end_us.unwrap_or_default().to_le_bytes());
        row[72..80].copy_from_slice(&self.peak.value.to_le_bytes());
        row[80..96].copy_from_slice(&self.peak.raw.to_le_bytes());
        row[96..104].copy_from_slice(&self.bounds.lower.unwrap_or_default().to_le_bytes());
        row[104..112].copy_from_slice(&self.bounds.upper.unwrap_or_default().to_le_bytes());
        row
    }

    fn decode(row: &[u8; ROW]) -> Result<Self, IpcError> {
        let clock = match row[2] {
            0 => Clock::Valid,
            1 => Clock::Missing,
            2 => Clock::Reversed,
            _ => return Err(failed("临时越界段记录损坏")),
        };
        let key = SignalKey {
            series: SeriesKey {
                channel: row[0],
                id: u32::from_le_bytes(row[4..8].try_into().unwrap()),
                extended: row[1] & 1 != 0,
                kind: if row[1] & 2 == 0 {
                    FrameKind::Classic
                } else {
                    FrameKind::Fd
                },
            },
            message: u32::from_le_bytes(row[8..12].try_into().unwrap()) as usize,
            position: u32::from_le_bytes(row[12..16].try_into().unwrap()) as usize,
        };
        let bytes = |i: usize| row[i..i + 8].try_into().unwrap();
        let ts = |mask: u8, offset| (row[3] & mask != 0).then(|| i64::from_le_bytes(bytes(offset)));
        Ok(Event {
            key,
            bounds: Bounds {
                lower: (row[3] & 8 != 0).then(|| f64::from_le_bytes(bytes(96))),
                upper: (row[3] & 16 != 0).then(|| f64::from_le_bytes(bytes(104))),
            },
            direction: if row[1] & 4 == 0 {
                Direction::Above
            } else {
                Direction::Below
            },
            first_line: u64::from_le_bytes(bytes(16)),
            last_line: u64::from_le_bytes(bytes(32)),
            frames: u64::from_le_bytes(bytes(40)),
            start_us: ts(1, 48),
            end_us: ts(4, 64),
            clock,
            peak: Extreme {
                line: u64::from_le_bytes(bytes(24)),
                value: f64::from_le_bytes(bytes(72)),
                raw: i128::from_le_bytes(row[80..96].try_into().unwrap()),
                us: ts(2, 56),
            },
        })
    }
}
