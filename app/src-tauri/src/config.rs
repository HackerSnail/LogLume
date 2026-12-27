//! Shared, lossless updates to the user's config.toml. Each writer starts
//! from the last published file, even if two settings dialogs save together.
use crate::commands::config_path;
use crate::dto::IpcError;
use crate::export_file::reject_open_target;
use crate::state::AppDocs;
use lumelog_core::doc::OutputTarget;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use toml_edit::{Document, Item, Table, TableLike, Value};

static WRITERS: Mutex<()> = Mutex::new(());
const BOM: char = '\u{feff}';

fn config_io(e: io::Error) -> IpcError {
    IpcError::new("io", format!("无法读写 config.toml（{e}）"))
}

fn conflict() -> IpcError {
    IpcError::new("conflict", "保存期间 config.toml 已被修改，请重新打开设置")
}

fn read(path: &Path) -> Result<Option<String>, IpcError> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(config_io(e)),
    }
}

pub(crate) fn load(app: &AppHandle) -> Result<String, IpcError> {
    let mut text = read(&config_path(app)?)?.unwrap_or_default();
    if text.starts_with(BOM) {
        text.remove(0);
    }
    Ok(text)
}

pub(crate) async fn update<T: Send + 'static>(
    app: AppHandle,
    change: impl FnOnce(&str) -> Result<(String, T), IpcError> + Send + 'static,
) -> Result<T, IpcError> {
    tauri::async_runtime::spawn_blocking(move || {
        update_at(&config_path(&app)?, &app.state::<AppDocs>(), change)
    })
    .await
    .map_err(|_| IpcError::new("io", "无法完成配置更新"))?
}

fn update_at<T>(
    path: &Path,
    docs: &AppDocs,
    change: impl FnOnce(&str) -> Result<(String, T), IpcError>,
) -> Result<T, IpcError> {
    let _guard = WRITERS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(config_io)?;
    }
    let target = OutputTarget::prepare(path).map_err(config_io)?;
    let before = read(path)?;
    let text = before.as_deref().unwrap_or_default();
    let source = text.strip_prefix(BOM).unwrap_or(text);
    let (body, result) = change(source).map_err(|mut e| {
        if e.code == "invalid_config" {
            e.message
                .push_str(&format!("，请先修复 {}", path.display()));
        }
        e
    })?;
    if body == source {
        return Ok(result);
    }

    let mut file = target.stage().map_err(config_io)?;
    if text.starts_with(BOM) {
        file.write_all("\u{feff}".as_bytes()).map_err(config_io)?;
    }
    file.write_all(body.as_bytes()).map_err(config_io)?;
    reject_open_target(docs, u64::MAX, path).map_err(|e| {
        if e.code == "invalid_argument" {
            IpcError::new(
                "conflict",
                "config.toml 已在标签中打开，请先关闭该文件再保存设置",
            )
        } else {
            e
        }
    })?;
    // Also catch a middle-only edit with unchanged size and timestamp.
    if read(path)? != before {
        return Err(conflict());
    }
    target.publish(file).map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            conflict()
        } else {
            config_io(e)
        }
    })?;
    Ok(result)
}

// Parser diagnostics include entire lines, potentially with a secret. Only
// return positions, never the source or the text of a parser error over IPC.
fn parse(text: &str) -> Result<Document, IpcError> {
    text.parse::<Document>().map_err(|e| {
        let position = e
            .span()
            .map(|span| {
                let line = text
                    .as_bytes()
                    .iter()
                    .take(span.start)
                    .filter(|&&b| b == b'\n')
                    .count()
                    + 1;
                format!("第 {line} 行附近")
            })
            .unwrap_or_default();
        IpcError::new(
            "invalid_config",
            format!("config.toml {position}格式错误，未写入"),
        )
    })
}

pub(crate) fn edit(
    text: &str,
    apply: impl FnOnce(&mut Table) -> Result<(), IpcError>,
) -> Result<String, IpcError> {
    let mut doc = parse(text)?;
    apply(doc.as_table_mut())?;
    let mut next = doc.to_string();
    if !text.is_empty() && !text.ends_with('\n') && next.ends_with('\n') {
        next.pop();
    }
    if text
        .split_once('\n')
        .is_some_and(|(line, _)| line.ends_with('\r'))
    {
        next = next.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    parse(&next)?;
    Ok(next)
}

fn unexpected() -> IpcError {
    IpcError::new("invalid_config", "config.toml 设置结构异常，未覆盖")
}

pub(crate) fn section<'a>(
    root: &'a mut Table,
    key: &str,
) -> Result<&'a mut dyn TableLike, IpcError> {
    root.entry(key)
        .or_insert(Item::Table(Table::new()))
        .as_table_like_mut()
        .ok_or_else(unexpected)
}

/// Replace a scalar in place so its key, spacing and trailing comments survive.
pub(crate) fn set(
    table: &mut dyn TableLike,
    key: &str,
    value: impl Into<Value>,
) -> Result<(), IpcError> {
    let mut next = value.into();
    if let Some(item) = table.get_mut(key) {
        let old = item.as_value_mut().ok_or_else(unexpected)?;
        if old.is_array() || old.is_inline_table() {
            return Err(unexpected());
        }
        if (old.is_str() && old.as_str() == next.as_str())
            || (old.is_bool() && old.as_bool() == next.as_bool())
            || (old.is_float() && old.as_float() == next.as_float())
        {
            return Ok(());
        }
        *next.decor_mut() = old.decor().clone();
        *old = next;
    } else {
        table.insert(key, Item::Value(next));
    }
    Ok(())
}

pub(crate) fn remove(table: &mut dyn TableLike, key: &str) -> Result<(), IpcError> {
    if table
        .get(key)
        .is_some_and(|v| !v.is_value() || v.is_array() || v.is_inline_table())
    {
        return Err(unexpected());
    }
    table.remove(key);
    Ok(())
}

#[cfg(test)]
mod tests;
