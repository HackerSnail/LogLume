//! Parser discovery and resolution. Only the backend enumerates files. The
//! dock returns the selected descriptor, never a path to open or code to run.

use super::*;
use sha2::{Digest, Sha256};
use std::io::Read;

/// Opaque identity and revision for a single entry. These bind the selected
/// name and exact bytes even if duplicate ids or the directory order change.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ParserEntry {
    #[serde(flatten)]
    pub info: ParserPluginInfo,
    source: String,
    version: String,
}

fn file_key(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default();
    format!("{:x}", Sha256::digest(name.as_encoded_bytes()))
}

fn candidates(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("读取插件目录失败：{e}")),
    };
    let mut files: Vec<_> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "js" || x == "wasm"))
        .collect();
    files.sort();
    Ok(files)
}

enum Source {
    Js(String),
    Wasm(Vec<u8>),
}

impl Source {
    fn read(path: &Path) -> Result<(Self, String), String> {
        let wasm = path.extension().is_some_and(|x| x == "wasm");
        let max = if wasm {
            crate::wasmi_host::MAX_WASM_BYTES
        } else {
            MAX_PLUGIN_JS_BYTES
        };
        if !path.is_file() {
            return Err("需要普通插件文件".into());
        }
        let mut bytes = Vec::new();
        let file = std::fs::File::open(path).map_err(|e| format!("读取失败：{e}"))?;
        if !file.metadata().is_ok_and(|m| m.is_file()) {
            return Err("需要普通插件文件".into());
        }
        file.take(max + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读取失败：{e}"))?;
        if bytes.len() as u64 > max {
            return Err(format!("插件文件过大（超过 {max} 字节）"));
        }
        let version = format!("{:x}", Sha256::digest(&bytes));
        let source = if wasm {
            Self::Wasm(bytes)
        } else {
            Self::Js(String::from_utf8(bytes).map_err(|_| "JS 插件须为 UTF-8")?)
        };
        Ok((source, version))
    }
}

impl ParserEntry {
    fn inspect(path: &Path) -> Result<Self, String> {
        let (code, version) = Source::read(path)?;
        let info = match code {
            Source::Js(code) => load_parser_metadata(&code)?,
            Source::Wasm(bytes) => {
                let info = crate::wasmi_host::WasmPlugin::instantiate(&bytes)?.meta()?;
                validate_parser_info(&info)?;
                info
            }
        };
        Ok(Self {
            info,
            source: file_key(path),
            version,
        })
    }

    fn resolve(&self, dir: &Path) -> Result<Source, String> {
        let path = candidates(dir)?
            .into_iter()
            .take(MAX_PLUGIN_FILES)
            .find(|p| file_key(p) == self.source)
            .ok_or("所选插件已移除或更名，请重载插件")?;
        let (code, version) = Source::read(&path).map_err(|e| format!("{e}，请重载插件"))?;
        if version != self.version {
            return Err(PLUGIN_CHANGED.into());
        }
        Ok(code)
    }

