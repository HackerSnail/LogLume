//! Bounded QuickJS trial runs. Capture only the requested input, keep source
//! line numbers through filters, and never create a destination or temp file.
use super::{check_script_size, execute, RunStop, ScriptConsole, ScriptHost, ScriptStats};
use crate::dto::IpcError;
use crate::state::AppDocs;
use lumelog_core::doc::DocFile;
use lumelog_core::error::CoreError;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{ipc::Channel, AppHandle, Manager};

const ROWS: usize = 200;
const BYTES: usize = 2 * 1024 * 1024;
const SECONDS: u64 = 5;

type Row = (u64, String);
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Sample {
    Head { count: usize },
    // Zero-based list rows. A filtered selection may contain gaps.
    Selection { indices: Vec<u32> },
    // One-based CodeMirror rows, so a modified 200 MiB buffer need not be sent.
    Editor { rows: Vec<Row> },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    doc_id: u64,
    revision: u64,
    encoding: String,
    code: String,
    sample: Sample,
}

#[derive(Debug, Serialize)]
pub struct PreviewRow {
    line: u64,
    input: String,
    output: Option<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    rows: Vec<PreviewRow>,
    stats: ScriptStats,
    console: Vec<ScriptConsole>,
    failed_line: Option<u64>,
}

fn too_large() -> String {
    "预览输入超过 2 MiB，请减少行数或缩小选区".to_owned()
}
fn changed() -> String {
    "预览源文档已变化，请重新选择并运行".to_owned()
}
fn sample_error(e: CoreError) -> String {
    match e {
        CoreError::TooLarge | CoreError::Encoding(_) => too_large(),
        CoreError::LineOutOfRange => "所选行无效或仍在索引，请稍后再试".to_owned(),
        other => format!("读取预览行失败：{other}"),
    }
}

impl Sample {
    fn check(&self) -> Result<(), String> {
        match self {
            Self::Head { count } if (1..=ROWS).contains(count) => Ok(()),
            Self::Selection { indices }
                if (1..=ROWS).contains(&indices.len())
                    && indices.windows(2).all(|p| p[0] < p[1]) =>
            {
                Ok(())
            }
            Self::Editor { rows }
                if rows.len() <= ROWS
                    && rows.windows(2).all(|p| p[0].0 < p[1].0)
                    && rows.iter().all(|(n, s)| *n > 0 && !s.contains('\n')) =>
            {
                if rows.iter().map(|(_, s)| s.len() + 1).sum::<usize>() > BYTES {
                    Err(too_large())
                } else {
                    Ok(())
                }
            }
            _ => Err("预览最多 200 行，行号需要按原文顺序排列".to_owned()),
        }
    }

    fn capture(
        self,
        doc: &std::sync::Mutex<DocFile>,
        revision: u64,
        encoding: &str,
        cancel: &AtomicBool,
    ) -> Result<(PathBuf, Vec<Row>), String> {
        self.check()?;
        let d = doc.lock().map_err(|_| changed())?;
        if d.revision() != revision
            || (!matches!(self, Self::Editor { .. }) && d.encoding().as_str() != encoding)
        {
            return Err(changed());
        }
        let path = d.path().to_owned();
        let rows = match self {
            Self::Editor { rows } => rows,
            Self::Head { count } => {
                let mut source = d.read_snapshot().map_err(sample_error)?;
                drop(d);
                let mut reader = source.records(BYTES).map_err(sample_error)?;
                let mut size = 0;
                let mut rows = Vec::with_capacity(count);
                for _ in 0..count {
                    let Some(line) = reader
                        .next_line_while(|| !cancel.load(Ordering::Relaxed))
                        .map_err(sample_error)?
                    else {
                        break;
                    };
                    size += line.body().len() + 1;
                    if size > BYTES {
                        return Err(too_large());
                    }
                    rows.push((line.number, line.body().to_owned()));
                }
                source.verify().map_err(sample_error)?;
                rows
            }
            Self::Selection { mut indices } => {
                // A terminated file has a final empty display row, but it is
                // not a record that onLine would see during a full export.
                if d.index_done()
                    && indices.last().is_some_and(|&i| {
                        i as usize == d.record_count() && d.line_count() > d.record_count()
                    })
                {
                    indices.pop();
                }
                if indices.is_empty() {
                    return Ok((path, Vec::new()));
                }
                let ranges: Vec<_> = indices.iter().map(|&n| [n, n]).collect();
                let mut selected = d.select_records(&ranges).map_err(sample_error)?;
                drop(d);
                let body = selected.text(false, BYTES - 1).map_err(sample_error)?;
                indices
                    .into_iter()
                    .map(|n| u64::from(n) + 1)
                    .zip(body.split('\n').map(|s| s.to_owned()))
                    .collect()
            }
        };
        Ok((path, rows))
    }
}

fn trial(
    source: &std::path::Path,
    code: &str,
    input: Vec<Row>,
    cancel: Arc<AtomicBool>,
) -> Preview {
    let mut preview = Preview::default();
    let mut output_bytes = 0;
    let mut emit = |line, input: &str, output: Option<&str>| {
        output_bytes += output.map_or(0, |s| s.len() + 1);
        if output_bytes > BYTES {
            return Err(RunStop::Js(format!(
                "第 {line} 行使预览输出超过 2 MiB，请减少行数"
            )));
        }
        preview.rows.push(PreviewRow {
            line,
            input: input.to_owned(),
            output: output.map(str::to_owned),
        });
        Ok(())
    };
    let host = ScriptHost {
        on_console: &mut |m| preview.console.push(m),
        on_progress: &mut |_| {},
        emit: &mut emit,
        cancel: Arc::new(move || cancel.load(Ordering::Relaxed)),
        seconds: SECONDS,
    };
    let mut last = None;
    let iter = input
        .into_iter()
        .inspect(|(number, _)| last = Some(*number));
    if let Err(message) = execute(iter, source, code, &mut preview.stats, host) {
        preview.stats.error = Some(message);
    }
    if preview.stats.error.is_some() && preview.stats.scanned > preview.rows.len() as u64 {
        preview.failed_line = last;
    }
    preview
}

fn run(docs: &AppDocs, req: Request, cancel: Arc<AtomicBool>) -> Result<Preview, String> {
    let Request {
        doc_id,
        revision,
        encoding,
        code,
        sample,
    } = req;
    let doc = docs.get(doc_id).ok_or_else(changed)?;
    let (path, rows) = sample.capture(&doc, revision, &encoding, &cancel)?;
    let value = trial(&path, &code, rows, cancel);
    let live = docs.get(doc_id).ok_or_else(changed)?;
    let d = live.lock().map_err(|_| changed())?;
    if d.revision() != revision || d.path() != path || !Arc::ptr_eq(&doc, &live) {
        return Err(changed());
    }
    Ok(value)
}

#[tauri::command]
pub fn script_preview(
    state: tauri::State<'_, AppDocs>,
    app: AppHandle,
    request: Request,
    on_done: Channel<Preview>,
) -> Result<u64, IpcError> {
    check_script_size(request.code.len())?;
    let (id, cancel) = state.begin_search();
    let _handle = tauri::async_runtime::spawn_blocking(move || {
        let docs = app.state::<AppDocs>();
        let result =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&docs, request, cancel)))
                .unwrap_or_else(|_| Err("脚本预览内部异常".into()))
                .unwrap_or_else(|error| Preview {
                    stats: ScriptStats {
                        error: Some(error),
                        ..Default::default()
                    },
                    ..Default::default()
                });
        docs.end_search(id);
        let _ = on_done.send(result);
    });
    Ok(id)
}

#[cfg(test)]
mod tests;
