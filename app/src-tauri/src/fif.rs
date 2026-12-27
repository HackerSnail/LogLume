//! Directory search over disk files, independent of open document lifetimes.
//! Keep paths once per file in each batch. The final reply includes the
//! expected number of batches so the UI can detect a late or missing delivery.
use crate::dto::IpcError;
use crate::state::AppDocs;
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::error::CoreError;
use lumelog_core::fif::{scan, Event, FifHit, FifMatcher, FifStats, Masks, Options};
use serde::{Deserialize, Serialize};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager};

const MAX_RESULTS: usize = 50_000;
const BATCH_SIZE: usize = 192;
const ISSUE_LIMIT: usize = 20;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(90);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    root: String,
    pattern: String,
    mode: String,
    case_sensitive: bool,
    word: bool,
    include: String,
    exclude: String,
    recursive: bool,
    hidden_dirs: bool,
    encoding: Option<String>,
    max_hits: usize,
    max_mib: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    path: String,
    files: u64,
    hits: u64,
    bytes: u64,
}

#[derive(Debug, Serialize)]
struct Row {
    line: u64,
    column: u64,
    length: u64,
    text: String,
    mark: [usize; 2],
}

#[derive(Debug, Serialize)]
struct FileHits {
    path: String,
    absolute: String,
    encoding: &'static str,
    rows: Vec<Row>,
}

#[derive(Default, Debug, Serialize)]
pub struct Batch {
    sequence: u32,
    files: Vec<FileHits>,
    #[serde(skip)]
    len: usize,
}

impl Batch {
    fn push(&mut self, hit: FifHit) {
        if self.files.last().is_none_or(|f| f.absolute != hit.absolute) {
            self.files.push(FileHits {
                path: hit.path,
                absolute: hit.absolute,
                encoding: hit.encoding.as_str(),
                rows: Vec::new(),
            });
        }
        self.files.last_mut().unwrap().rows.push(Row {
            line: hit.line,
            column: hit.column,
            length: hit.length,
            text: hit.text,
            mark: hit.mark,
        });
        self.len += 1;
    }

    fn flush(&mut self, send: &mut impl FnMut(Batch) -> io::Result<()>) -> io::Result<()> {
        if self.len != 0 {
            let batch = std::mem::take(self);
            self.sequence = batch.sequence + 1;
            send(batch)?;
        }
        Ok(())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    files: u64,
    matched_files: u64,
    hits: u64,
    skipped: u64,
    bytes: u64,
    binary: u64,
    oversized: u64,
    invalid_files: u64,
    long_lines: u64,
    errors: u64,
    cancelled: bool,
    truncated: bool,
    issues: Vec<String>,
    batches: u32,
}

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError::new("invalid_argument", message)
}

fn error(err: CoreError) -> IpcError {
    match err {
        CoreError::InvalidPattern(detail) | CoreError::Encoding(detail) => invalid(detail),
        CoreError::Io(err) => IpcError::new("io", format!("目录查找失败：{err}")),
        other => IpcError::from_core(other),
    }
}

impl Request {
    fn options(&self) -> Result<Options, IpcError> {
        if self.max_hits > MAX_RESULTS {
            return Err(invalid(format!("显示上限不能超过 {MAX_RESULTS} 行")));
        }
        let max_file_bytes = match self.max_mib {
            None => u64::MAX,
            Some(n) => n
                .checked_mul(1024 * 1024)
                .filter(|&n| n > 0)
                .ok_or_else(|| invalid("单文件大小上限应为正整数"))?,
        };
        let encoding = self
            .encoding
            .as_deref()
            .map(|s| EncodingLabel::from_label(s).ok_or_else(|| invalid("不支持的查找编码")))
            .transpose()?;
        let masks = Masks::new(
            std::slice::from_ref(&self.include),
            std::slice::from_ref(&self.exclude),
        )
        .map_err(error)?;
        Ok(Options {
            masks,
            encoding,
            max_file_bytes,
            max_hits: self.max_hits,
            recursive: self.recursive,
            hidden_dirs: self.hidden_dirs,
        })
    }

    fn run(
        &self,
        request_id: u64,
        cancel: &AtomicBool,
        mut send: impl FnMut(Batch) -> io::Result<()>,
        mut report: impl FnMut(Progress) -> io::Result<()>,
    ) -> Result<Summary, IpcError> {
        let mut progress = |path: &str, s: FifStats| {
            report(Progress {
                request_id,
                path: path.to_string(),
                files: s.files,
                bytes: s.bytes,
                hits: s.hits,
            })
        };
        progress("", FifStats::default()).map_err(|e| error(e.into()))?;
        let matcher =
            FifMatcher::with_words(&self.pattern, &self.mode, self.case_sensitive, self.word)
                .map_err(invalid)?;
        let options = self.options()?;
        let mut batch = Batch::default();
        let mut issues = Vec::new();
        let mut last_tick = None::<Instant>;
        let s = scan(
            Path::new(&self.root),
            &matcher,
            &options,
            |event| {
                match event {
                    Event::Hit(hit) => {
                        batch.push(hit);
                        if batch.len >= BATCH_SIZE {
                            batch.flush(&mut send)?;
                        }
                    }
                    Event::Issue { path, reason } if issues.len() < ISSUE_LIMIT => {
                        issues.push(format!("{path} · {reason}"));
                    }
                    Event::Progress { path, stats }
                        if last_tick.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL) =>
                    {
                        batch.flush(&mut send)?;
                        progress(path, stats)?;
                        last_tick = Some(Instant::now());
                    }
                    _ => {}
                }
                Ok(())
            },
            || cancel.load(Ordering::Relaxed),
        )
        .map_err(error)?;
        batch.flush(&mut send).map_err(|e| error(e.into()))?;
        Ok(Summary {
            files: s.files,
            matched_files: s.matched_files,
            hits: s.hits,
            skipped: s.skipped,
            bytes: s.bytes,
            binary: s.binary,
            oversized: s.oversized,
            invalid_files: s.invalid_files,
            long_lines: s.long_lines,
            errors: s.errors,
            cancelled: s.cancelled,
            truncated: s.truncated,
            issues,
            batches: batch.sequence,
        })
    }
}