    pub(crate) fn run(
        &self,
        dir: &Path,
        mut lines: crate::input::DocLines,
        on_batch: &mut dyn FnMut(Vec<ParserRowJson>),
        on_console: &mut dyn FnMut(crate::script::ScriptConsole),
        cancel: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> ParserStats {
        let mut send = |_: &[ParserColumnJson], rows| on_batch(rows);
        let mut sink = ParserBatches::new(self.info.columns.len(), &mut send);
        let mut stats = if lines.cancelled() {
            ParserStats::default()
        } else {
            match self.resolve(dir) {
                Ok(Source::Js(code)) => {
                    run_parser_plugin(&mut lines, &code, &self.info, &mut sink, on_console, cancel)
                }
                Ok(Source::Wasm(wasm)) => crate::wasmi_host::run_wasm_parser(
                    &mut lines, &wasm, &self.info, &mut sink, cancel,
                ),
                Err(e) => ParserStats {
                    error: Some(e),
                    ..Default::default()
                },
            }
        };
        stats.cancelled |= lines.cancelled();
        if let Err(e) = lines.finish() {
            stats.error = Some(e.message);
        }
        if stats.error.is_none() {
            sink.flush();
        }
        stats
    }
}

/// One bad plugin cannot prevent subsequent plugins from loading. Discovery
/// and a run each initialise the selected plugin once, in separate sandboxes.
pub(crate) fn list_parser_plugins(dir: &Path) -> (Vec<ParserEntry>, Vec<String>) {
    let files = match candidates(dir) {
        Ok(files) => files,
        Err(e) => return (vec![], vec![e]),
    };
    let mut parsers = Vec::new();
    let mut errors = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let started = Instant::now();
    for path in files.iter().take(MAX_PLUGIN_FILES) {
        if started.elapsed() > LIST_BUDGET {
            errors.push("插件加载超时，其余文件已跳过".into());
            break;
        }
        let file = path.file_name().unwrap_or_default().to_string_lossy();
        match ParserEntry::inspect(path) {
            Ok(entry) if seen.insert(entry.info.id.clone()) => parsers.push(entry),
            Ok(entry) => errors.push(format!("{file}: 插件 id `{}` 重复，已跳过", entry.info.id)),
            Err(reason) => errors.push(format!("{file}: {reason}")),
        }
    }
    if files.len() > MAX_PLUGIN_FILES {
        errors.push(format!(
            "解析插件超过 {MAX_PLUGIN_FILES} 个，超出部分未加载"
        ));
    }
    (parsers, errors)
}

fn js_string<'js>(
    ctx: &rquickjs::Ctx<'js>,
    obj: &rquickjs::Object<'js>,
    field: &str,
) -> Result<String, String> {
    let v: rquickjs::Value = obj.get(field).map_err(|e| format!("plugin.{field}: {e}"))?;
    if !v.is_string() {
        return Err(format!("plugin.{field} 必须是字符串"));
    }
    let s = rquickjs::String::from_js(ctx, v).map_err(|e| format!("plugin.{field}: {e}"))?;
    s.to_string().map_err(|e| format!("plugin.{field}: {e}"))
}

/// Execute `*.js` once and read the `plugin` metadata object. No `parseLine`
/// call happens here — this only validates shape so the panel can offer the
/// plugin without running row logic.
fn load_parser_metadata(code: &str) -> Result<ParserPluginInfo, String> {
    let rt = rquickjs::Runtime::new().map_err(|e| format!("创建 JS 运行时失败：{e}"))?;
    rt.set_memory_limit(crate::script::MEMORY_LIMIT);
    rt.set_max_stack_size(crate::script::STACK_LIMIT);
    let start = Instant::now();
    rt.set_interrupt_handler(Some(Box::new(move || start.elapsed() > META_TIMEOUT)));
    let ctx = rquickjs::Context::full(&rt).map_err(|e| format!("创建 JS 上下文失败：{e}"))?;

    ctx.with(|ctx| -> Result<ParserPluginInfo, String> {
        // Metadata eval must not die on a stray console.* call.
        ctx.globals()
            .set(
                "__log",
                rquickjs::function::Func::from(|_level: String, _text: String| {}),
            )
            .map_err(|e| format!("注入 console 失败：{e}"))?;
        ctx.eval::<(), _>(crate::script::CONSOLE_SHIM)
            .map_err(|e| format!("执行失败：{}", crate::script::catch_message(&ctx, e)))?;
        ctx.eval::<(), _>(code)
            .map_err(|e| format!("执行失败：{}", crate::script::catch_message(&ctx, e)))?;

        read_js_plugin(&ctx).map(|(info, _)| info)
    })
}

/// Read once per context. In particular, a getter must not be able to return
/// a different column order between validation and invocation.
pub(super) fn read_js_plugin<'js>(
    ctx: &rquickjs::Ctx<'js>,
) -> Result<(ParserPluginInfo, rquickjs::Function<'js>), String> {
    use rquickjs::{Array, Object, Value};
    let globals = ctx.globals();
    let value: Value = match globals.get::<_, Value>("plugin") {
        Ok(v) if !v.is_undefined() => v,
        _ => ctx
            .eval("typeof plugin === 'object' && plugin !== null ? plugin : undefined")
            .map_err(|e| format!("执行失败：{}", crate::script::catch_message(ctx, e)))?,
    };
    // A top-level `const plugin` value must be copied out before the
    // context drops.
    let obj = Object::from_js(ctx, value).map_err(|_| "必须定义 plugin 对象".to_string())?;
    let parse_line: Value = obj
        .get("parseLine")
        .map_err(|e| format!("plugin.parseLine: {e}"))?;
    let parse_line = rquickjs::Function::from_js(ctx, parse_line)
        .map_err(|_| "plugin.parseLine(line, ctx) 必须是函数".to_string())?;
    let id = js_string(ctx, &obj, "id")?;
    let name = js_string(ctx, &obj, "name")?;

    let exts_val: Value = obj
        .get("extensions")
        .map_err(|e| format!("plugin.extensions: {e}"))?;
    let exts =
        Array::from_js(ctx, exts_val).map_err(|_| "plugin.extensions 必须是数组".to_string())?;
    if exts.is_empty() || exts.len() > MAX_EXTENSIONS {
        return Err(format!("plugin.extensions 须为 1–{MAX_EXTENSIONS} 个"));
    }
    let mut extensions = Vec::new();
    for item in exts.iter::<Value>() {
        let item = item.map_err(|e| format!("plugin.extensions: {e}"))?;
        if !item.is_string() {
            return Err("plugin.extensions 必须是字符串数组".into());
        }
        let s = rquickjs::String::from_js(ctx, item)
            .map_err(|e| format!("plugin.extensions: {e}"))?
            .to_string()
            .map_err(|e| format!("plugin.extensions: {e}"))?;
        extensions.push(s);
    }
    let cols_val: Value = obj
        .get("columns")
        .map_err(|e| format!("plugin.columns: {e}"))?;
    let cols =
        Array::from_js(ctx, cols_val).map_err(|_| "plugin.columns 必须是数组".to_string())?;
    let mut columns = Vec::new();
    if cols.is_empty() || cols.len() > MAX_COLUMNS {
        return Err(format!("plugin.columns 须为 1–{MAX_COLUMNS} 列"));
    }
    for item in cols.iter::<Value>() {
        let item = item.map_err(|e| format!("plugin.columns: {e}"))?;
        let col = Object::from_js(ctx, item)
            .map_err(|_| "plugin.columns 的元素必须是对象".to_string())?;
        let key = js_string(ctx, &col, "key").map_err(|e| format!("plugin.columns：{e}"))?;
        let label = js_string(ctx, &col, "label").map_err(|e| format!("plugin.columns：{e}"))?;
        columns.push(ParserColumnJson { key, label });
    }

    let info = ParserPluginInfo {
        id,
        name,
        extensions,
        columns,
    };
    validate_parser_info(&info)?;
    Ok((info, parse_line))
}

pub(crate) fn validate_parser_info(info: &ParserPluginInfo) -> Result<(), String> {
    check_id(&info.id)?;
    check_name(&info.name)?;
    if info.extensions.is_empty() || info.extensions.len() > MAX_EXTENSIONS {
        return Err(format!("extensions 须为 1–{MAX_EXTENSIONS} 个"));
    }
    for ext in &info.extensions {
        check_extension(ext)?;
    }
    if info.columns.is_empty() || info.columns.len() > MAX_COLUMNS {
        return Err(format!("columns 须为 1–{MAX_COLUMNS} 列"));
    }
    let mut seen = std::collections::HashSet::new();
    for col in &info.columns {
        if !seen.insert(&col.key) {
            return Err(format!("列 key `{}` 重复", col.key));
        }
        if col.key.is_empty() || col.key.chars().count() > 32 {
            return Err(format!("列 key `{}` 长度须为 1–32", col.key));
        }
        if !col
            .key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            return Err(format!("列 key `{}` 只允许字母、数字、`_`", col.key));
        }
        if col.label.trim().is_empty() || col.label.chars().count() > 64 {
            return Err(format!("列 `{}` 的 label 长度须为 1–64", col.key));
        }
    }
    Ok(())
}
