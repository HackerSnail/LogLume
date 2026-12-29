//! A single local period or signal report per window. The report owns statistics and
//! a bounded event buffer, not the frame list or the editor's text snapshot.
mod events;
mod rows;
mod scan;
mod signals;
mod spool;
#[cfg(test)]
mod tests;

use crate::dto::IpcError;
use crate::state::AppDocs;
use lumelog_can::timing::{Series, SeriesKey};
use rows::{Page, Query};
use scan::{Request, Summary};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

fn invalid(message: &str) -> IpcError {
    IpcError::new("invalid_argument", message)
}
fn failed(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("CAN 检查失败：{e}"))
}
fn stale() -> IpcError {
    IpcError::new("conflict", "日志、DBC 或 CAN 报告已变化，请重新检查")
}
fn stopped() -> IpcError {
    IpcError::new("io", "已停止 CAN 检查操作")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    done: u64,
    matched: u64,
    total: u64,
}

struct Job<'a> {
    id: u64,
    cancel: Arc<AtomicBool>,
    closed: Option<Arc<AtomicBool>>,
    notify: Box<dyn FnMut(Progress) -> bool + 'a>,
    last: Option<Instant>,
}

impl Job<'_> {
    fn check(&self) -> Result<(), IpcError> {
        if self
            .closed
            .as_ref()
            .is_some_and(|c| c.load(Ordering::Relaxed))
        {
            return Err(stale());
        }
        if self.cancel.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        Ok(())
    }

    fn update(&mut self, done: u64, matched: u64, total: u64) -> Result<(), IpcError> {
        self.check()?;
        if self
            .last
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(50))
        {
            self.last = Some(Instant::now());
            if !(self.notify)(Progress {
                request_id: self.id,
                done,
                matched,
                total,
            }) {
                self.cancel.store(true, Ordering::Relaxed);
                return Err(stopped());
            }
        }
        Ok(())
    }
}

struct Periods {
    groups: Vec<(SeriesKey, Series)>,
    events: Mutex<events::Events>,
}

enum Data {
    Periods(Periods),
    Signals(Box<signals::Report>),
}

struct Session {
    summary: Summary,
    data: Data,
    source: Mutex<scan::Guard>,
    path: PathBuf,
    closed: Arc<AtomicBool>,
    pending: crate::staged::Staged<rows::Pending>,
}

impl Session {
    fn check(&self, docs: &AppDocs, job: &Job<'_>) -> Result<(), IpcError> {
        job.check()?;
        self.verify(docs)?;
        job.check()
    }

    fn verify(&self, docs: &AppDocs) -> Result<(), IpcError> {
        self.source.lock().map_err(|_| stale())?.check(docs)?;
        if let Data::Signals(report) = &self.data {
            report.verify(docs)?;
        }
        if self.closed.load(Ordering::Relaxed) {
            return Err(stale());
        }
        Ok(())
    }
}

struct Slot {
    id: u64,
    doc_id: Option<u64>,
    cancel: Arc<AtomicBool>,
    report: Option<Arc<Session>>,
}

#[derive(Default)]
pub struct Sessions(Mutex<Option<Slot>>);