#[tauri::command]
pub async fn fif_run(
    app: AppHandle,
    request: Request,
    on_batch: Channel<Batch>,
    on_progress: Channel<Progress>,
) -> Result<Summary, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let result = tauri::async_runtime::spawn_blocking(move || {
        request.run(
            id,
            &cancel,
            |part| {
                on_batch
                    .send(part)
                    .map_err(|e| io::Error::other(e.to_string()))
            },
            |progress| {
                on_progress
                    .send(progress)
                    .map_err(|e| io::Error::other(e.to_string()))
            },
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(|e| IpcError::new("io", format!("目录查找任务失败：{e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn request(root: &Path) -> Request {
        Request {
            root: root.to_str().unwrap().to_owned(),
            pattern: "DTC".into(),
            mode: "literal".into(),
            case_sensitive: false,
            word: true,
            include: "*.log;*.txt".into(),
            exclude: "backup".into(),
            recursive: true,
            hidden_dirs: false,
            encoding: None,
            max_hits: MAX_RESULTS,
            max_mib: None,
        }
    }

    #[test]
    fn grouped_results_keep_physical_locations_and_exact_batch_count_beyond_a_thousand() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("ECU");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("one.log"), "🚗 dtc\r\n".repeat(1305)).unwrap();
        fs::write(path.join("two.txt"), "dtcfoo\r\nDTC").unwrap();
        fs::write(path.join("ignored.md"), "DTC").unwrap();
        let mut found = vec![];
        let mut ticks = vec![];
        let summary = request(temp.path())
            .run(
                31,
                &AtomicBool::new(false),
                |part| {
                    found.push(part);
                    Ok(())
                },
                |progress| {
                    ticks.push(progress);
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(
            (summary.files, summary.matched_files, summary.hits),
            (2, 2, 1306)
        );
        assert_eq!(summary.batches as usize, found.len());
        assert_eq!((ticks[0].request_id, ticks[0].bytes), (31, 0));
        assert_eq!(ticks[1].path, "ECU/one.log");
        let mut rows = vec![];
        for (i, batch) in found.iter().enumerate() {
            assert_eq!(batch.sequence as usize, i);
            assert!(batch.len <= BATCH_SIZE && batch.len > 0 && batch.files.len() <= 2);
            for file in &batch.files {
                assert!(Path::new(&file.absolute).is_file());
                assert_eq!(file.encoding, "UTF-8");
                rows.extend(&file.rows);
            }
        }
        assert_eq!(rows.len(), 1306);
        assert_eq!(
            (rows[1304].line, rows[1304].column, rows[1304].mark),
            (1305, 4, [3, 6])
        );
        assert_eq!((rows[1305].line, &rows[1305].text[..]), (2, "DTC"));
    }

    #[test]
    fn count_only_cancel_before_first_read_and_broken_channels_do_not_hang() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("test.log"), "DTC\n".repeat(456)).unwrap();
        let mut req = request(temp.path());
        let cancel = AtomicBool::new(false);
        let result = req
            .run(
                1,
                &cancel,
                |_| panic!(),
                |_| {
                    cancel.store(true, Ordering::Relaxed);
                    Ok(())
                },
            )
            .unwrap();
        assert!(result.cancelled && result.batches == 0 && result.files == 0);
        cancel.store(false, Ordering::Relaxed);
        let bad = req.run(
            1,
            &cancel,
            |_| Err(io::Error::other("disconnected")),
            |_| Ok(()),
        );
        assert_eq!(bad.unwrap_err().code, "io");
        req.max_hits = 0;
        let stats = req.run(1, &cancel, |_| panic!(), |_| Ok(())).unwrap();
        assert_eq!((stats.batches, stats.hits), (0, 456));
    }

    #[test]
    fn invalid_settings_report_a_specific_diagnostic() {
        let mut req = request(Path::new("."));
        req.max_hits = MAX_RESULTS + 1;
        assert!(req.options().unwrap_err().message.contains("上限"));
        req.max_hits = 1;
        req.encoding = Some("none".into());
        assert!(req.options().unwrap_err().message.contains("编码"));
        req.encoding = None;
        req.max_mib = Some(u64::MAX);
        assert!(req.options().unwrap_err().message.contains("大小"));
        req.max_mib = Some(1);
        req.exclude = "../invalid".into();
        assert!(req.options().unwrap_err().message.contains("相对"));
        req.exclude.clear();
        req.mode = "regex".into();
        req.pattern = "(".into();
        let err = req
            .run(1, &AtomicBool::new(false), |_| panic!(), |_| Ok(()))
            .unwrap_err();
        assert_eq!(err.code, "invalid_argument");
        assert!(err.message.contains("正则"));
    }
}
