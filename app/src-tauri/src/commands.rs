//! Tauri v2 IPC commands. Each is a thin forwarder onto `lumelog-core`; no
//! document/encoding/search logic lives here (spec §3). Heavy calls run as
//! synchronous commands for Task 8 (verification = `cargo check`); the async /
//! non-blocking indexing model is exercised by the large-file UI in Task 10.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
#[cfg(test)]
use std::io::Write;
use crate::export_file::{reject_open_target, same_path, ExportFile};
use crate::input::{DocLines, LineInput};
use std::time::UNIX_EPOCH;

use lumelog_can::BlfSource;
use lumelog_can::dbc::{parse_lenient_with_lines, MessageLines, ParseOutcome};
use lumelog_can::error::CanError;
use lumelog_can::source::{AscSource, CandumpSource, FrameSource, Line, RegexSource};
use lumelog_core::doc::save::save_text_interactive;
use lumelog_core::doc::{AppendOutcome, DocFile, EolStyle, OverwritePolicy, SaveOptions};
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::search::{search_stream, Mode, SearchQuery};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

use crate::dto::*;
use crate::can_export::{export_can, export_frames};
use crate::script::{
    delete_script_in, list_scripts_in, read_script_in, run_script, scripts_dir, write_script_in,
    ScriptConsole, ScriptStats, ScriptProgress,
};
use crate::mf4::{
    Mf4ChannelsPage, Mf4ExportProgress, Mf4ExportStats, Mf4InfoJson, Mf4Sessions, Mf4SummaryJson,
};
use crate::watch::{AppWatch, ExternalEvent, WatchStatus};
use crate::state::AppDocs;
use crate::workspace::{self, Asset, Owner, Workspaces};

use lumelog_core::doc::file::MAX_DOCUMENT_BYTES as SIZE_LIMIT;
/// Edit/read-only split (spec §4.3/A1): files up to 200 MiB mount in CodeMirror;
/// larger open in the read-only virtual list (Task 10). The shell owns this
/// threshold and returns it as `DocInfo.mode` so the front end never re-derives it.
const EDIT_THRESHOLD: u64 = lumelog_core::doc::MAX_TEXT_BYTES;
/// Budget for visible text only. Full document and export paths never clip.
const PREVIEW_BYTES: usize = 4 * 1024 * 1024;
const PREVIEW_LINE_BYTES: usize = 128 * 1024;
/// Hard cap on a single `doc_chunk` request. The read-only list requests at most
/// `viewport + 2*OVERSCAN` lines (a few hundred), and edit-mode `loadAllText`
/// pages in blocks of 20 000, so no legitimate caller exceeds this. The cap is
/// the shell-side half of the spec §3 "后端永不把整个大文件交给前端" invariant:
/// a front-end sizing bug must not be able to pull a whole gigabyte across IPC
/// in one call (final-review C-1). Matches `loadAllText`'s `blockLines`.
const MAX_CHUNK_LINES: u32 = 20_000;
/// Matches flushed to the front end per `on_batch` message.
const SEARCH_BATCH: usize = 200;

/// First-paint interactivity probe (spec §9 `app_ping`).
#[tauri::command]
pub fn app_ping() -> &'static str {
    "pong"
}

/// Progress tick of a running OCR job (spec §7: the work happens off the UI
/// thread and reports what it is doing).
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrProgressJson {
    pub request_id: u64,
    /// Stage name, e.g. "检测文本区域".
    pub stage: String,
    /// Percentage 0..=100.
    pub pct: u8,
}

/// Create an unnamed document for new buffers, recovered drafts and OCR.
/// No public temp path, recent entry or directory watch until its first save.
#[tauri::command]
pub async fn doc_new(
    window: tauri::WebviewWindow, workspace: u64, text: String,
) -> Result<DocInfo, IpcError> {
    let owner = Owner::new(&window, workspace)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let doc = DocFile::draft(&text, EDIT_THRESHOLD).map_err(IpcError::from_core)?;
        let mut info = document_info(0, &doc);
        info.doc_id = owner.document(&app, doc)?;
        Ok(info)
    }).await.map_err(|e| IpcError::new("io", format!("新建文档失败：{e}")))?
}

/// Recognize an image and rebuild its table (spec §2, §8).
///
/// The work runs on a blocking thread; progress arrives over the channel. The
/// front end opens the result as a new tab.
#[tauri::command]
pub async fn ocr_image(
    app: AppHandle,
    path: String,
    engine: String,
    language: String,
    on_progress: Channel<OcrProgressJson>,
) -> Result<crate::ocr::OcrOutcome, IpcError> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(IpcError::new("ocr_failed", format!("找不到图片：{}", path)));
    }
    let engine = match engine.as_str() {
        "auto" => crate::ocr::EngineChoice::Auto,
        "system" => crate::ocr::EngineChoice::System,
        "onnx" => crate::ocr::EngineChoice::Onnx,
        other => {
            return Err(IpcError::new(
                "ocr_failed",
                format!("未知识别引擎：{}", other),
            ))
        }
    };
    let language = match language.as_str() {
        "auto" => crate::ocr::LanguageChoice::Auto,
        "zh" | "zh-Hans" => crate::ocr::LanguageChoice::ZhHans,
        "en" | "en-US" => crate::ocr::LanguageChoice::English,
        other => {
            return Err(IpcError::new(
                "ocr_failed",
                format!("未知识别语言：{}", other),
            ))
        }
    };
    let opts = crate::ocr::OcrOptions { engine, language };
    let (request_id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = tauri::async_runtime::spawn_blocking(move || {
        let mut last = 0;
        let mut progress = |stage: &str, pct: u8| {
            if cancel.load(Ordering::Relaxed) {
                return Err(crate::ocr::OcrError {
                    kind: "cancelled".into(), message: "已取消识别".into(),
                });
            }
            if last != pct {
                last = pct;
                let _ = on_progress.send(OcrProgressJson {
                    request_id, stage: stage.to_string(), pct,
                });
            }
            Ok(())
        };
        crate::ocr::recognize(Path::new(&path), &opts, &mut progress)
    });
    let result = handle.await;
    app.state::<AppDocs>().end_search(request_id);
    let result = result.map_err(|e| IpcError::new("ocr_failed", format!("识别任务异常：{}", e)))?;
    result.map_err(|e| IpcError::new(&e.kind, e.message))
}

/// Open a document: pre-validate (spec §9 codes), then hand the path to the core.
/// Readonly docs (>200 MiB or a requested monitor) index in a background thread. `doc_open`
/// returns immediately with a line estimate and `total_lines: null`; the thread
/// streams `IndexProgress` ticks (one per 8 MiB chunk) and the front end grows
/// the virtual list as offsets appear. Edit docs index inline (fast at ≤200 MB).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // flat IPC options used by session restore
pub async fn doc_open(
    window: tauri::WebviewWindow,
    workspace: u64,
    path: String,
    on_progress: Channel<IndexProgress>,
    open_docs: Option<Vec<u64>>,
    restoring: Option<bool>,
    encoding: Option<String>,
    monitor: Option<bool>,
) -> Result<DocInfo, IpcError> {
    let owner = Owner::new(&window, workspace)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let options = OpenOptions {
            restoring: restoring.unwrap_or(false),
            encoding: encoding.as_deref(),
            monitor: monitor.unwrap_or(false),
        };
        open_document(&app, &owner, path, on_progress, open_docs.as_deref().unwrap_or_default(), options)
    }).await.map_err(|e| IpcError::new("io", format!("打开文件失败：{e}")))?
}

// Only a mounted tab has a live editor or a receiver for index progress.
fn mounted_document(state: &AppDocs, path: &Path, ids: &[u64]) -> Option<DocInfo> {
    for &id in ids {
        let Some(arc) = state.get(id) else { continue };
        let doc = arc.lock().unwrap_or_else(|p| p.into_inner());
        if !doc.is_draft() && same_path(doc.path(), path) {
            return Some(document_info(id, &doc));
        }
    }
    None
}

fn document_info(doc_id: u64, doc: &DocFile) -> DocInfo {
    let size = doc.size();
    let lines = doc.line_count() as u64;
    DocInfo {
        doc_id,
        revision: doc.revision(),
        size,
        mtime_millis: doc.mtime().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
        encoding: doc.encoding().as_str().to_string(),
        eol: eol_str(doc.eol_style()),
        mode: mode_str(size),
        can_edit: size <= EDIT_THRESHOLD,
        line_count_estimate: if doc.index_done() { lines } else { lines.max(size / 32).min(u32::MAX as u64) },
        total_lines: doc.index_done().then_some(lines),
    }
}

/// Apply a remembered explicit codec before indexing. In particular, restoring
/// a UTF-16 file must not start a byte-wise scan followed by a second pass.
fn open_for_index(path: &Path, encoding: Option<&str>) -> Result<DocFile, IpcError> {
    lumelog_core::doc::validate_open_path(path, SIZE_LIMIT).map_err(IpcError::from_open_reject)?;
    let mut doc = DocFile::open_deferred(path, SIZE_LIMIT).map_err(IpcError::from_core)?;
    if let Some(name) = encoding {
        let label = EncodingLabel::from_label(name)
            .ok_or_else(|| IpcError::new("encoding_unsupported", "无效编码"))?;
        doc.set_encoding(label).map_err(IpcError::from_core)?;
    }
    Ok(doc)
}

struct OpenOptions<'a> {
    restoring: bool,
    encoding: Option<&'a str>,
    monitor: bool,
}

// Monitoring is read-only from the first byte, even for an empty log. Avoid
// an editable load and its full copy into the webview just to follow a file.
fn open_info(doc: &DocFile, monitor: bool) -> DocInfo {
    let mut info = document_info(0, doc);
    if monitor {
        info.mode = "readonly".into();
    }
    info
}

fn open_document(
    app: &AppHandle,
    owner: &Owner,
    path: String,
    on_progress: Channel<IndexProgress>,
    open_docs: &[u64],
    options: OpenOptions<'_>,
) -> Result<DocInfo, IpcError> {
    let state = app.state::<AppDocs>();
    let p = Path::new(&path);
    // Restoring a saved workspace is not an explicit open. In particular,
    // it must not repopulate history after the user cleared it.
    let record_open = || {
        if !options.restoring {
            if let Ok(store) = crate::recent::recent_path(app) {
                let _ = crate::recent::record_recent(&store, &path);
            }
        }
    };
    if let Some(info) = mounted_document(&state, p, open_docs) {
        return Ok(info);
    }
    let mut doc = open_for_index(p, options.encoding)?;
    let size = doc.size();
    if options.monitor || size > EDIT_THRESHOLD {
        let mut info = open_info(&doc, options.monitor);
        let doc_id = owner.document(app, doc)?;
        info.doc_id = doc_id;
        record_open();
        // Background indexing: lock the doc per chunk so GUI `doc_chunk`
        // requests interleave. A weak reference lets a closed document stop
        // consuming disk bandwidth on the next iteration.
        let arc = state
            .get(doc_id)
            .ok_or_else(|| IpcError::new("unknown_doc", "doc vanished during open"))?;
        let arc = Arc::downgrade(&arc);
        let channel = on_progress.clone();
        std::thread::Builder::new()
            .name(format!("doc-index-{doc_id}"))
            .spawn(move || while let Some(arc) = arc.upgrade() {
                let step = {
                    let mut d = arc.lock().unwrap_or_else(|p| p.into_inner());
                    d.index_step(8 * 1024 * 1024).map_err(|e| IndexProgress {
                        doc_id,
                        indexed_bytes: d.indexed_bytes(),
                        indexed_lines: d.line_count() as u64,
                        done: false,
                        error: Some(e.to_string()),
                    })
                };
                let step = match step {
                    Ok(step) => step,
                    Err(failure) => {
                        let _ = channel.send(failure);
                        return;
                    }
                };
                let done = step.done;
                let _ = channel.send(IndexProgress {
                    doc_id,
                    indexed_bytes: step.indexed_bytes,
                    indexed_lines: step.indexed_lines,
                    done,
                    error: None,
                });
                if done {
                    break;
                }
            })
            .map_err(|e| {
                let _ = owner.close_document(app, doc_id);
                IpcError::new("io", e.to_string())
            })?;
        return Ok(info);
    }

    // Edit mode: index synchronously (≤200 MB ≈ 0.12 s, P3-measured).
    let lines = loop {
        let step = doc.index_step(8 * 1024 * 1024).map_err(IpcError::from_core)?;
        if step.done {
            break step.indexed_lines;
        }
    };
    let mut info = document_info(0, &doc);
    let doc_id = owner.document(app, doc)?;
    info.doc_id = doc_id;
    record_open();
    let _ = on_progress.send(IndexProgress {
        doc_id,
        indexed_bytes: size,
        indexed_lines: lines,
        done: true,
        error: None,
    });
    Ok(info)
}

/// Reopen `doc_id`'s file from disk (external change): refresh the `DocFile` in
/// place so the id/tab stay stable. Testable without `State`.
fn reload_doc(state: &AppDocs, doc_id: u64, encoding: Option<EncodingLabel>) -> Result<DocInfo, IpcError> {
    let arc = state
        .get(doc_id)
        .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {doc_id}")))?;
    let (path, expected) = {
        let d = arc.lock().unwrap_or_else(|p| p.into_inner());
        if d.is_draft() {
            return Err(IpcError::new("invalid_argument", "未命名文档还没有磁盘文件"));
        }
        (d.path().to_path_buf(), (d.revision(), d.encoding()))
    };
    lumelog_core::doc::validate_open_path(&path, SIZE_LIMIT)
        .map_err(IpcError::from_open_reject)?;
    let doc = match encoding {
        Some(label) => DocFile::open_with_encoding(&path, SIZE_LIMIT, label),
        None => DocFile::open(&path, SIZE_LIMIT),
    }.map_err(IpcError::from_core)?;
    let info = document_info(doc_id, &doc);
    if !state.begin_reload(doc_id, expected, doc) {
        return Err(IpcError::new("io", "重新加载期间文档已保存或关闭，已保留新版本"));
    }
    Ok(info)
}

/// Reload a document after an external change (spec §4.4). Rebuilds the line
/// index and returns the fresh `DocInfo` (mode may have changed).
#[tauri::command]
pub async fn doc_reload(
    app: AppHandle,
    doc_id: u64,
    encoding: Option<String>,
    on_progress: Channel<IndexProgress>,
) -> Result<DocInfo, IpcError> {
    let encoding = encoding.as_deref().map(|s| EncodingLabel::from_label(s)
        .ok_or_else(|| IpcError::new("encoding_unsupported", "无效编码"))).transpose()?;
    let info = tauri::async_runtime::spawn_blocking(move || reload_doc(&app.state::<AppDocs>(), doc_id, encoding))
        .await.map_err(|e| IpcError::new("io", format!("重新加载失败：{e}")))??;
    let _ = on_progress.send(IndexProgress {
        doc_id,
        indexed_bytes: info.size,
        indexed_lines: info.total_lines.unwrap_or(0),
        done: true,
        error: None,
    });
    Ok(info)
}

