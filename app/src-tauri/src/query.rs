//! Desktop line queries over a checked disk snapshot or unsaved editor text.
//! Results use inclusive runs of original line numbers. Highlight spans are
//! bounded separately, so a dense query cannot allocate an object per row.
use crate::dto::{
    ExportProgress, ExportStatsJson, FilterCondition, FilterStats, IpcError, LineHit, TimeSpecJson,
};
use crate::export_file::{reject_open_target, ExportFile};
use crate::input::LineInput;
use crate::state::AppDocs;
use lumelog_core::doc::ReadSnapshot;
use lumelog_core::error::CoreError;
use lumelog_core::filter::{LineFilter, ScanOptions, ScanStats, SelectedLine, MAX_CONTEXT};
use serde::{Deserialize, Serialize};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{ipc::Channel, AppHandle, Manager};

const MAX_HIGHLIGHTS: usize = 50_000;
const BATCH_SIZE: usize = 4096;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub(crate) doc_id: u64,
    revision: u64,
    encoding: String,
    /// Only supplied for drafts and modified buffers. No temporary input file.
    text: Option<String>,
    eol: Option<String>,
    conditions: Vec<FilterCondition>,
    case_sensitive: bool,
    match_any: bool,
    time: Option<TimeSpecJson>,
    line_from: Option<u64>,
    pub(crate) line_to: Option<u64>,
    before: usize,
    after: usize,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    /// Contiguous selected runs, including context. When there is no context
    /// the exact match runs are identical and omitted.
    rows: Vec<[u32; 2]>,
    matches: Option<Vec<[u32; 2]>>,
    highlights: Vec<LineHit>,
    sequence: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    #[serde(flatten)]
    stats: FilterStats,
    selected: u64,
    batches: u32,
    cancelled: bool,
}

enum Source {
    File(ReadSnapshot),
    Editor { text: String, crlf: bool },
}

struct Job {
    source: Source,
    path: PathBuf,
    matcher: LineFilter,
    options: ScanOptions,
}

fn changed() -> IpcError {
    IpcError::new("io", "文档已变化，未应用过期的查询结果，请重新查询")
}

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError::new("invalid_argument", message)
}

fn error(err: CoreError) -> IpcError {
    match err {
        CoreError::InvalidPattern(detail) => {
            let why = if detail == "start time is after end time" {
                "起始时间晚于结束时间".into()
            } else if let Some(value) = detail.strip_prefix("invalid timestamp: ") {
                format!("时间格式不符，请检查 {value}")
            } else if detail.starts_with("time extract regex must") {
                "抽取正则需包含命名捕获组 (?<ts>…)".into()
            } else if let Some(msg) = detail.strip_prefix("condition ") {
                format!(
                    "请检查第 {} 条条件：{}",
                    msg.split(':').next().unwrap_or(""),
                    msg.lines().last().unwrap_or("")
                )
            } else {
                format!("请检查查询条件：{detail}")
            };
            invalid(why)
        }
        CoreError::Encoding(message) => invalid(message),
        CoreError::Io(e) if e.kind() == io::ErrorKind::InvalidData => changed(),
        CoreError::Io(e) if e.kind() == io::ErrorKind::Interrupted => {
            IpcError::new("io", "导出已中止，未保存不完整记录")
        }
        CoreError::Io(e) => IpcError::new("io", format!("读取或写入日志失败：{e}")),
        other => IpcError::from_core(other),
    }
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("日志任务失败：{e}"))
}

impl Request {
    pub(crate) fn take_input(&mut self) -> LineInput {
        LineInput {
            revision: self.revision,
            encoding: self.encoding.clone(),
            text: self.text.take(),
        }
    }

    pub(crate) fn matcher(&self, allow_all: bool) -> Result<LineFilter, IpcError> {
        if self.before.max(self.after) > MAX_CONTEXT {
            return Err(invalid(format!("前后文各最多 {MAX_CONTEXT} 行")));
        }
        let range = match (self.line_from, self.line_to) {
            (None, None) => None,
            (a, b) => Some((a.unwrap_or(1), b.unwrap_or(u64::MAX))),
        };
        if range.is_some_and(|(a, b)| a == 0 || a > b) {
            return Err(invalid("请输入从 1 开始、起点不大于终点的行号范围"));
        }
        let time = self.time.as_ref().map(|t| {
            let mut spec = t.to_core();
            if spec.extract.trim().is_empty() {
                spec.extract = spec.format.default_extract().into();
            }
            spec
        });
        let specs = self
            .conditions
            .iter()
            .map(FilterCondition::to_core)
            .collect();
        let matcher = LineFilter::build(specs, self.case_sensitive, time, range)
            .map_err(error)?
            .with_any(self.match_any);
        if !allow_all && !matcher.has_conditions() {
            return Err(invalid("请输入查询条件或限定时间、行号范围"));
        }
        Ok(matcher)
    }

