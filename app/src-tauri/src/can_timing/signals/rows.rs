use super::super::{rows::Key, Job, Page, Query};
use super::{failed, invalid, records::Filter, stale, IpcError, Report, Side, Time};
use lumelog_can::limits::report::{
    clock_name, direction_name, write_event_header, write_series_header, Writer,
};
use lumelog_can::limits::{Bounds, Event, Extreme, Series, SignalKey};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::io::Write;

#[derive(Debug, Default, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Sort {
    Key,
    #[default]
    Events,
    Frames,
    Missing,
    Readings,
    Excluded,
}

#[derive(Debug, Default, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Selection {
    #[default]
    All,
    Events,
    Below,
    Above,
    Missing,
    Empty,
    Excluded,
}

fn errors(s: &Series) -> u64 {
    s.short + s.bad_selector + s.non_finite
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub key: Key,
    pub message: String,
    pub message_index: usize,
    pub dbc_extended: bool,
    pub position: usize,
    pub signal: String,
    pub unit: String,
    pub declaration: usize,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    pub line: u64,
    pub value: f64,
    pub raw: String,
    pub us: Option<String>,
}

impl From<Extreme> for Point {
    fn from(p: Extreme) -> Self {
        Self {
            line: p.line,
            value: p.value,
            raw: p.raw.to_string(),
            us: p.us.map(|n| n.to_string()),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub group: usize,
    pub field: Definition,
    pub frames: u64,
    pub readings: u64,
    pub inactive: u64,
    pub short: u64,
    pub bad_selector: u64,
    pub non_finite: u64,
    pub minimum: Option<Point>,
    pub maximum: Option<Point>,
    pub below: u64,
    pub above: u64,
    pub events: u64,
    pub excluded: u64,
    pub excluded_frames: u64,
    pub splits: u64,
    pub unknown_span: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub field: Definition,
    pub direction: &'static str,
    pub first_line: u64,
    pub last_line: u64,
    pub peak: Point,
    pub excess: Option<f64>,
    pub frames: u64,
    pub start_us: Option<String>,
    pub end_us: Option<String>,
    pub span_us: Option<String>,
    pub clock: &'static str,
}

// A DBC may contain a very long unit repeated in every event. Bound the
// display copy only. The streaming CSV writer uses the full declaration.
fn label(value: &str) -> String {
    if value.len() <= 2048 {
        return value.to_owned();
    }
    let mut text: String = value.chars().take(512).collect();
    text.push('…');
    text
}

impl Report {
    fn field(&self, k: SignalKey, b: Bounds) -> Result<Definition, IpcError> {
        let m = self
            .catalog
            .database
            .messages
            .get(k.message)
            .ok_or_else(stale)?;
        let s = m.signals.get(k.position).ok_or_else(stale)?;
        let declaration = self
            .catalog
            .lines
            .get(k.message)
            .and_then(|l| l.signals.get(k.position))
            .ok_or_else(stale)?
            .line;
        Ok(Definition {
            key: k.series.into(),
            message: label(&m.name),
            message_index: k.message,
            dbc_extended: m.is_extended || m.id > 0x7ff,
            position: k.position + 1,
            signal: label(&s.name),
            unit: label(&s.unit),
            declaration,
            lower: b.lower,
            upper: b.upper,
        })
    }

    fn group(&self, group: usize) -> Result<Group, IpcError> {
        let s = &self.groups[group];
        Ok(Group {
            group,
            field: self.field(s.key, s.bounds)?,
            frames: s.frames(),
            readings: s.readings,
            inactive: s.inactive,
            short: s.short,
            bad_selector: s.bad_selector,
            non_finite: s.non_finite,
            minimum: s.minimum.map(Into::into),
            maximum: s.maximum.map(Into::into),
            below: s.below,
            above: s.above,
            events: s.events,
            excluded: s.excluded,
            excluded_frames: s.excluded_frames,
            splits: s.splits,
            unknown_span: s.unknown_span,
        })
    }

    fn detail(&self, e: Event) -> Result<Detail, IpcError> {
        Ok(Detail {
            field: self.field(e.key, e.bounds)?,
            direction: direction_name(e.direction),
            first_line: e.first_line,
            last_line: e.last_line,
            peak: e.peak.into(),
            frames: e.frames,
            excess: e.excess(),
            start_us: e.start_us.map(|n| n.to_string()),
            end_us: e.end_us.map(|n| n.to_string()),
            span_us: e.span_us().map(|n| n.to_string()),
            clock: clock_name(e.clock),
        })
    }

    fn filter(
        &self,
        group: Option<usize>,
        direction: Option<Side>,
        clock: Option<Time>,
    ) -> Result<Filter, IpcError> {
        let key = group
            .map(|n| {
                self.groups
                    .get(n)
                    .map(|s| s.key)
                    .ok_or_else(|| invalid("信号组不存在"))
            })
            .transpose()?;
        Ok(Filter {
            key,
            direction,
            clock,
        })
    }

    fn order(
        &self,
        sort: Sort,
        filter: Selection,
        search: &str,
        job: &mut Job<'_>,
    ) -> Result<Vec<usize>, IpcError> {
        if search.chars().count() > 256 {
            return Err(invalid("筛选文本最多 256 个字符"));
        }
        let words = search.to_lowercase();
        let words = words.split_whitespace().collect::<Vec<_>>();
        let mut order = Vec::new();
        for (i, s) in self.groups.iter().enumerate() {
            if i.is_multiple_of(512) {
                job.check()?;
            }
            let matches = match filter {
                Selection::All => true,
                Selection::Events => s.events != 0,
                Selection::Below => s.below != 0,
                Selection::Above => s.above != 0,
                Selection::Missing => errors(s) != 0,
                Selection::Empty => s.readings == 0,
                Selection::Excluded => s.excluded != 0,
            };
            if !matches {
                continue;
            }
            if !words.is_empty() {
                let k = s.key;
                let m = &self.catalog.database.messages[k.message];
                let field = &m.signals[k.position];
                let text = format!(
                    "can{} 0x{:x} {} #{} {} {}",
                    k.series.channel,
                    k.series.id,
                    m.name,
                    k.position + 1,
                    field.name,
                    field.unit
                )
                .to_lowercase();
                if !words.iter().all(|word| text.contains(word)) {
                    continue;
                }
            }
            order.push(i);
        }
        if !matches!(sort, Sort::Key) {
            order.sort_by_key(|&i| {
                let s = &self.groups[i];
                Reverse(match sort {
                    Sort::Events => s.events,
                    Sort::Frames => s.above + s.below,
                    Sort::Missing => errors(s),
                    Sort::Readings => s.readings,
                    Sort::Excluded => s.excluded,
                    Sort::Key => 0,
                })
            });
        }
        job.check()?;
        Ok(order)
    }

    pub fn page(
        &self,
        query: Query,
        offset: u64,
        limit: usize,
        job: &mut Job<'_>,
    ) -> Result<Page, IpcError> {
        match query {
            Query::Signals {
                sort,
                filter,
                search,
            } => {
                let order = self.order(sort, filter, &search, job)?;
                let total = order.len() as u64;
                if offset > total {
                    return Err(invalid("页码超出范围"));
                }
                let rows = order
                    .into_iter()
                    .skip(offset as usize)
                    .take(limit)
                    .map(|i| self.group(i))
                    .collect::<Result<_, _>>()?;
                Ok(Page::Signals { total, rows })
            }
            Query::Runs {
                group,
                direction,
                clock,
            } => {
                let filter = self.filter(group, direction, clock)?;
                let (total, entries) = self
                    .events
                    .lock()
                    .map_err(|_| stale())?
                    .page(filter, offset, limit, job)?;
                let rows = entries
                    .into_iter()
                    .map(|e| self.detail(e))
                    .collect::<Result<_, _>>()?;
                Ok(Page::Runs { total, rows })
            }
            _ => Err(stale()),
        }
    }

    pub fn write(
        &self,
        query: Query,
        out: &mut impl Write,
        job: &mut Job<'_>,
    ) -> Result<u64, IpcError> {
        let writer = Writer {
            db: &self.catalog.database,
            options: &self.options,
            csv: true,
        };
        match query {
            Query::Signals {
                sort,
                filter,
                search,
            } => {
                let order = self.order(sort, filter, &search, job)?;
                let total = order.len() as u64;
                write_series_header(out).map_err(failed)?;
                for (n, i) in order.into_iter().enumerate() {
                    if n.is_multiple_of(512) {
                        job.update(n as u64, n as u64, total)?;
                    }
                    writer.series(out, &self.groups[i]).map_err(failed)?;
                }
                Ok(total)
            }
            Query::Runs {
                group,
                direction,
                clock,
            } => {
                let filter = self.filter(group, direction, clock)?;
                write_event_header(out).map_err(failed)?;
                self.events
                    .lock()
                    .map_err(|_| stale())?
                    .visit(filter, job, |e| writer.event(out, &e).map_err(failed))
            }
            _ => Err(stale()),
        }
    }
}