/// Commit only after the editor has accepted all chunks. On cancellation,
/// restore the old document in memory without touching either disk version.
#[tauri::command]
pub async fn doc_reload_finish(
    app: AppHandle, doc_id: u64, revision: u64, applied: bool,
) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        if app.state::<AppDocs>().finish_reload(doc_id, revision, applied) {
            Ok(())
        } else {
            Err(IpcError::new("io", "文档已关闭或已更新，重载结果已失效"))
        }
    }).await.map_err(|e| IpcError::new("io", format!("完成重新加载失败：{e}")))?
}

/// Tail poll (Roadmap): extend the line index in place when the file only grew,
/// or report `rotated` so the front end falls back to `doc_reload`.
fn tail_append(state: &AppDocs, doc_id: u64) -> Result<TailAppendJson, IpcError> {
    let arc = state
        .get(doc_id)
        .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {doc_id}")))?;
    let mut doc = arc
        .lock()
        .map_err(|_| IpcError::new("io", "document mutex poisoned"))?;
    // Empty files have no encoding sample. Once the first bytes arrive,
    // reopen to detect a BOM and the correct line boundaries before following.
    let result = if doc.size() == 0 && std::fs::metadata(doc.path()).is_ok_and(|m| m.len() > 0) {
        AppendOutcome::Rotated
    } else {
        doc.try_append().map_err(IpcError::from_core)?
    };
    Ok(TailAppendJson {
        can_edit: doc.size() <= EDIT_THRESHOLD,
        revision: doc.revision(),
        rotated: result == AppendOutcome::Rotated,
        lines_added: match result {
            AppendOutcome::Appended { lines_added, .. } => lines_added,
            _ => 0,
        },
        total_lines: doc.line_count() as u64,
        size: doc.size(),
        mtime_millis: doc.mtime().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
        eol: eol_str(doc.eol_style()),
    })
}

#[tauri::command]
pub async fn doc_tail_append(app: AppHandle, doc_id: u64) -> Result<TailAppendJson, IpcError> {
    tauri::async_runtime::spawn_blocking(move || tail_append(&app.state::<AppDocs>(), doc_id))
        .await.map_err(|e| IpcError::new("io", format!("追加读取失败：{e}")))?
}

/// Decode `[line_start, line_start+line_count)` and stream it to the front end.
/// `char_map` stays core-side (the front end renders text only).
#[tauri::command]
pub async fn doc_chunk(
    state: tauri::State<'_, AppDocs>,
    doc_id: u64,
    line_start: u32,
    line_count: u32,
    preview: Option<bool>,
    on_data: Channel<ChunkPayload>,
) -> Result<(), IpcError> {
    let doc_arc = state
        .get(doc_id)
        .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {doc_id}")))?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = doc_arc
            .lock()
            .map_err(|_| IpcError::new("io", "document mutex poisoned"))?;
        if line_count > MAX_CHUNK_LINES {
            return Err(IpcError::new(
                "invalid_argument",
                format!("line_count {line_count} exceeds chunk cap {MAX_CHUNK_LINES}"),
            ));
        }
        let (first, count) = (line_start as usize, line_count as usize);
        let chunk = if preview.unwrap_or(false) {
            doc.preview_at(first, count, PREVIEW_BYTES.min(count.saturating_mul(PREVIEW_LINE_BYTES)))
        } else {
            doc.text_at(first, count)
        }.map_err(IpcError::from_core)?;
        drop(doc);
        on_data
            .send(ChunkPayload {
                start_line: first as u64,
                text: chunk.text,
                invalid_count: chunk.invalid_count as u64,
                clipped: chunk.clipped,
            })
            .map_err(|e| IpcError::new("io", e.to_string()))?;
        Ok(())
    }).await.map_err(|e| IpcError::new("io", format!("读取文档失败：{e}")))?
}

/// Persist a snapshot of the editor. IO and re-indexing run outside the UI
/// thread, so a slow disk never makes the desktop window stop responding.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // keep the flat IPC contract
pub async fn doc_save(
    app: AppHandle,
    doc_id: u64,
    text: String,
    path: Option<String>,
    encoding: String,
    eol: String,
    force: bool,
    confirmation: Option<String>,
    preserve_path: Option<String>,
    expected_revision: Option<u64>,
    open_docs: Option<Vec<u64>>,
) -> Result<SaveReportJson, IpcError> {
    let label = EncodingLabel::from_label(&encoding)
        .ok_or_else(|| IpcError::new("encoding_unsupported", format!("unknown encoding '{encoding}'")))?;
    let eol_style =
        parse_eol(&eol).ok_or_else(|| IpcError::new("invalid_argument", format!("unknown eol '{eol}'")))?;
    let opts = SaveOptions {
        path: path.map(PathBuf::from),
        encoding: label,
        eol: eol_style,
        overwrite_policy: if force { OverwritePolicy::Force } else { OverwritePolicy::SafetyConfirm },
    };
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppDocs>();
        let arc = state.get(doc_id)
            .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {doc_id}")))?;
        if let (Some(target), Some(mut ids)) = (&opts.path, open_docs) {
            ids.retain(|id| *id != doc_id);
            if mounted_document(&state, target, &ids).is_some() {
                return Err(IpcError::new("invalid_argument", "目标文件已在其他标签中打开，请选择其他路径"));
            }
        }
        // Drop the lock before changing directory watches. The notify event
        // thread can be waiting on this very document's snapshot.
        let (report, old_path) = {
            let mut doc = arc.lock().map_err(|_| IpcError::new("io", "document mutex poisoned"))?;
            let old = doc.path().to_owned();
            if let Some(preserve) = preserve_path {
                check_copy_target(&old, Path::new(&preserve), opts.path.as_deref())?;
            }
            let report = save_document(doc_id, &mut doc, &text, &opts, expected_revision, confirmation.as_deref())?;
            (report, old)
        };
        if let Some(new) = opts.path.filter(|p| p != &old_path) {
            app.state::<Workspaces>().saved_as(&app.state(), doc_id, &new);
            if let Ok(store) = crate::recent::recent_path(&app) {
                let _ = crate::recent::record_recent(&store, &new.to_string_lossy());
            }
        }
        Ok(report)
    }).await.map_err(|e| IpcError::new("io", format!("保存失败：{e}")))?
}

fn check_copy_target(source: &Path, preserve: &Path, target: Option<&Path>) -> Result<(), IpcError> {
    if target.is_none_or(|p| {
        same_path(p, preserve) || (!source.as_os_str().is_empty() && same_path(p, source))
    }) {
        return Err(IpcError::new("invalid_argument", "请为副本选择不同的文件名，原文件未覆盖"));
    }
    Ok(())
}

fn save_document(
    id: u64,
    doc: &mut DocFile,
    text: &str,
    opts: &SaveOptions,
    expected_revision: Option<u64>,
    confirmation: Option<&str>,
) -> Result<SaveReportJson, IpcError> {
    if doc.is_draft() && opts.path.as_deref().is_none_or(|p| p.as_os_str().is_empty()) {
        return Err(IpcError::new("invalid_argument", "首次保存请选择文件名"));
    }
    let report = save_text_interactive(doc, text, opts, expected_revision, confirmation)
        .map_err(|failure| IpcError {
            confirmation: failure.confirmation,
            loss: failure.loss.map(|loss| Box::new(SaveLossJson {
                count: loss.count,
                characters: loss.characters,
                utf8_confirmation: loss.utf8_confirmation,
            })),
            ..IpcError::from_core(failure.error)
        })?;
    if let Some(path) = &opts.path {
        if path != doc.path() {
            // ASCII-only output has no reliable auto-detected encoding. Keep
            // the chosen codec for future chunks and saves, including Save As.
            *doc = DocFile::open_with_encoding(path, SIZE_LIMIT, opts.encoding)
                .map_err(IpcError::from_core)?;
        }
    }
    Ok(SaveReportJson {
        replace_count: report.replace_count as u64,
        conflict: report.conflict,
        info: document_info(id, doc),
    })
}

/// Currently-open documents, for front-end restore (spec §9 `doc_list`).
#[tauri::command]
pub fn doc_list(state: tauri::State<'_, AppDocs>) -> Result<Vec<DocEntry>, IpcError> {
    let mut out = Vec::new();
    for id in state.ids() {
        if let Some(arc) = state.get(id) {
            if let Ok(doc) = arc.lock() {
                out.push(DocEntry {
                    doc_id: id,
                    path: doc.path().to_string_lossy().into_owned(),
                    encoding: doc.encoding().as_str().to_string(),
                    size: doc.size(),
                    total_lines: doc.line_count() as u64,
                });
            }
        }
    }
    Ok(out)
}

/// Stream a search over the document, returning the `request_id` used to cancel.
/// Hits are flushed in batches; the scan stops cooperatively when the cancel
/// flag flips (via `search_cancel`) between progress ticks.
#[tauri::command]
pub fn search_run(
    state: tauri::State<'_, AppDocs>,
    doc_id: u64,
    pattern: String,
    mode: String,
    case_sensitive: bool,
    on_batch: Channel<Vec<MatchJson>>,
    on_done: Channel<SearchStatsJson>,
) -> Result<u64, IpcError> {
    let (req_id, cancel) = state.begin_search();
    let doc_arc = match state.get(doc_id) {
        Some(a) => a,
        None => {
            state.end_search(req_id);
            return Err(IpcError::new("unknown_doc", format!("no document {doc_id}")));
        }
    };
    let mut doc = match doc_arc.lock() {
        Ok(d) => d,
        Err(_) => {
            state.end_search(req_id);
            return Err(IpcError::new("io", "document mutex poisoned"));
        }
    };

    let q = SearchQuery {
        pattern_text: pattern,
        mode: if mode.eq_ignore_ascii_case("regex") {
            Mode::Regex
        } else {
            Mode::Literal
        },
        encoding: doc.encoding(),
        case_sensitive,
    };

    let mut batch: Vec<MatchJson> = Vec::new();
    let result = search_stream(
        &mut doc,
        &q,
        |m| {
            batch.push(MatchJson {
                line: m.line as u64,
                byte_in_line: m.byte_in_line,
                len: m.len as u64,
                snippet: m.snippet,
            });
            if batch.len() >= SEARCH_BATCH {
                let _ = on_batch.send(std::mem::take(&mut batch));
            }
        },
        |_scanned_bytes| !cancel.load(Ordering::Relaxed),
    );
    state.end_search(req_id);
    let stats = result.map_err(IpcError::from_core)?;

    if !batch.is_empty() {
        let _ = on_batch.send(batch);
    }
    let _ = on_done.send(SearchStatsJson {
        matches: stats.matches,
        scanned_bytes: stats.scanned_bytes,
        cancelled: stats.cancelled,
    });
    Ok(req_id)
}

/// Ask an in-flight search (`search_run`) to stop.
#[tauri::command]
pub fn search_cancel(state: tauri::State<'_, AppDocs>, request_id: u64) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight search {request_id}"),
        ))
    }
}

/// Re-declare a document's encoding label (spec §8 encoding switch). Clears the
/// core chunk cache and re-reads `[line_start, line_start+line_count)` so the
/// front end re-renders text decoded under the new label. This is a genuine
/// re-decode, not a save-time relabel — the reported `encoding` is the truth.
#[tauri::command]
pub async fn doc_set_encoding(
    state: tauri::State<'_, AppDocs>,
    doc_id: u64,
    encoding: String,
    line_start: u32,
    line_count: u32,
    on_data: Channel<ChunkPayload>,
) -> Result<DocInfo, IpcError> {
    let label = EncodingLabel::from_label(&encoding)
        .ok_or_else(|| IpcError::new("encoding_unsupported", format!("unknown encoding '{encoding}'")))?;
    let doc_arc = state
        .get(doc_id)
        .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {doc_id}")))?;
    if line_count > MAX_CHUNK_LINES {
        return Err(IpcError::new("invalid_argument", "读取行数超过单次上限"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        recode_document(&doc_arc, doc_id, label, line_start, line_count, on_data)
    }).await.map_err(|e| IpcError::new("io", format!("切换编码失败：{e}")))?
}

fn recode_document(
    doc_arc: &Mutex<DocFile>,
    doc_id: u64,
    label: EncodingLabel,
    line_start: u32,
    line_count: u32,
    on_data: Channel<ChunkPayload>,
) -> Result<DocInfo, IpcError> {
    let mut doc = doc_arc.lock().unwrap_or_else(|p| p.into_inner());
    // Re-index large files outside the shared lock. Scroll requests can still
    // read the old encoding until the complete replacement is ready.
    if !doc.index_done() || (doc.size() > EDIT_THRESHOLD && doc.needs_reindex(label)) {
        let path = doc.path().to_owned();
        let before = doc.disk_meta();
        let original = doc.encoding();
        drop(doc);
        let new_doc = DocFile::open_with_encoding(&path, SIZE_LIMIT, label).map_err(IpcError::from_core)?;
        doc = doc_arc.lock().unwrap_or_else(|p| p.into_inner());
        if new_doc.disk_meta() != before || doc.disk_meta() != before
            || doc.path() != path || doc.encoding() != original
        {
            return Err(IpcError::new("io", "切换编码期间文件已变动，请重新加载后重试"));
        }
        *doc = new_doc;
    } else {
        doc.set_encoding(label).map_err(IpcError::from_core)?;
    }
    let first = (line_start as usize).min(doc.line_count() - 1);
    let chunk = doc.text_at(first, line_count as usize).map_err(IpcError::from_core)?;
    on_data
        .send(ChunkPayload {
            start_line: first as u64,
            text: chunk.text,
            invalid_count: chunk.invalid_count as u64,
            clipped: chunk.clipped,
        })
        .map_err(|e| IpcError::new("io", e.to_string()))?;

    Ok(document_info(doc_id, &doc))
}

/// Release a document the front end no longer shows (tab close / rejected
/// open). Drops the `DocFile` (closes the handle, frees the line index + cache)
/// so opening/closing repeatedly does not leak documents (I5).
#[tauri::command]
pub async fn doc_close(window: tauri::WebviewWindow, doc_id: u64) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        workspace::close_document(window.app_handle(), window.label(), doc_id)
    }).await.map_err(|e| IpcError::new("io", format!("关闭文档失败：{e}")))?
}

/// Subscribe to external-change events (spec §4.4). Returns the degradation
/// state: a non-`None` reason means only save-time checks remain.
#[tauri::command]
pub fn watch_subscribe(
    app: AppHandle,
    on_event: Channel<ExternalEvent>,
) -> Result<WatchStatus, IpcError> {
    Ok(app.state::<AppWatch>().start(&app, on_event))
}

