//! Stream DBC physical limit checks without retaining a frame list. One
//! active run per observed series/definition suffices even for interleaved
//! channels. The callback sees completed runs, including tails at EOF.
pub mod report;
mod series;
pub use series::{Clock, Direction, Event, Extreme, Series, SignalKey};

use crate::dbc::{Database, MessageIndex};
use crate::decode::MessageDecoder;
use crate::frame::Frame;
use crate::timing::{to_micros, FrameKind, SeriesFilter, SeriesKey};
use std::collections::BTreeMap;
use std::io;

const MAX_SERIES: usize = 100_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub lower: Option<f64>,
    pub upper: Option<f64>,
}

#[derive(Debug, Clone, Default)]
pub struct Options {
    pub filter: SeriesFilter,
    /// Inclusive original line or BLF frame numbers, starting at 1.
    pub first: Option<u64>,
    pub last: Option<u64>,
    pub signal: Option<String>,
    /// One-based declaration position within the selected message.
    pub position: Option<usize>,
    /// Explicit bounds replace both DBC bounds, even for a one-sided test.
    pub bounds: Option<Bounds>,
    pub min_frames: Option<u64>,
    pub min_span_us: Option<u64>,
    pub max_gap_us: Option<u64>,
}

impl Options {
    fn validate(&self) -> Result<(), &'static str> {
        let first = self.first.unwrap_or(1);
        if first == 0 || self.last.is_some_and(|n| n < first) {
            return Err("起止行或帧序号无效");
        }
        let f = self.filter;
        if f.id_from.unwrap_or(0) > f.id_to.unwrap_or(0x1fff_ffff)
            || f.id_to.is_some_and(|n| n > 0x1fff_ffff)
        {
            return Err("CAN ID 范围无效");
        }
        if matches!(f.kind, Some(FrameKind::Remote | FrameKind::Error)) {
            return Err("请选择普通 CAN 或 CAN FD 数据帧");
        }
        if self.min_frames == Some(0) {
            return Err("连续帧数须为正整数");
        }
        if self.position == Some(0) || self.signal.as_ref().is_some_and(|s| s.trim().is_empty()) {
            return Err("请填写有效的信号名或从 1 开始的定义序号");
        }
        if (self.position.is_some() || self.bounds.is_some())
            && (f.id_from.is_none() || f.id_from != f.id_to)
        {
            return Err("按序号或自定义限值检查时，请选择一个 CAN ID");
        }
        if let Some(Bounds { lower, upper }) = self.bounds {
            if self.position.is_none() && self.signal.is_none() {
                return Err("自定义限值需要信号名或定义序号");
            }
            if (lower.is_none() && upper.is_none())
                || [lower, upper].into_iter().flatten().any(|v| !v.is_finite())
                || lower.zip(upper).is_some_and(|(a, b)| a > b)
            {
                return Err("请填写有效的有限数值，下限不能大于上限");
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Totals {
    pub selected: u64,
    pub unmatched: u64,
    pub no_bounds: u64,
    pub definitions: usize,
    pub ignored_bounds: usize,
    pub readings: u64,
    pub inactive: u64,
    pub short: u64,
    pub bad_selector: u64,
    pub non_finite: u64,
    pub below: u64,
    pub above: u64,
    pub events: u64,
    pub excluded: u64,
    pub excluded_frames: u64,
    pub splits: u64,
    pub unknown_span: u64,
}

impl Totals {
    pub fn fails_check(&self) -> bool {
        self.readings == 0
            || self.events != 0
            || self.non_finite != 0
            || self.bad_selector != 0
            || self.short != 0
    }

    fn add(&mut self, s: &Series) {
        self.readings += s.readings;
        self.inactive += s.inactive;
        self.short += s.short;
        self.bad_selector += s.bad_selector;
        self.non_finite += s.non_finite;
        self.below += s.below;
        self.above += s.above;
        self.events += s.events;
        self.excluded += s.excluded;
        self.excluded_frames += s.excluded_frames;
        self.splits += s.splits;
        self.unknown_span += s.unknown_span;
    }
}

pub struct Report {
    pub totals: Totals,
    pub series: Vec<Series>,
}

pub struct Scan<'a> {
    index: MessageIndex<'a>,
    options: Options,
    /// Only eligible definitions, in DBC order. No allocation per sample.
    fields: Vec<Vec<(usize, Bounds)>>,
    groups: BTreeMap<SeriesKey, Vec<Series>>,
    count: usize,
    totals: Totals,
}

impl<'a> Scan<'a> {
    pub fn new(db: &'a Database, options: Options) -> Result<Self, &'static str> {
        options.validate()?;
        let index = db.message_index();
        let f = options.filter;
        let mut fields = vec![Vec::new(); db.messages.len()];
        let mut totals = Totals::default();
        for (mi, message) in db.messages.iter().enumerate() {
            let id = message.id;
            // Use exactly the decoder's first-match and low-ID fallback rules.
            if f.id_from.is_some_and(|n| id < n)
                || f.id_to.is_some_and(|n| id > n)
                || ![false, true].into_iter().any(|extended| {
                    (extended || id <= 0x7ff)
                        && f.extended.is_none_or(|v| v == extended)
                        && index.lookup_id(id, extended).is_some_and(|(i, _)| i == mi)
                })
            {
                continue;
            }
            for (pos, sig) in message.signals.iter().enumerate() {
                if options.signal.as_ref().is_some_and(|n| &sig.name != n)
                    || options.position.is_some_and(|n| n != pos + 1)
                {
                    continue;
                }
                let bounds = if let Some(bounds) = options.bounds {
                    bounds
                } else if sig.minimum.is_finite()
                    && sig.maximum.is_finite()
                    && sig.minimum < sig.maximum
                {
                    Bounds {
                        lower: Some(sig.minimum),
                        upper: Some(sig.maximum),
                    }
                } else {
                    totals.ignored_bounds += 1;
                    continue;
                };
                totals.definitions += 1;
                fields[mi].push((pos, bounds));
            }
        }
        if totals.definitions == 0 {
            return Err(if totals.ignored_bounds > 0 {
                "所选信号没有有效的 DBC 范围，请选择一个信号并自定义限值"
            } else {
                "没有匹配的 DBC 信号，请核对报文 ID、格式、信号名及定义序号"
            });
        }
        if options.bounds.is_some() && totals.definitions != 1 {
            return Err("匹配多个信号，请指定 ID 格式与定义序号后再设置限值");
        }
        Ok(Self {
            index,
            options,
            fields,
            groups: BTreeMap::new(),
            count: 0,
            totals,
        })
    }

    pub fn selected(&self) -> u64 {
        self.totals.selected
    }

    pub fn push(
        &mut self,
        frame: &Frame,
        emit: &mut impl FnMut(Event) -> io::Result<()>,
    ) -> io::Result<()> {
        let o = &self.options;
        if frame.flags.is_remote
            || frame.flags.is_error_frame
            || o.first.is_some_and(|n| frame.line_number < n)
            || o.last.is_some_and(|n| frame.line_number > n)
            || !o.filter.matches(frame)
        {
            return Ok(());
        }
        let Some((mi, msg)) = self.index.lookup(frame) else {
            self.totals.unmatched += 1;
            return Ok(());
        };
        let fields = &self.fields[mi];
        if fields.is_empty() {
            self.totals.no_bounds += 1;
            return Ok(());
        }
        let series = SeriesKey::from(frame);
        let group = match self.groups.entry(series) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => {
                if fields.len() > MAX_SERIES - self.count {
                    return Err(io::Error::other(
                        "报文与信号组合超过 10 万组，请缩小 ID、通道或信号范围",
                    ));
                }
                self.count += fields.len();
                e.insert(
                    fields
                        .iter()
                        .map(|&(position, bounds)| {
                            Series::new(
                                SignalKey {
                                    series,
                                    message: mi,
                                    position,
                                },
                                bounds,
                            )
                        })
                        .collect(),
                )
            }
        };
        self.totals.selected += 1;
        let decoder = MessageDecoder::new(msg, frame.payload());
        let us = frame.timestamp.and_then(to_micros);
        for s in group {
            let value = decoder.reading(&msg.signals[s.key.position]);
            if let Some(event) = s.push(frame.line_number, us, value, o) {
                emit(event)?;
            }
        }
        Ok(())
    }

    /// Called only after the input has been consumed successfully.
    pub fn finish(mut self, emit: &mut impl FnMut(Event) -> io::Result<()>) -> io::Result<Report> {
        let mut series = Vec::with_capacity(self.count);
        for mut s in self.groups.into_values().flatten() {
            if let Some(event) = s.close(&self.options) {
                emit(event)?;
            }
            self.totals.add(&s);
            series.push(s);
        }
        Ok(Report {
            totals: self.totals,
            series,
        })
    }
}
