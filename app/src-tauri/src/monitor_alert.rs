//! Log alerts keep only the most recent matching lines. All counters include
//! the complete requested suffix, even when more matches arrive than fit.

use crate::dto::{ExportProgress, IpcError};
use crate::state::AppDocs;
use lumelog_core::alerts::{Alert, AlertRule, AlertScan, AlertStats};
use lumelog_core::doc::RecordPrefix;
use lumelog_core::error::CoreError;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};
use tokio::sync::{Semaphore, SemaphorePermit};

// One extra slot for an unfinished row. It can cease to match on the next
// write, in which case the UI still has the last 200 committed matches.
const RECENT: usize = 201;

// An append in a multi-gigabyte log is usually a few bytes. Reserve
// separate capacity for it while historical scans are processing.
const LONG_SCAN: u64 = 1024 * 1024;
static BULK: Semaphore = Semaphore::const_new(2);
static LIVE: Semaphore = Semaphore::const_new(4);
static VALIDATE: Semaphore = Semaphore::const_new(2);

fn lane(bytes: u64) -> &'static Semaphore {
    if bytes >= LONG_SCAN {
        &BULK
    } else {
        &LIVE
    }
}

#[derive(Serialize)]
pub struct ScanProgress {
    #[serde(flatten)]
    progress: ExportProgress,
    waiting: bool,
}

struct Prepared {
    id: u64,
    first_line: u64,
    rule: Rule,
    job: AlertScan,
    prefix: RecordPrefix,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    mode: String,
    pattern: String,
    case_sensitive: bool,
    word: bool,
}

impl Rule {
    fn compile(&self) -> Result<AlertRule, IpcError> {
        AlertRule::new(&self.mode, &self.pattern, self.case_sensitive, self.word).map_err(|err| {
            match err {
                CoreError::InvalidPattern(reason) => IpcError::new("invalid_argument", reason),
                err => IpcError::from_core(err),
            }
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    doc_id: u64,
    revision: u64,
    encoding: String,
    // None starts at the last 1,000 physical records, excluding the
    // placeholder row following a final newline.
    first: Option<u64>,
    rule: Rule,
}

#[derive(Debug, Serialize)]
struct Hit {
    line: u64,
    column: u64,
    length: u64,
    level: Option<&'static str>,
    text: String,
    mark: [usize; 2],
}

impl From<Alert> for Hit {
    fn from(hit: Alert) -> Self {
        Self {
            line: hit.line,
            column: hit.column,
            length: hit.length,
            level: hit.level.map(|level| level.label()),
            text: hit.text,
            mark: hit.mark,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    prefix: RecordPrefix,
    first_line: u64,
    last_line: u64,
    scanned: u64,
    matched: u64,
    skipped: u64,
    skipped_tail: bool,
    invalid: bool,
    invalid_tail: bool,
    rows: VecDeque<Hit>,
}

fn stale() -> IpcError {
    IpcError::new("monitor_stale", "日志版本或编码已变化，请重试")
}

fn prepare(docs: &AppDocs, request: Request) -> Result<Prepared, IpcError> {
    let (first_line, job, prefix) = {
        let doc = docs.get(request.doc_id).ok_or_else(stale)?;
        let doc = doc.lock().map_err(|_| stale())?;
        if doc.revision() != request.revision
            || doc.encoding().as_str() != request.encoding
            || doc.is_draft()
            || !doc.index_done()
        {
            return Err(stale());
        }
        let first = request
            .first
            .unwrap_or_else(|| (doc.record_count() as u64).saturating_sub(999).max(1));
        (
            first,
            AlertScan::capture(&doc, first).map_err(IpcError::from_core)?,
            doc.record_prefix(),
        )
    };
    Ok(Prepared {
        id: request.doc_id,
        first_line,
        rule: request.rule,
        job,
        prefix,
    })
}

fn execute(
    docs: &AppDocs,
    prepared: Prepared,
    progress: impl FnMut(u64, u64, AlertStats) -> bool,
) -> Result<Option<Summary>, IpcError> {
    let Prepared {
        id,
        first_line,
        rule,
        job,
        prefix,
    } = prepared;
    let rule = rule.compile()?;
    let mut rows = VecDeque::with_capacity(RECENT);
    let result = job
        .run(
            &rule,
            |hit| {
                if rows.len() == RECENT {
                    rows.pop_front();
                }
                rows.push_back(Hit::from(hit));
            },
            progress,
        )
        .map_err(IpcError::from_core)?;
    if docs.get(id).is_none() {
        return Err(stale());
    }
    Ok(result.map(|stats| Summary {
        prefix,
        first_line,
        last_line: stats.last_line,
        scanned: stats.scanned,
        matched: stats.matched,
        skipped: stats.skipped,
        skipped_tail: stats.skipped_tail,
        invalid: stats.invalid,
        invalid_tail: stats.invalid_tail,
        rows,
    }))
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("日志提醒失败：{e}"))
}

#[tauri::command]
pub async fn monitor_alert_validate(rule: Rule) -> Result<(), IpcError> {
    let permit = VALIDATE.acquire().await.map_err(worker_error)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        rule.compile().map(drop)
    })
    .await
    .map_err(worker_error)?
}

/// Waiting consumes neither a blocking worker nor a document lock. Keep
/// the same acquisition future across cancellation checks to preserve FIFO.
async fn reserve(
    pool: &Semaphore,
    live: impl Fn() -> bool,
    waiting: impl FnOnce() -> bool,
) -> Result<Option<SemaphorePermit<'_>>, IpcError> {
    if !live() {
        return Ok(None);
    }
    if let Ok(permit) = pool.try_acquire() {
        return Ok(Some(permit));
    }
    if !waiting() {
        return Ok(None);
    }
    let mut queued = std::pin::pin!(pool.acquire());
    loop {
        let result = tokio::time::timeout(Duration::from_millis(120), &mut queued).await;
        if !live() {
            return Ok(None);
        }
        if let Ok(permit) = result {
            return permit.map(Some).map_err(worker_error);
        }
    }
}

async fn dispatch(
    app: AppHandle,
    request: Request,
    on_progress: Channel<ScanProgress>,
    id: u64,
    cancel: Arc<AtomicBool>,
) -> Result<Option<Summary>, IpcError> {
    // Capture the indexed range *before* queuing, including the first
    // physical record of a request for the most recent 1,000 lines.
    let handle = app.clone();
    let prepared =
        tauri::async_runtime::spawn_blocking(move || prepare(&handle.state::<AppDocs>(), request))
            .await
            .map_err(worker_error)??;
    let total = prepared.job.span_bytes();
    let publish = move |bytes: u64, total: u64, stats: AlertStats, waiting: bool| {
        on_progress
            .send(ScanProgress {
                progress: ExportProgress {
                    request_id: id,
                    scanned: stats.scanned,
                    written: stats.matched,
                    bytes,
                    total,
                },
                waiting,
            })
            .is_ok()
    };
    let permit = reserve(
        lane(total),
        || !cancel.load(Ordering::Relaxed) && app.state::<AppDocs>().get(prepared.id).is_some(),
        || publish(0, total, AlertStats::default(), true),
    )
    .await?;
    let Some(permit) = permit else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let mut last = Instant::now();
        execute(&app.state::<AppDocs>(), prepared, |bytes, total, stats| {
            if cancel.load(Ordering::Relaxed) {
                return false;
            }
            if bytes == 0 || bytes == total || last.elapsed() >= Duration::from_millis(100) {
                last = Instant::now();
                return publish(bytes, total, stats, false);
            }
            true
        })
    })
    .await
    .map_err(worker_error)?
}