/// Current watcher health (degradation may appear after the initial subscribe).
#[tauri::command]
pub fn watch_status(app: AppHandle) -> Result<WatchStatus, IpcError> {
    Ok(app.state::<AppWatch>().status())
}

// ---- keymap overrides (spec §8/§10, M3 C) -----------------------------------

/// Current `[keymap]` overrides (absent keys mean defaults).
#[tauri::command]
pub fn keymap_get(app: AppHandle) -> Result<std::collections::BTreeMap<String, String>, IpcError> {
    Ok(crate::keymap::read_keymap(&crate::config::load(&app)?))
}

/// Set (`Some(accel)`, `""` = unbound) or clear (`None` = default) one binding.
#[tauri::command]
pub async fn keymap_set(
    app: AppHandle,
    action: String,
    accel: Option<String>,
) -> Result<(), IpcError> {
    crate::config::update(app, move |text| {
        Ok((crate::keymap::set_binding(text, &action, accel.as_deref())?, ()))
    })
    .await
}

/// Drop the whole `[keymap]` table (all actions back to defaults).
#[tauri::command]
pub async fn keymap_reset(app: AppHandle) -> Result<(), IpcError> {
    crate::config::update(app, |text| Ok((crate::keymap::reset_keymap(text)?, ()))).await
}

/// Read + lenient-parse a DBC file. Lenient so a single bad construct does not
/// void the whole import — the good messages are kept and warnings surface (spec
/// §7.1 "跳过坏行继续"). Use the same codec detection as the document view
/// so legacy Chinese signal units and VAL_ labels survive import.
pub fn import_dbc_info(path: &Path) -> Result<(ParseOutcome, Vec<MessageLines>), IpcError> {
    let bytes = std::fs::read(path).map_err(|e| IpcError::new("io", e.to_string()))?;
    let enc = lumelog_core::encoding::detect(&bytes[..bytes.len().min(64 * 1024)]);
    let src = lumelog_core::encoding::decode_all(enc, &bytes);
    Ok(parse_lenient_with_lines(&src.text))
}

/// Project a parse outcome into the front-end summary: message rows (extended
/// ids re-armed with bit31 so the panel shows the true DBC id) + warnings.
fn dbc_summaries(o: &ParseOutcome, lines: &[MessageLines]) -> (Vec<DbcMsgSummary>, Vec<DbcErrorJson>) {
    let messages = o
        .database
        .messages
        .iter()
        .zip(lines)
        .map(|(m, source)| DbcMsgSummary {
            id: m.dbc_id(),
            transmitter: m.transmitter.clone(),
            line: source.message,
            name: m.name.clone(),
            dlc: m.dlc,
            signal_count: m.signals.len() as u32,
        })
        .collect();
    let errors = o
        .errors
        .iter()
        .filter_map(|e| match e {
            CanError::DbcSyntax {
                line,
                context,
                kind,
            } => Some(DbcErrorJson {
                line: *line as u64,
                context: context.clone(),
                kind: kind.clone(),
            }),
            _ => None,
        })
        .collect();
    (messages, errors)
}

/// Import a DBC file (spec §9 `dbc_import`): parse lenient, cache the database,
/// return the message summary + warnings. A read failure is an `io` error.
#[tauri::command]
pub async fn dbc_import(
    window: tauri::WebviewWindow, workspace: u64, path: String,
) -> Result<DbcInfo, IpcError> {
    let owner = Owner::new(&window, workspace)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (outcome, lines) = import_dbc_info(Path::new(&path))?;
        let (messages, errors) = dbc_summaries(&outcome, &lines);
        let version = outcome.database.version.clone();
        let node_count = outcome.database.nodes.len();
        let dbc_id = app.state::<AppDocs>().insert_dbc(outcome.database, lines, path.into());
        owner.asset(&app, Asset::Dbc(dbc_id))?;
        Ok(DbcInfo { dbc_id, version, node_count, messages, errors })
    })
    .await
    .map_err(|e| IpcError::new("io", format!("DBC 导入中断：{e}")))?
}

/// Frames flushed to the front end per `can_parse` `on_batch` message (spec §9
/// "每 ≤2ms 或 4096 条聚合" — bounded well under a storm; tuned for smooth table fill).
const PARSE_BATCH: usize = 512;
/// Drain a source into batched `FrameJson`, checking `cancelled` per frame and
/// flushing at most every `PARSE_BATCH` frames. Returns the source's tallies.
fn parse_frames(
    src: &mut dyn FrameSource,
    db: Option<&lumelog_can::dbc::Database>,
    emit: &mut dyn FnMut(Vec<FrameJson>),
    cancelled: &dyn Fn() -> bool,
) -> (u64, u64) {
    let messages = db.map(lumelog_can::dbc::Database::message_index);
    let mut batch: Vec<FrameJson> = Vec::new();
    while let Some(f) = src.next_frame() {
        if cancelled() {
            break;
        }
        let msg = messages.as_ref().and_then(|index| index.lookup(&f)).map(|(_, m)| m);
        batch.push(frame_json_with_message(&f, msg));
        if batch.len() >= PARSE_BATCH {
            emit(std::mem::take(&mut batch));
        }
    }
    if !batch.is_empty() {
        emit(batch);
    }
    let s = src.stats();
    (s.decoded, s.skipped)
}

/// Validate a CAN source request synchronously (spec §9): reject an unknown
/// `kind`, a `regex` source with no pattern, and an uncompilable pattern — all
/// before any worker/scan so a bad request rejects the promise rather than
/// streaming zero frames. Shared by `can_parse` and the CAN export commands.
pub(crate) fn validate_source_kind_regex(
    kind: &str,
    regex: &Option<String>,
) -> Result<(), IpcError> {
    match kind {
        "candump" | "asc" => Ok(()),
        "regex" => match regex {
            Some(p) => RegexSource::new(std::iter::empty::<Line>(), p)
                .map(|_| ())
                .map_err(IpcError::from_can),
            None => Err(IpcError::new("bad_regex", "regex source requires a pattern")),
        },
        other => Err(IpcError::new(
            "source_format",
            format!("unknown source kind '{other}'"),
        )),
    }
}

/// Decode snippets, document scans, timing and exports through the same
/// source. Streaming commands additionally validate before starting their job.
pub(crate) fn build_frame_source<'a>(
    kind: &str,
    regex: &Option<String>,
    lines: impl Iterator<Item = Line> + 'a,
) -> Result<Box<dyn FrameSource + 'a>, IpcError> {
    match kind {
        "asc" => Ok(Box::new(AscSource::new(lines))),
        "regex" => {
            let pat = regex
                .as_ref()
                .ok_or_else(|| IpcError::new("bad_regex", "regex source requires a pattern"))?;
            Ok(Box::new(
                RegexSource::new(lines, pat).map_err(IpcError::from_can)?,
            ))
        }
        "candump" => Ok(Box::new(CandumpSource::new(lines))),
        other => Err(IpcError::new(
            "source_format",
            format!("unknown source kind '{other}'"),
        )),
    }
}

#[cfg(test)]
mod source_validation_tests {
    use super::*;

    #[test]
    fn single_line_sources_preserve_whitespace_and_require_the_regex() {
        let pat = Some(r"^  (?<channel>can\d+) (?<ts_ms>\d+) (?<id>\w+)#(?<data>.*)$".to_string());
        let line = (1, "  can3 1250 123#FE".to_owned());
        assert!(build_frame_source("regex", &None, std::iter::once(line.clone())).is_err());
        let mut source = build_frame_source("regex", &pat, std::iter::once(line)).unwrap();
        let frame = source.next_frame().unwrap();
        assert_eq!((frame.channel, frame.can_id, frame.timestamp), (3, 0x123, Some(1.25)));
        assert_eq!(frame.payload(), &[0xfe]);
    }

    #[test]
    fn candump_and_asc_ok() {
        assert!(validate_source_kind_regex("candump", &None).is_ok());
        assert!(validate_source_kind_regex("asc", &None).is_ok());
    }

    #[test]
    fn regex_needs_pattern() {
        let err = validate_source_kind_regex("regex", &None).unwrap_err();
        assert_eq!(err.code, "bad_regex");
    }

    #[test]
    fn regex_valid_pattern_ok() {
        // RegexSource requires the `id` and `data` named groups; a complete
        // pattern must validate.
        assert!(
            validate_source_kind_regex("regex", &Some(r"(?<id>[0-9A-Fa-f]+)#(?<data>[0-9A-Fa-f]+)".to_string()))
                .is_ok()
        );
    }

    #[test]
    fn regex_invalid_pattern_rejected() {
        // "(" is an invalid regex; the code comes from lumelog-can's error map
        // (bad_regex / regex_compile) — assert it's a rejection, not a specific code.
        assert!(validate_source_kind_regex("regex", &Some("(".to_string())).is_err());
    }

    #[test]
    fn unknown_kind_rejected() {
        let err = validate_source_kind_regex("xyz", &None).unwrap_err();
        assert_eq!(err.code, "source_format");
    }
}

/// Stream a CAN decode of `doc_id` over `on_batch` (spec §9 `can_parse`). Returns
/// the job id used to `can_cancel` BEFORE the scan runs: the command's synchronous
/// prologue only validates the request, then hands the heavy decode to a blocking
/// task, so the front end gets the id immediately (Stop works mid-flight), the
/// main thread is never tied up parsing, and each `on_batch` flush renders as it
/// arrives rather than all at the end. Cheap validation — unknown doc/source,
/// missing pattern, and regex compilation — still happens synchronously so a bad
/// request rejects instead of streaming an empty result. Batches cap IPC traffic;
/// the cancel flag is checked per frame so a half-million-frame log stops promptly.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // IPC signature: 5 request fields + 2 channels + handles
pub fn can_parse(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    doc_id: u64,
    input: Option<LineInput>,
    dbc_id: Option<u64>,
    source_kind: String,
    regex: Option<String>,
    on_batch: Channel<Vec<FrameJson>>,
    on_done: Channel<CanStatsJson>,
) -> Result<u64, IpcError> {
    let (req_id, cancel) = state.begin_search();
    let fail = |e: IpcError| {
        state.end_search(req_id);
        e
    };
    let doc_arc = match state.get(doc_id) {
        Some(a) => a,
        None => return Err(fail(IpcError::new("unknown_doc", format!("no document {doc_id}")))),
    };
    // Validate the request synchronously before spawning: a bad source kind or an
    // uncompilable pattern must reject the promise, not stream zero frames.
    validate_source_kind_regex(&source_kind, &regex).map_err(fail)?;
    let db_arc = crate::dbc_browser::requested_dbc(&state, dbc_id).map_err(fail)?;
    // `AppHandle` is `'static` + `Clone`, so the worker can re-fetch the managed
    // `AppDocs` to `end_search` when it finishes (a borrowed `State<'_>` cannot
    // cross into the `'static` blocking closure).
    let mut lines = DocLines::capture(doc_arc, input, Some(cancel.clone())).map_err(fail)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut src = build_frame_source(&source_kind, &regex, &mut lines)?;
            let mut emit = |batch| {
                if on_batch.send(batch).is_err() {
                    cancel.store(true, Ordering::Relaxed);
                }
            };
            let cancelled = || cancel.load(Ordering::Relaxed);
            let (decoded, skipped) = parse_frames(&mut *src, db_arc.as_deref(), &mut emit, &cancelled);
            drop(src);
            lines.finish()?;
            Ok::<_, IpcError>((decoded, skipped))
        })).unwrap_or_else(|_| Err(IpcError::new("io", "报文解析器内部异常")));
        let (decoded, skipped, error) = match result {
            Ok((decoded, skipped)) => (decoded, skipped, None),
            Err(e) => (0, 0, Some(e.message)),
        };
        let _ = on_done.send(CanStatsJson {
            decoded, skipped, error, cancelled: cancel.load(Ordering::Relaxed),
        });
        app.state::<AppDocs>().end_search(req_id);
    });
    Ok(req_id)
}

/// Ask an in-flight `can_parse` to stop (shares the generic cancel registry with
/// `search_cancel`).
#[tauri::command]
pub fn can_cancel(state: tauri::State<'_, AppDocs>, request_id: u64) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

/// Parse a Vector BLF file directly (no source document). Frames stream through
/// the same `parse_frames` path as `can_parse`; `BlfStatsJson.error` carries a
/// mid-stream fatal error (frames already sent are kept). Cancel via `can_cancel`.
#[tauri::command]
pub fn can_parse_blf(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    path: String,
    dbc_id: Option<u64>,
    on_batch: Channel<Vec<FrameJson>>,
    on_done: Channel<BlfStatsJson>,
) -> Result<u64, IpcError> {
    let (req_id, cancel) = state.begin_search();
    let fail = |e: IpcError| {
        state.end_search(req_id);
        e
    };
    // Open synchronously so a bad/missing file rejects the promise instead of
    // streaming zero frames; the reader itself is `Send` for the worker.
    let mut src = BlfSource::open(Path::new(&path)).map_err(|e| fail(IpcError::from_can(e)))?;
    src.set_cancel(cancel.clone());
    let db_arc = crate::dbc_browser::requested_dbc(&state, dbc_id).map_err(fail)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = db_arc.as_deref();
        let mut emit = |batch: Vec<FrameJson>| {
            if on_batch.send(batch).is_err() { cancel.store(true, Ordering::Relaxed); }
        };
        let cancelled = || cancel.load(Ordering::Relaxed);
        let (decoded, skipped) = parse_frames(&mut src, db, &mut emit, &cancelled);
        let error = src.take_error().map(|e| e.to_string());
        let _ = on_done.send(BlfStatsJson {
            cancelled: cancel.load(Ordering::Relaxed),
            decoded,
            skipped,
            error,
        });
        app.state::<AppDocs>().end_search(req_id);
    });
    Ok(req_id)
}

/// Decode a single editor selection as a frame (spec §7.4 "识别为报文"). The text
/// is fed through the chosen source; the first frame it yields is decoded. A
/// selection the source cannot parse returns `source_format`, never a panic.
#[tauri::command]
pub fn can_decode_snippet(
    state: tauri::State<'_, AppDocs>,
    text: String,
    dbc_id: Option<u64>,
    source_kind: Option<String>,
    regex: Option<String>,
) -> Result<FrameJson, IpcError> {
    let kind = source_kind.unwrap_or_else(|| "candump".to_string());
    let mut src = build_frame_source(&kind, &regex, std::iter::once((1, text)))?;
    match src.next_frame() {
        Some(f) => {
            let db = crate::dbc_browser::requested_dbc(&state, dbc_id)?;
            Ok(frame_json(&f, db.as_deref()))
        }
        None => Err(IpcError::new(
            "source_format",
            "无法从选中文本解析报文行",
        )),
    }
}

