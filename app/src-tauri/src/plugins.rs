//! Declarative syntax plugins (plugin interface, increment 1 — spec
//! `docs/specs/2026-10-30-plugin-syntax-design.md`). Plugins live in
//! `$APP_CONFIG/LumeLog/plugins/*.json`, one highlighting mode per file, and
//! carry NO executable code: extensions, an optional line-comment token,
//! keywords and ordered regex rules with a fixed tag vocabulary. This module
//! only reads and validates; tokenizing happens in the frontend
//! (`StreamLanguage`), where CodeMirror lives.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use rquickjs::FromJs;

pub mod builtin;
mod catalog;
pub use catalog::ParserEntry;
pub(crate) use catalog::{list_parser_plugins, validate_parser_info};

use crate::dto::IpcError;

/// Upper bounds — a manifest is a config file, not a data set.
pub(crate) const MAX_PLUGIN_FILES: usize = 64;
pub(crate) const MAX_PLUGIN_BYTES: u64 = 256 * 1024;
pub(crate) const MAX_EXTENSIONS: usize = 16;
pub(crate) const MAX_KEYWORDS: usize = 512;
pub(crate) const MAX_RULES: usize = 32;
/// Parser plugins are source code (like scripts), not data: 1 MiB cap.
pub(crate) const MAX_PLUGIN_JS_BYTES: u64 = 1024 * 1024;
pub(crate) const MAX_COLUMNS: usize = 32;
/// Metadata loading executes the plugin once; a plugin that stalls its eval
/// must not multiply into a minutes-long listing.
const META_TIMEOUT: Duration = Duration::from_secs(5);
/// Whole-listing budget before remaining files are skipped.
const LIST_BUDGET: Duration = Duration::from_secs(15);

/// The tag vocabulary a rule may target. Kept identical to the tags the log/INI
/// stream modes use; the frontend maps them 1:1 onto CodeMirror stream tokens.
const TAGS: [&str; 7] = [
    "className",
    "keyword",
    "number",
    "string",
    "comment",
    "propertyName",
    "operator",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyntaxRuleJson {
    pub regex: String,
    pub tag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SyntaxPluginJson {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub line_comment: Option<String>,
    #[serde(default)]
    pub rules: Vec<SyntaxRuleJson>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxPluginsReply {
    pub directory: String,
    pub plugins: Vec<SyntaxPluginJson>,
    /// `<file>: <reason>` for every manifest that failed to load.
    pub errors: Vec<String>,
}

pub(crate) fn plugins_dir(app: &tauri::AppHandle) -> Result<PathBuf, IpcError> {
    let config = crate::commands::config_path(app)?;
    Ok(config
        .parent()
        .map(|p| p.join("plugins"))
        .unwrap_or_else(|| PathBuf::from("plugins")))
}

/// Read and validate every `*.json` under `dir`. One bad file never blocks the
/// rest: it becomes an `<file>: <reason>` entry in `errors`. Files are visited
/// in file-name order so duplicate ids resolve deterministically (first wins).
pub(crate) fn load_syntax_plugins(dir: &Path) -> (Vec<SyntaxPluginJson>, Vec<String>) {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (Vec::new(), Vec::new()),
        Err(e) => return (Vec::new(), vec![format!("读取插件目录失败: {e}")]),
    };
    let mut files: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    let (plugins, errors) = load_sorted(&files);
    let mut errors = errors;
    if files.len() > MAX_PLUGIN_FILES {
        errors.push(format!(
            "插件文件超过 {} 个，超出部分未加载",
            MAX_PLUGIN_FILES
        ));
    }
    (plugins, errors)
}

fn load_sorted(files: &[PathBuf]) -> (Vec<SyntaxPluginJson>, Vec<String>) {
    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for path in files.iter().take(MAX_PLUGIN_FILES) {
        let file = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        match load_one(path) {
            Ok(p) => {
                if seen.contains(&p.id) {
                    errors.push(format!("{file}: 插件 id `{}` 重复，已跳过", p.id));
                } else {
                    seen.push(p.id.clone());
                    plugins.push(p);
                }
            }
            Err(reason) => errors.push(format!("{file}: {reason}")),
        }
    }
    (plugins, errors)
}

fn load_one(path: &Path) -> Result<SyntaxPluginJson, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取失败: {e}"))?;
    if meta.len() > MAX_PLUGIN_BYTES {
        return Err(format!("文件过大（超过 {} 字节）", MAX_PLUGIN_BYTES));
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取失败: {e}"))?;
    let plugin: SyntaxPluginJson =
        serde_json::from_str(&text).map_err(|e| format!("JSON 无效: {e}"))?;
    validate(&plugin)?;
    Ok(plugin)
}

/// Shared field rules for both plugin kinds (syntax JSON / parser JS).
pub(crate) fn check_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.chars().count() > 64 {
        return Err("id 长度须为 1–64".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("id 只允许字母、数字、`-`、`_`".into());
    }
    Ok(())
}

pub(crate) fn check_name(name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 64 {
        return Err("name 长度须为 1–64".into());
    }
    Ok(())
}

pub(crate) fn check_extension(ext: &str) -> Result<(), String> {
    if ext.is_empty() || ext.chars().count() > 16 {
        return Err(format!("扩展名 `{ext}` 长度须为 1–16"));
    }
    if !ext
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("扩展名 `{ext}` 含不允许的字符"));
    }
    Ok(())
}

