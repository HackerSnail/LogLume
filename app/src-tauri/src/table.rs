//! Tab-owned, immutable table snapshots. Retain record offsets in Rust and
//! return only requested rows and columns to the WebView.
use crate::dto::IpcError;
use crate::export_file::{reject_open_target, ExportFile};
use crate::state::AppDocs;
use lumelog_core::csv::{
    self, Comparison, Condition, Data, Options, Order, Output, SortMode, Table,
};
use lumelog_core::error::CoreError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Channel, AppHandle, Manager};

const MAX_TEXT: usize = 16 * 1024 * 1024;
const MAX_CELL_PREVIEW: usize = 512;

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError::new("invalid_argument", message)
}

fn stale() -> IpcError {
    invalid("文档或表格已变化，请重新解析")
}

fn stopped() -> IpcError {
    IpcError::new("io", "任务已停止，未覆盖原文件")
}

fn error(e: CoreError) -> IpcError {
    match e {
        CoreError::Encoding(message) | CoreError::InvalidPattern(message) => invalid(message),
        CoreError::Io(e) if e.kind() == io::ErrorKind::InvalidData => stale(),
        CoreError::Io(e) if e.kind() == io::ErrorKind::Interrupted => stopped(),
        CoreError::Io(e) if e.kind() == io::ErrorKind::FileTooLarge => {
            invalid("复制或提取限 16 MiB，请缩小范围或导出到文件")
        }
        CoreError::Io(e) => IpcError::new("io", format!("读写表格失败：{e}")),
        other => IpcError::from_core(other),
    }
}

