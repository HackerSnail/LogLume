use super::events::Filter;
use super::{failed, invalid, signals, stale, Data, IpcError, Job, Periods, Session};
use crate::export_file::{reject_open_target, same_path, ExportFile};
use crate::state::AppDocs;
use lumelog_can::timing::report::{
    issue_name, kind_name, write_event, write_event_header, write_series, write_series_header,
};
use lumelog_can::timing::{Event, Interval, Issue, Series, SeriesKey};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::path::{Path, PathBuf};

pub(super) struct Pending {
    output: ExportFile,
    path: PathBuf,
}

#[derive(Debug, Serialize)]
pub struct Prepared {
    pub id: u64,
    pub written: u64,
}

#[derive(Debug, Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Sort {
    #[default]
    Key,
    Issues,
    Frames,
    Longest,
    Shortest,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "view", rename_all = "camelCase", deny_unknown_fields)]
pub enum Query {
    Series {
        #[serde(default)]
        sort: Sort,
    },
    Events {
        group: Option<usize>,
        issue: Option<String>,
    },
    Signals {
        #[serde(default)]
        sort: signals::Sort,
        #[serde(default)]
        filter: signals::Selection,
        #[serde(default)]
        search: String,
    },
    Runs {
        group: Option<usize>,
        direction: Option<signals::Side>,
        clock: Option<signals::Time>,
    },
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Key {
    pub channel: u8,
    pub id: u32,
    pub extended: bool,
    pub kind: &'static str,
}

impl From<SeriesKey> for Key {
    fn from(k: SeriesKey) -> Self {
        Self {
            channel: k.channel,
            id: k.id,
            extended: k.extended,
            kind: kind_name(k.kind),
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Pair {
    pub previous_line: u64,
    pub line: u64,
    pub us: String,
}

impl From<Interval> for Pair {
    fn from(p: Interval) -> Self {
        Self {
            previous_line: p.previous_line,
            line: p.line,
            us: p.us.to_string(),
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub group: usize,
    pub key: Key,
    pub frames: u64,
    pub intervals: u64,
    pub mean_us: Option<String>,
    pub shortest: Option<Pair>,
    pub longest: Option<Pair>,
    pub issues: u64,
    pub missing: u64,
    pub reversals: u64,
    pub zeros: u64,
    pub too_short: u64,
    pub too_long: u64,
    pub dlc_changes: u64,
}

impl Group {
    fn new(group: usize, (key, s): &(SeriesKey, Series)) -> Self {
        Self {
            group,
            key: (*key).into(),
            frames: s.frames,
            intervals: s.intervals,
            mean_us: s.mean_us().map(|n| format!("{n:.3}")),
            shortest: s.shortest.map(Into::into),
            longest: s.longest.map(Into::into),
            issues: s.issues(),
            missing: s.missing,
            reversals: s.reversals,
            zeros: s.zeros,
            too_short: s.too_short,
            too_long: s.too_long,
            dlc_changes: s.dlc_changes,
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub key: Key,
    pub line: u64,
    pub previous_line: Option<u64>,
    pub delta_us: Option<String>,
    pub issue: &'static str,
}

impl From<Event> for Detail {
    fn from(event: Event) -> Self {
        Self {
            key: event.key.into(),
            line: event.line,
            previous_line: event.previous_line,
            delta_us: event.delta_us.map(|us| us.to_string()),
            issue: issue_name(event.issue),
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(tag = "view", rename_all = "camelCase")]
pub enum Page {
    Series {
        total: u64,
        rows: Vec<Group>,
    },
    Events {
        total: u64,
        rows: Vec<Detail>,
    },
    Signals {
        total: u64,
        rows: Vec<signals::Group>,
    },
    Runs {
        total: u64,
        rows: Vec<signals::Detail>,
    },
}

impl Periods {
    fn filter(&self, group: Option<usize>, issue: Option<&str>) -> Result<Filter, IpcError> {
        let key = group
            .map(|index| {
                self.groups
                    .get(index)
                    .map(|pair| pair.0)
                    .ok_or_else(|| invalid("报文组不存在"))
            })
            .transpose()?;
        let issue = issue
            .map(|name| {
                [
                    Issue::NoTimestamp,
                    Issue::Reversal,
                    Issue::TooShort,
                    Issue::TooLong,
                ]
                .into_iter()
                .find(|&v| issue_name(v) == name)
                .ok_or_else(|| invalid("异常类型无效"))
            })
            .transpose()?;
        Ok(Filter { key, issue })
    }

    // Stable ties retain channel/ID/format/kind order. Group identifiers always
    // refer to that canonical order, regardless of the current view sort.
    fn order(&self, sort: Sort) -> Vec<usize> {
        let mut indices = (0..self.groups.len()).collect::<Vec<_>>();
        let at = |i: &usize| &self.groups[*i].1;
        match sort {
            Sort::Key => {}
            Sort::Issues => indices.sort_by_key(|i| Reverse(at(i).issues())),
            Sort::Frames => indices.sort_by_key(|i| Reverse(at(i).frames)),
            Sort::Longest => indices.sort_by_key(|i| Reverse(at(i).longest.map(|p| p.us))),
            Sort::Shortest => {
                indices.sort_by_key(|i| at(i).shortest.map_or((true, 0), |p| (false, p.us)))
            }
        }
        indices
    }

    fn page(
        &self,
        query: Query,
        offset: u64,
        limit: usize,
        job: &mut Job<'_>,
    ) -> Result<Page, IpcError> {
        match query {
            Query::Series { sort } => {
                let total = self.groups.len() as u64;
                if offset > total {
                    return Err(invalid("页码超出范围"));
                }
                let rows = self
                    .order(sort)
                    .into_iter()
                    .skip(offset as usize)
                    .take(limit)
                    .map(|i| Group::new(i, &self.groups[i]))
                    .collect();
                Ok(Page::Series { total, rows })
            }
            Query::Events { group, issue } => {
                let filter = self.filter(group, issue.as_deref())?;
                let (total, rows) = self
                    .events
                    .lock()
                    .map_err(|_| stale())?
                    .page(filter, offset, limit, job)?;
                Ok(Page::Events {
                    total,
                    rows: rows.into_iter().map(Into::into).collect(),
                })
            }
            _ => Err(stale()),
        }
    }

    fn write(
        &self,
        query: Query,
        out: &mut impl std::io::Write,
        job: &mut Job<'_>,
    ) -> Result<u64, IpcError> {
        Ok(match query {
            Query::Series { sort } => {
                write_series_header(out).map_err(failed)?;
                let count = self.groups.len() as u64;
                for (n, i) in self.order(sort).into_iter().enumerate() {
                    if n % 512 == 0 {
                        job.update(n as u64, n as u64, count)?;
                    }
                    let (key, s) = &self.groups[i];
                    write_series(out, *key, s, true).map_err(failed)?;
                }
                count
            }
            Query::Events { group, issue } => {
                let filter = self.filter(group, issue.as_deref())?;
                write_event_header(out).map_err(failed)?;
                self.events
                    .lock()
                    .map_err(|_| stale())?
                    .visit(filter, job, |e| write_event(out, &e, true).map_err(failed))?
            }
            _ => return Err(stale()),
        })
    }
}

impl Session {
    pub(super) fn page(
        &self,
        query: Query,
        offset: u64,
        limit: usize,
        job: &mut Job<'_>,
    ) -> Result<Page, IpcError> {
        if !(1..=200).contains(&limit) {
            return Err(invalid("每页可读取 1 至 200 项"));
        }
        match &self.data {
            Data::Periods(report) => report.page(query, offset, limit, job),
            Data::Signals(report) => report.page(query, offset, limit, job),
        }
    }

    fn target(&self, docs: &AppDocs, config: &Path, path: &Path) -> Result<(), IpcError> {
        self.verify(docs)?;
        if (!self.path.as_os_str().is_empty() && same_path(&self.path, path))
            || same_path(config, path)
        {
            return Err(invalid("请勿覆盖源文件或应用配置"));
        }
        if let Data::Signals(report) = &self.data {
            report.reject_catalog_target(path)?;
        }
        reject_open_target(docs, u64::MAX, path)
    }

    pub(super) fn finish(
        &self,
        docs: &AppDocs,
        config: &Path,
        id: u64,
        publish: bool,
    ) -> Result<(), IpcError> {
        let pending = self.pending.take(id)?;
        if publish {
            self.target(docs, config, &pending.path)?;
            pending.output.finish(false)?;
        }
        Ok(())
    }

    pub(super) fn export(
        &self,
        docs: &AppDocs,
        config: &Path,
        path: &Path,
        query: Query,
        job: &mut Job<'_>,
    ) -> Result<Prepared, IpcError> {
        self.pending.start(job.id, job.cancel.clone())?;
        self.target(docs, config, path)?;
        job.check()?;
        let mut output = ExportFile::create(config, path)?;
        let out = &mut output.writer;
        let written = match &self.data {
            Data::Periods(report) => report.write(query, out, job)?,
            Data::Signals(report) => report.write(query, out, job)?,
        };
        self.check(docs, job)?;
        self.pending.stage(
            job.id,
            Pending {
                output,
                path: path.to_owned(),
            },
        )?;
        Ok(Prepared {
            id: job.id,
            written,
        })
    }
}
