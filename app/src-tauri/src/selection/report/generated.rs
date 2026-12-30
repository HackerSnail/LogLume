//! Text computed as it is consumed (match values, formatted tables, etc).
//! The producer does not know the final size up front. Each pull and the
//! final confirmation echo the exact UTF-8 byte offset accepted so far.
use super::{changed, invalid, io_error, worker_error, writable, Progress, Replies};
use crate::{dto::IpcError, export_file::ExportFile, state::AppDocs};
use serde::Deserialize;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{ipc::Channel, AppHandle, Manager};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    target_path: String,
    doc_id: Option<u64>,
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
    let check = || {
        if request.doc_id.is_some_and(|id| docs.get(id).is_none()) {
            return Err(changed());
        }
        writable(docs, config, target)
    };
    check()?;
    let mut output = ExportFile::create(config, target)?;
    let mut bytes = 0u64;
    let mut serial = 0;
    let mut done = false;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(false);
        }
        serial += 1;
        let state = Progress {
            request_id: id,
            index: 0,
            phase: if done { "commit" } else { "pull" },
            serial,
            bytes,
            total: 0,
        };
        let Some(chunk) = replies.wait(state, cancel, &mut notify)? else {
            return Ok(false);
        };
        if done {
            if !chunk.is_empty() {
                return Err(invalid());
            }
            break;
        }
        if chunk.is_empty() {
            output.writer.flush().map_err(io_error)?;
            done = true;
        } else {
            if chunk.len() > 1024 * 1024 {
                return Err(invalid());
            }
            bytes = bytes.checked_add(chunk.len() as u64).ok_or_else(invalid)?;
            output
                .writer
                .write_all(chunk.as_bytes())
                .map_err(io_error)?;
        }
    }
    check()?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(false);
    }
    output.finish(false)?;
    Ok(true)
}

#[tauri::command]
pub async fn export_text_stream(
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
            |p| on_progress.send(p).is_ok(),
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[cfg(test)]
mod tests;