#[tauri::command]
pub async fn monitor_alert_scan(
    app: AppHandle,
    request: Request,
    on_progress: Channel<ScanProgress>,
) -> Result<Option<Summary>, IpcError> {
    let docs = app.state::<AppDocs>();
    let (id, cancel) = docs.begin_search();
    let result = dispatch(app.clone(), request, on_progress, id, cancel).await;
    docs.end_search(id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_core::doc::DocFile;
    use std::io::Write;

    fn scan(
        docs: &AppDocs,
        request: Request,
        progress: impl FnMut(u64, u64, AlertStats) -> bool,
    ) -> Result<Option<Summary>, IpcError> {
        execute(docs, prepare(docs, request)?, progress)
    }

    fn fixture() -> (tempfile::NamedTempFile, AppDocs, Request) {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        writeln!(file, "WARN warmup").unwrap();
        for n in 1..=1000 {
            writeln!(file, "ERROR step {n}").unwrap();
        }
        file.write_all(b"FATAL end").unwrap();
        let doc = DocFile::open(file.path(), 1 << 20).unwrap();
        let docs = AppDocs::default();
        let encoding = doc.encoding().as_str().to_string();
        let revision = doc.revision();
        let doc_id = docs.insert(doc);
        let rule = Rule {
            mode: "error".into(),
            pattern: "".into(),
            case_sensitive: false,
            word: false,
        };
        (
            file,
            docs,
            Request {
                doc_id,
                revision,
                encoding,
                rule,
                first: Some(1),
            },
        )
    }

    #[test]
    fn queued_recent_scan_keeps_its_original_range_during_growth() {
        let (mut file, docs, mut req) = fixture();
        req.first = None;
        let id = req.doc_id;
        let queued = prepare(&docs, req).unwrap();
        assert_eq!(queued.first_line, 3);
        assert!(queued.job.span_bytes() < file.as_file().metadata().unwrap().len());
        writeln!(file).unwrap();
        for i in 0..1200 {
            writeln!(file, "ERROR appended {i}").unwrap();
        }
        file.flush().unwrap();
        let doc = docs.get(id).unwrap();
        doc.try_lock().unwrap().try_append().unwrap();
        let summary = execute(&docs, queued, |_, _, _| true).unwrap().unwrap();
        assert_eq!(summary.first_line, 3);
        assert_eq!(summary.last_line, 1002);
        assert_eq!(summary.matched, 1000);
        assert_eq!(summary.rows.back().unwrap().text, "FATAL end");
    }

    #[test]
    fn waiting_alerts_cancel_without_waiting_for_a_worker_or_holding_a_slot() {
        tauri::async_runtime::block_on(async {
            let pool = Semaphore::new(1);
            let busy = pool.try_acquire().unwrap();
            let live = AtomicBool::new(true);
            let slot = reserve(
                &pool,
                || live.load(Ordering::Relaxed),
                || {
                    live.store(false, Ordering::Relaxed);
                    true
                },
            )
            .await
            .unwrap();
            assert!(slot.is_none());
            assert!(reserve(&pool, || true, || false).await.unwrap().is_none());
            drop(busy);
            let ready = reserve(&pool, || true, || panic!("an idle lane must not wait"))
                .await
                .unwrap();
            assert!(ready.is_some());
            assert_eq!(pool.available_permits(), 0);
            drop(ready);
            assert_eq!(pool.available_permits(), 1);
        });
    }

    #[test]
    fn queued_alerts_advance_in_order_and_short_tails_have_their_own_capacity() {
        assert!(std::ptr::eq(lane(LONG_SCAN - 1), &LIVE));
        assert!(std::ptr::eq(lane(LONG_SCAN), &BULK));
        assert!(!std::ptr::eq(&LIVE, &BULK));
        tauri::async_runtime::block_on(async {
            let pool = Semaphore::new(1);
            let busy = pool.try_acquire().unwrap();
            let mut first = std::pin::pin!(reserve(&pool, || true, || true));
            let mut second = std::pin::pin!(reserve(&pool, || true, || true));
            let brief = Duration::from_millis(5);
            assert!(tokio::time::timeout(brief, &mut first).await.is_err());
            assert!(tokio::time::timeout(brief, &mut second).await.is_err());
            // Let the first waiter cross its periodic cancellation check.
            assert!(tokio::time::timeout(Duration::from_millis(165), &mut first)
                .await
                .is_err());
            drop(busy);
            assert!(tokio::time::timeout(brief, &mut second).await.is_err());
            let head = tokio::time::timeout(Duration::from_secs(2), first)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(pool.available_permits(), 0);
            drop(head);
            assert!(tokio::time::timeout(Duration::from_secs(2), second)
                .await
                .unwrap()
                .unwrap()
                .is_some());
        });
    }

    #[test]
    fn monitor_alerts_keep_exact_totals_and_latest_rows_without_holding_the_doc_lock() {
        let (_file, docs, req) = fixture();
        let id = req.doc_id;
        let stats = scan(&docs, req, |_, _, _| {
            assert!(docs.get(id).unwrap().try_lock().is_ok());
            true
        })
        .unwrap()
        .unwrap();
        assert_eq!(
            (stats.scanned, stats.matched, stats.last_line),
            (1002, 1001, 1002)
        );
        assert_eq!(stats.rows.len(), RECENT);
        assert_eq!(stats.rows[0].line, 802);
        assert_eq!(stats.rows[0].text, "ERROR step 801");
        let last = stats.rows.back().unwrap();
        assert_eq!(last.line, 1002);
        assert_eq!(last.level, Some("fatal"));
        assert_eq!(last.mark, [0, 5]);
    }

    #[test]
    fn monitor_alerts_recent_counts_records_with_or_without_a_final_lf() {
        for terminated in [true, false] {
            let (mut file, docs, mut req) = fixture();
            req.first = None;
            if terminated {
                file.write_all(b"\n").unwrap();
                file.flush().unwrap();
                let entry = docs.get(req.doc_id).unwrap();
                let mut doc = entry.lock().unwrap();
                doc.try_append().unwrap();
                req.revision = doc.revision();
            }
            let summary = scan(&docs, req, |_, _, _| true).unwrap().unwrap();
            assert_eq!(summary.scanned, 1000);
            assert_eq!(summary.first_line, 3);
            assert_eq!(summary.matched, 1000);
            assert_eq!(summary.last_line, if terminated { 1003 } else { 1002 });
        }
    }

    #[test]
    fn monitor_alerts_reject_stale_requests_and_invalid_rules() {
        for change in 0..4 {
            let (_file, docs, mut req) = fixture();
            match change {
                0 => req.revision += 1,
                1 => req.encoding = "invalid".into(),
                2 => {
                    docs.remove(req.doc_id);
                }
                _ => {
                    req.rule.mode = "regex".into();
                    req.rule.pattern = "(".into();
                }
            }
            let err = scan(&docs, req, |_, _, _| true).unwrap_err();
            assert_eq!(
                err.code,
                if change == 3 {
                    "invalid_argument"
                } else {
                    "monitor_stale"
                }
            );
        }
    }

    #[test]
    fn monitor_alerts_start_at_a_line_and_cancel_without_partial_results() {
        let (_file, docs, mut req) = fixture();
        req.first = Some(1001);
        req.rule.mode = "literal".into();
        req.rule.pattern = "end".into();
        let stats = scan(&docs, req, |_, _, _| true).unwrap().unwrap();
        assert_eq!(
            (stats.scanned, stats.matched, stats.rows[0].column),
            (2, 1, 7)
        );
        let (_file, docs, req) = fixture();
        assert!(scan(&docs, req, |_, _, _| false).unwrap().is_none());
    }
}
