use super::events::Collector;
use super::{failed, invalid, signals, stale, Data, IpcError, Job, Periods, Session};
use crate::commands::build_frame_source;
use crate::input::{DocLines, LineInput, SourceCheck};
use crate::state::AppDocs;
use lumelog_can::frame::{Frame, SourceStats};
use lumelog_can::source::FrameSource;
use lumelog_can::timing::{FrameKind, Limits, SeriesFilter, Timing};
use lumelog_can::BlfSource;
use lumelog_core::doc::{DocFile, ReadSnapshot};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

const MAX_GROUPS: usize = 100_000;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Source {
    Document {
        doc_id: u64,
        input: LineInput,
        source_kind: String,
        regex: Option<String>,
    },
    Blf {
        path: PathBuf,
    },
}

pub(super) enum Guard {
    Document(u64, SourceCheck),
    Blf(ReadSnapshot),
}

impl Guard {
    pub fn check(&mut self, docs: &AppDocs) -> Result<(), IpcError> {
        match self {
            Self::Document(id, check) => {
                docs.get(*id).ok_or_else(stale)?;
                check.verify().map_err(|_| stale())
            }
            Self::Blf(snapshot) => snapshot.verify().map_err(|_| stale()),
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Scope {
    id_from: Option<u32>,
    id_to: Option<u32>,
    channel: Option<u8>,
    extended: Option<bool>,
    frame_kind: Option<String>,
    first: Option<u64>,
    last: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    source: Source,
    scope: Scope,
    min_us: Option<String>,
    max_us: Option<String>,
    limits: Option<signals::Settings>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub session_id: u64,
    pub decoded: u64,
    pub skipped: u64,
    pub selected: u64,
    pub groups: usize,
    pub intervals: u64,
    pub issues: u64,
    pub missing: u64,
    pub reversals: u64,
    pub too_short: u64,
    pub too_long: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limits: Option<signals::Stats>,
}

pub(super) struct Selection {
    pub first: u64,
    pub last: u64,
    pub filter: SeriesFilter,
}

impl Scope {
    fn selection(self) -> Result<Selection, IpcError> {
        let scope = self;
        let first = scope.first.unwrap_or(1);
        let last = scope.last.unwrap_or(u64::MAX);
        if first == 0 || first > last {
            return Err(invalid("起止行或帧序号无效"));
        }
        if scope.id_from.unwrap_or(0) > scope.id_to.unwrap_or(0x1fff_ffff)
            || scope.id_to.is_some_and(|n| n > 0x1fff_ffff)
        {
            return Err(invalid("CAN ID 范围无效"));
        }
        let kind = match scope.frame_kind.as_deref() {
            None => None,
            Some("classic") => Some(FrameKind::Classic),
            Some("fd") => Some(FrameKind::Fd),
            Some("remote") => Some(FrameKind::Remote),
            Some("error") => Some(FrameKind::Error),
            _ => return Err(invalid("帧类型无效")),
        };
        let filter = SeriesFilter {
            id_from: scope.id_from,
            id_to: scope.id_to,
            channel: scope.channel,
            extended: scope.extended,
            kind,
        };
        Ok(Selection {
            first,
            last,
            filter,
        })
    }
}

struct Captured {
    guard: Guard,
    path: PathBuf,
    stats: SourceStats,
}

impl Source {
    fn capture(
        self,
        docs: &AppDocs,
        job: &mut Job<'_>,
        mut push: impl FnMut(&Frame) -> Result<u64, IpcError>,
    ) -> Result<Captured, IpcError> {
        job.check()?;
        let mut read =
            |src: &mut dyn FrameSource, job: &mut Job<'_>| -> Result<SourceStats, IpcError> {
                while let Some(frame) = src.next_frame() {
                    let selected = push(&frame)?;
                    let decoded = src.stats().decoded;
                    if decoded.is_multiple_of(1024) {
                        job.update(decoded, selected, 0)?;
                    }
                }
                job.check()?;
                Ok(src.stats())
            };
        let (guard, path, stats) = match self {
            Source::Document {
                doc_id,
                input,
                source_kind,
                regex,
            } => {
                let doc = docs.get(doc_id).ok_or_else(stale)?;
                let mut lines = DocLines::capture(doc, Some(input), Some(job.cancel.clone()))?;
                let path = lines.path().to_owned();
                let mut src = build_frame_source(&source_kind, &regex, &mut lines)?;
                let stats = read(&mut *src, job)?;
                drop(src);
                (Guard::Document(doc_id, lines.into_check()?), path, stats)
            }
            Source::Blf { path } => {
                let snapshot = DocFile::open_deferred(&path, u64::MAX)
                    .and_then(|d| d.read_snapshot())
                    .map_err(IpcError::from_core)?;
                let mut src =
                    BlfSource::from_file(snapshot.copy_reader().map_err(IpcError::from_core)?)
                        .map_err(IpcError::from_can)?;
                src.set_cancel(job.cancel.clone());
                let stats = read(&mut src, job)?;
                if let Some(e) = src.take_error() {
                    return Err(IpcError::from_can(e));
                }
                (Guard::Blf(snapshot), path, stats)
            }
        };
        Ok(Captured { guard, path, stats })
    }
}

impl Request {
    pub(super) fn doc_id(&self) -> Option<u64> {
        match self.source {
            Source::Document { doc_id, .. } => Some(doc_id),
            Source::Blf { .. } => None,
        }
    }

    pub(super) fn build(self, docs: &AppDocs, job: &mut Job<'_>) -> Result<Session, IpcError> {
        let selection = self.scope.selection()?;
        let (captured, data, mut summary) = if let Some(settings) = self.limits {
            if self.min_us.is_some() || self.max_us.is_some() {
                return Err(invalid("信号检查不能同时指定周期限值"));
            }
            let catalog = docs.get_dbc(settings.dbc_id).ok_or_else(stale)?;
            let mut check = settings.prepare(&catalog.database, selection)?;
            let captured = self.source.capture(docs, job, |frame| check.push(frame))?;
            let (report, summary) = check.finish(catalog.clone())?;
            (captured, Data::Signals(Box::new(report)), summary)
        } else {
            let mut timing = Timing::new(periods(self.min_us, self.max_us)?);
            let mut events = Collector::new();
            let captured = self.source.capture(docs, job, |frame| {
                if (selection.first..=selection.last).contains(&frame.line_number)
                    && selection.filter.matches(frame)
                {
                    if let Some(event) = timing.push(frame) {
                        events.push(event).map_err(failed)?;
                    }
                    if timing.groups().len() > MAX_GROUPS {
                        return Err(invalid("超过 10 万个报文组，请缩小 ID、通道或行号范围"));
                    }
                }
                Ok(timing.frames())
            })?;
            let mut summary = Summary {
                selected: timing.frames(),
                groups: timing.groups().len(),
                issues: timing.issues(),
                ..Summary::default()
            };
            let groups: Vec<_> = timing.into_groups().into_iter().collect();
            for (_, s) in &groups {
                summary.intervals += s.intervals;
                summary.missing += s.missing;
                summary.reversals += s.reversals;
                summary.too_short += s.too_short;
                summary.too_long += s.too_long;
            }
            let events = Mutex::new(events.finish(summary.issues)?);
            (captured, Data::Periods(Periods { groups, events }), summary)
        };
        summary.session_id = job.id;
        summary.decoded = captured.stats.decoded;
        summary.skipped = captured.stats.skipped;
        let session = Session {
            data,
            summary,
            path: captured.path,
            source: Mutex::new(captured.guard),
            pending: Default::default(),
            closed: job.cancel.clone(),
        };
        session.check(docs, job)?;
        Ok(session)
    }
}

fn periods(min: Option<String>, max: Option<String>) -> Result<Limits, IpcError> {
    let parse = |v: Option<String>| {
        v.as_deref()
            .map(str::parse::<u64>)
            .transpose()
            .map_err(|_| invalid("周期限值应为非负整数微秒"))
    };
    let min_us = parse(min)?;
    let max_us = parse(max)?;
    if min_us.zip(max_us).is_some_and(|(a, b)| a > b) {
        return Err(invalid("周期下限不能超过上限"));
    }
    Ok(Limits { min_us, max_us })
}
