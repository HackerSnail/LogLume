//! wasmi host for `plugins/*.wasm` parser plugins (plugin interface, increment
//! 3 — spec `docs/specs/2026-10-30-plugin-wasm-impl-design.md`).
//!
//! ABI (plain wasm, no wit): the module exports `memory`, `alloc(len) -> ptr`,
//! `meta() -> i64`, `parse(input_ptr, input_len, base_line) -> i64` and
//! `finish() -> i64`; every `i64` result packs `(ptr << 32) | len` pointing at
//! UTF-8 JSON in plugin memory. Host flow per chunk: `alloc` → write bytes →
//! reset fuel → `parse` → read JSON rows. Interpreter + per-call fuel bound
//! runaway plugins; the run loop checks cancel/deadline between chunks.

use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::{Duration, Instant};

use wasmi::{
    Config, Engine, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TypedFunc,
};

use crate::input::DocLines;
use crate::plugins::{ParserBatches, ParserPluginInfo, ParserRowJson, ParserStats, RUN_SECONDS};

/// Source wasm modules are small; refuse anything bigger.
pub(crate) const MAX_WASM_BYTES: u64 = 8 * 1024 * 1024;
/// Plugin linear memory cap (wasmi StoreLimits).
const MAX_WASM_MEMORY: usize = 16 * 1024 * 1024;
/// Per-call fuel: bounds a single `parse` (an infinite loop in the plugin
/// cannot outlive this many instructions).
const FUEL_PER_CALL: u64 = 500_000_000;
/// Accumulate document lines up to this size before calling `parse`.
const CHUNK_BYTES: usize = 256 * 1024;
/// One packed result may not exceed this (JSON rows for a 256KB chunk).
const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

pub(crate) struct WasmPlugin {
    store: Store<StoreLimits>,
    memory: Memory,
    meta_fn: TypedFunc<(), i64>,
    alloc_fn: TypedFunc<i32, i32>,
    parse_fn: TypedFunc<(i32, i32, i64), i64>,
    finish_fn: TypedFunc<(), i64>,
}

fn unpack(ret: i64) -> (usize, usize) {
    let bits = ret as u64;
    ((bits >> 32) as usize, (bits & 0xFFFF_FFFF) as usize)
}

impl WasmPlugin {
    pub(crate) fn instantiate(wasm: &[u8]) -> Result<Self, String> {
        let mut config = Config::default();
        config.consume_fuel(true);
        let engine = Engine::new(&config);
        let module = Module::new(&engine, wasm).map_err(|e| format!("wasm 模块无效：{e}"))?;
        let limits = StoreLimitsBuilder::new()
            .memory_size(MAX_WASM_MEMORY)
            .build();
        let mut store = Store::new(&engine, limits);
        store.limiter(|limits| limits);
        store
            .set_fuel(FUEL_PER_CALL)
            .map_err(|e| format!("设置 fuel 失败：{e}"))?;
        let linker = <Linker<StoreLimits>>::new(&engine);
        let instance = linker
            .instantiate_and_start(&mut store, &module)
            .map_err(|e| format!("wasm 实例化失败：{e}"))?;
        let memory = instance
            .get_memory(&store, "memory")
            .ok_or("插件必须导出 memory")?;
        let missing = |name: &str| format!("插件缺少导出函数 `{name}`");
        Ok(Self {
            meta_fn: instance
                .get_typed_func::<(), i64>(&store, "meta")
                .map_err(|_| missing("meta"))?,
            alloc_fn: instance
                .get_typed_func::<i32, i32>(&store, "alloc")
                .map_err(|_| missing("alloc"))?,
            parse_fn: instance
                .get_typed_func::<(i32, i32, i64), i64>(&store, "parse")
                .map_err(|_| missing("parse"))?,
            finish_fn: instance
                .get_typed_func::<(), i64>(&store, "finish")
                .map_err(|_| missing("finish"))?,
            memory,
            store,
        })
    }

    /// Read a `(ptr << 32) | len` result out of plugin memory.
    fn read_packed(&mut self, ret: i64) -> Result<Vec<u8>, String> {
        let (ptr, len) = unpack(ret);
        if len == 0 {
            return Ok(Vec::new());
        }
        if len > MAX_OUTPUT_BYTES {
            return Err(format!("单次调用输出超过 {MAX_OUTPUT_BYTES} 字节"));
        }
        let mut buf = vec![0u8; len];
        self.memory
            .read(&self.store, ptr, &mut buf)
            .map_err(|e| format!("读回插件输出失败：{e}"))?;
        Ok(buf)
    }

