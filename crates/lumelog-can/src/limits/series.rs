use super::{Bounds, Options};
use crate::decode::Unavailable;
use crate::timing::SeriesKey;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SignalKey {
    pub series: SeriesKey,
    /// Zero-based DBC message and signal indices, independent of names.
    pub message: usize,
    pub position: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Below,
    Above,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Clock {
    Valid,
    Missing,
    Reversed,
}

#[derive(Debug, Clone, Copy)]
pub struct Extreme {
    pub line: u64,
    pub value: f64,
    pub raw: i128,
    pub us: Option<i64>,
}

#[derive(Debug, Clone, Copy)]
pub struct Event {
    pub key: SignalKey,
    pub bounds: Bounds,
    pub direction: Direction,
    pub frames: u64,
    pub first_line: u64,
    pub last_line: u64,
    pub start_us: Option<i64>,
    pub end_us: Option<i64>,
    pub clock: Clock,
    pub peak: Extreme,
}

impl Event {
    pub fn span_us(&self) -> Option<u64> {
        if self.clock == Clock::Valid {
            Some(self.end_us?.abs_diff(self.start_us?))
        } else {
            None
        }
    }

    pub fn excess(&self) -> Option<f64> {
        let amount = match self.direction {
            Direction::Below => self.bounds.lower? - self.peak.value,
            Direction::Above => self.peak.value - self.bounds.upper?,
        };
        amount.is_finite().then_some(amount)
    }

    fn extend(&mut self, point: Extreme) {
        if point.us.is_none() {
            self.clock = Clock::Missing;
        } else if self.clock == Clock::Valid && point.us < self.end_us {
            self.clock = Clock::Reversed;
        }
        self.last_line = point.line;
        self.end_us = point.us;
        self.frames += 1;
        // Strict comparison keeps the first extreme when multiple frames tie.
        if match self.direction {
            Direction::Below => point.value < self.peak.value,
            Direction::Above => point.value > self.peak.value,
        } {
            self.peak = point;
        }
    }
}

#[derive(Debug)]
pub struct Series {
    pub key: SignalKey,
    pub bounds: Bounds,
    pub readings: u64,
    pub inactive: u64,
    pub short: u64,
    pub bad_selector: u64,
    pub non_finite: u64,
    pub minimum: Option<Extreme>,
    pub maximum: Option<Extreme>,
    /// Number of frames in retained runs, after duration/count criteria.
    pub below: u64,
    pub above: u64,
    pub events: u64,
    pub excluded: u64,
    pub excluded_frames: u64,
    pub splits: u64,
    pub unknown_span: u64,
    active: Option<Event>,
}

impl Series {
    pub(super) fn new(key: SignalKey, bounds: Bounds) -> Self {
        Self {
            key,
            bounds,
            readings: 0,
            inactive: 0,
            short: 0,
            bad_selector: 0,
            non_finite: 0,
            minimum: None,
            maximum: None,
            below: 0,
            above: 0,
            events: 0,
            excluded: 0,
            excluded_frames: 0,
            splits: 0,
            unknown_span: 0,
            active: None,
        }
    }

    pub fn frames(&self) -> u64 {
        self.readings + self.inactive + self.short + self.bad_selector + self.non_finite
    }

    pub(super) fn close(&mut self, o: &Options) -> Option<Event> {
        let event = self.active.take()?;
        let span = event.span_us();
        if event.frames < o.min_frames.unwrap_or(1)
            || o.min_span_us
                .is_some_and(|min| span.is_none_or(|us| us < min))
        {
            self.excluded += 1;
            self.excluded_frames += event.frames;
            return None;
        }
        self.events += 1;
        self.unknown_span += u64::from(span.is_none());
        match event.direction {
            Direction::Below => self.below += event.frames,
            Direction::Above => self.above += event.frames,
        }
        Some(event)
    }

    pub(super) fn push(
        &mut self,
        line: u64,
        us: Option<i64>,
        reading: Result<(i128, f64), Unavailable>,
        o: &Options,
    ) -> Option<Event> {
        let point = match reading {
            Ok((raw, value)) if value.is_finite() => Extreme {
                line,
                value,
                raw,
                us,
            },
            missing => {
                match missing {
                    Ok(_) => self.non_finite += 1,
                    Err(Unavailable::Inactive { .. }) => self.inactive += 1,
                    Err(Unavailable::ShortPayload { .. } | Unavailable::ShortSelector { .. }) => {
                        self.short += 1
                    }
                    Err(Unavailable::NoSelector | Unavailable::MultipleSelectors) => {
                        self.bad_selector += 1
                    }
                }
                return self.close(o);
            }
        };
        self.readings += 1;
        if self.minimum.is_none_or(|p| point.value < p.value) {
            self.minimum = Some(point);
        }
        if self.maximum.is_none_or(|p| point.value > p.value) {
            self.maximum = Some(point);
        }
        let direction = if self.bounds.lower.is_some_and(|n| point.value < n) {
            Direction::Below
        } else if self.bounds.upper.is_some_and(|n| point.value > n) {
            Direction::Above
        } else {
            return self.close(o);
        };
        if let Some(run) = self.active.as_mut().filter(|e| e.direction == direction) {
            let split = o.max_gap_us.is_some_and(|max| {
                run.end_us
                    .zip(us)
                    .is_none_or(|(a, b)| b < a || b.abs_diff(a) > max)
            });
            if !split {
                run.extend(point);
                return None;
            }
            self.splits += 1;
        }
        let previous = self.close(o);
        self.active = Some(Event {
            key: self.key,
            bounds: self.bounds,
            direction,
            frames: 1,
            first_line: line,
            last_line: line,
            start_us: us,
            end_us: us,
            peak: point,
            clock: if us.is_some() {
                Clock::Valid
            } else {
                Clock::Missing
            },
        });
        previous
    }
}