/// Ask an in-flight `filter_run` to stop (shares the generic cancel registry).
#[tauri::command]
pub fn filter_cancel(state: tauri::State<'_, AppDocs>, request_id: u64) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

/// Check destination aliases at launch and again before publication.
fn open_export_target(docs: &AppDocs, doc_id: u64, source: &Path, path: &Path) -> Result<ExportFile, IpcError> {
    reject_open_target(docs, doc_id, path)?;
    ExportFile::create(source, path)
}

/// Ask an in-flight `export_lines` to stop (shares the generic cancel registry).
#[tauri::command]
pub fn export_cancel(state: tauri::State<'_, AppDocs>, request_id: u64) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

/// Shared body of `export_csv`/`export_jsonl` (spec §5): validate + create the
/// target synchronously (bad path -> `io`, never a half-written worker), then
/// scan+write on a blocking task and return `req_id` immediately so
/// `export_can_cancel` works. `wide` picks CSV vs JSONL.
#[allow(clippy::too_many_arguments)] // IPC: doc + source + filter + path + 2 channels + handles
fn run_can_export(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    doc_id: u64,
    input: Option<LineInput>,
    dbc_id: Option<u64>,
    source_kind: String,
    regex: Option<String>,
    filter: CanFilterJson,
    target_path: String,
    on_progress: Channel<CanExportProgress>,
    on_done: Channel<CanExportStatsJson>,
    wide: bool,
) -> Result<u64, IpcError> {
    let (req_id, cancel) = state.begin_search();
    let fail = |e: IpcError| {
        state.end_search(req_id);
        e
    };
    let doc_arc = match state.get(doc_id) {
        Some(a) => a,
        None => return Err(fail(IpcError::new("unknown_doc", format!("no document {doc_id}")))),
    };
    validate_source_kind_regex(&source_kind, &regex).map_err(fail)?;
    let db_arc = crate::dbc_browser::requested_dbc(&state, dbc_id).map_err(fail)?;
    let mut lines = DocLines::capture(doc_arc, input, Some(cancel.clone())).map_err(fail)?;
    let target = PathBuf::from(target_path);
    let mut output = open_export_target(&state, doc_id, lines.path(), &target).map_err(fail)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut prog = |written: u64| {
            let _ = on_progress.send(CanExportProgress { written });
        };
        let stats = export_can(
            &mut lines,
            db_arc.as_deref(),
            &source_kind,
            &regex,
            &filter,
            &mut output.writer,
            &mut prog,
            &|| cancel.load(Ordering::Relaxed),
            wide,
        );
        let mut stats: CanExportStatsJson = stats.into();
        stats.cancelled |= cancel.load(Ordering::Relaxed);
        let docs = app.state::<AppDocs>();
        let checked = lines.finish().and_then(|_| reject_open_target(&docs, u64::MAX, &target));
        if let Err(e) = checked {
            stats.errored = true;
            stats.output_message = Some(format!("{}，未保存导出文件", e.message));
        } else {
            stats.output_message = output.complete(stats.cancelled, &mut stats.errored);
        }
        let _ = on_done.send(stats);
        docs.end_search(req_id);
    });
    Ok(req_id)
}

/// Export the CanPanel-filtered frame set as a wide CSV (raw re-decode, spec §7.5).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_csv(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    doc_id: u64,
    input: Option<LineInput>,
    dbc_id: Option<u64>,
    source_kind: String,
    regex: Option<String>,
    filter: CanFilterJson,
    target_path: String,
    on_progress: Channel<CanExportProgress>,
    on_done: Channel<CanExportStatsJson>,
) -> Result<u64, IpcError> {
    run_can_export(
        state,
        app,
        doc_id,
        input,
        dbc_id,
        source_kind,
        regex,
        filter,
        target_path,
        on_progress,
        on_done,
        true,
    )
}

/// Export the CanPanel-filtered frame set as JSONL (one `FrameJson` per line).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_jsonl(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    doc_id: u64,
    input: Option<LineInput>,
    dbc_id: Option<u64>,
    source_kind: String,
    regex: Option<String>,
    filter: CanFilterJson,
    target_path: String,
    on_progress: Channel<CanExportProgress>,
    on_done: Channel<CanExportStatsJson>,
) -> Result<u64, IpcError> {
    run_can_export(
        state,
        app,
        doc_id,
        input,
        dbc_id,
        source_kind,
        regex,
        filter,
        target_path,
        on_progress,
        on_done,
        false,
    )
}

/// Shared skeleton for the two BLF export commands (CSV/JSONL).
#[allow(clippy::too_many_arguments)]
fn run_blf_export(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    path: String,
    dbc_id: Option<u64>,
    filter: CanFilterJson,
    target_path: String,
    on_progress: Channel<CanExportProgress>,
    on_done: Channel<CanExportStatsJson>,
    wide: bool,
) -> Result<u64, IpcError> {
    let (req_id, cancel) = state.begin_search();
    let fail = |e: IpcError| {
        state.end_search(req_id);
        e
    };
    let src = BlfSource::open(Path::new(&path)).map_err(|e| fail(IpcError::from_can(e)))?;
    let db_arc = crate::dbc_browser::requested_dbc(&state, dbc_id).map_err(fail)?;
    let target = PathBuf::from(target_path);
    let mut output = open_export_target(&state, u64::MAX, Path::new(&path), &target).map_err(fail)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut src = src;
        src.set_cancel(cancel.clone());
        let mut prog = |written: u64| {
            let _ = on_progress.send(CanExportProgress { written });
        };
        let mut stats = export_frames(
            &mut src,
            db_arc.as_deref(),
            &filter,
            &mut output.writer,
            &mut prog,
            &|| cancel.load(Ordering::Relaxed),
            wide,
        );
        if src.take_error().is_some() {
            stats.errored = true; // corrupt source after some rows were written
        }
        let mut stats: CanExportStatsJson = stats.into();
        stats.cancelled |= cancel.load(Ordering::Relaxed);
        if let Err(e) = reject_open_target(&app.state::<AppDocs>(), u64::MAX, &target) {
            stats.errored = true;
            stats.output_message = Some(e.message);
        } else {
            stats.output_message = output.complete(stats.cancelled, &mut stats.errored);
        }
        let _ = on_done.send(stats);
        app.state::<AppDocs>().end_search(req_id);
    });
    Ok(req_id)
}

/// Export a BLF's filtered frames as a wide CSV (DBC signal columns).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // IPC args: path/dbc/filter/sink/channels
pub fn can_export_blf_csv(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    path: String,
    dbc_id: Option<u64>,
    filter: CanFilterJson,
    target_path: String,
    on_progress: Channel<CanExportProgress>,
    on_done: Channel<CanExportStatsJson>,
) -> Result<u64, IpcError> {
    run_blf_export(
        state,
        app,
        path,
        dbc_id,
        filter,
        target_path,
        on_progress,
        on_done,
        true,
    )
}

/// Export a BLF's filtered frames as JSONL (one object per frame).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // IPC args: path/dbc/filter/sink/channels
pub fn can_export_blf_jsonl(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    path: String,
    dbc_id: Option<u64>,
    filter: CanFilterJson,
    target_path: String,
    on_progress: Channel<CanExportProgress>,
    on_done: Channel<CanExportStatsJson>,
) -> Result<u64, IpcError> {
    run_blf_export(
        state,
        app,
        path,
        dbc_id,
        filter,
        target_path,
        on_progress,
        on_done,
        false,
    )
}

/// Ask an in-flight `export_csv`/`export_jsonl` to stop (shared cancel registry).
#[tauri::command]
pub fn export_can_cancel(
    state: tauri::State<'_, AppDocs>,
    request_id: u64,
) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

// ---- Crash-recovery shadow store + minimal config switch (M3 B1) ------------

/// LumeLog's config root: `<app_config>/LumeLog`.
fn recovery_root(app: &AppHandle) -> Result<std::path::PathBuf, IpcError> {
    let base = app
        .path()
        .app_config_dir()
        .map_err(|e| IpcError::new("io", format!("no config dir: {e}")))?;
    Ok(base.join("LumeLog"))
}

fn recovery_dir(app: &AppHandle) -> Result<std::path::PathBuf, IpcError> {
    Ok(recovery_root(app)?.join("recovery"))
}

pub(crate) fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, IpcError> {
    Ok(recovery_root(app)?.join("config.toml"))
}

/// Current `recovery_enabled` (missing/unreadable config -> true).
fn recovery_enabled_now(app: &AppHandle) -> bool {
    let text = crate::config::load(app).unwrap_or_default();
    crate::recovery::read_recovery_enabled(&text)
}

/// Persist a dirty doc's shadow (no-op when recovery is disabled).
#[tauri::command]
pub async fn recovery_save(
    app: AppHandle,
    path: String,
    encoding: String,
    eol: String,
    text: String,
) -> Result<(), IpcError> {
    if !recovery_enabled_now(&app) {
        return Ok(()); // defence in depth; the front-end also gates scheduling
    }
    let dir = recovery_dir(&app)?;
    let saved_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let meta = crate::recovery::RecoveryMeta {
        path,
        encoding,
        eol,
        saved_at_ms,
    };
    tauri::async_runtime::spawn_blocking(move || crate::recovery::write_shadow(&dir, &meta, &text))
        .await.map_err(|e| IpcError::new("io", format!("恢复写入任务异常：{e}")))?
        .map_err(|e| IpcError::new("io", format!("write shadow: {e}")))
}

/// List recoverable shadows (empty when recovery is disabled).
#[tauri::command]
pub fn recovery_list(app: AppHandle) -> Result<Vec<crate::recovery::RecoveryEntry>, IpcError> {
    if !recovery_enabled_now(&app) {
        return Ok(Vec::new());
    }
    Ok(crate::recovery::list_shadows(&recovery_dir(&app)?))
}

/// Load one shadow's text + metadata.
#[tauri::command]
pub async fn recovery_load(
    app: AppHandle,
    path: String,
) -> Result<crate::recovery::RecoveryContent, IpcError> {
    let dir = recovery_dir(&app)?;
    let (meta, text) = tauri::async_runtime::spawn_blocking(move || crate::recovery::read_shadow(&dir, &path))
        .await.map_err(|e| IpcError::new("io", format!("恢复读取任务异常：{e}")))?
        .map_err(|e| IpcError::new("io", format!("read shadow: {e}")))?;
    Ok(crate::recovery::RecoveryContent {
        path: meta.path,
        encoding: meta.encoding,
        eol: meta.eol,
        text,
    })
}

/// Delete a shadow (idempotent: a missing file is fine; other I/O errors surface).
#[tauri::command]
pub fn recovery_discard(app: AppHandle, path: String) -> Result<(), IpcError> {
    crate::recovery::discard_shadow(&recovery_dir(&app)?, &path)
        .map_err(|e| IpcError::new("io", format!("discard shadow: {e}")))
}

/// Read the minimal config switch.
#[tauri::command]
pub fn recovery_enabled(app: AppHandle) -> Result<bool, IpcError> {
    Ok(recovery_enabled_now(&app))
}

/// Write `recovery_enabled` into `config.toml`, preserving other keys.
#[tauri::command]
pub async fn recovery_set_enabled(app: AppHandle, enabled: bool) -> Result<(), IpcError> {
    crate::config::update(app, move |text| {
        Ok((crate::recovery::set_recovery_enabled(text, enabled)?, ()))
    })
    .await
}

#[cfg(test)]
mod reload_tests {
    use super::*;

