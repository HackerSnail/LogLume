//! Full-range export for built-in parsers. The grid is a bounded preview,
//! and its truncated cells must never be used for this operation.
use super::Options;
use crate::dto::IpcError;
use crate::export_file::{reject_open_target, same_path, ExportFile};
use crate::input::{DocLines, LineInput, SourceCheck};
use crate::parser_export::Format;
use crate::state::AppDocs;
use lumelog_core::error::CoreError;
use lumelog_core::fields::stream::{Destination, Extraction, Policy};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    doc_id: u64,
    input: LineInput,
    options: Options,
    target: PathBuf,
    format: Format,
    strict: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    bytes: u64,
    total: u64,
    scanned: u64,
    written: u64,
    discovering: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    id: u64,
    scanned: u64,
    rows: u64,
    parsed: u64,
    malformed: u64,
    invalid: u64,
    blank: u64,
    first_error: Option<(u64, &'static str)>,
    columns: usize,
    more_keys: bool,
}

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError::new("invalid_argument", message)
}

fn stopped() -> IpcError {
    IpcError::new("cancelled", "已停止全量导出，未写入目标文件")
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("全量导出失败：{e}"))
}

fn export_error(e: CoreError) -> IpcError {
    match e {
        CoreError::Encoding(reason) => invalid(reason),
        _ => worker_error(e),
    }
}

fn check_target(docs: &AppDocs, config: &Path, target: &Path) -> Result<(), IpcError> {
    if same_path(config, target) {
        return Err(invalid("不能覆盖应用配置，请另选路径"));
    }
    reject_open_target(docs, u64::MAX, target)
}

struct Pending {
    doc_id: u64,
    source: SourceCheck,
    target: PathBuf,
    output: ExportFile,
}

impl Pending {
    fn publish(mut self, docs: &AppDocs, config: &Path) -> Result<(), IpcError> {
        check_target(docs, config, &self.target)?;
        if docs.get(self.doc_id).is_none() {
            return Err(invalid("源文档已关闭，未保存导出文件"));
        }
        self.source.verify()?;
        self.output.finish(false)?;
        Ok(())
    }
}

impl Request {
    fn prepare(
        self,
        docs: &AppDocs,
        config: &Path,
        id: u64,
        cancel: Arc<AtomicBool>,
        mut progress: impl FnMut(Progress) -> bool,
    ) -> Result<(Prepared, Pending), IpcError> {
        let options = self.options;
        let policy = match (options.errors_only, self.strict) {
            (true, true) => return Err(invalid("仅导出未识别行时不能同时启用严格模式")),
            (true, false) => Policy::ErrorsOnly,
            (false, true) => Policy::Strict,
            _ => Policy::Skip,
        };
        let dest = match self.format {
            Format::Csv => Destination::Csv,
            Format::Tsv => Destination::Tsv,
            Format::Jsonl => Destination::Jsonl,
        };
        let parser = options.parser().map_err(invalid)?;
        // "prior" holds the grid's cached column prefix, never a selection.
        let extraction = Extraction::new(parser, options.keys, policy).map_err(invalid)?;
        let doc = docs
            .get(self.doc_id)
            .ok_or_else(|| invalid("源文档已关闭"))?;
        check_target(docs, config, &self.target)?;
        let mut lines = DocLines::capture(doc, Some(self.input), Some(cancel.clone()))?;
        let mut output = ExportFile::create(config, &self.target)?;
        let mut stream = extraction
            .start(dest, &mut output.writer)
            .map_err(export_error)?;
        let total = lines.bytes();
        loop {
            let mut tick = Progress {
                request_id: id,
                bytes: 0,
                total,
                scanned: 0,
                written: 0,
                discovering: stream.discovering(),
            };
            if cancel.load(Ordering::Relaxed) || !progress(tick) {
                return Err(stopped());
            }
            let mut check_at = 256 * 1024;
            let mut last = Instant::now();
            while tick.scanned < options.to.unwrap_or(u64::MAX) {
                let Some(row) = lines.next_record()? else {
                    break;
                };
                let include = row.number >= options.from && row.body().contains(&options.contains);
                stream.push(&row, include, None).map_err(export_error)?;
                tick.scanned = row.number;
                tick.bytes = row.end;
                if !tick.discovering {
                    tick.written = stream.report().rows;
                }
                if tick.bytes >= check_at {
                    check_at = tick.bytes.saturating_add(256 * 1024);
                    if last.elapsed() >= Duration::from_millis(40) {
                        if !progress(tick) {
                            return Err(stopped());
                        }
                        last = Instant::now();
                    }
                }
            }
            if !progress(tick) || lines.cancelled() {
                return Err(stopped());
            }
            if !stream.discovering() {
                break;
            }
            lines.rewind()?;
            stream.next_pass().map_err(export_error)?;
        }
        let report = stream.finish().map_err(export_error)?;
        let source = lines.into_check()?;
        if cancel.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        Ok((
            Prepared {
                id,
                scanned: report.scanned,
                rows: report.rows,
                parsed: report.parsed,
                malformed: report.malformed,
                invalid: report.invalid,
                blank: report.blank,
                first_error: report.first_error,
                columns: report.keys.len(),
                more_keys: report.more_keys,
            },
            Pending {
                doc_id: self.doc_id,
                source,
                target: self.target,
                output,
            },
        ))
    }
}

