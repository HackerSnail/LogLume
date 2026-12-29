//! Streaming CAN period analysis. Keep one record per channel, identifier,
//! frame format and kind, independent of the number of input frames.
pub mod report;
use crate::frame::Frame;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum FrameKind {
    Classic,
    Fd,
    Remote,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SeriesKey {
    pub channel: u8,
    pub id: u32,
    pub extended: bool,
    pub kind: FrameKind,
}

impl From<&Frame> for SeriesKey {
    fn from(frame: &Frame) -> Self {
        let flags = frame.flags;
        Self {
            channel: frame.channel,
            id: frame.can_id,
            extended: flags.is_extended,
            kind: if flags.is_error_frame {
                FrameKind::Error
            } else if flags.is_remote {
                FrameKind::Remote
            } else if flags.is_fd {
                FrameKind::Fd
            } else {
                FrameKind::Classic
            },
        }
    }
}

/// Only select whole series. Dropping individual payloads can manufacture
/// artificial gaps between frames that were never neighbours.
#[derive(Debug, Default, Clone, Copy)]
pub struct SeriesFilter {
    pub id_from: Option<u32>,
    pub id_to: Option<u32>,
    pub channel: Option<u8>,
    pub extended: Option<bool>,
    pub kind: Option<FrameKind>,
}

impl SeriesFilter {
    pub fn matches(&self, frame: &Frame) -> bool {
        self.id_from.is_none_or(|n| frame.can_id >= n)
            && self.id_to.is_none_or(|n| frame.can_id <= n)
            && self.channel.is_none_or(|n| n == frame.channel)
            && self.extended.is_none_or(|v| v == frame.flags.is_extended)
            && self.kind.is_none_or(|v| v == SeriesKey::from(frame).kind)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Limits {
    /// Inclusive lower and upper bounds in microseconds.
    pub min_us: Option<u64>,
    pub max_us: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Issue {
    NoTimestamp,
    Reversal,
    TooShort,
    TooLong,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Event {
    pub key: SeriesKey,
    pub line: u64,
    pub previous_line: Option<u64>,
    pub delta_us: Option<i128>,
    pub issue: Issue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Interval {
    pub previous_line: u64,
    pub line: u64,
    pub us: u64,
}

#[derive(Debug, Clone, Default)]
pub struct Series {
    pub frames: u64,
    pub missing: u64,
    pub reversals: u64,
    pub zeros: u64,
    pub too_short: u64,
    pub too_long: u64,
    pub intervals: u64,
    pub shortest: Option<Interval>,
    pub longest: Option<Interval>,
    pub dlc_changes: u64,
    total_us: u128,
    last_us: Option<i64>,
    last_line: Option<u64>,
    last_dlc: Option<u8>,
}

impl Series {
    pub fn issues(&self) -> u64 {
        self.missing + self.reversals + self.too_short + self.too_long
    }

    pub fn mean_us(&self) -> Option<f64> {
        (self.intervals > 0).then(|| self.total_us as f64 / self.intervals as f64)
    }

    fn push(&mut self, frame: &Frame, limits: Limits, key: SeriesKey) -> Option<Event> {
        self.frames += 1;
        if self
            .last_dlc
            .replace(frame.dlc)
            .is_some_and(|dlc| dlc != frame.dlc)
        {
            self.dlc_changes += 1;
        }
        let previous_line = self.last_line.replace(frame.line_number);
        let previous_us = self.last_us;
        self.last_us = frame.timestamp.and_then(to_micros);
        let event = |issue, delta_us| Event {
            key,
            line: frame.line_number,
            previous_line,
            delta_us,
            issue,
        };
        let Some(now) = self.last_us else {
            self.missing += 1;
            return Some(event(Issue::NoTimestamp, None));
        };
        // A missing timestamp breaks the chain. A clock reset starts a new
        // chain immediately, so the very next frame can be compared.
        let before = previous_us?;
        if now < before {
            self.reversals += 1;
            return Some(event(
                Issue::Reversal,
                Some(i128::from(now) - i128::from(before)),
            ));
        }
        let us = now.abs_diff(before);
        let pair = Interval {
            previous_line: previous_line?,
            line: frame.line_number,
            us,
        };
        if self.shortest.is_none_or(|min| us < min.us) {
            self.shortest = Some(pair);
        }
        if self.longest.is_none_or(|max| us > max.us) {
            self.longest = Some(pair);
        }
        self.intervals += 1;
        self.total_us += u128::from(us);
        self.zeros += u64::from(us == 0);
        if limits.min_us.is_some_and(|min| us < min) {
            self.too_short += 1;
            Some(event(Issue::TooShort, Some(i128::from(us))))
        } else if limits.max_us.is_some_and(|max| us > max) {
            self.too_long += 1;
            Some(event(Issue::TooLong, Some(i128::from(us))))
        } else {
            None
        }
    }
}

/// Quantize each absolute time once. Subtracting rounded timestamps avoids
/// false out-of-bounds intervals like 10000.0000001 us on epoch logs.
pub(crate) fn to_micros(seconds: f64) -> Option<i64> {
    let rounded = (seconds * 1e6).round();
    ((i64::MIN as f64..-(i64::MIN as f64)).contains(&rounded)).then_some(rounded as i64)
}

#[derive(Debug, Default)]
pub struct Timing {
    limits: Limits,
    groups: BTreeMap<SeriesKey, Series>,
    frames: u64,
    issues: u64,
}

impl Timing {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            ..Self::default()
        }
    }

    pub fn push(&mut self, frame: &Frame) -> Option<Event> {
        let key = SeriesKey::from(frame);
        let event = self
            .groups
            .entry(key)
            .or_default()
            .push(frame, self.limits, key);
        self.frames += 1;
        self.issues += u64::from(event.is_some());
        event
    }

    pub fn groups(&self) -> &BTreeMap<SeriesKey, Series> {
        &self.groups
    }

    pub fn into_groups(self) -> BTreeMap<SeriesKey, Series> {
        self.groups
    }

    pub fn frames(&self) -> u64 {
        self.frames
    }

    pub fn issues(&self) -> u64 {
        self.issues
    }
}