    #[test]
    fn remembered_encoding_is_used_before_the_first_index_step() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        // U+0A00 has an LF byte but is not a line break.
        for unit in "一\u{0a00}二\r\n三".encode_utf16() {
            file.write_all(&unit.to_le_bytes()).unwrap();
        }
        file.flush().unwrap();
        let mut doc = open_for_index(file.path(), Some("UTF-16 LE")).unwrap();
        assert_eq!(doc.encoding(), EncodingLabel::Utf16Le);
        assert_eq!(doc.indexed_bytes(), 0);
        while !doc.index_step(3).unwrap().done {}
        assert_eq!(doc.line_count(), 2);
        assert_eq!(doc.chunk_at(1, 1).unwrap().text, "三");
        assert!(open_for_index(file.path(), Some("bogus")).is_err());
        assert!(open_for_index(file.path(), None).is_ok());
    }

    #[test]
    fn reload_after_external_rewrite() {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(b"a\nb\nc\n").unwrap();
        f.flush().unwrap();
        let path = f.path().to_path_buf();
        let state = AppDocs::default();
        let id = state.insert(DocFile::open(&path, 1 << 20).unwrap());

        // External rewrite: five lines.
        {
            let mut w = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&path)
                .unwrap();
            w.write_all(b"1\n2\n3\n4\n5").unwrap(); // no trailing \n -> 5 lines
            w.flush().unwrap();
        }

        let info = reload_doc(&state, id, None).unwrap();
        assert!(state.finish_reload(id, info.revision, true));
        assert_eq!(info.total_lines, Some(5));
        let text = {
            let arc = state.get(id).unwrap();
            let mut d = arc.lock().unwrap();
            d.chunk_at(0, 5).unwrap().text
        };
        assert!(text.contains('5'), "{text}");
        let disk_len = std::fs::metadata(&path).unwrap().len();
        let snap_len = state.get(id).unwrap().lock().unwrap().disk_meta().0;
        assert_eq!(snap_len, disk_len, "snapshot refreshed after reload");
    }

    #[test]
    fn git_merge_requires_saving_the_selected_file_even_if_opened_by_alias() {
        let dir = tempfile::tempdir().unwrap();
        crate::gitinfo::git_init(dir.path()).unwrap();
        let path = dir.path().join("manual");
        let alias = dir.path().join("linked");
        std::fs::write(&path, "text").unwrap();
        std::fs::hard_link(&path, &alias).unwrap();
        let state = AppDocs::default();
        let id = state.insert(DocFile::open(&alias, 1 << 20).unwrap());
        git_require_saved(&state, dir.path(), "manual", &[]).unwrap();
        git_require_saved(&state, dir.path(), "other", &[id]).unwrap();
        for name in ["manual", "linked"] {
            let err = git_require_saved(&state, dir.path(), name, &[id]).unwrap_err();
            assert!(err.starts_with("[git_dirty]"), "{err}");
        }
    }

    #[test]
    fn saving_a_conflicted_copy_cannot_point_back_to_either_original() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("opened.log");
        let preserve = dir.path().join("target.log");
        std::fs::write(&source, "source").unwrap();
        std::fs::write(&preserve, "conflicting").unwrap();
        let alias = dir.path().join("alias.log");
        std::fs::hard_link(&preserve, &alias).unwrap();
        for target in [None, Some(&alias), Some(&source), Some(&preserve)] {
            let error = check_copy_target(&source, &preserve, target.map(PathBuf::as_path)).unwrap_err();
            assert_eq!(error.code, "invalid_argument");
        }
        check_copy_target(&source, &preserve, Some(&dir.path().join("new.txt"))).unwrap();
        assert!(check_copy_target(Path::new(""), &preserve, Some(&alias)).is_err());
    }

    #[test]
    fn save_prompt_carries_a_version_and_rejects_unconfirmed_force() {
        let dir = tempfile::tempdir().unwrap();
        let saved = dir.path().join("device.log");
        std::fs::write(&saved, "old").unwrap();
        let mut doc = DocFile::open(&saved, 1024).unwrap();
        let rev = Some(doc.revision());
        let mut opts = SaveOptions {
            path: Some(saved.clone()), encoding: EncodingLabel::Gbk, eol: EolStyle::Lf,
            overwrite_policy: OverwritePolicy::SafetyConfirm,
        };
        let prompt = save_document(5, &mut doc, "🚘", &opts, rev, None).unwrap_err();
        assert_eq!(prompt.code, "unmappable");
        let json = serde_json::to_value(&prompt).unwrap();
        assert_eq!(json["confirmation"].as_str().unwrap().len(), 16);
        assert_eq!(json["loss"]["count"], 1);
        assert_eq!(json["loss"]["characters"], "🚘");
        assert_ne!(json["loss"]["utf8Confirmation"], json["confirmation"]);
        opts.overwrite_policy = OverwritePolicy::Force;
        let abort = save_document(5, &mut doc, "🚘", &opts, rev, None).unwrap_err();
        assert_eq!(abort.code, "invalid_argument");
        assert!(serde_json::to_value(&abort).unwrap().get("confirmation").is_none());
        std::fs::write(&saved, "another").unwrap();
        let abort = save_document(5, &mut doc, "🚘", &opts, rev, prompt.confirmation.as_deref()).unwrap_err();
        assert!(abort.message.contains("停止覆盖"));
        assert_eq!(std::fs::read(&saved).unwrap(), b"another");
        opts.overwrite_policy = OverwritePolicy::SafetyConfirm;
        let prompt = save_document(5, &mut doc, "🚘", &opts, rev, None).unwrap_err();
        assert_eq!(prompt.code, "conflict");
        assert!(prompt.detail.unwrap().contains("1 处"));
        opts.overwrite_policy = OverwritePolicy::Force;
        let report = save_document(5, &mut doc, "🚘", &opts, rev, prompt.confirmation.as_deref()).unwrap();
        assert!(report.conflict);
        assert_eq!(report.replace_count, 1);
        assert_eq!(std::fs::read(&saved).unwrap(), b"?");
    }

    #[test]
    fn draft_needs_a_name_and_becomes_a_regular_file_after_saving() {
        let mut doc = DocFile::draft("电流\t2\n电压\t12", 1024).unwrap();
        assert!(doc.is_draft());
        assert_eq!(doc.line_count(), 2);
        assert_eq!(doc.chunk_at(1, 1).unwrap().text, "电压\t12");
        let original = doc.revision();
        let mut opts = SaveOptions {
            path: None, encoding: EncodingLabel::Utf8Bom, eol: EolStyle::Crlf,
            overwrite_policy: OverwritePolicy::SafetyConfirm,
        };
        let err = save_document(5, &mut doc, "", &opts, None, None).unwrap_err();
        assert_eq!(err.code, "invalid_argument");
        let dir = tempfile::tempdir().unwrap();
        let saved = dir.path().join("测量.tsv");
        opts.path = Some(saved.clone());
        let report = save_document(5, &mut doc, "A\tB\n", &opts, Some(original), None).unwrap();
        assert_ne!(original, report.info.revision);
        assert!(!doc.is_draft());
        assert_eq!(doc.path(), saved);
        assert_eq!(std::fs::read(&saved).unwrap(), b"\xef\xbb\xbfA\tB\r\n");
        opts.path = None;
        save_document(5, &mut doc, "C", &opts, Some(report.info.revision), None).unwrap();
        assert_eq!(std::fs::read(&saved).unwrap(), b"\xef\xbb\xbfC");
        assert!(DocFile::draft("too long", 4).is_err());
    }

    #[test]
    fn save_as_retains_codec_and_returns_the_new_disk_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original.txt");
        let copy = dir.path().join("saved.log");
        std::fs::write(&original, "old").unwrap();
        let mut doc = DocFile::open(&original, 1024).unwrap();
        let previous = doc.revision();
        let opts = SaveOptions {
            path: Some(copy.clone()),
            encoding: EncodingLabel::Gbk,
            eol: EolStyle::Mixed,
            overwrite_policy: OverwritePolicy::SafetyConfirm,
        };
        let report = save_document(7, &mut doc, "ASCII\nonly", &opts, Some(previous), None).unwrap();
        assert_ne!(previous, report.info.revision);
        assert_eq!(report.info.revision, doc.revision());
        assert_eq!(report.info.encoding, "GBK");
        assert_eq!(report.info.eol, "crlf");
        assert_eq!(report.info.size, 11);
        assert_eq!(report.info.total_lines, Some(2));
        assert_eq!(doc.path(), copy);
        assert_eq!(doc.encoding(), EncodingLabel::Gbk);
        assert_eq!(std::fs::read(&original).unwrap(), b"old");
        assert_eq!(std::fs::read(&copy).unwrap(), b"ASCII\r\nonly");
    }

    #[test]
    fn mounted_tabs_are_reused_across_aliases_but_not_stale_webview_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original.txt");
        let alias = dir.path().join("alias.txt");
        std::fs::write(&original, "text").unwrap();
        std::fs::hard_link(&original, &alias).unwrap();
        let state = AppDocs::default();
        let id = state.insert(DocFile::open(&original, 1024).unwrap());
        assert_eq!(mounted_document(&state, &alias, &[id]).unwrap().doc_id, id);
        assert!(mounted_document(&state, &original, &[]).is_none());
        let info = reload_doc(&state, id, Some(EncodingLabel::Gbk)).unwrap();
        assert!(state.finish_reload(id, info.revision, true));
        assert_eq!(info.encoding, "GBK");
    }

    #[test]
    fn editing_during_reload_restores_analysis_and_keeps_the_conflict_guard() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reload.txt");
        std::fs::write(&path, "before\r\n").unwrap();
        let docs = AppDocs::default();
        let doc = DocFile::open_with_encoding(&path, 4096, EncodingLabel::Gbk).unwrap();
        let before = doc.revision();
        let id = docs.insert(doc);
        let arc = docs.get(id).unwrap();
        std::fs::write(&path, "来自磁盘\n").unwrap();
        let next = reload_doc(&docs, id, Some(EncodingLabel::Utf8)).unwrap();
        assert_eq!(arc.lock().unwrap().revision(), next.revision);
        assert!(docs.finish_reload(id, next.revision, false));
        assert_eq!(arc.lock().unwrap().revision(), before);
        assert_eq!(arc.lock().unwrap().encoding(), EncodingLabel::Gbk);
        let input = LineInput { revision: before, encoding: "GBK".into(), text: Some("new edit".into()) };
        let _source = DocLines::capture(arc.clone(), Some(input), None).unwrap();
        let opts = SaveOptions {
            path: Some(path.clone()), encoding: EncodingLabel::Gbk, eol: EolStyle::Crlf,
            overwrite_policy: OverwritePolicy::SafetyConfirm,
        };
        let conflict = save_document(id, &mut arc.lock().unwrap(), "new edit", &opts, Some(before), None).unwrap_err();
        assert_eq!(conflict.code, "conflict");
        assert!(conflict.confirmation.is_some());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "来自磁盘\n");
    }

    #[test]
    fn finishing_reload_requires_the_matching_live_revision() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::open(file.path(), 4096).unwrap());
        let first = reload_doc(&docs, id, None).unwrap();
        assert!(reload_doc(&docs, id, None).is_err());
        assert!(!docs.finish_reload(id, first.revision + 1, false));
        assert!(docs.finish_reload(id, first.revision, true));
        let next = reload_doc(&docs, id, None).unwrap();
        assert!(!docs.finish_reload(id, first.revision, false));
        assert!(docs.finish_reload(id, next.revision, false));
        assert_eq!(docs.get(id).unwrap().lock().unwrap().revision(), first.revision);
        assert!(!docs.finish_reload(id, next.revision, true));
        let closed = reload_doc(&docs, id, None).unwrap();
        assert!(docs.remove(id));
        assert!(!docs.finish_reload(id, closed.revision, false));
        assert!(docs.ids().is_empty());
    }

    #[test]
    fn a_newer_save_or_recode_wins_over_a_late_reload_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("reload.txt");
        std::fs::write(&path, "before").unwrap();
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::open(&path, 4096).unwrap());
        let arc = docs.get(id).unwrap();
        let next = reload_doc(&docs, id, None).unwrap();
        let opts = SaveOptions {
            path: None, encoding: EncodingLabel::Utf8, eol: EolStyle::Lf,
            overwrite_policy: OverwritePolicy::SafetyConfirm,
        };
        let saved = save_document(id, &mut arc.lock().unwrap(), "saved", &opts, Some(next.revision), None).unwrap();
        assert!(!docs.finish_reload(id, next.revision, false));
        assert_eq!(arc.lock().unwrap().revision(), saved.info.revision);
        assert_eq!(std::fs::read(&path).unwrap(), b"saved");
        let next = reload_doc(&docs, id, Some(EncodingLabel::Utf8)).unwrap();
        arc.lock().unwrap().set_encoding(EncodingLabel::Gbk).unwrap();
        assert!(!docs.finish_reload(id, next.revision, false));
        assert_eq!(arc.lock().unwrap().encoding(), EncodingLabel::Gbk);
        assert!(!docs.begin_reload(id, (next.revision, EncodingLabel::Utf8), DocFile::open(&path, 4096).unwrap()));
    }

    #[test]
    fn reload_unknown_doc_is_unknown_doc() {
        let state = AppDocs::default();
        let err = reload_doc(&state, 42, None).unwrap_err();
        assert_eq!(err.code, "unknown_doc");
    }
}

#[cfg(test)]
mod tail_tests {
    use super::*;

    #[test]
    fn small_monitor_starts_without_an_editor_or_a_complete_index() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(b"line1\nline2").unwrap();
        let mut doc = open_for_index(file.path(), Some("GBK")).unwrap();
        assert_eq!(open_info(&doc, false).mode, "edit");
        let monitor = open_info(&doc, true);
        assert_eq!(monitor.mode, "readonly");
        assert!(monitor.can_edit);
        assert_eq!(monitor.encoding, "GBK");
        assert_eq!(monitor.total_lines, None);
        assert_eq!(doc.indexed_bytes(), 0);
        while !doc.index_step(2).unwrap().done {}
        assert_eq!(open_info(&doc, true).total_lines, Some(2));
    }

    #[test]
    fn empty_monitor_reopens_first_bytes_to_detect_the_real_encoding() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let doc = open_for_index(file.path(), None).unwrap();
        let monitor = open_info(&doc, true);
        assert_eq!(monitor.mode, "readonly");
        assert_eq!(monitor.total_lines, Some(1));
        let docs = AppDocs::default();
        let id = docs.insert(doc);
        assert!(!tail_append(&docs, id).unwrap().rotated);
        std::fs::write(file.path(), b"\xff\xfeA\0\n\0B\0").unwrap();
        assert!(tail_append(&docs, id).unwrap().rotated);
        let info = reload_doc(&docs, id, None).unwrap();
        assert_eq!(info.encoding, EncodingLabel::Utf16Le.as_str());
        assert_eq!(info.total_lines, Some(2));
        assert!(docs.finish_reload(id, info.revision, true));
        assert_eq!(docs.get(id).unwrap().lock().unwrap().text_at(1, 1).unwrap().text, "B");
    }

    #[test]
    fn tail_append_grows_then_no_change() {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(b"a\n").unwrap();
        f.flush().unwrap();
        let path = f.path().to_path_buf();
        let state = AppDocs::default();
        let id = state.insert(DocFile::open(&path, 1 << 20).unwrap());

        {
            let mut w = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            w.write_all(b"b\nc").unwrap();
            w.flush().unwrap();
        }
        let r = tail_append(&state, id).unwrap();
        assert_eq!(r.revision, state.get(id).unwrap().lock().unwrap().revision());
        assert!(!r.rotated);
        assert!(r.can_edit);
        assert_eq!(r.lines_added, 1);
        assert_eq!(r.total_lines, 3);
        assert_eq!(r.size, std::fs::metadata(&path).unwrap().len());

        let again = tail_append(&state, id).unwrap();
        assert!(!again.rotated);
        assert_eq!(r.revision, again.revision);
        assert_eq!(again.lines_added, 0);
        assert_eq!(again.total_lines, 3);
    }

    #[test]
    fn tail_append_unknown_doc() {
        let state = AppDocs::default();
        assert_eq!(tail_append(&state, 9).unwrap_err().code, "unknown_doc");
    }
}

// ---- MF4 measurement sessions (Roadmap-4 increment 1) ----------------------

#[tauri::command]
pub async fn mf4_open(
    window: tauri::WebviewWindow, workspace: u64, path: String,
) -> Result<Mf4InfoJson, IpcError> {
    let owner = Owner::new(&window, workspace)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = crate::mf4::open_session(&app.state(), Path::new(&path))?;
        owner.asset(&app, Asset::Mf4(info.id))?;
        Ok(info)
    }).await.map_err(|e| IpcError::new("io", format!("测量文件打开失败：{e}")))?
}

#[tauri::command]
pub fn mf4_close(window: tauri::WebviewWindow, id: u64) -> Result<(), IpcError> {
    workspace::close_asset(&window, Asset::Mf4(id));
    Ok(())
}

