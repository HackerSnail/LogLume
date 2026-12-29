//! Search a directory or a single open document chosen by the frontend.
//! Keep paths once per file in each batch. The final reply includes the
//! expected number of batches so the UI can detect a late or missing delivery.
use crate::dto::IpcError;
use crate::input::LineInput;
use crate::state::AppDocs;
use lumelog_core::doc::RecordPrefix;
use lumelog_core::encoding::EncodingLabel;
use lumelog_core::error::CoreError;
use lumelog_core::fif::{scan, Event, FifHit, FifMatcher, FifStats, Masks, OpenDocument, Options};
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    #[serde(default)]
    probe: bool,
    doc_id: u64,
    name: String,
    input: LineInput,
}

fn source_error(reason: impl Into<String>) -> IpcError {
    IpcError::new("search_source", reason)
}

impl Document {
    fn source(
        self,
        docs: &AppDocs,
    ) -> Result<(String, OpenDocument, Option<RecordPrefix>), IpcError> {
        if self.name.is_empty() {
            return Err(invalid("缺少文档名称"));
        }
        let doc = docs
            .get(self.doc_id)
            .ok_or_else(|| source_error("文档已关闭"))?;
        let doc = doc.lock().map_err(|_| source_error("文档暂不可读"))?;
        if doc.revision() != self.input.revision
            || (self.input.text.is_none() && self.input.encoding != doc.encoding().as_str())
        {
            return Err(source_error("文档或编码已变化，请重新查找"));
        }
        let source = match self.input.text {
            Some(text) => OpenDocument::Editor(text),
            None if doc.is_draft() => return Err(source_error("缺少草稿内容")),
            None => OpenDocument::capture(&doc)
                .map_err(|e| source_error(format!("无法读取原文，{e}")))?,
        };
        // Keep the exact indexed byte boundary for extracting a search
        // result after a monitored file has grown, including its last row.
        let prefix = if matches!(source, OpenDocument::File(_)) && doc.index_done() {
            let prefix = doc.record_prefix();
            prefix.matches(&doc).then_some(prefix)
        } else {
            None
        };
        Ok((self.name, source, prefix))
    }
}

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
    #[serde(skip_serializing_if = "Option::is_none")]
    prefix: Option<RecordPrefix>,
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
        document: Option<(&AppDocs, Document)>,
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
        let events = |event: Event<'_>| {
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
        };
        let stopped = || cancel.load(Ordering::Relaxed);
        let mut prefix = None;
        let s = if let Some((docs, requested)) = document {
            if !self.root.is_empty() || self.encoding.is_some() {
                return Err(invalid("查找已打开文档时使用当前编码，无需目录"));
            }
            let probe = requested.probe;
            let (name, source, original) = requested.source(docs)?;
            prefix = original;
            source
                .scan(&name, &matcher, &options, probe, events, stopped)
                .map_err(|e| source_error(format!("文档读取失败或已变化，{e}")))?
        } else {
            scan(Path::new(&self.root), &matcher, &options, events, stopped).map_err(error)?
        };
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
            prefix: prefix.filter(|_| batch.sequence != 0),
        })
    }
}

