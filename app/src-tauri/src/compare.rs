//! One modal comparison at a time. Only visible rows and explicitly requested
//! copies cross IPC. A superseded scan cannot replace a newer comparison.
mod blocks;
mod rows;
#[cfg(test)]
mod tests;

use crate::dto::IpcError;
use crate::export_file::{reject_open_target, Clipboard, ExportFile};
use crate::input::{DocLines, LineInput};
use crate::state::AppDocs;
use lumelog_core::compare::{Comparison, Lines, Options, Span, MAX_BYTES};
use lumelog_core::error::CoreError;
use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Channel, AppHandle, Manager};

fn invalid(msg: impl Into<String>) -> IpcError {
    IpcError::new("invalid_argument", msg)
}
fn stale() -> IpcError {
    invalid("文档或对比结果已变化，请重新对比")
}
fn stopped() -> IpcError {
    IpcError::new("io", "已停止文件对比")
}
fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("文件对比失败：{e}"))
}
fn error(e: CoreError) -> IpcError {
    match e {
        CoreError::Encoding(msg) => invalid(msg),
        CoreError::Io(e) if e.kind() == io::ErrorKind::FileTooLarge => {
            invalid("复制限 16 MiB，可导出完整差异文件")
        }
        CoreError::Io(e) if e.kind() == io::ErrorKind::Interrupted => stopped(),
        CoreError::Io(e) => worker_error(e),
        _ => IpcError::from_core(e),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Side {
    doc_id: u64,
    input: LineInput,
    name: String,
    first: u64,
    last: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    left: Side,
    right: Side,
    ignore_case: bool,
    ignore_space: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    stage: &'static str,
    lines: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    session_id: u64,
    left_lines: usize,
    right_lines: usize,
    blocks: usize,
    rows: usize,
    changed_rows: usize,
    inserted: usize,
    deleted: usize,
    modified: usize,
    unchanged: usize,
    ignored: usize,
    coarse: bool,
}

struct Source {
    id: u64,
    revision: u64,
    encoding: String,
    path: PathBuf,
    name: PathBuf,
    disk: bool,
}

impl Source {
    fn check(&self, docs: &AppDocs, verify_disk: bool) -> Result<(), IpcError> {
        let doc = docs.get(self.id).ok_or_else(stale)?;
        let d = doc.lock().map_err(|_| stale())?;
        if d.revision() != self.revision
            || d.path() != self.path
            || d.encoding().as_str() != self.encoding
        {
            return Err(stale());
        }
        if self.disk && verify_disk {
            d.read_snapshot().map_err(|_| stale())?;
        }
        Ok(())
    }
}

impl Side {
    fn read(
        self,
        docs: &AppDocs,
        cancel: &Arc<AtomicBool>,
        mut report: impl FnMut(u64),
    ) -> Result<(Source, Lines), IpcError> {
        let span = Span {
            first: self.first,
            last: self.last.unwrap_or(u64::MAX),
        };
        if span.first == 0 || span.first > span.last || span.first > u32::MAX as u64 {
            return Err(invalid("请选择有效的起止行"));
        }
        let doc = docs.get(self.doc_id).ok_or_else(stale)?;
        let disk = self.input.text.is_none();
        if self
            .input
            .text
            .as_ref()
            .is_some_and(|s| s.len() > MAX_BYTES)
        {
            return Err(invalid("每侧最多 64 MiB 解码文本，请缩小行范围"));
        }
        let revision = self.input.revision;
        let encoding = self.input.encoding.clone();
        let mut input = DocLines::capture(doc, Some(self.input), Some(cancel.clone()))?;
        let path = input.path().to_owned();
        let name = if path.as_os_str().is_empty() {
            PathBuf::from(self.name)
        } else {
            path.clone()
        };
        let source = Source {
            id: self.doc_id,
            revision,
            encoding,
            path,
            name,
            disk,
        };
        let mut data = Lines::new(span.first);
        report(0);
        while let Some(mut row) = input.next_record()? {
            // A dirty editor sends just the requested CodeMirror slice.
            // Disk scans retain the original numbers even before indexing.
            if !disk {
                row.number += span.first - 1;
            }
            if row.number % 16_384 == 0 {
                report(row.number);
            }
            if row.number >= span.first {
                data.push(&row).map_err(error)?;
            }
            if row.number >= span.last {
                break;
            }
        }
        input.finish()?;
        if cancel.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        Ok((source, data))
    }
}

struct Session {
    sources: [Source; 2],
    closed: Arc<AtomicBool>,
    diff: Comparison,
    /// Cumulative counts let the compact view seek directly to a changed row.
    compact: Vec<usize>,
}

impl Request {
    fn build(
        self,
        docs: &AppDocs,
        cancel: &Arc<AtomicBool>,
        mut report: impl FnMut(&'static str, u64),
    ) -> Result<Session, IpcError> {
        let (a, left) = self.left.read(docs, cancel, |n| report("left", n))?;
        let (b, right) = self.right.read(docs, cancel, |n| report("right", n))?;
        report("align", 0);
        let options = Options {
            ignore_case: self.ignore_case,
            ignore_space: self.ignore_space,
        };
        let diff = Comparison::build(left, right, options, || !cancel.load(Ordering::Relaxed))
            .map_err(error)?;
        let mut compact = Vec::with_capacity(diff.changes().len());
        let mut rows = 0;
        for change in diff.changes() {
            compact.push(rows);
            rows += change.rows();
        }
        let session = Session {
            sources: [a, b],
            closed: cancel.clone(),
            diff,
            compact,
        };
        session.check(docs, true)?;
        Ok(session)
    }
}

impl Session {
    fn check(&self, docs: &AppDocs, verify_disk: bool) -> Result<(), IpcError> {
        if self.closed.load(Ordering::Relaxed) {
            return Err(stale());
        }
        for source in &self.sources {
            source.check(docs, verify_disk)?;
        }
        Ok(())
    }

    fn summary(&self, id: u64) -> Summary {
        let stats = self.diff.stats();
        Summary {
            session_id: id,
            left_lines: self.diff.left().len(),
            right_lines: self.diff.right().len(),
            blocks: self.diff.changes().len(),
            rows: stats.rows,
            changed_rows: stats.rows - stats.unchanged,
            inserted: stats.inserted,
            deleted: stats.deleted,
            modified: stats.modified,
            unchanged: stats.unchanged,
            ignored: stats.ignored,
            coarse: stats.coarse,
        }
    }

    fn output(
        &self,
        docs: &AppDocs,
        config: &Path,
        target: Option<&Path>,
        context: usize,
        cancel: &AtomicBool,
    ) -> Result<Option<String>, IpcError> {
        if self.diff.changes().is_empty() {
            return Err(invalid("没有可导出的差异"));
        }
        if context > 1000 {
            return Err(invalid("上下文应为 0 到 1000 行"));
        }
        self.check(docs, true)?;
        let running = || !cancel.load(Ordering::Relaxed) && !self.closed.load(Ordering::Relaxed);
        let [a, b] = &self.sources;
        if let Some(path) = target {
            reject_open_target(docs, u64::MAX, path)?;
            let mut output = ExportFile::create(config, path)?;
            self.diff
                .unified(&mut output.writer, &a.name, &b.name, context, running)
                .map_err(error)?;
            self.check(docs, true)?;
            reject_open_target(docs, u64::MAX, path)?;
            if !running() {
                return Err(stopped());
            }
            output.finish(false)?;
            Ok(None)
        } else {
            let mut result = Clipboard::default();
            self.diff
                .unified(&mut result, &a.name, &b.name, context, running)
                .map_err(error)?;
            self.check(docs, true)?;
            if !running() {
                return Err(stopped());
            }
            Ok(Some(String::from_utf8(result.0).map_err(worker_error)?))
        }
    }
}

struct Slot {
    id: u64,
    docs: [u64; 2],
    stopped: Arc<AtomicBool>,
    session: Option<Arc<Session>>,
}

#[derive(Default)]
pub struct Sessions(Mutex<Option<Slot>>);

impl Sessions {
    fn begin(&self, id: u64, docs: [u64; 2], stopped: Arc<AtomicBool>) -> Result<(), IpcError> {
        let mut slot = self.0.lock().map_err(|_| stale())?;
        if slot.as_ref().is_some_and(|s| s.id > id) {
            return Err(stale());
        }
        if let Some(old) = slot.replace(Slot {
            id,
            docs,
            stopped,
            session: None,
        }) {
            old.stopped.store(true, Ordering::Relaxed);
        }
        Ok(())
    }
    fn insert(&self, id: u64, session: Session) -> Result<Summary, IpcError> {
        let mut slot = self.0.lock().map_err(|_| stale())?;
        let current = slot.as_mut().filter(|s| s.id == id).ok_or_else(stale)?;
        if current.stopped.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        let summary = session.summary(id);
        current.session = Some(Arc::new(session));
        Ok(summary)
    }
    fn get(&self, id: u64) -> Result<Arc<Session>, IpcError> {
        self.0
            .lock()
            .map_err(|_| stale())?
            .as_ref()
            .filter(|s| s.id == id)
            .and_then(|s| s.session.clone())
            .ok_or_else(stale)
    }
    fn remove(&self, matches: impl Fn(&Slot) -> bool) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = slot.take_if(|s| matches(s)) {
            s.stopped.store(true, Ordering::Relaxed);
        }
    }
    pub fn remove_doc(&self, id: u64) {
        self.remove(|s| s.docs.contains(&id));
    }
}

#[tauri::command]
pub async fn compare_open(
    app: AppHandle,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<Summary, IpcError> {
    let docs = app.state::<AppDocs>();
    let (id, cancel) = docs.begin_search();
    let handle = app.clone();
    let owners = [request.left.doc_id, request.right.doc_id];
    let sessions = app.state::<Sessions>();
    let result = async {
        sessions.begin(id, owners, cancel.clone())?;
        tauri::async_runtime::spawn_blocking(move || {
            let report = |stage, lines| {
                if on_progress
                    .send(Progress {
                        request_id: id,
                        stage,
                        lines,
                    })
                    .is_err()
                {
                    cancel.store(true, Ordering::Relaxed);
                }
            };
            let session = request.build(&handle.state::<AppDocs>(), &cancel, report)?;
            handle.state::<Sessions>().insert(id, session)
        })
        .await
        .map_err(worker_error)?
    }
    .await;
    docs.end_search(id);
    if result.is_err() {
        sessions.remove(|s| s.id == id);
    }
    result
}

#[tauri::command]
pub async fn compare_rows(app: AppHandle, page: rows::Window) -> Result<rows::Page, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Sessions>().get(page.session_id)?;
        let docs = app.state::<AppDocs>();
        session.check(&docs, false)?;
        let result = session.page(page)?;
        session.check(&docs, false)?;
        Ok(result)
    })
    .await
    .map_err(worker_error)?
}

#[tauri::command]
pub async fn compare_blocks(
    app: AppHandle,
    session_id: u64,
    blocks: Vec<usize>,
) -> Result<Vec<blocks::Block>, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Sessions>().get(session_id)?;
        let docs = app.state::<AppDocs>();
        session.check(&docs, true)?;
        let edits = session.blocks(&blocks)?;
        session.check(&docs, true)?;
        Ok(edits)
    })
    .await
    .map_err(worker_error)?
}

#[tauri::command]
pub async fn compare_output(
    app: AppHandle,
    session_id: u64,
    target_path: Option<String>,
    context: usize,
    on_progress: Channel<Progress>,
) -> Result<Option<String>, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if on_progress
            .send(Progress {
                request_id: id,
                stage: "output",
                lines: 0,
            })
            .is_err()
        {
            return Err(stopped());
        }
        let session = handle.state::<Sessions>().get(session_id)?;
        session.output(
            &handle.state::<AppDocs>(),
            &crate::commands::config_path(&handle)?,
            target_path.as_deref().map(Path::new),
            context,
            &cancel,
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[tauri::command]
pub fn compare_close(sessions: tauri::State<'_, Sessions>, session_id: u64) {
    sessions.remove(|s| s.id == session_id);
}
