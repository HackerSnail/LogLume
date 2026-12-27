//! Export precisely the sorted/checked plugin rows the user reviewed. Running
//! the plugin again could give a different answer, even for identical input.
use crate::dto::IpcError;
use crate::export_file::{reject_open_target, same_path, ExportFile};
use crate::plugins::{ParserColumnJson, ParserRowJson, MAX_COLUMNS};
use crate::state::AppDocs;
use lumelog_core::csv::Output;
use serde::ser::{SerializeMap, SerializeStruct};
use serde::{Deserialize, Serialize, Serializer};
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const MAX_BATCH: usize = 2048;
const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Csv,
    Tsv,
    Jsonl,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    doc_id: u64,
    revision: u64,
    target: PathBuf,
    columns: Vec<ParserColumnJson>,
    format: Format,
    count: usize,
}

struct Export {
    request: Request,
    output: ExportFile,
    csv: Option<Output>,
    written: usize,
}

fn invalid(message: &str) -> IpcError {
    IpcError::new("invalid_argument", message)
}

fn io_error(e: impl std::fmt::Display) -> IpcError {
    IpcError::new("io", format!("解析结果导出失败：{e}"))
}

fn check_destination(docs: &AppDocs, config: &Path, request: &Request) -> Result<(), IpcError> {
    if same_path(config, &request.target) {
        return Err(invalid("不能覆盖应用配置，请另选路径"));
    }
    reject_open_target(docs, u64::MAX, &request.target)?;
    let changed = || invalid("文档已关闭或发生变化，未保存解析结果");
    let doc = docs.get(request.doc_id).ok_or_else(changed)?;
    if doc.lock().map_err(|_| changed())?.revision() != request.revision {
        return Err(changed());
    }
    Ok(())
}

fn spreadsheet_cell(s: &mut String) {
    let trimmed = s.trim();
    if s.starts_with(['\t', '\r', '\n'])
        || (trimmed.starts_with(['=', '+', '-', '@'])
            && !trimmed.parse::<f64>().is_ok_and(f64::is_finite))
    {
        s.insert(0, '\'');
    }
}

struct JsonFields<'a>(&'a [ParserColumnJson], &'a [String]);
impl Serialize for JsonFields<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut fields = serializer.serialize_map(Some(self.0.len()))?;
        for (col, value) in self.0.iter().zip(self.1) {
            fields.serialize_entry(&col.key, value)?;
        }
        fields.end()
    }
}

impl Export {
    fn begin(docs: &AppDocs, config: &Path, request: Request) -> Result<Self, IpcError> {
        if request.count == 0 || request.columns.is_empty() || request.columns.len() > MAX_COLUMNS {
            return Err(invalid("没有可以导出的结果或列数无效"));
        }
        let mut names = HashSet::new();
        for col in &request.columns {
            if col.key.is_empty() || col.key.len() > 32 || col.label.chars().count() > 64 {
                return Err(invalid("列名无效，请重载插件"));
            }
            if request.format == Format::Jsonl && !names.insert(&col.key) {
                return Err(invalid("插件列键重复，无法生成 JSONL，请选择 CSV 或 TSV"));
            }
        }
        check_destination(docs, config, &request)?;
        let mut output = ExportFile::create(config, &request.target)?;
        let csv = if request.format == Format::Jsonl {
            None
        } else {
            let csv = Output {
                delimiter: if request.format == Format::Csv {
                    ','
                } else {
                    '\t'
                },
                line_numbers: true,
                ..Default::default()
            };
            let headers: Vec<_> = request
                .columns
                .iter()
                .map(|c| {
                    let mut label = c.label.clone();
                    spreadsheet_cell(&mut label);
                    label
                })
                .collect();
            output.writer.write_all(b"\xef\xbb\xbf").map_err(io_error)?;
            csv.record(&mut output.writer, &headers, None)
                .map_err(io_error)?;
            Some(csv)
        };
        Ok(Self {
            request,
            output,
            csv,
            written: 0,
        })
    }