/// Validate one syntax manifest (spec §2 of Plan 17). Returns a user-facing
/// reason on failure.
fn validate(p: &SyntaxPluginJson) -> Result<(), String> {
    check_id(&p.id)?;
    check_name(&p.name)?;
    if p.extensions.is_empty() || p.extensions.len() > MAX_EXTENSIONS {
        return Err(format!("extensions 须为 1–{MAX_EXTENSIONS} 个"));
    }
    for ext in &p.extensions {
        check_extension(ext)?;
    }
    if p.keywords.len() > MAX_KEYWORDS {
        return Err(format!("keywords 超过 {MAX_KEYWORDS} 个"));
    }
    for kw in &p.keywords {
        if kw.is_empty() || kw.chars().count() > 64 {
            return Err(format!("关键词 `{kw}` 长度须为 1–64"));
        }
        if kw.chars().any(|c| c.is_whitespace()) {
            return Err(format!("关键词 `{kw}` 不能含空白"));
        }
    }
    if let Some(lc) = &p.line_comment {
        if lc.is_empty() || lc.chars().count() > 8 || lc.chars().any(|c| c.is_whitespace()) {
            return Err("lineComment 须为 1–8 个非空白字符".into());
        }
    }
    if p.rules.len() > MAX_RULES {
        return Err(format!("rules 超过 {MAX_RULES} 条"));
    }
    for rule in &p.rules {
        if rule.regex.is_empty() || rule.regex.chars().count() > 512 {
            return Err("规则的 regex 长度须为 1–512".into());
        }
        if !TAGS.contains(&rule.tag.as_str()) {
            return Err(format!("规则的 tag `{}` 不在允许集内", rule.tag));
        }
    }
    Ok(())
}

/// IPC entry: list the syntax plugins under `$APP_CONFIG/LumeLog/plugins`.
#[tauri::command]
pub fn syntax_plugins_list(app: tauri::AppHandle) -> Result<SyntaxPluginsReply, IpcError> {
    let dir = plugins_dir(&app)?;
    let (plugins, errors) = load_syntax_plugins(&dir);
    Ok(SyntaxPluginsReply {
        directory: dir.to_string_lossy().into_owned(),
        plugins,
        errors,
    })
}

// ---- parser plugins (increment 2: QuickJS `parseLine`) ----------------------

/// One table column a parser plugin emits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserColumnJson {
    pub key: String,
    pub label: String,
}

/// Metadata read by executing the plugin once in the sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserPluginInfo {
    pub id: String,
    pub name: String,
    pub extensions: Vec<String>,
    pub columns: Vec<ParserColumnJson>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserPluginsReply {
    pub parsers: Vec<ParserEntry>,
    pub errors: Vec<String>,
}

/// Discover plugins off the window thread: sandbox initialisation may be slow.
#[tauri::command]
pub async fn parser_plugins_list(app: tauri::AppHandle) -> Result<ParserPluginsReply, IpcError> {
    let dir = plugins_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (parsers, errors) = list_parser_plugins(&dir);
        ParserPluginsReply { parsers, errors }
    })
    .await
    .map_err(|e| IpcError::new("io", format!("加载解析插件失败：{e}")))
}