    fn prepare(&mut self, docs: &AppDocs, allow_all: bool) -> Result<Job, IpcError> {
        let matcher = self.matcher(allow_all)?;
        let doc = docs.get(self.doc_id).ok_or_else(changed)?;
        let doc = doc.lock().map_err(|_| changed())?;
        if doc.revision() != self.revision {
            return Err(changed());
        }
        let source = match self.text.take() {
            Some(text) => Source::Editor {
                text,
                crlf: self
                    .eol
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("crlf")),
            },
            None => {
                if doc.is_draft() || doc.encoding().as_str() != self.encoding {
                    return Err(changed());
                }
                Source::File(doc.read_snapshot().map_err(error)?)
            }
        };
        Ok(Job {
            source,
            path: doc.path().to_owned(),
            matcher,
            options: ScanOptions {
                before: self.before,
                after: self.after,
                highlight_limit: MAX_HIGHLIGHTS,
            },
        })
    }
}

fn push_run(runs: &mut Vec<[u32; 2]>, line: u32) {
    if let Some(last) = runs
        .last_mut()
        .filter(|r| r[1].checked_add(1) == Some(line))
    {
        last[1] = line;
    } else {
        runs.push([line, line]);
    }
}

impl Batch {
    fn new(sequence: u32, context: bool) -> Self {
        Self {
            sequence,
            matches: context.then(Vec::new),
            ..Default::default()
        }
    }

    fn push(&mut self, hit: SelectedLine) -> Result<(), CoreError> {
        let line = u32::try_from(hit.line).map_err(|_| CoreError::TooLarge)?;
        push_run(&mut self.rows, line);
        if hit.matched {
            if let Some(ref mut direct) = self.matches {
                push_run(direct, line);
            }
            if !hit.ranges.is_empty() {
                self.highlights.push(LineHit {
                    line: hit.line,
                    ranges: hit.ranges.into_iter().map(Into::into).collect(),
                });
            }
        }
        Ok(())
    }
}

impl Job {
    fn size(&self) -> u64 {
        match &self.source {
            Source::File(f) => f.size(),
            Source::Editor { text, .. } => text.len() as u64,
        }
    }

    fn query(
        &mut self,
        cancel: &AtomicBool,
        mut send: impl FnMut(Batch) -> Result<(), CoreError>,
        progress: impl FnMut(ScanStats),
    ) -> Result<Summary, IpcError> {
        let context = self.options.before != 0 || self.options.after != 0;
        let mut batch = Batch::new(0, context);
        let mut cost = 0;
        let add = |hit: SelectedLine| {
            cost += hit.ranges.len();
            batch.push(hit)?;
            if cost + batch.rows.len() + batch.matches.as_ref().map_or(0, Vec::len) >= BATCH_SIZE {
                let next = Batch::new(batch.sequence + 1, context);
                send(std::mem::replace(&mut batch, next))?;
                cost = 0;
            }
            Ok(())
        };
        let stop = || cancel.load(Ordering::Relaxed);
        let s = match &mut self.source {
            Source::File(source) => self.matcher.scan(source, self.options, add, progress, stop),
            Source::Editor { text, .. } => {
                self.matcher
                    .scan_text(text, self.options, add, progress, stop)
            }
        }
        .map_err(error)?;
        let mut batches = batch.sequence;
        if !stop() && !batch.rows.is_empty() {
            send(batch).map_err(error)?;
            batches += 1;
        }
        Ok(Summary {
            stats: FilterStats {
                kept: s.matched,
                scanned: s.scanned,
                truncated: s.truncated,
            },
            selected: s.selected,
            batches,
            cancelled: s.cancelled || stop(),
        })
    }