#[tauri::command]
pub fn mf4_channels(
    state: tauri::State<'_, Mf4Sessions>,
    id: u64,
    query: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Mf4ChannelsPage, IpcError> {
    crate::mf4::list_channels(&state, id, query.as_deref(), limit.unwrap_or(500), offset.unwrap_or(0))
}

/// One page of the MF4 record table (`sort` is `timeAsc`/`timeDesc`).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // window + paging in one shot
pub fn mf4_records(
    state: tauri::State<'_, Mf4Sessions>,
    id: u64,
    channels: Vec<u32>,
    from_sec: Option<f64>,
    to_sec: Option<f64>,
    sort: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<crate::mf4::Mf4RecordsJson, IpcError> {
    crate::mf4::records(
        &state,
        id,
        &channels,
        from_sec,
        to_sec,
        sort.as_deref().unwrap_or("timeAsc"),
        limit.unwrap_or(500),
        offset.unwrap_or(0),
    )
}

#[tauri::command]
pub fn mf4_summary(
    state: tauri::State<'_, Mf4Sessions>,
    id: u64,
) -> Result<Mf4SummaryJson, IpcError> {
    crate::mf4::summary(&state, id)
}

/// Stream the selected channels/window to CSV; `mf4_export_cancel` stops it.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // session + selection + window + sink
pub fn mf4_export_csv(
    state: tauri::State<'_, Mf4Sessions>,
    docs: tauri::State<'_, AppDocs>,
    app: AppHandle,
    id: u64,
    channels: Vec<u32>,
    from_sec: Option<f64>,
    to_sec: Option<f64>,
    target_path: String,
    on_progress: Channel<Mf4ExportProgress>,
    on_done: Channel<Mf4ExportStats>,
) -> Result<u64, IpcError> {
    if channels.is_empty() {
        return Err(IpcError::new("invalid_argument", "请先勾选至少一个通道"));
    }
    let source = {
        let session = state
            .get(id)
            .ok_or_else(|| IpcError::new("unknown_mf4", format!("no measurement session {id}")))?;
        let guard = session.lock().unwrap_or_else(|p| p.into_inner());
        guard.path.clone()
    };
    let target = PathBuf::from(&target_path);
    if same_path(&source, &target) {
        return Err(IpcError::new(
            "invalid_argument",
            "输出文件不能是测量文件本身",
        ));
    }
    let (req_id, cancel) = docs.begin_search();
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<Mf4Sessions>();
        let cancel_fn = Arc::new(move || cancel.load(Ordering::Relaxed));
        let mut prog = |n: u64| {
            let _ = on_progress.send(Mf4ExportProgress { written: n });
        };
        let stats = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crate::mf4::export_csv(
                &sessions,
                id,
                &channels,
                from_sec,
                to_sec,
                &target,
                &mut prog,
                cancel_fn,
            )
        }))
        .unwrap_or(Mf4ExportStats {
            output_message: None,
            written: 0,
            cancelled: false,
            errored: true,
        });
        let _ = on_done.send(stats);
        app.state::<AppDocs>().end_search(req_id);
    });
    Ok(req_id)
}

#[tauri::command]
pub fn mf4_export_cancel(
    state: tauri::State<'_, AppDocs>,
    request_id: u64,
) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

/// Downsampled min/max envelope for the waveform view.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // selection + window + bucket budget
pub fn mf4_series(
    state: tauri::State<'_, Mf4Sessions>,
    id: u64,
    channels: Vec<u32>,
    from_sec: Option<f64>,
    to_sec: Option<f64>,
    buckets: Option<u32>,
) -> Result<crate::mf4::Mf4SeriesJson, IpcError> {
    crate::mf4::series(
        &state,
        id,
        &channels,
        from_sec,
        to_sec,
        buckets.unwrap_or(2000),
    )
}

// ---- scripts (Roadmap-3) ---------------------------------------------------

#[tauri::command]
pub fn script_list(app: AppHandle) -> Result<Vec<crate::script::ScriptEntry>, IpcError> {
    list_scripts_in(&scripts_dir(&app)?)
}

#[tauri::command]
pub fn script_read(app: AppHandle, name: String) -> Result<crate::script::ScriptSource, IpcError> {
    read_script_in(&scripts_dir(&app)?, &name)
}

#[tauri::command]
pub fn script_write(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    name: String,
    text: String,
    expected: Option<String>,
) -> Result<String, IpcError> {
    crate::script::validate_name(&name)?;
    let dir = scripts_dir(&app)?;
    reject_open_target(&state, u64::MAX, &dir.join(&name))?;
    write_script_in(&dir, &name, &text, expected.as_deref())
}

#[tauri::command]
pub fn script_delete(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    name: String,
    expected: String,
) -> Result<(), IpcError> {
    crate::script::validate_name(&name)?;
    let dir = scripts_dir(&app)?;
    reject_open_target(&state, u64::MAX, &dir.join(&name))?;
    delete_script_in(&dir, &name, &expected)
}

/// Run a script over the document's lines into `target_path`; cancel with
/// `script_cancel`. Console/progress stream on channels, final stats on `on_done`.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // IPC args: doc/code/target/3 channels
pub fn script_run(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    doc_id: u64,
    input: Option<LineInput>,
    code: String,
    target_path: String,
    on_console: Channel<ScriptConsole>,
    on_progress: Channel<ScriptProgress>,
    on_done: Channel<ScriptStats>,
) -> Result<u64, IpcError> {
    let (req_id, cancel) = state.begin_search();
    let fail = |e: IpcError| {
        state.end_search(req_id);
        e
    };
    let doc_arc = match state.get(doc_id) {
        Some(a) => a,
        None => return Err(fail(IpcError::new("unknown_doc", format!("no document {doc_id}")))),
    };
    let lines = DocLines::capture(doc_arc, input, Some(cancel.clone())).map_err(fail)?;
    crate::script::check_script_size(code.len()).map_err(fail)?;
    let target = PathBuf::from(&target_path);
    let scripts = scripts_dir(&app).map_err(fail)?;
    if target.parent().is_some_and(|p| same_path(p, &scripts))
        && target.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("js"))
    {
        return Err(fail(IpcError::new("invalid_argument", "输出文件不能覆盖脚本库中的脚本")));
    }
    reject_open_target(&state, doc_id, &target).map_err(fail)?;
    if same_path(lines.path(), &target) {
        return Err(fail(IpcError::new(
            "invalid_argument",
            "输出文件不能是源文档本身",
        )));
    }
    // Tauri's JoinHandle has no synchronous result; the worker always answers
    // via `on_done` + `end_search`, and panics are caught above.
    let _handle = tauri::async_runtime::spawn_blocking(move || {
        let cancel_fn = Arc::new(move || cancel.load(Ordering::Relaxed));
        let mut console = |m| {
            let _ = on_console.send(m);
        };
        let mut prog = |p| {
            let _ = on_progress.send(p);
        };
        // A panic inside the runner must still release the cancel registration
        // and answer the front end, or the modal stays locked forever.
        let stats = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_script(lines, &code, &target,
                || reject_open_target(&app.state::<AppDocs>(), u64::MAX, &target),
                &mut console, &mut prog, cancel_fn)
        }))
        .unwrap_or_else(|_| ScriptStats {
            error: Some("脚本运行器内部异常".into()),
            ..Default::default()
        });
        let _ = on_done.send(stats);
        app.state::<AppDocs>().end_search(req_id);
    });
    Ok(req_id)
}

#[tauri::command]
pub fn script_cancel(state: tauri::State<'_, AppDocs>, request_id: u64) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

// ---- parser plugins (increment 2) --------------------------------------------

/// Return a cancellable job id before any disk reads or sandbox setup.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn parser_run(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    doc_id: u64,
    input: Option<LineInput>,
    plugin: crate::plugins::builtin::Request,
    on_batch: Channel<crate::plugins::builtin::Frame>,
    on_console: Channel<crate::script::ScriptConsole>,
    on_done: Channel<crate::plugins::ParserStats>,
) -> Result<u64, IpcError> {
    let doc = state.get(doc_id)
        .ok_or_else(|| IpcError::new("unknown_doc", format!("no document {doc_id}")))?;
    let (req_id, cancel) = state.begin_search();
    let _handle = tauri::async_runtime::spawn_blocking(move || {
        let flag = cancel.clone();
        let cancel_fn = Arc::new(move || flag.load(Ordering::Relaxed));
        let mut batch = |rows| {
            if on_batch.send(rows).is_err() { cancel.store(true, Ordering::Relaxed); }
        };
        let mut console = |m| {
            let _ = on_console.send(m);
        };
        // A panic inside the runner must still release the cancel registration
        // and answer the front end, or the dock stays locked forever.
        let stats = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let capture = crate::plugins::plugins_dir(&app).and_then(|dir| {
                DocLines::capture(doc, input, Some(cancel.clone())).map(|lines| (dir, lines))
            });
            match capture {
                Ok((dir, lines)) => plugin.run(&dir, lines, &mut batch, &mut console, cancel_fn),
                Err(e) => crate::plugins::ParserStats {
                    error: Some(e.message),
                    ..Default::default()
                },
            }
        }))
        .unwrap_or_else(|_| crate::plugins::ParserStats {
            error: Some("解析运行器内部异常".into()),
            ..Default::default()
        });
        let _ = on_done.send(stats);
        app.state::<AppDocs>().end_search(req_id);
    });
    Ok(req_id)
}

#[tauri::command]
pub fn parser_cancel(state: tauri::State<'_, AppDocs>, request_id: u64) -> Result<(), IpcError> {
    if state.cancel(request_id) {
        Ok(())
    } else {
        Err(IpcError::new(
            "unknown_request",
            format!("no in-flight job {request_id}"),
        ))
    }
}

// ---- document viewers (doc-viewer increment 1: xlsx / docx) ------------------

type ViewerState<'a> = tauri::State<'a, Arc<Mutex<crate::viewers::ViewerSessions>>>;

fn lock_viewers<'a>(
    state: &'a ViewerState<'a>,
) -> std::sync::MutexGuard<'a, crate::viewers::ViewerSessions> {
    state.lock().unwrap_or_else(|p| p.into_inner())
}

#[tauri::command]
pub async fn viewer_open(
    window: tauri::WebviewWindow, workspace: u64, path: String,
) -> Result<crate::viewers::ViewerInfoJson, IpcError> {
    let owner = Owner::new(&window, workspace)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = lock_viewers(&app.state()).open(Path::new(&path))?;
        owner.asset(&app, Asset::Viewer(info.id))?;
        Ok(info)
    }).await.map_err(|e| IpcError::new("io", format!("查看文件失败：{e}")))?
}

#[tauri::command]
pub fn viewer_rows(
    state: ViewerState<'_>,
    id: u64,
    sheet_index: usize,
    from_row: u64,
    limit: u32,
) -> Result<crate::viewers::ViewerPageJson, IpcError> {
    lock_viewers(&state).rows(id, sheet_index, from_row, limit)
}

#[tauri::command]
pub async fn viewer_close(window: tauri::WebviewWindow, id: u64) -> Result<bool, IpcError> {
    tauri::async_runtime::spawn_blocking(move || workspace::close_asset(&window, Asset::Viewer(id)))
        .await.map_err(|e| IpcError::new("io", format!("关闭查看文件失败：{e}")))
}

/// CSV/TXT export. Sync logic in an async command (spawn_blocking) so a large
/// sheet never stalls the IPC thread.
#[tauri::command]
pub async fn viewer_export_csv(
    state: ViewerState<'_>,
    id: u64,
    sheet_index: usize,
    target_path: String,
) -> Result<crate::viewers::ViewerExportStats, IpcError> {
    let sessions = Arc::clone(&state);
    let target = PathBuf::from(&target_path);
    tauri::async_runtime::spawn_blocking(move || {
        let mut s = sessions.lock().unwrap_or_else(|p| p.into_inner());
        s.export(id, sheet_index, &target)
    })
    .await
    .map_err(|e| IpcError::new("io", format!("导出任务失败：{e}")))?
}

/// Raw PDF bytes for the frontend renderer (pdf.js `getDocument({data})`).
/// A binary `Response`, not a JSON number array — 64MB must not inflate 33%.
#[tauri::command]
pub fn viewer_pdf_bytes(
    state: ViewerState<'_>,
    id: u64,
) -> Result<tauri::ipc::Response, IpcError> {
    let sessions = lock_viewers(&state);
    let session = sessions
        .get(id)
        .ok_or_else(|| IpcError::new("unknown_request", format!("no viewer session {id}")))?;
    let path = session.pdf_path()?;
    let bytes = std::fs::read(path).map_err(|e| IpcError::new("io", format!("读取 PDF 失败：{e}")))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod script_cmd_tests {
    use super::*;

    #[test]
    fn same_path_compares_canonicalized() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.log");
        std::fs::write(&a, b"x").unwrap();
        assert!(same_path(&a, &a));
        let alias = dir.path().join("alias.log");
        std::fs::hard_link(&a, &alias).unwrap();
        assert!(same_path(&a, &alias));
        assert!(!same_path(&a, &dir.path().join("b.log")));
    }
}

#[cfg(test)]
mod filter_run_tests {
    use super::*;
    use lumelog_core::filter::{LineFilter, ScanOptions};

    // Keep the original IPC contract tests against the actual streamed scanner.
    fn scan_filter(
        lines: impl Iterator<Item = Line>, lf: &LineFilter, emit: &mut dyn FnMut(Vec<LineHit>),
        cancelled: &dyn Fn() -> bool, cap: usize,
    ) -> FilterStats {
        let text: String = lines.map(|(_, s)| s + "\n").collect();
        let options = ScanOptions { highlight_limit: cap, ..Default::default() };
        let stats = lf.scan_text(&text, options, |r| {
            emit(vec![LineHit { line: r.line, ranges: r.ranges.into_iter().map(Into::into).collect() }]);
            Ok(())
        }, |_| {}, cancelled).unwrap();
        FilterStats { kept: stats.matched, scanned: stats.scanned, truncated: stats.truncated }
    }
    use lumelog_core::filter::{CondKind, CondMode, CondSpec, TimeFormat, TimeSpec};

    fn lines(text: &str) -> Vec<Line> {
        text.lines()
            .enumerate()
            .map(|(i, l)| ((i as u64) + 1, l.to_string()))
            .collect()
    }
    fn make_filter(includes: &[(&str, bool)], excludes: &[&str], case: bool) -> LineFilter {
        let mut specs: Vec<CondSpec> = Vec::new();
        for (t, rx) in includes {
            specs.push(CondSpec {
                mode: CondMode::Include,
                kind: if *rx { CondKind::Regex } else { CondKind::Literal },
                text: (*t).to_string(),
            });
        }
        for t in excludes {
            specs.push(CondSpec {
                mode: CondMode::Exclude,
                kind: CondKind::Literal,
                text: (*t).to_string(),
            });
        }
        LineFilter::build(specs, case, None, None).unwrap()
    }

    #[test]
    fn scan_filter_and_keeps_correct_lines() {
        let lf = make_filter(&[("ERROR", false)], &["debug"], true);
        let mut got: Vec<LineHit> = Vec::new();
        let stats = scan_filter(
            lines("ERROR a\ndebug b\nERROR c").into_iter(),
            &lf,
            &mut |b| got.extend(b),
            &|| false,
            usize::MAX,
        );
        assert_eq!(stats.kept, 2);
        assert_eq!(stats.scanned, 3);
        assert_eq!(
            got.iter().map(|h| h.line).collect::<Vec<_>>(),
            vec![0, 2],
            "0-based, debug-excluded"
        );
    }

    #[test]
    fn scan_filter_emits_cu16_ranges() {
        let lf = make_filter(&[("a", false)], &[], true);
        let mut got: Vec<LineHit> = Vec::new();
        scan_filter(
            lines("ba\n").into_iter(),
            &lf,
            &mut |b| got.extend(b),
            &|| false,
            usize::MAX,
        );
        assert_eq!(got[0].ranges[0].cu16_start, 1);
        assert_eq!(got[0].ranges[0].cu16_len, 1);
    }