    /// Call `meta()` and parse the plugin-info JSON.
    pub(crate) fn meta(&mut self) -> Result<ParserPluginInfo, String> {
        self.store
            .set_fuel(FUEL_PER_CALL)
            .map_err(|e| format!("设置 fuel 失败：{e}"))?;
        let ret = self
            .meta_fn
            .call(&mut self.store, ())
            .map_err(|e| format!("meta 调用失败：{e}"))?;
        let out = self.read_packed(ret)?;
        serde_json::from_slice(&out).map_err(|e| format!("meta JSON 无效：{e}"))
    }

    fn call_rows(
        &mut self,
        name: &str,
        chunk: Option<&[u8]>,
        base_line: u64,
    ) -> Result<Vec<ParserRowJson>, String> {
        let rows = match chunk {
            Some(bytes) => {
                let ptr = self
                    .alloc_fn
                    .call(&mut self.store, bytes.len() as i32)
                    .map_err(|e| format!("alloc 调用失败：{e}"))?;
                self.memory
                    .write(&mut self.store, ptr as usize, bytes)
                    .map_err(|e| format!("写入插件内存失败：{e}"))?;
                self.store
                    .set_fuel(FUEL_PER_CALL)
                    .map_err(|e| format!("设置 fuel 失败：{e}"))?;
                let ret = self
                    .parse_fn
                    .call(&mut self.store, (ptr, bytes.len() as i32, base_line as i64))
                    .map_err(|e| format!("{name} 调用失败：{e}"))?;
                self.read_packed(ret)?
            }
            None => {
                self.store
                    .set_fuel(FUEL_PER_CALL)
                    .map_err(|e| format!("设置 fuel 失败：{e}"))?;
                let ret = self
                    .finish_fn
                    .call(&mut self.store, ())
                    .map_err(|e| format!("{name} 调用失败：{e}"))?;
                self.read_packed(ret)?
            }
        };
        if rows.is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_slice(&rows).map_err(|e| format!("{name} 输出 JSON 无效：{e}"))
    }

    /// Feed one whole-lines chunk; `base_line` is the 1-based number of the
    /// chunk's first line.
    pub(crate) fn parse_chunk(
        &mut self,
        chunk: &[u8],
        base_line: u64,
    ) -> Result<Vec<ParserRowJson>, String> {
        self.call_rows("parse", Some(chunk), base_line)
    }

    /// Flush the plugin's internal tail buffer at end of stream.
    pub(crate) fn finish_rows(&mut self) -> Result<Vec<ParserRowJson>, String> {
        self.call_rows("finish", None, 0)
    }
}