impl Sessions {
    fn begin(&self, id: u64, doc_id: Option<u64>, cancel: Arc<AtomicBool>) -> Result<(), IpcError> {
        let mut slot = self.0.lock().map_err(|_| stale())?;
        if slot.as_ref().is_some_and(|s| s.id >= id) {
            return Err(stale());
        }
        if let Some(old) = slot.replace(Slot {
            id,
            doc_id,
            cancel,
            report: None,
        }) {
            old.cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    fn insert(&self, session: Session) -> Result<Summary, IpcError> {
        let mut slot = self.0.lock().map_err(|_| stale())?;
        let summary = session.summary.clone();
        let slot = slot
            .as_mut()
            .filter(|s| s.id == summary.session_id)
            .ok_or_else(stale)?;
        if slot.cancel.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        slot.report = Some(Arc::new(session));
        Ok(summary)
    }

    fn get(&self, id: u64) -> Result<Arc<Session>, IpcError> {
        self.0
            .lock()
            .map_err(|_| stale())?
            .as_ref()
            .filter(|s| s.id == id)
            .and_then(|s| s.report.clone())
            .ok_or_else(stale)
    }

    fn remove(&self, condition: impl Fn(&Slot) -> bool) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = slot.take_if(|s| condition(s)) {
            s.cancel.store(true, Ordering::Relaxed);
        }
    }

    pub fn remove_doc(&self, doc_id: u64) {
        self.remove(|s| s.doc_id == Some(doc_id));
    }
}

enum Target {
    Scan(Option<u64>),
    Report(u64),
}

async fn run<T: Send + 'static>(
    app: AppHandle,
    target: Target,
    on_progress: Channel<Progress>,
    task: impl FnOnce(&AppHandle, &mut Job<'_>) -> Result<T, IpcError> + Send + 'static,
) -> Result<T, IpcError> {
    let docs = app.state::<AppDocs>();
    let sessions = app.state::<Sessions>();
    let (id, cancel) = docs.begin_search();
    let handle = app.clone();
    let result = async {
        let closed = match target {
            Target::Scan(doc_id) => {
                sessions.begin(id, doc_id, cancel.clone())?;
                None
            }
            Target::Report(session_id) => Some(sessions.get(session_id)?.closed.clone()),
        };
        tauri::async_runtime::spawn_blocking(move || {
            let mut job = Job {
                id,
                cancel,
                closed,
                last: None,
                notify: Box::new(|p| on_progress.send(p).is_ok()),
            };
            job.update(0, 0, 0)?;
            task(&handle, &mut job)
        })
        .await
        .map_err(failed)?
    }
    .await;
    docs.end_search(id);
    if result.is_err() && matches!(target, Target::Scan(_)) {
        sessions.remove(|s| s.id == id);
    }
    result
}

#[tauri::command]
pub async fn can_timing_open(
    app: AppHandle,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<Summary, IpcError> {
    run(
        app,
        Target::Scan(request.doc_id()),
        on_progress,
        move |app, job| {
            let report = request.build(&app.state::<AppDocs>(), job)?;
            app.state::<Sessions>().insert(report)
        },
    )
    .await
}

#[tauri::command]
pub async fn can_timing_page(
    app: AppHandle,
    session_id: u64,
    query: Query,
    offset: u64,
    limit: usize,
    on_progress: Channel<Progress>,
) -> Result<Page, IpcError> {
    run(
        app,
        Target::Report(session_id),
        on_progress,
        move |app, job| {
            let report = app.state::<Sessions>().get(session_id)?;
            let docs = app.state::<AppDocs>();
            report.check(&docs, job)?;
            let page = report.page(query, offset, limit, job)?;
            report.check(&docs, job)?;
            Ok(page)
        },
    )
    .await
}

#[tauri::command]
pub async fn can_timing_export(
    app: AppHandle,
    session_id: u64,
    query: Query,
    target_path: PathBuf,
    on_progress: Channel<Progress>,
) -> Result<rows::Prepared, IpcError> {
    run(
        app,
        Target::Report(session_id),
        on_progress,
        move |app, job| {
            let report = app.state::<Sessions>().get(session_id)?;
            report.export(
                &app.state::<AppDocs>(),
                &crate::commands::config_path(app)?,
                &target_path,
                query,
                job,
            )
        },
    )
    .await
}

#[tauri::command]
pub async fn can_timing_finish(
    app: AppHandle,
    session_id: u64,
    id: u64,
    publish: bool,
) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let report = app.state::<Sessions>().get(session_id)?;
        report.finish(
            &app.state::<AppDocs>(),
            &crate::commands::config_path(&app)?,
            id,
            publish,
        )
    })
    .await
    .map_err(failed)?
}

#[tauri::command]
pub fn can_timing_close(sessions: tauri::State<'_, Sessions>, session_id: u64) {
    sessions.remove(|s| s.id == session_id);
}