fn worker_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("表格任务失败：{e}"))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    doc_id: u64,
    revision: u64,
    encoding: String,
    text: Option<String>,
    delimiter: Option<String>,
    header: bool,
    skip_lines: u64,
    conditions: Vec<Filter>,
    order: Option<Sort>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Filter {
    column: Option<usize>,
    op: String,
    value: String,
    case_sensitive: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sort {
    column: usize,
    descending: bool,
    text: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    session_id: u64,
    delimiter: char,
    header: Option<Vec<String>>,
    columns: usize,
    records: usize,
    matched: usize,
    lines: u64,
    skipped: u64,
    multiline: u64,
    ragged: u64,
    first_ragged: Option<u64>,
    invalid_lines: u64,
    editor: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    request_id: u64,
    completed: u64,
    total: u64,
    scanned: usize,
    matched: usize,
    sorting: bool,
}

struct Session {
    doc_id: u64,
    revision: u64,
    encoding: String,
    path: PathBuf,
    editor: bool,
    closed: AtomicBool,
    table: Table,
}

fn preview(s: &str, limit: usize) -> String {
    if s.len() <= limit {
        return s.to_owned();
    }
    let mut end = limit;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

impl Session {
    fn summary(&self, session_id: u64) -> Summary {
        let s = self.table.summary();
        Summary {
            session_id,
            delimiter: s.delimiter,
            header: s
                .header
                .as_ref()
                .map(|r| r.iter().map(|c| preview(c, 192)).collect()),
            columns: s.columns,
            records: s.records,
            matched: self.table.len(),
            lines: s.lines,
            skipped: s.skipped,
            multiline: s.multiline,
            ragged: s.ragged,
            first_ragged: s.first_ragged,
            invalid_lines: s.invalid_lines,
            editor: self.editor,
        }
    }

    fn check(&self, docs: &AppDocs) -> Result<(), IpcError> {
        let doc = docs.get(self.doc_id).ok_or_else(stale)?;
        let d = doc.lock().map_err(|_| stale())?;
        if self.closed.load(Ordering::Relaxed)
            || d.revision() != self.revision
            || d.encoding().as_str() != self.encoding
            || d.path() != self.path
        {
            return Err(stale());
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Sessions {
    next: AtomicU64,
    tables: Mutex<HashMap<u64, Arc<Session>>>,
}

impl Sessions {
    // Recheck the owner while holding the registry lock. A racing doc_close
    // either precedes this check or removes the newly registered table.
    fn insert(&self, docs: &AppDocs, session: Session) -> Result<Summary, IpcError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let summary = session.summary(id);
        let mut map = self.tables.lock().map_err(|_| stale())?;
        session.check(docs)?;
        map.insert(id, Arc::new(session));
        Ok(summary)
    }

    fn get(&self, id: u64) -> Result<Arc<Session>, IpcError> {
        self.tables
            .lock()
            .map_err(|_| stale())?
            .get(&id)
            .cloned()
            .ok_or_else(stale)
    }

    fn remove(&self, id: u64) {
        if let Some(session) = self
            .tables
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id)
        {
            session.closed.store(true, Ordering::Relaxed);
        }
    }

    pub(crate) fn remove_doc(&self, doc_id: u64) {
        self.tables
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, session| {
                if session.doc_id == doc_id {
                    session.closed.store(true, Ordering::Relaxed);
                    false
                } else {
                    true
                }
            });
    }
}

impl Request {
    fn build(
        self,
        docs: &AppDocs,
        cancel: &AtomicBool,
        mut report: impl FnMut(u64, csv::Progress),
    ) -> Result<Session, IpcError> {
        let editor = self.text.is_some();
        let (data, path, encoding) = {
            let doc = docs.get(self.doc_id).ok_or_else(stale)?;
            let d = doc.lock().map_err(|_| stale())?;
            if self.revision != d.revision() || (!editor && self.encoding != d.encoding().as_str())
            {
                return Err(stale());
            }
            let source = match self.text {
                Some(text) => Data::Editor(text),
                None if d.is_draft() => return Err(stale()),
                None => Data::File(d.read_snapshot().map_err(error)?),
            };
            (
                source,
                d.path().to_owned(),
                d.encoding().as_str().to_owned(),
            )
        };
        let options = Options {
            delimiter: self
                .delimiter
                .as_deref()
                .map(csv::delimiter)
                .transpose()
                .map_err(error)?,
            header: self.header,
            skip_lines: self.skip_lines,
            conditions: self
                .conditions
                .into_iter()
                .map(|f| {
                    Ok(Condition {
                        column: f.column,
                        comparison: Comparison::from_code(&f.op)
                            .ok_or_else(|| invalid("未知的表格筛选条件"))?,
                        value: f.value,
                        case_sensitive: f.case_sensitive,
                    })
                })
                .collect::<Result<_, IpcError>>()?,
            order: self.order.map(|s| Order {
                column: s.column,
                descending: s.descending,
                mode: if s.text {
                    SortMode::Text
                } else {
                    SortMode::Auto
                },
            }),
        };
        let total = data.size();
        let table = Table::build(
            data,
            options,
            |p| report(total, p),
            || cancel.load(Ordering::Relaxed),
        )
        .map_err(error)?;
        Ok(Session {
            doc_id: self.doc_id,
            revision: self.revision,
            encoding,
            editor,
            path,
            table,
            closed: AtomicBool::new(false),
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    session_id: u64,
    start: usize,
    end: usize,
    first_column: usize,
    end_column: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    line: u64,
    width: usize,
    cells: Vec<String>,
    /// Absolute, zero-based columns whose previews are clipped.
    clipped: Vec<usize>,
}

impl Session {
    fn page(&self, q: &Window) -> Result<Vec<Row>, IpcError> {
        if q.start > q.end
            || q.end > self.table.len()
            || q.end - q.start > 256
            || q.first_column >= q.end_column
            || q.end_column > self.table.summary().columns
            || q.end_column - q.first_column > 128
            || (q.end - q.start) * (q.end_column - q.first_column) > 8192
        {
            return Err(invalid("表格行列请求超出可用范围"));
        }
        let mut rows = Vec::with_capacity(q.end - q.start);
        self.table
            .visit(q.start..q.end, |row| {
                let mut clipped = vec![];
                let cells = (q.first_column..q.end_column)
                    .map(|i| {
                        let value = row.cells.get(i).map_or("", String::as_str);
                        if value.len() > MAX_CELL_PREVIEW {
                            clipped.push(i);
                        }
                        preview(value, MAX_CELL_PREVIEW)
                    })
                    .collect();
                rows.push(Row {
                    line: row.line,
                    width: row.cells.len(),
                    cells,
                    clipped,
                });
                Ok(())
            })
            .map_err(error)?;
        Ok(rows)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    session_id: u64,
    start: usize,
    end: usize,
    columns: Vec<usize>,
    header: bool,
    line_numbers: bool,
    format: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extracted {
    written: usize,
    text: Option<String>,
}

#[derive(Default)]
struct Clipboard(Vec<u8>);

impl Write for Clipboard {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > MAX_TEXT - self.0.len() {
            return Err(io::ErrorKind::FileTooLarge.into());
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Session {
    fn output(
        &self,
        docs: &AppDocs,
        selection: Selection,
        target: Option<&Path>,
        cancel: &AtomicBool,
        mut report: impl FnMut(usize),
    ) -> Result<Extracted, IpcError> {
        self.check(docs)?;
        let stop = || cancel.load(Ordering::Relaxed) || self.closed.load(Ordering::Relaxed);
        let columns = selection.columns;
        if selection.start > selection.end
            || selection.end > self.table.len()
            || columns.len() > self.table.summary().columns
            || columns.iter().any(|&i| i >= self.table.summary().columns)
            || columns.iter().collect::<HashSet<_>>().len() != columns.len()
        {
            return Err(invalid("请选择表格中有效的行列，列号不能重复"));
        }
        let range = selection.start..selection.end;
        report(0);
        if stop() {
            return Err(stopped());
        }
        let mut clipboard = Clipboard::default();
        if selection.format == "cell" {
            if range.len() != 1 || columns.len() != 1 || target.is_some() {
                return Err(invalid("请选择一个单元格"));
            }
            self.table
                .visit(range, |row| {
                    if let Some(value) = row.cells.get(columns[0]) {
                        clipboard.write_all(value.as_bytes())?;
                    }
                    Ok(())
                })
                .map_err(error)?;
            report(1);
        } else {
            let opts = Output {
                delimiter: match selection.format.as_str() {
                    "csv" => ',',
                    "tsv" => '\t',
                    _ => return Err(invalid("请选择 CSV 或 TSV 格式")),
                },
                columns,
                header: selection.header,
                line_numbers: selection.line_numbers,
                bom: target.is_some(),
            };
            if let Some(path) = target {
                reject_open_target(docs, self.doc_id, path)?;
                let mut output = ExportFile::create(&self.path, path)?;
                let written = self
                    .table
                    .write(range, &opts, &mut output.writer, report, stop)
                    .map_err(error)?;
                self.check(docs)?;
                reject_open_target(docs, self.doc_id, path)?;
                if stop() {
                    return Err(stopped());
                }
                output.finish(false)?;
                return Ok(Extracted {
                    written,
                    text: None,
                });
            }
            self.table
                .write(range, &opts, &mut clipboard, report, stop)
                .map_err(error)?;
            // A clipboard paste should not create a trailing empty row. The
            // raw cell path above keeps all embedded or trailing newlines.
            if clipboard.0.ends_with(b"\r\n") {
                clipboard.0.truncate(clipboard.0.len() - 2);
            }
        }
        self.check(docs)?;
        if stop() {
            return Err(stopped());
        }
        Ok(Extracted {
            written: selection.end - selection.start,
            text: Some(String::from_utf8(clipboard.0).map_err(worker_error)?),
        })
    }
}

async fn task<T: Send + 'static>(
    app: AppHandle,
    on_progress: Channel<Progress>,
    work: impl FnOnce(
            &AppDocs,
            &Sessions,
            &AtomicBool,
            &mut dyn FnMut(u64, csv::Progress),
        ) -> Result<T, IpcError>
        + Send
        + 'static,
) -> Result<T, IpcError> {
    let (id, cancel) = app.state::<AppDocs>().begin_search();
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut last = None;
        let mut report = |total, p: csv::Progress| {
            let tick = (
                p.bytes
                    .saturating_mul(1000)
                    .checked_div(total)
                    .unwrap_or(1000),
                p.sorting,
            );
            if last == Some(tick) && p.bytes != total {
                return;
            }
            last = Some(tick);
            if on_progress
                .send(Progress {
                    request_id: id,
                    completed: p.bytes,
                    total,
                    scanned: p.records,
                    matched: p.matched,
                    sorting: p.sorting,
                })
                .is_err()
            {
                cancel.store(true, Ordering::Relaxed);
            }
        };
        work(
            &handle.state::<AppDocs>(),
            &handle.state::<Sessions>(),
            &cancel,
            &mut report,
        )
    })
    .await;
    app.state::<AppDocs>().end_search(id);
    result.map_err(worker_error)?
}

#[tauri::command]
pub async fn table_open(
    app: AppHandle,
    request: Request,
    on_progress: Channel<Progress>,
) -> Result<Summary, IpcError> {
    task(app, on_progress, move |docs, sessions, cancel, report| {
        let session = request.build(docs, cancel, report)?;
        if cancel.load(Ordering::Relaxed) {
            return Err(stopped());
        }
        sessions.insert(docs, session)
    })
    .await
}

#[tauri::command]
pub async fn table_rows(app: AppHandle, page: Window) -> Result<Vec<Row>, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = app.state::<Sessions>().get(page.session_id)?;
        let docs = app.state::<AppDocs>();
        session.check(&docs)?;
        let rows = session.page(&page)?;
        session.check(&docs)?;
        Ok(rows)
    })
    .await
    .map_err(worker_error)?
}

#[tauri::command]
pub async fn table_output(
    app: AppHandle,
    selection: Selection,
    target_path: Option<String>,
    on_progress: Channel<Progress>,
) -> Result<Extracted, IpcError> {
    task(app, on_progress, move |docs, sessions, cancel, report| {
        let session = sessions.get(selection.session_id)?;
        let total = selection.end.saturating_sub(selection.start) as u64;
        session.output(
            docs,
            selection,
            target_path.as_deref().map(Path::new),
            cancel,
            |n| {
                report(
                    total,
                    csv::Progress {
                        bytes: n as u64,
                        records: n,
                        matched: n,
                        sorting: false,
                    },
                )
            },
        )
    })
    .await
}

#[tauri::command]
pub fn table_close(sessions: tauri::State<'_, Sessions>, session_id: u64) {
    sessions.remove(session_id);
}

#[cfg(test)]
mod tests;