    #[test]
    fn scan_filter_cancel_stops_early() {
        let lf = make_filter(&[("ERROR", false)], &[], true);
        let mut text = String::new();
        for _ in 0..10 {
            text.push_str("ERROR x\n");
        }
        let seen = std::cell::Cell::new(0u32);
        let mut got: Vec<LineHit> = Vec::new();
        let stats = scan_filter(
            lines(&text).into_iter(),
            &lf,
            &mut |b| got.extend(b),
            &|| {
                let c = seen.get();
                seen.set(c + 1);
                c >= 3
            },
            usize::MAX,
        );
        assert!(stats.kept < 10, "cancel stops early (kept {})", stats.kept);
        assert!(!got.is_empty(), "some hits emitted before cancel");
    }

    #[test]
    fn scan_filter_truncates_over_cap() {
        let lf = make_filter(&[("x", false)], &[], true);
        let mut got: Vec<LineHit> = Vec::new();
        let stats = scan_filter(
            lines("x\nx\nx\nx\n").into_iter(),
            &lf,
            &mut |b| got.extend(b),
            &|| false,
            2,
        );
        assert_eq!(stats.kept, 4);
        assert!(stats.truncated, "cap 2 over 4 range-bearing hits truncates");
        assert_eq!(got[0].ranges.len(), 1);
        assert_eq!(got[1].ranges.len(), 1);
        assert!(got[2].ranges.is_empty() && got[3].ranges.is_empty(), "later hits drop ranges");
    }

    #[test]
    fn scan_filter_line_range_degrade() {
        let lf = LineFilter::build(
            vec![CondSpec { mode: CondMode::Include, kind: CondKind::Literal, text: "x".into() }],
            true,
            None,
            Some((2, 3)),
        )
        .unwrap();
        let mut got: Vec<LineHit> = Vec::new();
        scan_filter(
            lines("x\nx\nx\nx").into_iter(),
            &lf,
            &mut |b| got.extend(b),
            &|| false,
            usize::MAX,
        );
        assert_eq!(
            got.iter().map(|h| h.line).collect::<Vec<_>>(),
            vec![1, 2],
            "only 1-based lines 2,3 survive (0-based 1,2)"
        );
    }

    #[test]
    fn scan_filter_time_axis_keeps_range() {
        let t = TimeSpec {
            extract: r"(?<ts>\d+)".to_string(),
            format: TimeFormat::EpochMillis,
            from: Some("2".into()),
            to: Some("3".into()),
            keep_when_no_ts: false,
        };
        let lf = LineFilter::build(vec![], true, Some(t), None).unwrap();
        let mut got: Vec<LineHit> = Vec::new();
        scan_filter(
            lines("ts=1\nts=2\nts=3\nts=4").into_iter(),
            &lf,
            &mut |b| got.extend(b),
            &|| false,
            usize::MAX,
        );
        assert_eq!(got.iter().map(|h| h.line).collect::<Vec<_>>(), vec![1, 2]);
    }
}

#[cfg(test)]
mod export_cmd_tests {
    use super::*;

    #[test]
    fn open_export_target_bad_path_is_io() {
        // An empty path cannot be created on any OS -> `io`, synchronously.
        let err = ExportFile::create(Path::new("source.log"), Path::new("")).unwrap_err();
        assert_eq!(err.code, "io");
    }

    #[test]
    fn open_export_target_creates_file() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.log");
        std::fs::write(&source, "original").unwrap();
        let p = dir.path().join("out.log");
        let docs = AppDocs::default();
        let id = docs.insert(DocFile::open_deferred(&source, 100).unwrap());
        let err = open_export_target(&docs, id, &source, &source).unwrap_err();
        assert_eq!(err.code, "invalid_argument");
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "original");
        let mut f = open_export_target(&docs, id, &source, &p).unwrap();
        assert!(!p.exists());
        f.writer.write_all(b"finished").unwrap();
        f.finish(false).unwrap();
        assert_eq!(std::fs::read_to_string(p).unwrap(), "finished");
    }

    #[test]
    fn can_export_stats_json_from_and_camel_case() {
        let json: CanExportStatsJson = crate::can_export::CanExportStats {
            written: 2,
            scanned: 5,
            cancelled: true,
            errored: false,
        }
        .into();
        let v = serde_json::to_value(&json).unwrap();
        assert_eq!(v.get("written").unwrap(), 2);
        assert_eq!(v.get("scanned").unwrap(), 5);
        assert_eq!(v.get("cancelled").unwrap(), true);
        assert_eq!(v.get("errored").unwrap(), false);
    }
}

/// Gather decoded text for a sparse, ascending set of 0-based line indices.
/// Each line is fetched in a bounded preview and stripped of its trailing
/// terminator exactly like the front end's `loadWindow` (`\n` then `\r`), so the
/// cu16 highlight ranges `filter_run` produced line up with this text
/// character-for-character. Only the requested lines are resident — never the
/// whole file (spec §3). Bounded by `MAX_CHUNK_LINES` per call.
fn gather_lines(doc: &mut DocFile, indices: &[u32]) -> Result<LineContentPayload, IpcError> {
    if indices.len() > MAX_CHUNK_LINES as usize {
        return Err(IpcError::new(
            "invalid_argument",
            format!(
                "too many lines requested ({} > {MAX_CHUNK_LINES})",
                indices.len()
            ),
        ));
    }
    let mut lines = Vec::with_capacity(indices.len());
    let mut invalid = 0usize;
    let budget = (PREVIEW_BYTES / indices.len().max(1)).min(PREVIEW_LINE_BYTES);
    for &idx in indices {
        let chunk = doc.preview_at(idx as usize, 1, budget).map_err(IpcError::from_core)?;
        invalid += chunk.invalid_count;
        let mut text = chunk.text;
        if text.ends_with('\n') {
            text.pop();
            if text.ends_with('\r') { text.pop(); }
        }
        lines.push(IndexedText {
            index: idx, text, source_bytes: chunk.clipped.first().map(|&(_, size)| size),
        });
    }
    Ok(LineContentPayload {
        lines,
        invalid_count: invalid as u64,
    })
}

/// Fetch the decoded text for the visible window of a filtered read-only list
/// (spec §3.2). The whole file is never resident: the front end requests only
/// the original line numbers currently shown, and text flows back over a
/// channel like `doc_chunk`.
#[tauri::command]
pub async fn doc_lines_at(
    state: tauri::State<'_, AppDocs>,
    doc_id: u64,
    indices: Vec<u32>,
    on_data: Channel<LineContentPayload>,
) -> Result<(), IpcError> {
    let doc_arc = match state.get(doc_id) {
        Some(a) => a,
        None => return Err(IpcError::new("unknown_doc", format!("no document {doc_id}"))),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut doc = doc_arc
            .lock()
            .map_err(|_| IpcError::new("io", "document mutex poisoned"))?;
        let payload = gather_lines(&mut doc, &indices)?;
        drop(doc);
        on_data.send(payload).map_err(|e| IpcError::new("io", e.to_string()))?;
        Ok(())
    }).await.map_err(|e| IpcError::new("io", format!("读取文档失败：{e}")))?
}

#[cfg(test)]
mod doc_lines_at_tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;

    fn doc_of(content: &str) -> (NamedTempFile, DocFile) {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(content.as_bytes()).unwrap();
        f.flush().unwrap();
        let doc = DocFile::open(f.path(), SIZE_LIMIT).unwrap();
        (f, doc)
    }

    #[test]
    fn gather_lines_returns_requested_subset() {
        let (_k, mut doc) = doc_of("a\nbb\nccc\n");
        let p = gather_lines(&mut doc, &[0, 2]).unwrap();
        assert_eq!(p.lines.len(), 2);
        assert_eq!(p.lines[0].index, 0);
        assert_eq!(p.lines[0].text, "a");
        assert_eq!(p.lines[1].index, 2);
        assert_eq!(p.lines[1].text, "ccc", "terminator stripped, original index kept");
    }

    #[test]
    fn gather_lines_strips_crlf() {
        let (_k, mut doc) = doc_of("one\r\ntwo\r\n");
        let p = gather_lines(&mut doc, &[1]).unwrap();
        assert_eq!(p.lines[0].text, "two", "no trailing CR");
    }

    #[test]
    fn gather_lines_marks_giant_previews_and_keeps_standalone_carriage_returns() {
        let text = format!("start\n{}\nlast\r", "🚗".repeat(PREVIEW_LINE_BYTES));
        let (_k, mut doc) = doc_of(&text);
        let p = gather_lines(&mut doc, &[1, 2]).unwrap();
        assert_eq!(p.lines[0].source_bytes, Some(4 * PREVIEW_LINE_BYTES as u64 + 1));
        assert_eq!(p.lines[0].text.len(), PREVIEW_LINE_BYTES);
        assert_eq!(p.lines[1].text, "last\r");
        assert!(p.lines[1].source_bytes.is_none());
        assert_eq!(p.invalid_count, 0);
    }

    #[test]
    fn gather_lines_over_cap_rejects() {
        let (_k, mut doc) = doc_of("x\n");
        let idx: Vec<u32> = (0..=MAX_CHUNK_LINES).collect();
        let err = gather_lines(&mut doc, &idx).unwrap_err();
        assert_eq!(err.code, "invalid_argument");
    }
}

fn eol_str(e: EolStyle) -> String {
    match e {
        EolStyle::Lf => "lf".to_string(),
        EolStyle::Crlf => "crlf".to_string(),
        EolStyle::Mixed => "mixed".to_string(),
    }
}

fn mode_str(size: u64) -> String {
    if size <= EDIT_THRESHOLD {
        "edit".to_string()
    } else {
        "readonly".to_string()
    }
}

fn parse_eol(s: &str) -> Option<EolStyle> {
    match s.to_ascii_lowercase().as_str() {
        "lf" => Some(EolStyle::Lf),
        "crlf" => Some(EolStyle::Crlf),
        "mixed" => Some(EolStyle::Mixed),
        _ => None,
    }
}

#[cfg(test)]
mod can_import_tests {
    use super::*;

    fn sample() -> std::path::PathBuf {
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../crates/lumelog-can/tests/data/sample.dbc"
        ))
        .to_path_buf()
    }

    #[test]
    fn dbc_import_reads_sample_dbc() {
        let (o, lines) = import_dbc_info(&sample()).unwrap();
        let (messages, errors) = dbc_summaries(&o, &lines);
        // exactly one deliberately broken SG_ line surfaces as a lenient warning
        assert_eq!(errors.len(), 1, "one bad SG_ -> one warning");
        assert_eq!(errors[0].kind, "bad SG_");
        assert!(errors[0].context.contains("BrokenSignal"));
        // EngineData keeps its 2 good signals; the broken one is dropped
        let eng = messages
            .iter()
            .find(|m| m.name == "EngineData")
            .expect("EngineData present");
        assert_eq!(eng.signal_count, 2, "broken SG_ dropped, 2 kept");
        // ExtFrame's masked id is re-armed with bit31 (raw DBC id 2147484928)
        let ext = messages
            .iter()
            .find(|m| m.name == "ExtFrame")
            .expect("ExtFrame present");
        assert_eq!(ext.id, 2147484928, "extended id reconstructed");
        let mux = messages.iter().find(|m| m.name == "MuxedMsg").unwrap();
        assert_eq!(mux.signal_count, 3);
    }

    #[test]
    fn dbc_import_preserves_chinese_units_and_enums_in_legacy_files() {
        use lumelog_core::encoding::{encode_all, EncodingLabel};
        let text = concat!(
            "BO_ 291 Bench: 1 ECU\n",
            " SG_ Speed : 0|8@1+ (1,0) [0|255] \"每分钟转速\" Test\n",
            "VAL_ 291 Speed 0 \"发动机停止运转\" 1 \"发动机正常运行\" ;\n",
        );
        for enc in [EncodingLabel::Gbk, EncodingLabel::Utf16Le, EncodingLabel::Utf16Be] {
            let file = tempfile::NamedTempFile::new().unwrap();
            std::fs::write(file.path(), encode_all(enc, text).bytes).unwrap();
            let (outcome, _) = import_dbc_info(file.path()).unwrap();
            let sig = &outcome.database.messages[0].signals[0];
            assert_eq!(sig.unit, "每分钟转速", "{enc:?}");
            assert_eq!(sig.value_table[0].1, "发动机停止运转");
        }
    }

    #[test]
    fn dbc_import_missing_file_is_io_error() {
        let err = import_dbc_info(std::path::Path::new("Z:/no-such-file.dbc")).unwrap_err();
        assert_eq!(err.code, "io");
    }
}

#[cfg(test)]
mod can_parse_tests {
    use super::*;
    use lumelog_can::frame::Frame;
    use std::io::Write;
    use tempfile::NamedTempFile;

    fn doc_of(content: &str) -> (NamedTempFile, DocFile) {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(content.as_bytes()).unwrap();
        f.flush().unwrap();
        let doc = DocFile::open(f.path(), SIZE_LIMIT).unwrap();
        (f, doc)
    }

    #[test]
    fn doc_lines_preserves_line_order() {
        let (_keep, doc) = doc_of("alpha\r\nbravo\r\ncharlie\r\n");
        let lines: Vec<Line> = DocLines::capture(Arc::new(Mutex::new(doc)), None, None).unwrap().collect();
        assert_eq!(lines.len(), 3, "three \r\n-terminated lines");
        assert_eq!(lines[0], (1, "alpha".to_string()));
        assert_eq!(lines[1], (2, "bravo".to_string()));
        assert_eq!(lines[2], (3, "charlie".to_string()));
    }

    #[test]
    fn parse_frames_decodes_candump_and_counts_skips() {
        let content = " (1.5) can0 100#0000960012340000\nnot-a-frame\ncan0 100#DEADBEEF\n";
        let (_k, doc) = doc_of(content);
        let lines: Vec<Line> = DocLines::capture(Arc::new(Mutex::new(doc)), None, None).unwrap().collect();
        let mut src = CandumpSource::new(lines.into_iter());
        let mut got: Vec<FrameJson> = Vec::new();
        let (decoded, skipped) = parse_frames(&mut src, None, &mut |b| got.extend(b), &|| false);
        assert_eq!(decoded, 2, "two frame lines");
        assert_eq!(skipped, 1, "the garbage line is skipped");
        assert!(got.iter().all(|f| f.can_id == 0x100));
        assert_eq!(got[0].timestamp_ms, Some(1500.0), "1.5 s -> 1500 ms");
        assert_eq!(got[0].line_number, 1, "1-based source line");
    }

    #[test]
    fn parse_frames_stops_on_cancel() {
        let mut content = String::new();
        for i in 0..20 {
            content.push_str(&format!("can0 100#{:02X}DEADBEEF\n", i));
        }
        let (_k, doc) = doc_of(&content);
        let lines: Vec<Line> = DocLines::capture(Arc::new(Mutex::new(doc)), None, None).unwrap().collect();
        let mut src = CandumpSource::new(lines.into_iter());
        let seen = std::cell::Cell::new(0u32);
        let mut got: Vec<FrameJson> = Vec::new();
        parse_frames(
            &mut src,
            None,
            &mut |b| got.extend(b),
            &|| {
                let c = seen.get();
                seen.set(c + 1);
                c >= 3
            },
        );
        assert!(got.len() < 20, "cancel stops early (got {})", got.len());
        assert!(!got.is_empty(), "at least one frame emitted before cancel");
    }