    fn push(&mut self, offset: usize, rows: Vec<ParserRowJson>) -> Result<usize, IpcError> {
        if offset != self.written
            || rows.is_empty()
            || rows.len() > MAX_BATCH
            || rows.len() > self.request.count - self.written
        {
            return Err(invalid("导出批次缺失、重复或越界，请重新导出"));
        }
        let mut bytes = 0;
        for mut row in rows {
            if row.line == 0 || row.cells.len() != self.request.columns.len() {
                return Err(invalid(
                    "行号或插件列数不一致，未导出，请重载插件后重新解析",
                ));
            }
            bytes += row.cells.iter().map(String::len).sum::<usize>();
            if bytes > MAX_BYTES {
                return Err(invalid("单批解析数据过大，请缩小插件输出"));
            }
            if let Some(csv) = &self.csv {
                row.cells.iter_mut().for_each(spreadsheet_cell);
                csv.record(&mut self.output.writer, &row.cells, Some(row.line))
                    .map_err(io_error)?;
            } else {
                let mut serializer = serde_json::Serializer::new(&mut self.output.writer);
                let mut record = serializer.serialize_struct("row", 2).map_err(io_error)?;
                record
                    .serialize_field("line", &row.line)
                    .map_err(io_error)?;
                record
                    .serialize_field("fields", &JsonFields(&self.request.columns, &row.cells))
                    .map_err(io_error)?;
                SerializeStruct::end(record).map_err(io_error)?;
                self.output.writer.write_all(b"\n").map_err(io_error)?;
            }
            self.written += 1;
        }
        Ok(self.written)
    }

    fn finish(self, docs: &AppDocs, config: &Path) -> Result<usize, IpcError> {
        if self.written != self.request.count {
            return Err(invalid("导出数据不完整，未保存文件"));
        }
        check_destination(docs, config, &self.request)?;
        self.output.finish(false)?;
        Ok(self.written)
    }
}

// The desktop has one plugin dock. Opening another export releases a staging
// file left by a webview reload. An old callback cannot touch the next job.
#[derive(Default)]
pub struct Session {
    next: AtomicU64,
    active: Mutex<Option<(u64, Export)>>,
}

fn expired() -> IpcError {
    invalid("导出已停止，请重新导出")
}

impl Session {
    fn start(&self, export: Export) -> Result<u64, IpcError> {
        let mut guard = self.active.lock().map_err(|_| expired())?;
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        *guard = Some((id, export));
        Ok(id)
    }

    fn push(&self, id: u64, offset: usize, rows: Vec<ParserRowJson>) -> Result<usize, IpcError> {
        let mut guard = self.active.lock().map_err(|_| expired())?;
        let (_, export) = guard
            .as_mut()
            .filter(|(key, _)| *key == id)
            .ok_or_else(expired)?;
        let result = export.push(offset, rows);
        if result.is_err() {
            guard.take();
        }
        result
    }

    fn take(&self, id: u64) -> Result<Export, IpcError> {
        let mut guard = self.active.lock().map_err(|_| expired())?;
        guard
            .take_if(|(key, _)| *key == id)
            .map(|(_, job)| job)
            .ok_or_else(expired)
    }
}

#[tauri::command]
pub async fn parser_export_begin(app: AppHandle, request: Request) -> Result<u64, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let export = Export::begin(
            &app.state::<AppDocs>(),
            &crate::commands::config_path(&app)?,
            request,
        )?;
        app.state::<Session>().start(export)
    })
    .await
    .map_err(io_error)?
}

#[tauri::command]
pub async fn parser_export_rows(
    app: AppHandle,
    id: u64,
    offset: usize,
    rows: Vec<ParserRowJson>,
) -> Result<usize, IpcError> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Session>().push(id, offset, rows))
        .await
        .map_err(io_error)?
}

#[tauri::command]
pub async fn parser_export_finish(app: AppHandle, id: u64) -> Result<usize, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let export = app.state::<Session>().take(id)?;
        export.finish(
            &app.state::<AppDocs>(),
            &crate::commands::config_path(&app)?,
        )
    })
    .await
    .map_err(io_error)?
}

#[tauri::command]
pub async fn parser_export_abort(app: AppHandle, id: u64) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ = app.state::<Session>().take(id);
    })
    .await
    .map_err(io_error)
}

#[cfg(test)]
mod tests;
