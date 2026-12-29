//! Read-only line inspection and range actions. A request captures its document
//! revision before a modal opens, so a reload cannot silently change the rows.

use crate::dto::IpcError;
use crate::export_file::{reject_open_target, ExportFile};
use crate::state::AppDocs;
use lumelog_core::doc::{DocFile, RecordPrefix, RecordSelection, RecordTarget};
use lumelog_core::error::CoreError;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{ipc::Channel, AppHandle, Manager};

pub(crate) mod report;

const TEXT_LIMIT: usize = 16 * 1024 * 1024;
const MAX_INTERVALS: usize = 100_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionRequest {
    doc_id: u64,
    revision: u64,
    encoding: String,
    ranges: Vec<[u32; 2]>,
    prefix: Option<RecordPrefix>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    text: String,
    page: u64,
    pages: u64,
    start: u64,
    end: u64,
    length: u64,
    file_offset: u64,
    invalid_count: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    bytes: u64,
    total: u64,
}

fn changed() -> IpcError {
    IpcError::new("io", "日志已经变化，请重新选择行后重试")
}

fn read_error(err: CoreError) -> IpcError {
    match err {
        CoreError::InvalidPattern(reason) => IpcError::new("invalid_argument", reason),
        CoreError::TooLarge => IpcError::new(
            "invalid_argument",
            "所选文本超过 16 MiB，请缩小选区或使用“导出选中行”",
        ),
        CoreError::LineOutOfRange => {
            IpcError::new("invalid_argument", "行号无效或该行尚未完成索引，请稍后重试")
        }
        CoreError::Io(e) if e.kind() == std::io::ErrorKind::InvalidData => changed(),
        e => IpcError::from_core(e),
    }
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("读取日志选区失败：{e}"))
}

impl SelectionRequest {
    fn current(&self, doc: &DocFile) -> bool {
        doc.encoding().as_str() == self.encoding
            && match &self.prefix {
                Some(prefix) => prefix.revision == self.revision && prefix.matches(doc),
                None => doc.revision() == self.revision,
            }
    }

    fn prepare(&self, docs: &AppDocs) -> Result<RecordSelection, IpcError> {
        if self.ranges.len() > MAX_INTERVALS {
            return Err(IpcError::new(
                "invalid_argument",
                "选区过于分散，请缩小选区或使用查询面板导出",
            ));
        }
        let doc = docs.get(self.doc_id).ok_or_else(changed)?;
        let doc = doc.lock().map_err(|_| changed())?;
        if !self.current(&doc) {
            return Err(changed());
        }
        match &self.prefix {
            Some(prefix) => doc.select_record_prefix(&self.ranges, prefix),
            None => doc.select_records(&self.ranges),
        }
        .map_err(read_error)
    }
}

#[tauri::command]
pub async fn doc_line_page(
    app: AppHandle,
    selection: SelectionRequest,
    page: u64,
) -> Result<Page, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut records = selection.prepare(&app.state::<AppDocs>())?;
        let part = records.page(page).map_err(read_error)?;
        Ok(Page {
            text: part.text,
            page: part.page,
            pages: part.pages,
            start: part.start,
            end: part.end,
            length: part.length,
            file_offset: part.file_offset,
            invalid_count: part.invalid_count,
        })
    })
    .await
    .map_err(worker_error)?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Target {
    Column(u64),
    Literal(String),
}

#[derive(Debug, Serialize)]
pub struct Bucket {
    page: u64,
    column: u64,
    first: u32,
    last: u32,
    count: u32,
}

fn locate(
    mut records: RecordSelection,
    target: Target,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<Option<Vec<Bucket>>, IpcError> {
    let target = match &target {
        Target::Column(n) => RecordTarget::Column(*n),
        Target::Literal(needle) => RecordTarget::Literal(needle),
    };
    let mut last = None;
    let buckets = records
        .locate(target, |bytes, total| {
            let percent = bytes.saturating_mul(100).checked_div(total).unwrap_or(100);
            if last != Some(percent) {
                progress(bytes, total);
                last = Some(percent);
            }
            !cancel.load(Ordering::Relaxed)
        })
        .map_err(read_error)?;
    Ok(buckets.map(|rows| {
        rows.into_iter()
            .map(|r| Bucket {
                page: r.page,
                column: r.column,
                first: r.first,
                last: r.last,
                count: r.count,
            })
            .collect()
    }))
}

#[tauri::command]
pub async fn doc_line_locate(
    app: AppHandle,
    selection: SelectionRequest,
    target: Target,
    on_progress: Channel<Progress>,
) -> Result<Option<Vec<Bucket>>, IpcError> {
    let (request_id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let records = selection.prepare(&handle.state::<AppDocs>())?;
        locate(records, target, &cancel, |bytes, total| {
            if on_progress
                .send(Progress {
                    request_id,
                    bytes,
                    total,
                })
                .is_err()
            {
                cancel.store(true, Ordering::Relaxed);
            }
        })
    })
    .await;
    app.state::<AppDocs>().end_search(request_id);
    result.map_err(worker_error)?
}