pub(crate) const PLUGIN_CHANGED: &str = "插件内容或列定义已变化，请重载插件";
/// Rows per IPC frame (`can_parse`'s 512/batch policy).
pub(crate) const PARSER_BATCH: usize = 512;
/// Total wall-clock budget for one parse run (script engine parity).
pub(crate) const RUN_SECONDS: u64 = crate::script::MAX_SECONDS;
/// One cell that huge would wreck the IPC frame more than help anyone.
const MAX_CELL_CHARS: usize = 4096;

/// One parsed row: the 1-based source line (editor jump) plus the cell strings
/// in the plugin's declared column order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserRowJson {
    pub line: u64,
    pub cells: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserStats {
    pub rows: u64,
    pub lines: u64,
    pub skipped: u64,
    pub truncated_cells: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<builtin::Report>,
    pub cancelled: bool,
    pub error: Option<String>,
}

/// Both engines use the same row checks and IPC limits, including Wasm
/// finish() output. Bound text per batch for wide tables with long fields.
pub(crate) struct ParserBatches<'a> {
    columns: usize,
    schema: Vec<ParserColumnJson>,
    rows: Vec<ParserRowJson>,
    bytes: usize,
    send: &'a mut dyn FnMut(&[ParserColumnJson], Vec<ParserRowJson>),
}

impl<'a> ParserBatches<'a> {
    fn new(columns: usize, send: &'a mut dyn FnMut(&[ParserColumnJson], Vec<ParserRowJson>)) -> Self {
        Self { columns, schema: vec![], rows: vec![], bytes: 0, send }
    }

    pub(crate) fn push(&mut self, mut row: ParserRowJson, stats: &mut ParserStats) -> Result<(), String> {
        if row.line == 0 || row.line > stats.lines {
            return Err(format!("插件返回的行号 {} 超出已扫描的 {} 行", row.line, stats.lines));
        }
        if row.cells.len() != self.columns {
            return Err(format!("第 {} 行返回 {} 列，预期 {} 列", row.line, row.cells.len(), self.columns));
        }
        let mut bytes = 0;
        for s in &mut row.cells {
            if s.len() > MAX_CELL_CHARS {
                if let Some((end, _)) = s.char_indices().nth(MAX_CELL_CHARS) {
                    s.truncate(end);
                    s.shrink_to_fit();
                    stats.truncated_cells += 1;
                }
            }
            bytes += s.len();
        }
        if self.bytes + bytes > 2 * 1024 * 1024 {
            self.flush();
        }
        self.bytes += bytes;
        self.rows.push(row);
        stats.rows += 1;
        if self.rows.len() == PARSER_BATCH {
            self.flush();
        }
        Ok(())
    }

    fn flush(&mut self) {
        if !self.rows.is_empty() {
            (self.send)(&self.schema, std::mem::take(&mut self.rows));
            self.bytes = 0;
        }
    }
}

/// Row-object → cells conversion lives in JS so `String(number)` keeps JS
/// formatting; `null` marks a value type the table cannot show (warned once).
const CELLS_SHIM: &str = r#"
globalThis.__cells = function (row, keys) {
  var out = new Array(keys.length);
  for (var i = 0; i < keys.length; i++) {
    var v = row[keys[i]];
    if (v === undefined || v === null) out[i] = "";
    else if (typeof v === "string") out[i] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[i] = String(v);
    else out[i] = null;
  }
  return out;
};
"#;

enum ParseStop {
    Js(String),
    Cancelled,
}