    fn export(
        &mut self,
        target: &Path,
        cancel: &AtomicBool,
        progress: impl FnMut(ScanStats),
    ) -> Result<ExportStatsJson, IpcError> {
        let mut output = ExportFile::create(&self.path, target)?;
        let stop = || cancel.load(Ordering::Relaxed);
        let options = ScanOptions {
            highlight_limit: 0,
            ..self.options
        };
        let s = match &mut self.source {
            Source::File(source) => lumelog_core::export::filtered(
                source,
                &self.matcher,
                options,
                &mut output.writer,
                progress,
                stop,
            ),
            Source::Editor { text, crlf } => self.matcher.scan_text(
                text,
                options,
                |row| {
                    let value = &text.as_bytes()[row.start as usize..row.end as usize];
                    if *crlf && value.ends_with(b"\n") {
                        output.writer.write_all(&value[..value.len() - 1])?;
                        output.writer.write_all(b"\r\n")?;
                    } else {
                        output.writer.write_all(value)?;
                    }
                    Ok(())
                },
                progress,
                stop,
            ),
        }
        .map_err(error)?;
        let mut stats = ExportStatsJson {
            written: s.selected,
            scanned: s.scanned,
            cancelled: s.cancelled || stop(),
            errored: false,
            output_message: None,
        };
        stats.output_message = output.complete(stats.cancelled, &mut stats.errored);
        Ok(stats)
    }
}

/// Send the request id before the first read. Even a zero-hit scan still
/// reports percent progress and can be stopped.
fn reporter(
    request_id: u64,
    total: u64,
    channel: Channel<ExportProgress>,
    cancel: &AtomicBool,
) -> impl FnMut(ScanStats) + '_ {
    let mut last = None;
    move |s| {
        let pct = s
            .bytes
            .saturating_mul(1000)
            .checked_div(total)
            .unwrap_or(1000);
        if last == Some(pct) {
            return;
        }
        last = Some(pct);
        if channel
            .send(ExportProgress {
                request_id,
                bytes: s.bytes,
                total,
                scanned: s.scanned,
                written: s.selected,
            })
            .is_err()
        {
            cancel.store(true, Ordering::Relaxed);
        }
    }
}

