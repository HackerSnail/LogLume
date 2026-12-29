//! Log alerts keep only the most recent matching lines. All counters include
//! the complete requested suffix, even when more matches arrive than fit.

use crate::dto::{ExportProgress, IpcError};
use crate::state::AppDocs;
use lumelog_core::alerts::{Alert, AlertRule, AlertScan, AlertStats};
use lumelog_core::error::CoreError;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

// One extra slot for an unfinished row. It can cease to match on the next
// write, in which case the UI still has the last 200 committed matches.
const RECENT: usize = 201;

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

fn scan(
    docs: &AppDocs,
    request: Request,
    progress: impl FnMut(u64, u64, AlertStats) -> bool,
) -> Result<Option<Summary>, IpcError> {
    let rule = request.rule.compile()?;
    let (first_line, job) = {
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
        )
    };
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
    if docs.get(request.doc_id).is_none() {
        return Err(stale());
    }
    Ok(result.map(|stats| Summary {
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
    tauri::async_runtime::spawn_blocking(move || rule.compile().map(drop))
        .await
        .map_err(worker_error)?
}

#[tauri::command]
pub async fn monitor_alert_scan(
    app: AppHandle,
    request: Request,
    on_progress: Channel<ExportProgress>,
) -> Result<Option<Summary>, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut last = Instant::now();
        scan(
            &handle.state::<AppDocs>(),
            request,
            |bytes, total, stats| {
                if cancel.load(Ordering::Relaxed) {
                    return false;
                }
                if bytes == 0 || bytes == total || last.elapsed() >= Duration::from_millis(100) {
                    last = Instant::now();
                    return on_progress
                        .send(ExportProgress {
                            request_id: id,
                            scanned: stats.scanned,
                            written: stats.matched,
                            bytes,
                            total,
                        })
                        .is_ok();
                }
                true
            },
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_core::doc::DocFile;
    use std::io::Write;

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