// One desktop dock. Replacing a job on webview reload also releases an
// unacknowledged stage. Late callbacks cannot claim another job's file.
struct Job {
    id: u64,
    cancel: Arc<AtomicBool>,
    pending: Option<Pending>,
    // Dropping this sender releases the cleanup thread immediately.
    expiry: Option<mpsc::Sender<()>>,
}

#[derive(Default)]
pub struct Session(Arc<Mutex<Option<Job>>>);

impl Session {
    fn start(&self, id: u64, cancel: Arc<AtomicBool>) -> Result<(), IpcError> {
        let mut slot = self.0.lock().map_err(|_| stopped())?;
        if slot.as_ref().is_some_and(|job| job.id >= id) {
            return Err(stopped());
        }
        if let Some(old) = slot.replace(Job {
            id,
            cancel,
            pending: None,
            expiry: None,
        }) {
            old.cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    fn stage(&self, id: u64, pending: Pending) -> Result<(), IpcError> {
        let mut slot = self.0.lock().map_err(|_| stopped())?;
        let job = slot
            .as_mut()
            .filter(|j| j.id == id && !j.cancel.load(Ordering::Relaxed))
            .ok_or_else(stopped)?;
        // A webview crash can lose the acknowledgement. Avoid retaining a
        // multi-GB temporary file or a closed document until the next export.
        let (tx, rx) = mpsc::channel();
        let weak = Arc::downgrade(&self.0);
        std::thread::Builder::new()
            .name("field-export-expiry".into())
            .spawn(move || {
                if let Err(mpsc::RecvTimeoutError::Timeout) =
                    rx.recv_timeout(Duration::from_secs(60))
                {
                    if let Some(slot) = weak.upgrade() {
                        let _ = Session(slot).take(id);
                    }
                }
            })
            .map_err(worker_error)?;
        job.expiry = Some(tx);
        job.pending = Some(pending);
        Ok(())
    }

    fn take(&self, id: u64) -> Result<Pending, IpcError> {
        self.0
            .lock()
            .map_err(|_| stopped())?
            .take_if(|j| j.id == id)
            .filter(|j| !j.cancel.load(Ordering::Relaxed))
            .and_then(|j| j.pending)
            .ok_or_else(stopped)
    }
}

#[tauri::command]
pub async fn field_export_prepare(
    app: AppHandle,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<Prepared, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let session = handle.state::<Session>();
        session.start(id, cancel.clone())?;
        let (summary, pending) = request.prepare(
            &handle.state::<AppDocs>(),
            &crate::commands::config_path(&handle)?,
            id,
            cancel,
            |p| on_progress.send(p).is_ok(),
        )?;
        session.stage(id, pending)?;
        Ok(summary)
    })
    .await
    .map_err(worker_error)
    .and_then(|r| r);
    app.state::<AppDocs>().end_search(id);
    if result.is_err() {
        let _ = app.state::<Session>().take(id);
    }
    result
}

#[tauri::command]
pub async fn field_export_finish(app: AppHandle, id: u64, publish: bool) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let pending = app.state::<Session>().take(id)?;
        if publish {
            pending.publish(
                &app.state::<AppDocs>(),
                &crate::commands::config_path(&app)?,
            )?;
        }
        Ok(())
    })
    .await
    .map_err(worker_error)?
}

#[cfg(test)]
mod tests;