#[tauri::command]
pub async fn filter_run(
    app: AppHandle,
    mut query: Request,
    on_batch: Channel<Batch>,
    on_progress: Channel<ExportProgress>,
) -> Result<Summary, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut job = query.prepare(&handle.state::<AppDocs>(), false)?;
        let mut progress = reporter(id, job.size(), on_progress, &cancel);
        progress(ScanStats::default());
        job.query(
            &cancel,
            |batch| {
                on_batch
                    .send(batch)
                    .map_err(|e| io::Error::other(e.to_string()).into())
            },
            progress,
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[tauri::command]
pub async fn export_lines(
    app: AppHandle,
    mut query: Request,
    target_path: String,
    on_progress: Channel<ExportProgress>,
) -> Result<ExportStatsJson, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let docs = handle.state::<AppDocs>();
        let mut job = query.prepare(&docs, true)?;
        let path = Path::new(&target_path);
        reject_open_target(&docs, query.doc_id, path)?;
        let mut progress = reporter(id, job.size(), on_progress, &cancel);
        progress(ScanStats::default());
        job.export(path, &cancel, progress)
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_core::doc::DocFile;
    use std::fs;

    fn request(docs: &AppDocs, path: &Path) -> Request {
        let doc = DocFile::open_deferred(path, u64::MAX).unwrap();
        Request {
            revision: doc.revision(),
            encoding: doc.encoding().as_str().into(),
            doc_id: docs.insert(doc),
            text: None,
            eol: None,
            conditions: vec![FilterCondition {
                mode: "include".into(),
                kind: "literal".into(),
                text: "error".into(),
            }],
            case_sensitive: false,
            match_any: false,
            time: None,
            line_from: None,
            line_to: None,
            before: 0,
            after: 0,
        }
    }

    fn inspect(job: &mut Job) -> (Summary, Vec<Batch>) {
        let mut batches = Vec::new();
        let result = job
            .query(
                &AtomicBool::new(false),
                |batch| {
                    batches.push(batch);
                    Ok(())
                },
                |_| {},
            )
            .unwrap();
        (result, batches)
    }

    #[test]
    fn disk_query_and_export_agree_even_before_the_main_index_completes() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let path = dir.path().join("test.log");
        fs::write(
            &path,
            "\u{feff}skip\nok\r\nerror\nsecret\nend ERROR\r\nafter\n",
        )
        .unwrap();
        let mut req = request(&docs, &path);
        req.before = 1;
        req.after = 1;
        req.conditions.push(FilterCondition {
            mode: "exclude".into(),
            kind: "literal".into(),
            text: "secret".into(),
        });
        let mut job = req.prepare(&docs, false).unwrap();
        let (s, b) = inspect(&mut job);
        assert_eq!(
            (s.stats.kept, s.stats.scanned, s.selected, s.batches),
            (2, 6, 4, 1)
        );
        assert_eq!(b[0].rows, [[1, 2], [4, 5]]);
        assert_eq!(b[0].matches.as_deref().unwrap(), [[2, 2], [4, 4]]);
        assert_eq!(b[0].highlights.len(), 2);
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["kept"], 2);
        let out = dir.path().join("out.log");
        let doc = docs.get(req.doc_id).unwrap();
        let result = job
            .export(&out, &AtomicBool::new(false), |_| {
                assert!(
                    doc.try_lock().is_ok(),
                    "the document must stay scrollable during export"
                );
            })
            .unwrap();
        assert_eq!(result.written, s.selected);
        assert_eq!(
            fs::read_to_string(&out).unwrap(),
            "\u{feff}ok\r\nerror\nend ERROR\r\nafter\n"
        );
    }

    #[test]
    fn unsaved_editor_uses_buffer_content_and_selected_eol_and_protects_disk_input() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let path = dir.path().join("source.log");
        fs::write(&path, "old data").unwrap();
        let mut req = request(&docs, &path);
        req.eol = Some("CRLF".into());
        req.text = Some("foo\nERROR 新🚗\nlast error".into());
        let mut job = req.prepare(&docs, false).unwrap();
        let (stats, batches) = inspect(&mut job);
        assert_eq!(stats.stats.kept, 2);
        assert_eq!(batches[0].rows, [[1, 2]]);
        assert!(batches[0].matches.is_none());
        let cancel = AtomicBool::new(false);
        assert!(job.export(&path, &cancel, |_| {}).is_err());
        let out = dir.path().join("result.log");
        let res = job.export(&out, &cancel, |_| {}).unwrap();
        assert_eq!(res.written, 2);
        assert_eq!(
            fs::read_to_string(&out).unwrap(),
            "ERROR 新🚗\r\nlast error"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "old data");
    }

    #[test]
    fn dense_hits_compress_and_highlight_capping_does_not_limit_navigation() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let path = dir.path().join("source.log");
        fs::write(&path, "error\n".repeat(100_000)).unwrap();
        let mut r = request(&docs, &path);
        let (stats, batches) = inspect(&mut r.prepare(&docs, false).unwrap());
        assert_eq!(stats.stats.kept, 100_000);
        assert!(stats.stats.truncated);
        assert_eq!(batches.len() as u32, stats.batches);
        assert_eq!(
            batches.iter().map(|b| b.highlights.len()).sum::<usize>(),
            MAX_HIGHLIGHTS
        );
        let mut next = 0;
        for (i, b) in batches.iter().enumerate() {
            assert_eq!(b.sequence, i as u32);
            assert_eq!(b.rows.len(), 1);
            assert_eq!(b.rows[0][0], next);
            next = b.rows[0][1] + 1;
        }
        assert_eq!(next, 100_000);
    }

    #[test]
    fn invalid_queries_stale_reads_and_cancelled_scans_are_not_successful_empty_results() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let path = dir.path().join("source.log");
        fs::write(&path, "00:00:01 error\n99").unwrap();
        let mut r = request(&docs, &path);
        r.revision += 1;
        assert!(r.prepare(&docs, false).is_err());
        r.revision -= 1;
        r.time = Some(TimeSpecJson {
            extract_pattern: String::new(),
            format: "clock".into(),
            from: Some("00:00:00".into()),
            to: None,
            keep_when_no_ts: false,
        });
        let mut job = r.prepare(&docs, false).unwrap();
        let (stats, _) = inspect(&mut job);
        assert_eq!(stats.stats.kept, 1);
        let cancelled = job
            .query(&AtomicBool::new(true), |_| unreachable!(), |_| {})
            .unwrap();
        assert!(cancelled.cancelled);
        r.conditions[0].kind = "regex".into();
        r.conditions[0].text = "(".into();
        let err = r.prepare(&docs, false).err().unwrap();
        assert!(err.message.contains("第 1 条"));
        r.time = None;
        r.conditions.clear();
        assert!(r.prepare(&docs, false).is_err());
        assert!(r.prepare(&docs, true).is_ok());
    }
}