#[tauri::command]
pub async fn fif_run(
    app: AppHandle,
    request: Request,
    document: Option<Document>,
    on_batch: Channel<Batch>,
    on_progress: Channel<Progress>,
) -> Result<Summary, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let docs = handle.state::<AppDocs>();
        request.run(
            document.map(|d| (&*docs, d)),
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
                None,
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
                None,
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
            None,
            1,
            &cancel,
            |_| Err(io::Error::other("disconnected")),
            |_| Ok(()),
        );
        assert_eq!(bad.unwrap_err().code, "io");
        req.max_hits = 0;
        let stats = req.run(None, 1, &cancel, |_| panic!(), |_| Ok(())).unwrap();
        assert_eq!((stats.batches, stats.hits), (0, 456));
    }

    #[test]
    fn open_search_reads_the_requested_editor_even_when_disk_text_differs() {
        use lumelog_core::doc::DocFile;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("same.log");
        fs::write(&path, "DTC disk\n").unwrap();
        let docs = AppDocs::default();
        let mut req = request(Path::new(""));
        let file = DocFile::open(&path, u64::MAX).unwrap();
        let revision = file.revision();
        let id = docs.insert(file);
        let make = |text: Option<String>| Document {
            probe: false,
            doc_id: id,
            name: "same.log".into(),
            input: LineInput {
                revision,
                encoding: "UTF-8".into(),
                text,
            },
        };
        let run = |req: &Request, document: Document| {
            let mut rows = vec![];
            let stats = req.run(
                Some((&docs, document)),
                77,
                &AtomicBool::new(false),
                |b| {
                    for file in b.files {
                        rows.extend(file.rows.into_iter().map(|r| r.text));
                    }
                    Ok(())
                },
                |_| Ok(()),
            )?;
            Ok::<_, IpcError>((stats, rows))
        };
        let (stats, rows) = run(&req, make(Some("DTC edited\n".repeat(577)))).unwrap();
        assert_eq!((stats.files, stats.hits, stats.batches), (1, 577, 4));
        assert!(rows.iter().all(|row| row == "DTC edited"));
        assert!(stats.prefix.is_none());
        assert_eq!(run(&req, make(None)).unwrap().1, ["DTC disk"]);
        assert_eq!(run(&req, make(Some(String::new()))).unwrap().0.hits, 0);
        let mut stale = make(None);
        stale.input.revision += 1;
        assert_eq!(run(&req, stale).unwrap_err().code, "search_source");
        let mut wrong_codec = make(None);
        wrong_codec.input.encoding = "GBK".into();
        assert_eq!(run(&req, wrong_codec).unwrap_err().code, "search_source");
        let mut other = make(None);
        other.doc_id = u64::MAX;
        assert_eq!(run(&req, other).unwrap_err().code, "search_source");
        req.root = tmp.path().display().to_string();
        assert_eq!(run(&req, make(None)).unwrap_err().code, "invalid_argument");
        assert_eq!(fs::read_to_string(&path).unwrap(), "DTC disk\n");
    }

    #[test]
    fn open_results_capture_only_the_searched_prefix_including_the_last_unterminated_line() {
        use lumelog_core::doc::DocFile;
        use std::io::Write;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("growing.log");
        fs::write(&path, "begin\nDTC first\nDTC partial").unwrap();
        let docs = AppDocs::default();
        let file = DocFile::open(&path, u64::MAX).unwrap();
        let revision = file.revision();
        let id = docs.insert(file);
        let input = || Document {
            doc_id: id,
            probe: false,
            name: "growing.log".into(),
            input: LineInput {
                revision,
                encoding: "UTF-8".into(),
                text: None,
            },
        };
        let mut req = request(Path::new(""));
        let run = |r: &Request| {
            r.run(
                Some((&docs, input())),
                1,
                &AtomicBool::new(false),
                |_| Ok(()),
                |_| Ok(()),
            )
            .unwrap()
        };
        let prefix = run(&req).prefix.unwrap();
        assert_eq!(prefix.records, 3);
        req.max_hits = 0;
        assert!(run(&req).prefix.is_none());
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b" completed\nDTC next\n")
            .unwrap();
        let doc = docs.get(id).unwrap();
        let mut doc = doc.lock().unwrap();
        doc.try_append().unwrap();
        let mut selected = doc.select_record_prefix(&[[1, 2]], &prefix).unwrap();
        assert_eq!(
            selected.text(true, 1000).unwrap(),
            "2\tDTC first\n3\tDTC partial"
        );
    }

    #[test]
    fn drafts_require_explicit_editor_input_and_never_open_a_display_name() {
        use lumelog_core::doc::DocFile;
        let docs = AppDocs::default();
        let file = DocFile::draft("original", u64::MAX).unwrap();
        let revision = file.revision();
        let id = docs.insert(file);
        let make = |text: Option<String>| Document {
            probe: false,
            doc_id: id,
            name: "未命名.txt".into(),
            input: LineInput {
                revision,
                encoding: "UTF-8".into(),
                text,
            },
        };
        let req = request(Path::new(""));
        let scan = |document| {
            req.run(
                Some((&docs, document)),
                1,
                &AtomicBool::new(false),
                |_| Ok(()),
                |_| Ok(()),
            )
        };
        assert_eq!(scan(make(None)).unwrap_err().code, "search_source");
        let stats = scan(make(Some("dtc\n".into()))).unwrap();
        assert_eq!((stats.files, stats.hits), (1, 1));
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
            .run(None, 1, &AtomicBool::new(false), |_| panic!(), |_| Ok(()))
            .unwrap_err();
        assert_eq!(err.code, "invalid_argument");
        assert!(err.message.contains("正则"));
    }
}