/// Feed whole lines in 256 KiB chunks, then drain the plugin's tail.
/// Both paths validate output against the same source and visible headers.
pub(crate) fn run_wasm_parser(
    lines: &mut DocLines,
    wasm: &[u8],
    expected: &ParserPluginInfo,
    sink: &mut ParserBatches<'_>,
    cancel: Arc<dyn Fn() -> bool + Send + Sync>,
) -> ParserStats {
    let mut stats = ParserStats::default();
    let start = Instant::now();
    let running = |stats: &mut ParserStats| -> Result<bool, String> {
        if cancel() {
            stats.cancelled = true;
            return Ok(false);
        }
        if start.elapsed() > Duration::from_secs(RUN_SECONDS) {
            return Err(format!("解析超时（{RUN_SECONDS}s）"));
        }
        Ok(true)
    };
    let result = (|| -> Result<(), String> {
        if !running(&mut stats)? {
            return Ok(());
        }
        let mut plugin = WasmPlugin::instantiate(wasm)?;
        let info = plugin.meta()?;
        crate::plugins::validate_parser_info(&info)?;
        if info != *expected {
            return Err(crate::plugins::PLUGIN_CHANGED.into());
        }
        let mut buf = Vec::new();
        let mut base = 1;
        for (line, text) in lines.by_ref() {
            if !running(&mut stats)? {
                return Ok(());
            }
            if text.len() >= MAX_WASM_MEMORY {
                return Err(format!("第 {line} 行超过 Wasm 插件内存上限"));
            }
            if !buf.is_empty() && buf.len() + text.len() + 1 > CHUNK_BYTES {
                for row in plugin.parse_chunk(&buf, base)? {
                    sink.push(row, &mut stats)?;
                }
                buf.clear();
                base = line;
            }
            stats.lines += 1;
            buf.extend_from_slice(text.as_bytes());
            buf.push(b'\n');
        }
        if !buf.is_empty() && running(&mut stats)? {
            for row in plugin.parse_chunk(&buf, base)? {
                sink.push(row, &mut stats)?;
            }
        }
        if running(&mut stats)? {
            for row in plugin.finish_rows()? {
                sink.push(row, &mut stats)?;
            }
        }
        Ok(())
    })();
    stats.error = result.err();
    stats
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::list_parser_plugins;
    use wasm_encoder::{
        CodeSection, ConstExpr, DataSection, ExportKind, ExportSection, Function, FunctionSection,
        Instruction, MemorySection, MemoryType, Module, TypeSection, ValType,
    };

    const META_JSON: &str =
        r#"{"id":"wfmt","name":"W 插件","extensions":["wf"],"columns":[{"key":"k","label":"K"}]}"#;
    const ROW_JSON: &str = r#"[{"line":1,"cells":["x"]}]"#;

    /// Return the supplied JSON from both `parse` and `finish`.
    fn build_module(rows: &str) -> Vec<u8> {
        let row_ptr = 4096_u64;
        let row_len = rows.len() as u64;
        let mut module = Module::new();
        let mut types = TypeSection::new();
        types.ty().function([], [ValType::I64]);
        types.ty().function([ValType::I32], [ValType::I32]);
        types
            .ty()
            .function([ValType::I32, ValType::I32, ValType::I64], [ValType::I64]);
        module.section(&types);
        let mut funcs = FunctionSection::new();
        funcs.function(0);
        funcs.function(1);
        funcs.function(2);
        funcs.function(0);
        module.section(&funcs);
        let mut memories = MemorySection::new();
        memories.memory(MemoryType {
            minimum: 1,
            maximum: None,
            memory64: false,
            shared: false,
            page_size_log2: None,
        });
        module.section(&memories);
        let mut exports = ExportSection::new();
        exports.export("memory", ExportKind::Memory, 0);
        exports.export("meta", ExportKind::Func, 0);
        exports.export("alloc", ExportKind::Func, 1);
        exports.export("parse", ExportKind::Func, 2);
        exports.export("finish", ExportKind::Func, 3);
        module.section(&exports);
        let packed_meta = ((2048u64) << 32) | META_JSON.len() as u64;
        let packed_row = (row_ptr << 32) | row_len;
        let mut code = CodeSection::new();
        let mut meta_fn = Function::new([]);
        meta_fn.instruction(&Instruction::I64Const(packed_meta as i64));
        meta_fn.instruction(&Instruction::End);
        code.function(&meta_fn);
        let mut alloc_fn = Function::new([]);
        alloc_fn.instruction(&Instruction::LocalGet(0));
        alloc_fn.instruction(&Instruction::End);
        code.function(&alloc_fn);
        let mut parse_fn = Function::new([]);
        parse_fn.instruction(&Instruction::I64Const(packed_row as i64));
        parse_fn.instruction(&Instruction::End);
        code.function(&parse_fn);
        let mut finish_fn = Function::new([]);
        finish_fn.instruction(&Instruction::I64Const(packed_row as i64));
        finish_fn.instruction(&Instruction::End);
        code.function(&finish_fn);
        module.section(&code);
        let mut data = DataSection::new();
        let meta_blob: Vec<u8> = META_JSON.bytes().collect();
        data.active(0, &ConstExpr::raw([0x41, 0x80, 0x10]), meta_blob); // i32.const 2048 (LEB)
        if row_len > 0 {
            let blob: Vec<u8> = rows.bytes().collect();
            data.active(0, &ConstExpr::raw([0x41, 0x80, 0x20]), blob); // i32.const 4096
        }
        module.section(&data);
        module.finish()
    }

    fn open_doc(dir: &std::path::Path, body: &str) -> Arc<Mutex<lumelog_core::doc::DocFile>> {
        let doc_path = dir.join("in.log");
        std::fs::write(&doc_path, body).unwrap();
        Arc::new(Mutex::new(
            lumelog_core::doc::DocFile::open(&doc_path, 1 << 20).unwrap(),
        ))
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lumelog-wasm-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn wasm_metadata_and_constant_rows() {
        let dir = temp_dir("meta");
        let plugin_path = dir.join("w.wasm");
        std::fs::write(&plugin_path, build_module(ROW_JSON)).unwrap();

        let (parsers, errors) = list_parser_plugins(&dir);
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(parsers.len(), 1);
        assert_eq!(parsers[0].info.id, "wfmt");
        assert_eq!(parsers[0].info.columns[0].key, "k");

        let stats = parsers[0].run(
            &dir,
            DocLines::capture(open_doc(&dir, "hello\n"), None, None).unwrap(),
            &mut |rows| assert!(!rows.is_empty()),
            &mut |_| {},
            Arc::new(|| false),
        );
        assert_eq!(stats.error, None, "{stats:?}");
        assert_eq!(stats.lines, 1);
        // tail chunk (1 row) + finish flush (1 row)
        assert_eq!(stats.rows, 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn wasm_checks_headers_and_each_row_before_delivery() {
        let dir = temp_dir("invalid-rows");
        for (rows, reason) in [
            (r#"[{"line":0,"cells":["x"]}]"#, "行号"),
            (r#"[{"line":2,"cells":["x"]}]"#, "行号"),
            (r#"[{"line":1,"cells":["x","y"]}]"#, "预期 1 列"),
            (ROW_JSON, "重载插件"),
        ] {
            std::fs::write(dir.join("p.wasm"), build_module(rows)).unwrap();
            let mut entry = list_parser_plugins(&dir).0.remove(0);
            if rows == ROW_JSON {
                entry.info.columns[0].label = "Other".into();
            }
            let stats = entry.run(
                &dir,
                DocLines::capture(open_doc(&dir, "x\n"), None, None).unwrap(),
                &mut |_| panic!("invalid row sent"),
                &mut |_| {},
                Arc::new(|| false),
            );
            assert!(stats.error.unwrap().contains(reason));
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn wasm_chunks_and_finish_share_batch_and_multibyte_cell_limits() {
        let dir = temp_dir("long-rows");
        let mut data = vec![serde_json::json!({"line":1,"cells":["x"]}); 600];
        data[3]["cells"][0] = serde_json::Value::String("🧰".repeat(4097));
        std::fs::write(
            dir.join("p.wasm"),
            build_module(&serde_json::to_string(&data).unwrap()),
        )
        .unwrap();
        let mut sizes = vec![];
        let mut long = 0;
        let stats = list_parser_plugins(&dir).0[0].run(
            &dir,
            DocLines::capture(open_doc(&dir, "x\n"), None, None).unwrap(),
            &mut |batch| {
                sizes.push(batch.len());
                long += batch
                    .iter()
                    .filter(|r| r.cells[0].chars().count() == 4096)
                    .count();
            },
            &mut |_| {},
            Arc::new(|| false),
        );
        assert_eq!(stats.error, None);
        assert_eq!(sizes, vec![512, 512, 176]);
        assert_eq!(long, 2);
        assert_eq!(stats.truncated_cells, 2);
        assert_eq!(stats.rows, 1200);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn wasm_empty_plugin_and_broken_module() {
        let dir = temp_dir("wempty");
        let good = dir.join("a-good.wasm");
        std::fs::write(&good, build_module("")).unwrap();
        let bad = dir.join("b-bad.wasm");
        std::fs::write(&bad, b"\0asm garbage").unwrap();

        let (parsers, errors) = list_parser_plugins(&dir);
        assert_eq!(parsers.len(), 1, "{errors:?}");
        assert_eq!(errors.len(), 1);
        assert!(errors[0].starts_with("b-bad.wasm:"), "{errors:?}");

        let stats = parsers[0].run(
            &dir,
            DocLines::capture(open_doc(&dir, "a\nb\n"), None, None).unwrap(),
            &mut |_| {},
            &mut |_| {},
            Arc::new(|| false),
        );
        assert_eq!(stats.error, None, "{stats:?}");
        assert_eq!(stats.lines, 2);
        assert_eq!(stats.rows, 0); // parse/finish return empty output
        std::fs::remove_dir_all(&dir).ok();
    }
}
