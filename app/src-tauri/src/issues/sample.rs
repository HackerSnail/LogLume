//! Bounded local sample for a user-initiated error summary. No AI settings
//! or network calls are involved in reading and classifying the document.
use super::{analyze, reporter, stale, worker_error};
use crate::dto::{ExportProgress, IpcError};
use crate::input::{DocLines, LineInput};
use crate::state::AppDocs;
use lumelog_core::issues::{excerpt, Analyzer, Counts, Grouping, Level};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{ipc::Channel, AppHandle, Manager};

const LIMIT: usize = 200;

#[derive(Debug, Serialize)]
struct Line {
    line: u64,
    text: String,
    clipped: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    lines: Vec<Line>,
    scanned: u64,
    hit_count: u64,
    invalid_lines: u64,
    truncated: bool,
    cancelled: bool,
}

fn read(
    docs: &AppDocs,
    id: u64,
    input: LineInput,
    cancel: Arc<AtomicBool>,
    progress: impl FnMut(u64, u64, Counts),
) -> Result<Sample, IpcError> {
    let doc = docs.get(id).ok_or_else(stale)?;
    let mut src = DocLines::capture(doc, Some(input), Some(cancel.clone()))?;
    let mut analyzer = Analyzer::new(Level::Warn, Grouping::Message, true);
    let mut lines = Vec::new();
    let counts = analyze(
        &mut src,
        &mut analyzer,
        None,
        u64::MAX,
        progress,
        |line, body, hit| {
            if lines.len() == LIMIT {
                return false;
            }
            let (text, clipped) = excerpt(body, hit.start);
            lines.push(Line {
                line,
                text,
                clipped,
            });
            true
        },
    )?;
    src.finish()?;
    if docs.get(id).is_none() {
        return Err(stale());
    }
    let cancelled = cancel.load(Ordering::Relaxed);
    if cancelled {
        lines.clear();
    }
    Ok(Sample {
        lines,
        scanned: counts.scanned,
        hit_count: counts.matched(),
        invalid_lines: counts.invalid_lines,
        truncated: counts.matched() > LIMIT as u64,
        cancelled,
    })
}

#[tauri::command]
pub async fn issue_sample(
    app: AppHandle,
    doc_id: u64,
    input: LineInput,
    on_progress: Channel<ExportProgress>,
) -> Result<Sample, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        read(
            &handle.state::<AppDocs>(),
            doc_id,
            input,
            cancel.clone(),
            reporter(id, on_progress, &cancel),
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[cfg(test)]
mod tests;
