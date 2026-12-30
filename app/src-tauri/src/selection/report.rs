//! Export one UTF-8 report from disk records and in-memory editor ranges.
//! Pull at most one editor chunk at a time. Publish only after the webview
//! confirms its original document references still match.
use super::{changed, read_error, worker_error, SelectionRequest, MAX_INTERVALS};
use crate::dto::IpcError;
use crate::export_file::{reject_open_target, same_path, ExportFile};
use crate::state::AppDocs;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

pub(crate) mod generated;

#[derive(Deserialize)]
pub struct Section {
    selection: SelectionRequest,
    #[serde(rename = "editorUnits")]
    editor_units: Option<u64>,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    sections: Vec<Section>,
    numbered: bool,
    target_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    index: usize,
    phase: &'static str,
    serial: u64,
    bytes: u64,
    total: u64,
}

struct Waiter {
    serial: u64,
    send: mpsc::SyncSender<Option<String>>,
}

#[derive(Default)]
pub(crate) struct Replies(Mutex<HashMap<u64, Waiter>>);

fn invalid() -> IpcError {
    IpcError::new("invalid_argument", "提取范围或传输内容无效，请重新选择文档")
}

fn disconnected() -> IpcError {
    IpcError::new("io", "提取窗口未响应，未写入目标文件")
}

fn io_error(e: std::io::Error) -> IpcError {
    IpcError::new("io", format!("写入提取内容失败，{e}"))
}

impl Replies {
    fn respond(&self, id: u64, serial: u64, text: Option<String>) -> bool {
        let Ok(mut slots) = self.0.lock() else {
            return false;
        };
        if slots.get(&id).is_none_or(|slot| slot.serial != serial) {
            return false;
        }
        slots
            .remove(&id)
            .is_some_and(|slot| slot.send.try_send(text).is_ok())
    }

    fn wait(
        &self,
        state: Progress,
        cancel: &AtomicBool,
        notify: &mut impl FnMut(Progress) -> bool,
    ) -> Result<Option<String>, IpcError> {
        let id = state.request_id;
        let (send, receiver) = mpsc::sync_channel(1);
        self.0.lock().map_err(|_| disconnected())?.insert(
            id,
            Waiter {
                serial: state.serial,
                send,
            },
        );
        let started = Instant::now();
        let result = if notify(state) {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    break Ok(None);
                }
                match receiver.recv_timeout(Duration::from_millis(100)) {
                    Ok(text) => break Ok(text),
                    Err(mpsc::RecvTimeoutError::Timeout) if started.elapsed().as_secs() < 60 => {}
                    Err(_) => break Err(disconnected()),
                }
            }
        } else {
            Err(disconnected())
        };
        self.0.lock().map_err(|_| disconnected())?.remove(&id);
        result
    }
}

impl Section {
    fn check(&self, docs: &AppDocs) -> Result<(), IpcError> {
        let req = &self.selection;
        let doc = docs.get(req.doc_id).ok_or_else(changed)?;
        let doc = doc.lock().map_err(|_| changed())?;
        let valid = if self.editor_units.is_some() {
            req.revision == doc.revision()
        } else {
            req.current(&doc)
        };
        if !valid {
            return Err(changed());
        }
        Ok(())
    }

    fn count(&self) -> Result<u64, IpcError> {
        let ranges = &self.selection.ranges;
        if ranges.is_empty()
            || self.title.contains(['\n', '\r', '\0'])
            || ranges.windows(2).any(|r| r[0][1] >= r[1][0])
        {
            return Err(invalid());
        }
        let mut count = 0;
        for &[a, b] in ranges {
            if a > b {
                return Err(invalid());
            }
            count += 1 + u64::from(b - a);
        }
        Ok(count)
    }
}

fn writable(docs: &AppDocs, config: &Path, target: &Path) -> Result<(), IpcError> {
    if same_path(config, target) {
        return Err(IpcError::new(
            "invalid_argument",
            "不能覆盖应用配置，请另选路径",
        ));
    }
    reject_open_target(docs, u64::MAX, target)
}