/// The sandbox runs the same bytes that were checked against the listing.
fn run_parser_plugin(
    lines: &mut crate::input::DocLines,
    code: &str,
    expected: &ParserPluginInfo,
    sink: &mut ParserBatches<'_>,
    on_console: &mut dyn FnMut(crate::script::ScriptConsole),
    cancel: Arc<dyn Fn() -> bool + Send + Sync>,
) -> ParserStats {
    use rquickjs::{Array, Context, Function, Object, Runtime, Value};
    use rquickjs::function::Func;

    let mut stats = ParserStats::default();
    let source_path = lines.path().to_string_lossy().into_owned();

    let rt = match Runtime::new() {
        Ok(rt) => rt,
        Err(e) => {
            stats.error = Some(format!("创建 JS 运行时失败：{e}"));
            return stats;
        }
    };
    rt.set_memory_limit(crate::script::MEMORY_LIMIT);
    rt.set_max_stack_size(crate::script::STACK_LIMIT);
    let start = Instant::now();
    let deadline = Duration::from_secs(RUN_SECONDS);
    {
        let cancel = cancel.clone();
        rt.set_interrupt_handler(Some(Box::new(move || {
            cancel() || start.elapsed() > deadline
        })));
    }
    let ctx = match Context::full(&rt) {
        Ok(c) => c,
        Err(e) => {
            stats.error = Some(format!("创建 JS 上下文失败：{e}"));
            return stats;
        }
    };

    let console_pending: std::rc::Rc<std::cell::RefCell<Vec<crate::script::ScriptConsole>>> =
        std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let console_buf = std::rc::Rc::new(std::cell::RefCell::new(crate::script::ConsoleBuf::new()));
    let mut cancelled = false;
    let mut script_error: Option<String> = None;

    let result = ctx.with(|ctx| -> Result<(), ParseStop> {
        let globals = ctx.globals();
        let log = {
            let pending = console_pending.clone();
            let buf = console_buf.clone();
            Func::from(move |level: String, text: String| {
                if let Some(msg) = buf.borrow_mut().push(&level, text) {
                    pending.borrow_mut().push(msg);
                }
            })
        };
        globals
            .set("__log", log)
            .map_err(|e| ParseStop::Js(format!("注入 console 失败：{e}")))?;
        ctx.eval::<(), _>(crate::script::CONSOLE_SHIM)
            .map_err(|e| ParseStop::Js(crate::script::catch_message(&ctx, e)))?;
        ctx.eval::<(), _>(CELLS_SHIM)
            .map_err(|e| ParseStop::Js(crate::script::catch_message(&ctx, e)))?;
        ctx.eval::<(), _>(code)
            .map_err(|e| ParseStop::Js(format!("插件错误：{}", crate::script::catch_message(&ctx, e))))?;

        let (info, parse_line) = catalog::read_js_plugin(&ctx).map_err(ParseStop::Js)?;
        if info != *expected {
            return Err(ParseStop::Js(PLUGIN_CHANGED.into()));
        }
        let columns = &info.columns;
        let keys = Array::new(ctx.clone())
            .map_err(|e| ParseStop::Js(format!("构建列参数失败：{e}")))?;
        for (i, col) in columns.iter().enumerate() {
            keys.set(i, col.key.as_str())
                .map_err(|e| ParseStop::Js(format!("构建列参数失败：{e}")))?;
        }
        let keys_value = keys.clone().into_value();
        let cells_fn: Function = globals
            .get("__cells")
            .map_err(|e| ParseStop::Js(format!("内部转换器缺失：{e}")))?;

        let mut warned_unsupported = false;
        for (line_number, text) in lines.by_ref() {
            if cancel() {
                cancelled = true;
                break;
            }
            if start.elapsed() > deadline {
                script_error = Some(format!("解析超时（{RUN_SECONDS}s）"));
                break;
            }
            stats.lines += 1;
            let ctx_obj = Object::new(ctx.clone())
                .map_err(|e| ParseStop::Js(format!("创建 ctx 失败：{e}")))?;
            ctx_obj
                .set("lineNumber", line_number as f64)
                .map_err(|e| ParseStop::Js(format!("设置 ctx.lineNumber 失败：{e}")))?;
            ctx_obj
                .set("index", line_number.saturating_sub(1) as f64)
                .map_err(|e| ParseStop::Js(format!("设置 ctx.index 失败：{e}")))?;
            ctx_obj
                .set("path", source_path.as_str())
                .map_err(|e| ParseStop::Js(format!("设置 ctx.path 失败：{e}")))?;

            let row: Value = parse_line.call((text, ctx_obj)).map_err(|e| {
                if cancel() {
                    ParseStop::Cancelled
                } else if start.elapsed() > deadline {
                    ParseStop::Js(format!("解析超时（{RUN_SECONDS}s）"))
                } else {
                    ParseStop::Js(format!(
                        "第 {line_number} 行：{}",
                        crate::script::catch_message(&ctx, e)
                    ))
                }
            })?;
            if row.is_null() || row.is_undefined() {
                stats.skipped += 1;
            } else if row.is_object() {
                let cells_val: Value = cells_fn.call((row, keys_value.clone())).map_err(|e| {
                    if cancel() {
                        ParseStop::Cancelled
                    } else {
                        ParseStop::Js(format!(
                            "第 {line_number} 行：{}",
                            crate::script::catch_message(&ctx, e)
                        ))
                    }
                })?;
                let cells_arr = Array::from_js(&ctx, cells_val)
                    .map_err(|_| ParseStop::Js("内部转换器返回异常".into()))?;
                let mut cells = Vec::with_capacity(columns.len());
                for cv in cells_arr.iter::<Value>() {
                    let cv = cv.map_err(|e| ParseStop::Js(format!("第 {line_number} 行：{e}")))?;
                    if cv.is_string() {
                        let s = rquickjs::String::from_js(&ctx, cv)
                            .map_err(|e| ParseStop::Js(format!("第 {line_number} 行：{e}")))?
                            .to_string()
                            .map_err(|e| ParseStop::Js(format!("第 {line_number} 行：{e}")))?;
                        cells.push(s);
                    } else {
                        // __cells only emits null for unsupported value types.
                        if !warned_unsupported {
                            warned_unsupported = true;
                            on_console(crate::script::ScriptConsole {
                                level: "warn".into(),
                                text: "parseLine 返回的列值类型不受支持，已置空".into(),
                            });
                        }
                        cells.push(String::new());
                    }
                }
                sink.push(ParserRowJson { line: line_number, cells }, &mut stats)
                    .map_err(ParseStop::Js)?;
            } else {
                return Err(ParseStop::Js(format!(
                    "第 {line_number} 行：parseLine 必须返回对象、null 或 undefined"
                )));
            }

            let msgs: Vec<_> = console_pending.borrow_mut().drain(..).collect();
            for m in msgs {
                on_console(m);
            }
        }
        Ok(())
    });

    let msgs: Vec<_> = console_pending.borrow_mut().drain(..).collect();
    for m in msgs {
        on_console(m);
    }
    if let Err(stop) = result {
        match stop {
            ParseStop::Cancelled => cancelled = true,
            ParseStop::Js(_) if cancel() => cancelled = true,
            ParseStop::Js(_) if start.elapsed() > deadline => {
                script_error = Some(format!("解析超时（{RUN_SECONDS}s）"));
            }
            ParseStop::Js(msg) => script_error = Some(msg),
        }
    }
    stats.cancelled = cancelled;
    stats.error = script_error;
    stats
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, body: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(name), body).unwrap();
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lumelog-plugins-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const VALID: &str = r##"{
        "id": "plc-log",
        "name": "PLC 日志",
        "extensions": ["plc", "plclog"],
        "lineComment": "#",
        "keywords": ["START", "STOP"],
        "rules": [
            { "regex": "^\\d{2}:\\d{2}", "tag": "className" },
            { "regex": "0x[0-9a-fA-F]+", "tag": "number" }
        ]
    }"##;

    #[test]
    fn missing_dir_yields_empty() {
        let (plugins, errors) = load_syntax_plugins(&temp_dir("missing").join("nope"));
        assert!(plugins.is_empty());
        assert!(errors.is_empty());
        std::fs::remove_dir_all(temp_dir("missing")).ok();
    }

    #[test]
    fn valid_manifest_loads() {
        let dir = temp_dir("valid");
        write(&dir, "plc.json", VALID);
        let (plugins, errors) = load_syntax_plugins(&dir);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].id, "plc-log");
        assert_eq!(plugins[0].extensions, vec!["plc", "plclog"]);
        assert_eq!(plugins[0].line_comment.as_deref(), Some("#"));
        assert_eq!(plugins[0].rules.len(), 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn bad_tag_is_rejected() {
        let dir = temp_dir("badtag");
        write(&dir, "a.json", VALID.replace("\"className\"", "\"colorful\"").as_str());
        let (plugins, errors) = load_syntax_plugins(&dir);
        assert!(plugins.is_empty());
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("a.json:"), "{errors:?}");
        assert!(errors[0].contains("tag"), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unknown_field_is_rejected() {
        let dir = temp_dir("unknown");
        write(
            &dir,
            "a.json",
            VALID.replace("\"keywords\"", "\"keywrds\"").as_str(),
        );
        let (_, errors) = load_syntax_plugins(&dir);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("unknown field") || errors[0].contains("JSON"), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn broken_json_does_not_block_others() {
        let dir = temp_dir("mixed");
        write(&dir, "a-broken.json", "{ not json");
        write(&dir, "b-good.json", VALID);
        let (plugins, errors) = load_syntax_plugins(&dir);
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].id, "plc-log");
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("a-broken.json:"), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn duplicate_id_first_file_wins() {
        let dir = temp_dir("dup");
        write(&dir, "a.json", VALID);
        write(&dir, "b.json", VALID.replace("\"PLC 日志\"", "\"副本\"").as_str());
        let (plugins, errors) = load_syntax_plugins(&dir);
        assert_eq!(plugins.len(), 1);
        assert_eq!(plugins[0].name, "PLC 日志");
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("b.json:"), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn limits_are_enforced() {
        let dir = temp_dir("limits");
        // extensions overflow
        let exts: Vec<String> = (0..17).map(|i| format!("e{i}")).collect();
        write(
            &dir,
            "ext.json",
            VALID.replace("[\"plc\", \"plclog\"]", &serde_json::to_string(&exts).unwrap()).as_str(),
        );
        let (_, errors) = load_syntax_plugins(&dir);
        assert!(errors.iter().any(|e| e.contains("extensions")), "{errors:?}");
        // whitespace in keyword
        write(&dir, "kw.json", VALID.replace("\"START\", \"STOP\"", "\"A B\"").as_str());
        let (_, errors) = load_syntax_plugins(&dir);
        assert!(errors.iter().any(|e| e.contains("空白")), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn non_json_files_are_ignored() {
        let dir = temp_dir("ext");
        write(&dir, "readme.txt", "hello");
        write(&dir, "plc.json", VALID);
        let (plugins, errors) = load_syntax_plugins(&dir);
        assert_eq!(plugins.len(), 1);
        assert!(errors.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- parser plugins (increment 2) --------------------------------------

    const PARSER_OK: &str = r##"
        var plugin = {
            id: "myfmt",
            name: "My 格式",
            extensions: ["mylog"],
            columns: [
                { key: "time", label: "时间" },
                { key: "level", label: "级别" },
            ],
            parseLine(line, ctx) { return null; },
        };
    "##;

    #[test]
    fn parser_metadata_loads() {
        let dir = temp_dir("pmeta");
        write(&dir, "myfmt.js", PARSER_OK);
        write(&dir, "syntax.json", VALID); // syntax plugins stay out of this list
        let (parsers, errors) = list_parser_plugins(&dir);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(parsers.len(), 1);
        assert_eq!(parsers[0].info.id, "myfmt");
        assert_eq!(parsers[0].info.columns.len(), 2);
        assert_eq!(parsers[0].info.columns[0].key, "time");
        assert_eq!(parsers[0].info.extensions, vec!["mylog"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_metadata_rejects_bad_shapes() {
        let dir = temp_dir("pbad");
        // no plugin object at all
        write(&dir, "a.js", "var x = 1;\n");
        // parseLine missing
        write(&dir, "b.js", r##"var plugin = { id: "b", name: "b", extensions: ["b"], columns: [{key:"k",label:"K"}] };"##);
        // columns empty
        write(&dir, "c.js", r##"var plugin = { id: "c", name: "c", extensions: ["c"], columns: [], parseLine() { return null; } };"##);
        // duplicate column key
        write(&dir, "d.js", r##"var plugin = { id: "d", name: "d", extensions: ["d"], columns: [{key:"k",label:"K"},{key:"k",label:"K2"}], parseLine() { return null; } };"##);
        let (parsers, errors) = list_parser_plugins(&dir);
        assert!(parsers.is_empty());
        assert_eq!(errors.len(), 4, "{errors:?}");
        assert!(errors.iter().all(|e| e.contains(".js:")), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_top_level_const_is_found() {
        let dir = temp_dir("pconst");
        write(
            &dir,
            "c.js",
            r##"const plugin = { id: "cfmt", name: "CF", extensions: ["cf"], columns: [{key:"k",label:"K"}], parseLine(line) { return {k: line}; } };"##,
        );
        let (parsers, errors) = list_parser_plugins(&dir);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(parsers.len(), 1);
        assert_eq!(parsers[0].info.id, "cfmt");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_broken_js_does_not_block_others() {
        let dir = temp_dir("pmixed");
        write(&dir, "a-broken.js", "this is not(");
        write(&dir, "b-good.js", PARSER_OK);
        let (parsers, errors) = list_parser_plugins(&dir);
        assert_eq!(parsers.len(), 1);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("a-broken.js:"), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_duplicate_id_first_wins() {
        let dir = temp_dir("pdup");
        write(&dir, "a.js", PARSER_OK);
        write(
            &dir,
            "b.js",
            &PARSER_OK.replace("\"My 格式\"", "\"副本\""),
        );
        let (parsers, errors) = list_parser_plugins(&dir);
        assert_eq!(parsers.len(), 1);
        assert_eq!(parsers[0].info.name, "My 格式");
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("b.js:"), "{errors:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- parser run (increment 2) -------------------------------------------

    use std::cell::RefCell;
    use std::sync::{Arc, Mutex};

    const PARSER_RUN: &str = r##"
        var plugin = {
            id: "runfmt",
            name: "Run",
            extensions: ["rlog"],
            columns: [
                { key: "word", label: "W" },
                { key: "num", label: "N" },
                { key: "bad", label: "B" },
            ],
            parseLine(line, ctx) {
                if (line === "skip") return null;
                var parts = line.split(" ");
                return { word: parts[0], num: ctx.lineNumber, bad: { obj: true } };
            },
        };
    "##;

    fn open_doc(path: &std::path::Path) -> Arc<Mutex<lumelog_core::doc::DocFile>> {
        Arc::new(Mutex::new(
            lumelog_core::doc::DocFile::open(path, 1 << 20).unwrap(),
        ))
    }

    #[test]
    fn parser_run_end_to_end() {
        let dir = temp_dir("prun");
        let doc_path = dir.join("in.rlog");
        std::fs::write(&doc_path, "START 1\nskip\nSTOP 2\n").unwrap();
        write(&dir, "p.js", PARSER_RUN);

        let batches: RefCell<Vec<Vec<ParserRowJson>>> = RefCell::new(Vec::new());
        let consoles: RefCell<Vec<crate::script::ScriptConsole>> = RefCell::new(Vec::new());
        let cancel: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(|| false);
        let stats = list_parser_plugins(&dir).0[0].run(
            &dir,
            crate::input::DocLines::capture(open_doc(&doc_path), None, None).unwrap(),
            &mut |rows| batches.borrow_mut().push(rows),
            &mut |m| consoles.borrow_mut().push(m),
            cancel,
        );
        assert_eq!(stats.error, None, "{stats:?}");
        assert_eq!(stats.lines, 3);
        assert_eq!(stats.rows, 2);
        assert_eq!(stats.skipped, 1);
        assert!(!stats.cancelled);

        let all: Vec<ParserRowJson> = batches.into_inner().into_iter().flatten().collect();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].line, 1);
        assert_eq!(all[0].cells, vec!["START", "1", ""]); // number -> JS String()
        assert_eq!(all[1].line, 3);
        assert_eq!(all[1].cells[0], "STOP");
        // the object-valued column collapses to "" with a one-time warning
        assert!(consoles
            .into_inner()
            .iter()
            .any(|m| m.level == "warn" && m.text.contains("不受支持")));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_run_honours_cancel() {
        let dir = temp_dir("pcancel");
        let doc_path = dir.join("in.rlog");
        std::fs::write(&doc_path, "a\nb\nc\nd\n").unwrap();
        write(
            &dir,
            "p.js",
            r#"var plugin = { id: "p", name: "P", extensions: ["rlog"], columns: [{key:"k",label:"K"}], parseLine(line) { return { k: line }; } };"#,
        );
        // 1st check (loop) passes, 2nd (post-call) passes, 3rd cancels: exactly
        // one row lands before the run stops.
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let cancel: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
            let n = calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            n >= 2
        });
        let batches: RefCell<Vec<Vec<ParserRowJson>>> = RefCell::new(Vec::new());
        let stats = list_parser_plugins(&dir).0[0].run(
            &dir,
            crate::input::DocLines::capture(open_doc(&doc_path), None, None).unwrap(),
            &mut |rows| batches.borrow_mut().push(rows),
            &mut |_| {},
            cancel,
        );
        assert!(stats.cancelled, "{stats:?}");
        assert!(stats.error.is_none());
        let all: Vec<ParserRowJson> = batches.into_inner().into_iter().flatten().collect();
        assert_eq!(all.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_run_surfaces_console_and_js_errors() {
        let dir = temp_dir("perr");
        let doc_path = dir.join("in.rlog");
        std::fs::write(&doc_path, "x\n").unwrap();
        write(
            &dir,
            "p.js",
            r#"var plugin = { id: "p", name: "P", extensions: ["rlog"], columns: [{key:"k",label:"K"}], parseLine(line) { console.log("hi", line); if (line === "x") throw new Error("boom"); return {k: line}; } };"#,
        );
        let consoles: RefCell<Vec<crate::script::ScriptConsole>> = RefCell::new(Vec::new());
        let stats = list_parser_plugins(&dir).0[0].run(
            &dir,
            crate::input::DocLines::capture(open_doc(&doc_path), None, None).unwrap(),
            &mut |_| {},
            &mut |m| consoles.borrow_mut().push(m),
            Arc::new(|| false),
        );
        assert!(stats.error.as_deref().unwrap_or("").contains("boom"), "{stats:?}");
        assert!(consoles
            .into_inner()
            .iter()
            .any(|m| m.level == "log" && m.text == "hi x"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_can_cancel_during_plugin_initialisation() {
        let dir = temp_dir("pinit");
        write(&dir, "in.log", "x\n");
        write(&dir, "p.js", PARSER_RUN);
        let entry = list_parser_plugins(&dir).0.remove(0);
        let mut lines = crate::input::DocLines::capture(open_doc(&dir.join("in.log")), None, None).unwrap();
        let stats = run_parser_plugin(
            &mut lines, "while(true) {}", &entry.info,
            &mut ParserBatches::new(3, &mut |_, _| panic!("row after cancel")),
            &mut |_| {}, Arc::new(|| true),
        );
        lines.finish().unwrap();
        assert!(stats.cancelled);
        assert!(stats.error.is_none());
        assert_eq!(stats.lines, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parser_version_is_bound_to_the_selected_file_and_columns() {
        let dir = temp_dir("pfind");
        let doc_path = dir.join("in.log");
        write(&dir, "in.log", "line\n");
        write(&dir, "a.js", PARSER_RUN);
        write(&dir, "b.js", PARSER_RUN);
        let mut entry = list_parser_plugins(&dir).0.remove(0);
        let run = |entry: &ParserEntry| {
            entry.run(
                &dir,
                crate::input::DocLines::capture(open_doc(&doc_path), None, None).unwrap(),
                &mut |_| panic!("must not send rows"),
                &mut |_| {},
                Arc::new(|| false),
            ).error.unwrap()
        };
        // An old selection cannot silently switch to the duplicate.
        std::fs::remove_file(dir.join("a.js")).unwrap();
        assert!(run(&entry).contains("重载插件"));
        write(&dir, "a.js", &PARSER_RUN.replace("parts[0]", "parts[1]"));
        assert_eq!(run(&entry), PLUGIN_CHANGED);
        write(&dir, "a.js", PARSER_RUN);
        entry.info.columns.swap(0, 1);
        assert_eq!(run(&entry), PLUGIN_CHANGED);
        entry.info.columns.swap(0, 1);
        entry.info.columns[0].label = "Changed".into();
        assert_eq!(run(&entry), PLUGIN_CHANGED);
        std::fs::remove_dir_all(&dir).ok();
    }
}