#[tauri::command]
pub async fn doc_selection_text(
    app: AppHandle,
    selection: SelectionRequest,
    numbered: bool,
) -> Result<String, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        selection
            .prepare(&app.state::<AppDocs>())?
            .text(numbered, TEXT_LIMIT)
            .map_err(read_error)
    })
    .await
    .map_err(worker_error)?
}

fn export(
    docs: &AppDocs,
    selection: SelectionRequest,
    path: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<bool, IpcError> {
    let mut records = selection.prepare(docs)?;
    reject_open_target(docs, selection.doc_id, path)?;
    let mut output = ExportFile::create(records.path(), path)?;
    let total = records.bytes();
    let mut last = None;
    let finished = records
        .write_to(&mut output.writer, |bytes| {
            let percent = bytes.saturating_mul(100).checked_div(total).unwrap_or(100);
            if last != Some(percent) {
                progress(bytes, total);
                last = Some(percent);
            }
            !cancel.load(Ordering::Relaxed)
        })
        .map_err(read_error)?;
    if finished && !cancel.load(Ordering::Relaxed) {
        // A selected range is useful only as a whole. On cancel, dropping the
        // staged file leaves existing destinations and new paths untouched.
        reject_open_target(docs, selection.doc_id, path)?;
        let doc = docs.get(selection.doc_id).ok_or_else(changed)?;
        let doc = doc.lock().map_err(|_| changed())?;
        if !selection.current(&doc) {
            return Err(changed());
        }
        drop(doc);
        output.finish(false)?;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn doc_selection_export(
    app: AppHandle,
    selection: SelectionRequest,
    target_path: String,
    on_progress: Channel<Progress>,
) -> Result<bool, IpcError> {
    let (request_id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let report = |bytes, total| {
            if on_progress
                .send(Progress {
                    request_id,
                    bytes,
                    total,
                })
                .is_err()
            {
                cancel.store(true, Ordering::Relaxed);
            }
        };
        export(
            &handle.state::<AppDocs>(),
            selection,
            Path::new(&target_path),
            &cancel,
            report,
        )
    })
    .await;
    app.state::<AppDocs>().end_search(request_id);
    result.map_err(worker_error)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use lumelog_core::doc::DocFile;
    use std::fs;

    fn register(docs: &AppDocs, path: &Path) -> SelectionRequest {
        let file = DocFile::open(path, u64::MAX).unwrap();
        let revision = file.revision();
        SelectionRequest {
            prefix: None,
            encoding: file.encoding().as_str().to_owned(),
            doc_id: docs.insert(file),
            revision,
            ranges: vec![[0, 0]],
        }
    }

    #[test]
    fn locate_handles_seams_invalid_input_and_stops_inside_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let path = dir.path().join("giant.log");
        fs::write(
            &path,
            format!("{}END{}", "x".repeat(65535), "a".repeat(800_000)),
        )
        .unwrap();
        let req = register(&docs, &path);
        let cancel = AtomicBool::new(false);
        let results = locate(
            req.prepare(&docs).unwrap(),
            Target::Literal("END".into()),
            &cancel,
            |_, _| {},
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            (results.len(), results[0].page, results[0].first),
            (1, 0, 65535)
        );
        assert_eq!(
            locate(
                req.prepare(&docs).unwrap(),
                Target::Literal("".into()),
                &cancel,
                |_, _| {}
            )
            .unwrap_err()
            .code,
            "invalid_argument"
        );
        let result = locate(
            req.prepare(&docs).unwrap(),
            Target::Column(800_000),
            &cancel,
            |pos, total| {
                if pos > 0 && pos < total {
                    cancel.store(true, Ordering::Relaxed);
                }
            },
        )
        .unwrap();
        assert!(result.is_none());
    }

    #[test]
    fn rejects_a_selection_after_reinterpreting_the_same_file() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let path = dir.path().join("encoding.log");
        fs::write(&path, b"abc\ndef\n").unwrap();
        let req = register(&docs, &path);
        docs.get(req.doc_id)
            .unwrap()
            .lock()
            .unwrap()
            .set_encoding(lumelog_core::encoding::EncodingLabel::Utf16Be)
            .unwrap();
        assert!(req.prepare(&docs).is_err());
    }

    #[test]
    fn cancelling_a_giant_record_preserves_an_existing_file_and_removes_staging() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let source = dir.path().join("input.log");
        let target = dir.path().join("output.log");
        fs::write(&source, vec![b'A'; 1024 * 1024]).unwrap();
        fs::write(&target, b"previous").unwrap();
        let cancel = AtomicBool::new(false);
        let req = register(&docs, &source);
        let result = export(&docs, req, &target, &cancel, |n, total| {
            assert_eq!(total, 1024 * 1024);
            if n > 0 {
                cancel.store(true, Ordering::Relaxed);
            }
        });
        assert!(!result.unwrap());
        assert_eq!(fs::read(&target).unwrap(), b"previous");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn refuses_a_destination_opened_or_a_source_closed_during_the_copy() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("input.log");
        let target = dir.path().join("output.log");
        fs::write(&source, vec![b'A'; 1024 * 1024]).unwrap();
        fs::write(&target, b"previous").unwrap();
        for close in [true, false] {
            let docs = AppDocs::default();
            let req = register(&docs, &source);
            let id = req.doc_id;
            let mut changed = false;
            let result = export(&docs, req, &target, &AtomicBool::new(false), |n, _| {
                if n > 0 && !changed {
                    changed = true;
                    if close {
                        docs.remove(id);
                    } else {
                        register(&docs, &target);
                    }
                }
            });
            assert!(changed && result.is_err());
            assert_eq!(fs::read(&target).unwrap(), b"previous");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        }
    }

    #[test]
    fn frozen_alert_exports_survive_append_but_reject_reopening_same_path() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let source = dir.path().join("tail.log");
        let target = dir.path().join("selected.log");
        fs::write(&source, b"ERROR A").unwrap();
        let mut req = register(&docs, &source);
        let id = req.doc_id;
        let live = docs.get(id).unwrap();
        let prefix = live.lock().unwrap().record_prefix();
        req.prefix = Some(prefix.clone());
        let mut wrote = false;
        assert!(
            export(&docs, req, &target, &AtomicBool::new(false), |_, _| {
                if !wrote {
                    wrote = true;
                    let mut file = fs::OpenOptions::new().append(true).open(&source).unwrap();
                    file.write_all(b" updated\nnext\n").unwrap();
                    live.lock().unwrap().try_append().unwrap();
                }
            })
            .unwrap()
        );
        assert_eq!(fs::read(&target).unwrap(), b"ERROR A");
        let current = live.lock().unwrap().revision();
        assert!(docs.replace(id, current, DocFile::open(&source, u64::MAX).unwrap()));
        let stale = SelectionRequest {
            doc_id: id,
            revision: prefix.revision,
            encoding: "UTF-8".into(),
            prefix: Some(prefix),
            ranges: vec![[0, 0]],
        };
        assert!(export(&docs, stale, &target, &AtomicBool::new(false), |_, _| {}).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"ERROR A");
    }

    #[test]
    fn selection_export_protects_hard_links_other_tabs_and_stale_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let docs = AppDocs::default();
        let source = dir.path().join("source.log");
        let alias = dir.path().join("hardlink.log");
        let other = dir.path().join("other.log");
        fs::write(&source, b"first\r\nsecond").unwrap();
        fs::hard_link(&source, &alias).unwrap();
        fs::write(&other, b"keep").unwrap();
        register(&docs, &other);
        let req = register(&docs, &source);
        let save = |path: &Path, revision: u64| {
            let sel = SelectionRequest {
                prefix: None,
                encoding: req.encoding.clone(),
                doc_id: req.doc_id,
                revision,
                ranges: vec![[1, 1]],
            };
            export(&docs, sel, path, &AtomicBool::new(false), |_, _| {})
        };
        assert!(save(&alias, req.revision).is_err());
        assert!(save(&other, req.revision).is_err());
        let new = dir.path().join("new.log");
        assert!(save(&new, req.revision + 1).is_err());
        assert!(!new.exists());
        assert!(save(&new, req.revision).unwrap());
        assert_eq!(fs::read(&new).unwrap(), b"second");
        assert_eq!(fs::read(&source).unwrap(), b"first\r\nsecond");
        assert_eq!(fs::read(&other).unwrap(), b"keep");
    }
}