fn run(
    request: Request,
    docs: &AppDocs,
    config: &Path,
    replies: &Replies,
    id: u64,
    cancel: &AtomicBool,
    mut notify: impl FnMut(Progress) -> bool,
) -> Result<bool, IpcError> {
    let target = Path::new(&request.target_path);
    let mut seen = HashSet::new();
    let mut remaining = MAX_INTERVALS;
    if request.sections.is_empty() {
        return Err(invalid());
    }
    for section in &request.sections {
        if !seen.insert(section.selection.doc_id) {
            return Err(invalid());
        }
        remaining = remaining
            .checked_sub(section.selection.ranges.len())
            .ok_or_else(invalid)?;
        section.count()?;
        section.check(docs)?;
    }
    writable(docs, config, target)?;
    let mut output = ExportFile::create(config, target)?;
    let mut disks = Vec::new();
    let mut serial = 0;
    for (index, section) in request.sections.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let tick = |phase, serial, bytes, total| Progress {
            request_id: id,
            index,
            phase,
            serial,
            bytes,
            total,
        };
        if index > 0 {
            let sep: &[u8] = if section.title.is_empty() {
                b"\n"
            } else {
                b"\n\n"
            };
            output.writer.write_all(sep).map_err(io_error)?;
        }
        if !section.title.is_empty() {
            writeln!(output.writer, "=== {} ===", section.title).map_err(io_error)?;
        }
        section.check(docs)?;
        if let Some(expected_units) = section.editor_units {
            let mut units = 0u64;
            let mut lines = 1;
            let expected = section.count()?;
            loop {
                serial += 1;
                let Some(chunk) = replies.wait(tick("pull", serial, 0, 0), cancel, &mut notify)?
                else {
                    return Ok(false);
                };
                if chunk.is_empty() {
                    break;
                }
                if chunk.len() > 1024 * 1024 {
                    return Err(invalid());
                }
                lines += chunk.matches('\n').count() as u64;
                units += chunk.encode_utf16().count() as u64;
                if lines > expected || units > expected_units {
                    return Err(invalid());
                }
                output
                    .writer
                    .write_all(chunk.as_bytes())
                    .map_err(io_error)?;
            }
            if lines != expected || units != expected_units {
                return Err(invalid());
            }
        } else {
            let mut records = section.selection.prepare(docs)?;
            let total = records.bytes();
            let mut last = None;
            let ok = records
                .write_text(&mut output.writer, request.numbered, |bytes| {
                    let percent = bytes.saturating_mul(100).checked_div(total).unwrap_or(100);
                    if last != Some(percent) {
                        if !notify(tick("read", 0, bytes, total)) {
                            return false;
                        }
                        last = Some(percent);
                    }
                    !cancel.load(Ordering::Relaxed)
                })
                .map_err(read_error)?;
            if !ok {
                return Ok(false);
            }
            disks.push((index, records));
        }
    }
    output.writer.flush().map_err(io_error)?;
    for (index, records) in &mut disks {
        if !notify(Progress {
            request_id: id,
            phase: "verify",
            index: *index,
            serial: 0,
            bytes: 0,
            total: 0,
        }) || !records
            .verify_while(|| !cancel.load(Ordering::Relaxed))
            .map_err(read_error)?
        {
            return Ok(false);
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Ok(false);
    }
    let commit = Progress {
        request_id: id,
        phase: "commit",
        index: 0,
        serial: serial + 1,
        bytes: 0,
        total: 0,
    };
    if replies.wait(commit, cancel, &mut notify)?.as_deref() != Some("") {
        return Ok(false);
    }
    writable(docs, config, target)?;
    for section in &request.sections {
        section.check(docs)?;
        if section.editor_units.is_none() {
            // The confirmation may have waited on a busy webview. Check
            // identity and both boundaries again after it has replied.
            section.selection.prepare(docs)?;
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Ok(false);
    }
    output.finish(false)?;
    Ok(true)
}

#[tauri::command]
pub fn selection_report_reply(
    replies: tauri::State<'_, Replies>,
    request_id: u64,
    serial: u64,
    text: Option<String>,
) -> bool {
    replies.respond(request_id, serial, text)
}

#[tauri::command]
pub async fn selection_report(
    app: AppHandle,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<bool, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let config = crate::commands::config_path(&handle)?;
        run(
            request,
            &handle.state::<AppDocs>(),
            &config,
            &handle.state::<Replies>(),
            id,
            &cancel,
            |tick| on_progress.send(tick).is_ok(),
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[cfg(test)]
mod tests;
