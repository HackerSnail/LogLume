//! Offline issue reports. The WebView owns the bounded group list after a
//! successful scan. Export that snapshot in the user's current filter order.
pub mod sample;

use crate::dto::{ExportProgress, IpcError};
use crate::export_file::{reject_open_target, ExportFile};
use crate::input::DocLines;
use crate::query::Request;
use crate::state::AppDocs;
use lumelog_core::filter::LineFilter;
use lumelog_core::issues::{
    Analyzer, Candidate, Counts, Group, Grouping, Level, Report, MAX_GROUPS,
};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

const BATCH: usize = 256;

fn stale() -> IpcError {
    IpcError::new("io", "文档已变化，请重新汇总")
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("错误汇总失败：{e}"))
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Level", rename_all = "lowercase")]
enum LevelDef {
    Warn,
    Error,
    Fatal,
}

#[derive(Serialize, Deserialize)]
#[serde(remote = "Group", rename_all = "camelCase")]
struct GroupDef {
    #[serde(with = "LevelDef")]
    level: Level,
    count: u64,
    first: u64,
    last: u64,
    first_time: String,
    last_time: String,
    examples: Vec<u64>,
    sample: String,
    clipped: bool,
    column: u64,
    length: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Row(#[serde(with = "GroupDef")] Group);

#[derive(Debug, Serialize)]
pub struct Batch {
    sequence: usize,
    groups: Vec<Row>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    batches: usize,
    groups: usize,
    cancelled: bool,
    scanned: u64,
    considered: u64,
    warnings: u64,
    errors: u64,
    fatal: u64,
    invalid_lines: u64,
    ungrouped: u64,
    first_ungrouped: Option<u64>,
}

/// Both full reports and bounded samples scan the same decoded records.
/// A sample can stop on the first extra candidate without reading the suffix.
fn analyze(
    lines: &mut DocLines,
    analyzer: &mut Analyzer,
    filter: Option<&LineFilter>,
    end: u64,
    mut progress: impl FnMut(u64, u64, Counts),
    mut keep_going: impl FnMut(u64, &str, Candidate) -> bool,
) -> Result<Counts, IpcError> {
    let total = lines.bytes();
    let mut last = Instant::now();
    let mut next = 256 * 1024;
    let mut bytes = 0;
    progress(0, total, analyzer.counts());
    while let Some(line) = lines.next_record()? {
        let candidate = analyzer.observe(line.number, line.body(), line.invalid, filter);
        bytes = line.end;
        if bytes >= next {
            next = bytes.saturating_add(256 * 1024);
            if last.elapsed() >= Duration::from_millis(40) {
                progress(bytes, total, analyzer.counts());
                last = Instant::now();
            }
        }
        if candidate.is_some_and(|hit| !keep_going(line.number, line.body(), hit))
            || line.number >= end
        {
            break;
        }
    }
    let c = analyzer.counts();
    progress(bytes, total, c);
    Ok(c)
}

fn reporter(
    id: u64,
    on_progress: Channel<ExportProgress>,
    cancel: &AtomicBool,
) -> impl FnMut(u64, u64, Counts) + '_ {
    move |bytes, total, c: Counts| {
        if on_progress
            .send(ExportProgress {
                request_id: id,
                bytes,
                total,
                scanned: c.scanned,
                written: c.matched(),
            })
            .is_err()
        {
            cancel.store(true, Ordering::Relaxed);
        }
    }
}

fn scan(
    docs: &AppDocs,
    mut query: Request,
    grouping: &str,
    cancel: Arc<AtomicBool>,
    progress: impl FnMut(u64, u64, Counts),
    mut send: impl FnMut(Batch) -> Result<(), IpcError>,
) -> Result<Summary, IpcError> {
    let grouping = match grouping {
        "exact" => Grouping::Exact,
        "message" => Grouping::Message,
        "fold" => Grouping::Fold,
        _ => return Err(IpcError::new("invalid_argument", "请选择有效的分组方式")),
    };
    let matcher = query.matcher(true)?;
    let filter = matcher.has_conditions().then_some(&matcher);
    let end = query.line_to.unwrap_or(u64::MAX);
    let doc = docs.get(query.doc_id).ok_or_else(stale)?;
    let mut lines = DocLines::capture(doc, Some(query.take_input()), Some(cancel.clone()))?;
    let mut analyzer = Analyzer::new(Level::Warn, grouping, false);
    let c = analyze(
        &mut lines,
        &mut analyzer,
        filter,
        end,
        progress,
        |_, _, _| true,
    )?;
    let stopped = || cancel.load(Ordering::Relaxed);
    let mut batches = 0;
    let mut groups = 0;
    if !stopped() {
        let report = analyzer.finish(MAX_GROUPS);
        groups = report.groups.len();
        let mut rows = report.groups.into_iter().map(Row);
        while !stopped() && rows.len() > 0 {
            send(Batch {
                sequence: batches,
                groups: rows.by_ref().take(BATCH).collect(),
            })?;
            batches += 1;
        }
    }
    lines.finish()?;
    if docs.get(query.doc_id).is_none() {
        return Err(stale());
    }
    Ok(Summary {
        batches,
        groups,
        cancelled: stopped(),
        scanned: c.scanned,
        considered: c.considered,
        warnings: c.warnings,
        errors: c.errors,
        fatal: c.fatal,
        invalid_lines: c.invalid_lines,
        ungrouped: c.ungrouped,
        first_ungrouped: c.first_ungrouped,
    })
}

#[tauri::command]
pub async fn issue_run(
    app: AppHandle,
    query: Request,
    grouping: String,
    on_progress: Channel<ExportProgress>,
    on_batch: Channel<Batch>,
) -> Result<Summary, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        scan(
            &handle.state::<AppDocs>(),
            query,
            &grouping,
            cancel.clone(),
            reporter(id, on_progress, &cancel),
            |batch| on_batch.send(batch).map_err(worker_error),
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

fn export(
    docs: &AppDocs,
    doc_id: u64,
    revision: u64,
    groups: Vec<Row>,
    target: &Path,
) -> Result<(), IpcError> {
    if groups.is_empty()
        || groups.len() > MAX_GROUPS
        || groups.iter().any(|Row(g)| {
            g.sample.len() > 1024
                || g.examples.len() > 8
                || g.first == 0
                || g.last < g.first
                || g.count == 0
                || [&g.first_time, &g.last_time].into_iter().any(|t| {
                    t.len() > 256
                        || t.trim_start().starts_with(['=', '+', '-', '@'])
                        || t.contains(['\t', '\r', '\n'])
                })
        })
    {
        return Err(IpcError::new(
            "invalid_argument",
            "汇总内容无效，请重新汇总",
        ));
    }
    let source = || {
        let doc = docs.get(doc_id).ok_or_else(stale)?;
        let d = doc.lock().map_err(|_| stale())?;
        if d.revision() != revision {
            return Err(stale());
        }
        Ok(d.path().to_path_buf())
    };
    reject_open_target(docs, doc_id, target)?;
    let path = source()?;
    let mut output = ExportFile::create(&path, target)?;
    Report {
        counts: Counts::default(),
        tracked: groups.len(),
        groups: groups.into_iter().map(|Row(g)| g).collect(),
    }
    .write_csv(&mut output.writer)
    .map_err(worker_error)?;
    if path != source()? {
        return Err(stale());
    }
    reject_open_target(docs, doc_id, target)?;
    output.finish(false)?;
    Ok(())
}

#[tauri::command]
pub async fn issue_export(
    app: AppHandle,
    doc_id: u64,
    revision: u64,
    groups: Vec<Row>,
    target_path: String,
) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        export(
            &app.state::<AppDocs>(),
            doc_id,
            revision,
            groups,
            Path::new(&target_path),
        )
    })
    .await
    .map_err(worker_error)?
}

#[cfg(test)]
mod tests;