    #[test]
    fn frame_json_reconstructs_data_hex_for_full_payload() {
        let mut data = [0u8; 64];
        for (i, b) in data.iter_mut().enumerate() {
            *b = i as u8;
        }
        let f = Frame {
            line_number: 1,
            timestamp: None,
            channel: 0,
            can_id: 0x7AA,
            dlc: 64,
            data,
            flags: Default::default(),
        };
        let j = frame_json(&f, None);
        assert_eq!(j.dlc, 64);
        assert_eq!(j.data_hex.len(), 128, "64 bytes -> 128 hex chars, no panic");
        assert!(j.data_hex.starts_with("000102"));
    }
}

// ---- inspector git section (Plan 34/35) -------------------------------------

/// `[code]message` → structured IPC error. The git2 layer tags actionable
/// failures (git_dirty, no_upstream, auth, network, git_conflict, ...); plain
/// messages keep the `git` code. `detail` always carries the raw reason so the
/// Chinese template in `ipc.ts` can append it.
fn git_err(e: String) -> IpcError {
    match e.strip_prefix('[').and_then(|rest| rest.split_once(']')) {
        Some((code, msg)) if !code.is_empty() => IpcError {
            code: code.to_string(),
            message: msg.trim().to_string(),
            detail: Some(msg.trim().to_string()),
            confirmation: None,
            loss: None,
        },
        _ => IpcError {
            code: "git".to_string(),
            message: e.clone(),
            detail: Some(e),
            confirmation: None,
            loss: None,
        },
    }
}

/// Keep repository IO off the main thread, including history and remote refs.
async fn git_read<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, IpcError> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| git_err("读取 Git 信息未完成".into()))?
        .map_err(git_err)
}

#[tauri::command]
pub async fn git_probe(path: String, history: Option<bool>) -> Result<crate::gitinfo::GitInfo, IpcError> {
    git_read(move || {
        let p = Path::new(&path);
        let dir = p.parent().unwrap_or_else(|| Path::new("."));
        Ok(crate::gitinfo::git_probe(dir, p, history.unwrap_or(true)))
    }).await
}

/// Whole-repo change list for the inspector panel.
#[tauri::command]
pub async fn git_status(root: String) -> Result<crate::gitinfo::GitChanges, IpcError> {
    git_read(move || crate::gitinfo::git_status(Path::new(&root))).await
}

/// Recent commits (HEAD, time order).
#[tauri::command]
pub async fn git_log(
    root: String,
    limit: Option<usize>,
) -> Result<Vec<crate::gitinfo::GitCommitInfo>, IpcError> {
    git_read(move || crate::gitinfo::git_log(Path::new(&root), limit.unwrap_or(30))).await
}

/// Files touched by one commit (vs its first parent).
#[tauri::command]
pub async fn git_commit_files(
    root: String,
    id: String,
) -> Result<Vec<crate::gitinfo::GitCommitFile>, IpcError> {
    git_read(move || crate::gitinfo::git_commit_files(Path::new(&root), &id)).await
}

/// Bounded preview of a worktree or historical change, off the UI thread.
#[tauri::command]
pub async fn git_diff_file(
    root: String,
    file: String,
    against: String,
) -> Result<crate::gitinfo::GitDiffPreview, IpcError> {
    git_read(move || crate::gitinfo::git_diff_file(Path::new(&root), &file, &against)).await
}

/// `git init` in the directory containing `path` (user-confirmed in the UI).
#[tauri::command]
pub fn git_init(path: String) -> Result<String, IpcError> {
    let p = Path::new(&path);
    let dir = p.parent().unwrap_or_else(|| Path::new("."));
    crate::gitinfo::git_init(dir).map_err(|e| IpcError::new("git", e.to_string()))?;
    Ok("已创建".to_string())
}

/// Stage `path` and commit the whole index (Plan 35). Identity: params →
/// repo/global config.
#[tauri::command]
pub fn git_commit(
    path: String,
    message: String,
    name: Option<String>,
    email: Option<String>,
) -> Result<String, IpcError> {
    crate::gitinfo::git_stage_and_commit(
        Path::new(&path),
        &message,
        name.as_deref(),
        email.as_deref(),
    )
    .map_err(git_err)
}

/// Existing calls default to the original whole-worktree operation. The
/// inspector sends an explicit scope and a revision for the displayed index.
#[tauri::command]
pub async fn git_commit_all(
    root: String,
    message: String,
    name: Option<String>,
    email: Option<String>,
    scope: Option<crate::gitinfo::GitSelection>,
    revision: Option<String>,
) -> Result<String, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_commit_changes(
            Path::new(&root),
            &message,
            name.as_deref(),
            email.as_deref(),
            scope.unwrap_or_default(),
            revision.as_deref(),
        )
        .map_err(git_err)
    })
    .await
    .map_err(|_| git_err("提交任务未完成，请先刷新状态".into()))?
}

/// Keep file reads and Git index writes away from the webview thread.
async fn git_file_task<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        static FILE_ACTION: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = FILE_ACTION.lock().map_err(|_| "[git]文件操作已中断，请重启后重试")?;
        task()
    })
    .await
    .map_err(|_| git_err("Git 文件操作未完成，请刷新状态".into()))?
    .map_err(git_err)
}

#[tauri::command]
pub async fn git_stage_path(root: String, path: String) -> Result<(), IpcError> {
    git_file_task(move || crate::gitinfo::git_stage_path(Path::new(&root), &path)).await
}

#[tauri::command]
pub async fn git_unstage_path(root: String, path: String) -> Result<(), IpcError> {
    git_file_task(move || crate::gitinfo::git_unstage_path(Path::new(&root), &path)).await
}

#[tauri::command]
pub async fn git_discard_plan(
    root: String,
    path: String,
    working_only: bool,
) -> Result<crate::gitinfo::GitDiscardPlan, IpcError> {
    git_read(move || crate::gitinfo::git_discard_plan(Path::new(&root), &path, working_only)).await
}

/// Require confirmation of the specific disk and index versions shown in the dialog.
#[tauri::command]
pub async fn git_discard_path(
    root: String,
    path: String,
    confirmed: bool,
    working_only: bool,
    revision: String,
) -> Result<(), IpcError> {
    git_file_task(move || {
        crate::gitinfo::git_discard_path(Path::new(&root), &path, confirmed, working_only, &revision)
    })
    .await
}

/// Local + remote branches with the current branch flagged.
#[tauri::command]
pub fn git_branches(root: String) -> Result<Vec<crate::gitinfo::GitBranchInfo>, IpcError> {
    crate::gitinfo::git_branches(Path::new(&root)).map_err(git_err)
}

/// Switch branches. Safe by default; `force=true` (UI-confirmed) discards
/// conflicting local edits instead of refusing.
#[tauri::command]
pub fn git_checkout_branch(
    root: String,
    name: String,
    force: Option<bool>,
) -> Result<String, IpcError> {
    crate::gitinfo::git_checkout_branch(Path::new(&root), &name, force.unwrap_or(false))
        .map_err(git_err)
}

/// Create a branch at `startPoint` (commit-ish, default HEAD) and optionally
/// check it out. Name rules are enforced in the backend as well as the dialog.
#[tauri::command]
pub async fn git_branch_create(
    root: String,
    name: String,
    start_point: Option<String>,
    checkout: Option<bool>,
) -> Result<String, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_branch_create(
            Path::new(&root),
            &name,
            start_point.as_deref(),
            checkout.unwrap_or(true),
        )
        .map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// Configured remotes (`name` + `url`) for the add/edit dialogs.
#[tauri::command]
pub fn git_remotes(root: String) -> Result<Vec<crate::gitinfo::GitRemoteInfo>, IpcError> {
    crate::gitinfo::git_remotes(Path::new(&root)).map_err(git_err)
}

/// Add a remote (config only; no network). Name/URL are validated first.
#[tauri::command]
pub async fn git_remote_add(
    root: String,
    name: String,
    url: String,
) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_remote_add(Path::new(&root), &name, &url).map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// Change one remote's URL. The remote name itself is not renamed.
#[tauri::command]
pub async fn git_remote_set_url(
    root: String,
    name: String,
    url: String,
) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_remote_set_url(Path::new(&root), &name, &url).map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// Remove one remote from the local config (no network); returns the rest.
#[tauri::command]
pub async fn git_remote_remove(
    root: String,
    name: String,
) -> Result<Vec<crate::gitinfo::GitRemoteInfo>, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_remote_remove(Path::new(&root), &name).map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// Detached-HEAD checkout of a commit; the result message spells that out.
#[tauri::command]
pub fn git_checkout_commit(
    root: String,
    id: String,
    force: Option<bool>,
) -> Result<String, IpcError> {
    crate::gitinfo::git_checkout_commit(Path::new(&root), &id, force.unwrap_or(false))
        .map_err(git_err)
}

/// Revert a commit as a new commit; conflicting reverts roll back fully.
#[tauri::command]
pub fn git_revert_commit(root: String, id: String) -> Result<String, IpcError> {
    crate::gitinfo::git_revert_commit(Path::new(&root), &id).map_err(git_err)
}

/// Remote/upstream/ahead-behind snapshot for the sync block (local state only).
#[tauri::command]
pub async fn git_remote_status(
    root: String,
) -> Result<crate::gitinfo::GitRemoteStatus, IpcError> {
    git_read(move || crate::gitinfo::git_remote_status(Path::new(&root))).await
}

/// Fetch the default remote. Network-bound: runs off the UI thread.
#[tauri::command]
pub async fn git_fetch(root: String) -> Result<String, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_fetch(Path::new(&root)).map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// Fetch + fast-forward / merge. Conflicts stay in the index for resolution.
#[tauri::command]
pub async fn git_pull(root: String) -> Result<crate::gitinfo::GitPullResult, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_pull(Path::new(&root)).map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// Push the current branch. `set_upstream=true` is the confirmed first push.
#[tauri::command]
pub async fn git_push(
    root: String,
    set_upstream: Option<bool>,
) -> Result<String, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::gitinfo::git_push(Path::new(&root), set_upstream.unwrap_or(false)).map_err(git_err)
    })
    .await
    .map_err(|e| IpcError::new("git", e.to_string()))?
}

/// True while a merge is in progress.
#[tauri::command]
pub async fn git_merge_state(root: String) -> Result<bool, IpcError> {
    git_read(move || crate::gitinfo::git_merge_state(Path::new(&root))).await
}

/// Commit a resolved merge (HEAD + MERGE_HEAD parents).
#[tauri::command]
pub async fn git_merge_commit(
    root: String,
    message: String,
    revision: String,
) -> Result<String, IpcError> {
    git_file_task(move || crate::gitinfo::git_merge_commit(Path::new(&root), &message, &revision)).await
}

/// Review only files affected by this merge, never an unconditional hard reset.
#[tauri::command]
pub async fn git_merge_abort_plan(
    app: AppHandle,
    root: String,
    dirty_docs: Vec<u64>,
) -> Result<crate::gitinfo::GitAbortPlan, IpcError> {
    git_read(move || {
        let dir = Path::new(&root);
        crate::gitinfo::git_merge_abort_plan(dir, |path| {
            git_require_saved(&app.state::<AppDocs>(), dir, path, &dirty_docs)
        })
    })
    .await
}

#[tauri::command]
pub async fn git_merge_abort(
    app: AppHandle,
    root: String,
    confirmed: bool,
    revision: String,
    dirty_docs: Vec<u64>,
) -> Result<(), IpcError> {
    git_file_task(move || {
        let dir = Path::new(&root);
        crate::gitinfo::git_merge_abort(dir, confirmed, &revision, |path| {
            git_require_saved(&app.state::<AppDocs>(), dir, path, &dirty_docs)
        })
    })
    .await
}

/// Unmerged index entries for the conflict rows.
#[tauri::command]
pub async fn git_conflicts(root: String) -> Result<Vec<crate::gitinfo::GitConflictInfo>, IpcError> {
    git_read(move || crate::gitinfo::git_conflicts(Path::new(&root))).await
}

/// Do not read a stale working copy as the final result of an unsaved merge.
/// Only inspect the IDs the active webview reports as dirty.
fn git_require_saved(
    state: &AppDocs,
    root: &Path,
    rel: &str,
    dirty_docs: &[u64],
) -> Result<(), String> {
    if dirty_docs.is_empty() {
        return Ok(());
    }
    let path = crate::gitinfo::git_worktree_path(root, rel)?;
    for id in dirty_docs {
        if let Some(doc) = state.get(*id) {
            let other = doc.lock().map_err(|_| "[git]无法核对未保存的文件")?;
            if !other.is_draft() && same_path(other.path(), &path) {
                return Err("[git_dirty]该文件还有未保存的编辑，请先保存或处理这些编辑".into());
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn git_worktree_file(
    root: String,
    path: String,
) -> Result<crate::gitinfo::GitWorkFile, IpcError> {
    git_read(move || crate::gitinfo::git_worktree_file(Path::new(&root), &path)).await
}

#[tauri::command]
pub async fn git_conflict_plan(
    app: AppHandle,
    root: String,
    path: String,
    side: String,
    dirty_docs: Vec<u64>,
) -> Result<crate::gitinfo::GitConflictPlan, IpcError> {
    git_read(move || {
        git_require_saved(&app.state::<AppDocs>(), Path::new(&root), &path, &dirty_docs)?;
        crate::gitinfo::git_conflict_plan(Path::new(&root), &path, &side)
    })
    .await
}

#[tauri::command]
pub async fn git_resolve_conflict(
    app: AppHandle,
    root: String,
    path: String,
    side: String,
    confirmed: bool,
    revision: String,
    dirty_docs: Vec<u64>,
) -> Result<(), IpcError> {
    git_file_task(move || {
        git_require_saved(&app.state::<AppDocs>(), Path::new(&root), &path, &dirty_docs)?;
        crate::gitinfo::git_resolve_conflict(Path::new(&root), &path, &side, confirmed, &revision)
    })
    .await
}

/// Reveal a file in the system file manager (right-click menu parity).
#[tauri::command]
pub fn reveal_in_folder(path: String) -> Result<(), IpcError> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(IpcError::new("not_found", format!("文件不存在：{path}")));
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{path}"))
            .spawn()
            .map_err(|e| IpcError::new("io", format!("无法打开文件管理器：{e}")))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| IpcError::new("io", format!("无法打开访达：{e}")))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = p.parent().unwrap_or(p);
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| IpcError::new("io", format!("无法打开文件管理器：{e}")))?;
    }
    Ok(())
}
