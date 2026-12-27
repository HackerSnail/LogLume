//! A single cancellable, seekable Find per read-only tab. The registry owns
//! only the current job. Closing or superseding it also stops an in-flight scan.

use crate::dto::IpcError;
use crate::state::AppDocs;
use lumelog_core::error::CoreError;
use lumelog_core::search::{
    FindIndex, FindPattern, FindProgress, Position, Positions, PreparedFind,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    doc_id: u64,
    revision: u64,
    encoding: String,
    pattern: String,
    regex: bool,
    case_sensitive: bool,
    word: bool,
    rows: Option<Vec<[u32; 2]>>,
    start_line: u64,
    backwards: bool,
}

#[derive(Debug, Serialize)]
pub struct Hit {
    line: u64,
    column: u64,
    length: u64,
}

impl From<Position> for Hit {
    fn from(p: Position) -> Self {
        Self {
            line: p.line,
            column: p.column,
            length: p.length,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Page {
    first: u64,
    items: Vec<Hit>,
}

impl From<Positions> for Page {
    fn from(p: Positions) -> Self {
        Self {
            first: p.first,
            items: p.items.into_iter().map(Hit::from).collect(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    request_id: u64,
    matches: u64,
    initial: Option<u64>,
    page: Option<Page>,
}

#[derive(Serialize)]
struct Nearby {
    initial: usize,
    items: Vec<Hit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    bytes: u64,
    total: u64,
    matches: u64,
    first: Option<Hit>,
    nearby: Option<Nearby>,
}

fn stale() -> IpcError {
    IpcError::new("io", "文件或查找条件已变化，请重新查找")
}

fn invalid(reason: impl Into<String>) -> IpcError {
    IpcError::new("invalid_argument", reason)
}

fn error(err: CoreError) -> IpcError {
    match err {
        CoreError::InvalidPattern(reason) => invalid(reason),
        CoreError::LineOutOfRange => invalid("查找结果序号超出范围"),
        CoreError::TooLarge => invalid("匹配范围过大，请缩小查找范围"),
        CoreError::Io(e) if e.kind() == std::io::ErrorKind::InvalidData => stale(),
        e => IpcError::from_core(e),
    }
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("查找失败：{e}"))
}

struct Ready {
    revision: u64,
    encoding: String,
    path: PathBuf,
    index: FindIndex,
}

impl Ready {
    fn check(&self, docs: &AppDocs, doc_id: u64) -> Result<(), IpcError> {
        let doc = docs.get(doc_id).ok_or_else(stale)?;
        let d = doc.lock().map_err(|_| stale())?;
        if d.revision() != self.revision
            || d.encoding().as_str() != self.encoding
            || d.path() != self.path
        {
            return Err(stale());
        }
        Ok(())
    }
}

struct Job {
    id: u64,
    cancel: Arc<AtomicBool>,
    result: Option<Arc<Ready>>,
}

#[derive(Default)]
pub struct Sessions(Mutex<HashMap<u64, Job>>);

impl Sessions {
    fn reserve(
        &self,
        docs: &AppDocs,
        doc_id: u64,
        id: u64,
        cancel: Arc<AtomicBool>,
    ) -> Result<(), IpcError> {
        let mut sessions = self.0.lock().map_err(|_| stale())?;
        if sessions.get(&doc_id).is_some_and(|job| job.id >= id) || docs.get(doc_id).is_none() {
            return Err(stale());
        }
        if let Some(previous) = sessions.insert(
            doc_id,
            Job {
                id,
                cancel,
                result: None,
            },
        ) {
            previous.cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    pub(crate) fn remove(&self, doc_id: u64, expected: Option<u64>) {
        let mut sessions = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if sessions
            .get(&doc_id)
            .is_some_and(|job| expected.is_none_or(|id| job.id == id))
        {
            if let Some(job) = sessions.remove(&doc_id) {
                job.cancel.store(true, Ordering::Relaxed);
            }
        }
    }

    fn scan(
        &self,
        docs: &AppDocs,
        request: Request,
        id: u64,
        cancel: &AtomicBool,
        mut report: impl FnMut(FindProgress, Option<Nearby>),
    ) -> Result<Option<Summary>, IpcError> {
        if request.start_line == 0 {
            return Err(invalid("起始行号从 1 开始"));
        }
        let start = FindProgress::default();
        report(start, None);
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let pattern = FindPattern::new(
            &request.pattern,
            request.regex,
            request.case_sensitive,
            request.word,
            request.rows,
        )
        .map_err(error)?;
        let prepared = {
            let doc = docs.get(request.doc_id).ok_or_else(stale)?;
            let d = doc.lock().map_err(|_| stale())?;
            if d.is_draft()
                || request.revision != d.revision()
                || request.encoding != d.encoding().as_str()
            {
                return Err(stale());
            }
            PreparedFind::capture(&d, pattern, request.start_line, request.backwards)
                .map_err(error)?
        };
        let path = prepared.path().to_owned();
        let mut previewed = false;
        if let Some((initial, items)) = prepared.preview().map_err(error)? {
            report(
                start,
                Some(Nearby {
                    initial,
                    items: items.into_iter().map(Hit::from).collect(),
                }),
            );
            previewed = true;
        }
        let mut last = Instant::now();
        let index = prepared
            .build(|p| {
                let preview = !request.backwards && p.first.is_some() && !previewed;
                if preview || p.bytes == p.total || last.elapsed() >= Duration::from_millis(90) {
                    report(p, None);
                    last = Instant::now();
                    previewed |= preview;
                }
                !cancel.load(Ordering::Relaxed)
            })
            .map_err(error)?;
        let Some(index) = index else {
            return Ok(None);
        };
        let initial = index.initial(request.backwards);
        let summary = Summary {
            request_id: id,
            matches: index.len(),
            initial,
            page: initial
                .map(|n| index.page(n))
                .transpose()
                .map_err(error)?
                .map(Page::from),
        };
        let ready = Ready {
            revision: request.revision,
            encoding: request.encoding,
            path,
            index,
        };
        ready.check(docs, request.doc_id)?;
        let mut sessions = self.0.lock().map_err(|_| stale())?;
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let job = sessions
            .get_mut(&request.doc_id)
            .filter(|job| job.id == id)
            .ok_or_else(stale)?;
        job.result = Some(Arc::new(ready));
        Ok(Some(summary))
    }

    fn page(&self, docs: &AppDocs, doc_id: u64, id: u64, ordinal: u64) -> Result<Page, IpcError> {
        let (result, cancel) = {
            let sessions = self.0.lock().map_err(|_| stale())?;
            let job = sessions
                .get(&doc_id)
                .filter(|job| job.id == id)
                .ok_or_else(stale)?;
            (job.result.clone().ok_or_else(stale)?, job.cancel.clone())
        };
        result.check(docs, doc_id)?;
        let page = result.index.page(ordinal).map_err(error)?;
        result.check(docs, doc_id)?;
        if cancel.load(Ordering::Relaxed) {
            return Err(stale());
        }
        Ok(page.into())
    }
}

#[tauri::command]
pub async fn log_find(
    app: AppHandle,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<Option<Summary>, IpcError> {
    let docs = app.state::<AppDocs>();
    let (id, cancel) = docs.begin_search();
    let doc_id = request.doc_id;
    let backwards = request.backwards;
    let sessions = app.state::<Sessions>();
    let worker = app.clone();
    let result = match sessions.reserve(&docs, doc_id, id, cancel.clone()) {
        Err(e) => Err(e),
        Ok(()) => tauri::async_runtime::spawn_blocking(move || {
            worker.state::<Sessions>().scan(
                &worker.state::<AppDocs>(),
                request,
                id,
                &cancel,
                |p, nearby| {
                    if on_progress
                        .send(Progress {
                            request_id: id,
                            bytes: p.bytes,
                            total: p.total,
                            matches: p.matches,
                            nearby,
                            first: if backwards {
                                None
                            } else {
                                p.first.map(Hit::from)
                            },
                        })
                        .is_err()
                    {
                        cancel.store(true, Ordering::Relaxed);
                    }
                },
            )
        })
        .await
        .map_err(worker_error)
        .and_then(|v| v),
    };
    docs.end_search(id);
    if !matches!(&result, Ok(Some(s)) if s.matches > 0) {
        sessions.remove(doc_id, Some(id));
    }
    result
}

#[tauri::command]
pub async fn log_find_page(
    app: AppHandle,
    doc_id: u64,
    request_id: u64,
    ordinal: u64,
) -> Result<Page, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Sessions>()
            .page(&app.state::<AppDocs>(), doc_id, request_id, ordinal)
    })
    .await
    .map_err(worker_error)?
}

#[tauri::command]
pub fn log_find_close(sessions: tauri::State<'_, Sessions>, doc_id: u64, request_id: u64) {
    sessions.remove(doc_id, Some(request_id));
}

#[cfg(test)]
mod tests;
