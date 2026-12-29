import { describe, expect, it } from "vitest";
import {
  IPC_ERROR_CODES,
  IpcError,
  toIpcError,
  ipcErrorZh,
  dbcImport,
  canParse,
  canCancel,
  canDecodeSnippet,
  filterRun,
  filterCancel,
  docLinesAt,
  exportLines,
  exportCancel,
  exportCsv,
  exportJsonl,
  exportCanCancel,
  recoverySave,
  recoveryList,
  recoveryLoad,
  recoveryDiscard,
  recoveryEnabled,
  recoverySetEnabled,
  watchSubscribe,
  docReload,
  watchStatus,
  keymapGet,
  keymapSet,
  keymapReset,
  docTailAppend,
  canParseBlf,
  exportBlfCsv,
  exportBlfJsonl,
  scriptList,
  scriptRead,
  scriptWrite,
  scriptDelete,
  scriptRun,
  scriptCancel,
  mf4Open,
  mf4Close,
  mf4Channels,
  mf4Summary,
  mf4Records,
  mf4ExportCsv,
  mf4ExportCancel,
  mf4Series,
  syntaxPluginsList,
  parserPluginsList,
  parserRun,
  parserCancel,
  viewerOpen,
  viewerRows,
  viewerClose,
  viewerExportCsv,
  recentList,
  recentClear,
  aiConfigGet,
  aiConfigSet,
} from "./ipc";
import { ENCODING_LABELS } from "./encoding-menu";

describe("ipc error → Chinese text (spec §9)", () => {
  it("preserves only a nonempty save confirmation through rejection normalization", () => {
    const prompt = { code: "unmappable", message: "bad encoding", detail: "1" };
    expect(toIpcError({ ...prompt, confirmation: "00a1" }).confirmation).toEqual("00a1");
    for (const confirmation of [undefined, "", 42, {}]) {
      expect(toIpcError({ ...prompt, confirmation }).confirmation).toBeUndefined();
    }
  });

  // The 8 codes plan Task 9 Step 3 pins; the table also carries the pre-open /
  // dispatch codes the shell can surface, so it is a superset of these.
  const PLAN_EIGHT = [
    "io",
    "too_large",
    "conflict",
    "unmappable",
    "locked",
    "line_out_of_range",
    "encoding_unsupported",
  ];

  it("ipc_error_code_maps_to_zh_text: plan's 8 codes all present & non-empty Chinese", () => {
    // `conflict` + `unmappable` + the six below; `invalid_pattern` stands in for
    // the eighth (the plan's literal list reuses a name the shell splits into
    // encoding_unsupported/invalid_pattern). Together they cover the engine set.
    const eight = [...PLAN_EIGHT, "invalid_pattern"];
    for (const code of eight) {
      expect(IPC_ERROR_CODES).toContain(code);
      const zh = ipcErrorZh(code);
      expect(zh.length).toBeGreaterThan(0);
      expect(/[\u4e00-\u9fff]/.test(zh)).toBe(true); // contains Chinese
    }
    // No code may fall through to the generic string.
    expect(ipcErrorZh("conflict")).not.toBe("发生未知错误");
  });

  it("every code in the table yields Chinese copy", () => {
    for (const code of IPC_ERROR_CODES) {
      expect(/[\u4e00-\u9fff]/.test(ipcErrorZh(code))).toBe(true);
    }
  });

  it("detail is substituted into the message template", () => {
    expect(ipcErrorZh("too_large", "5 > 4 bytes")).toContain("5 > 4 bytes");
    expect(ipcErrorZh("unmappable", "3")).toContain("3");
  });

  it("retains Chinese export guard instructions and localizes raw file errors", () => {
    const message = "导出文件不能是源文件，请选择其他路径";
    expect(new IpcError({ code: "invalid_argument", message }).zh).toBe(message);
    expect(new IpcError({ code: "io", message: "open failed" }).zh).toBe("读写文件时发生错误");
  });

  it("keeps safe config repair hints without hiding document conflict details", () => {
    const message = "config.toml 第 3 行附近格式错误，未写入";
    expect(new IpcError({ code: "invalid_config", message }).zh).toBe(message);
    const opened = "config.toml 已在标签中打开，请先关闭该文件再保存设置";
    expect(new IpcError({ code: "conflict", message: opened }).zh).toBe(opened);
    const detail = "磁盘现为 2048 字节";
    expect(new IpcError({ code: "conflict", message: "文件已变动", detail }).zh).toContain(detail);
    expect(ipcErrorZh("indexing")).toContain("索引");
  });

  it("explains why a Git action stopped after confirmation", () => {
    const detail = "文件、分支或暂存区已变化，未丢弃改动，请刷新后重新确认";
    expect(ipcErrorZh("git_changed", detail)).toBe("Git 操作已停止：" + detail);
    expect(new IpcError({ code: "git_changed", message: detail, detail }).zh).toContain("重新确认");
  });

  it("unknown code falls back without throwing", () => {
    expect(ipcErrorZh("does_not_exist")).toBe("发生未知错误");
  });
});

describe("AI assist ipc bridge (opt-in)", () => {
  it("ai_error_codes_have_zh_text", () => {
    const codes = [
      "ai_disabled",
      "ai_not_configured",
      "ai_bad_url",
      "ai_auth",
      "ai_rate_limited",
      "ai_http",
      "ai_network",
    ];
    for (const code of codes) {
      expect(IPC_ERROR_CODES).toContain(code);
      expect(/[\u4e00-\u9fff]/.test(ipcErrorZh(code))).toBe(true);
    }
    // Disabled is explicit, not a silent no-op.
    expect(ipcErrorZh("ai_disabled")).toContain("未启用");
  });

  it("ai_config_wrappers_are_functions", () => {
    for (const fn of [aiConfigGet, aiConfigSet]) {
      expect(typeof fn).toBe("function");
    }
  });
});

describe("encoding menu labels (Global Constraints, verbatim)", () => {
  it("encoding_menu_labels_match_spec: the 13 fixed display names, in order", () => {
    expect(ENCODING_LABELS).toEqual([
      "UTF-8",
      "UTF-8 BOM",
      "UTF-16 LE",
      "UTF-16 BE",
      "GBK",
      "GB18030",
      "BIG5",
      "Shift-JIS",
      "ISO-8859-1",
      "EUC-JP",
      "EUC-KR",
      "KOI8-R",
      "KOI8-U",
    ]);
  });
});

describe("CAN ipc bridge (spec §9)", () => {
  it("can_error_codes_have_zh_text", () => {
    for (const code of ["dbc_syntax", "bad_regex", "regex_compile", "source_format"]) {
      expect(IPC_ERROR_CODES).toContain(code);
      expect(/[\u4e00-\u9fff]/.test(ipcErrorZh(code))).toBe(true);
    }
    // detail substituted where the template carries %s
    expect(ipcErrorZh("dbc_syntax", "第 14 行")).toContain("第 14 行");
  });

  it("can_wrappers_are_functions", () => {
    for (const fn of [dbcImport, canParse, canCancel, canDecodeSnippet]) {
      expect(typeof fn).toBe("function");
    }
  });
});

describe("M3 filter ipc bridge (spec §6.4)", () => {
  it("filter_wrappers_are_functions", () => {
    for (const fn of [filterRun, filterCancel, docLinesAt]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("export_wrappers_are_functions", () => {
    for (const fn of [exportLines, exportCancel]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("can_export_wrappers_are_functions", () => {
    for (const fn of [exportCsv, exportJsonl, exportCanCancel]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("recovery_wrappers_are_functions", () => {
    for (const fn of [
      recoverySave,
      recoveryList,
      recoveryLoad,
      recoveryDiscard,
      recoveryEnabled,
      recoverySetEnabled,
    ]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("external_watch_wrappers_are_functions", () => {
    for (const fn of [watchSubscribe, docReload, watchStatus]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("keymap_wrappers_are_functions", () => {
    for (const fn of [keymapGet, keymapSet, keymapReset]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("tail_wrapper_is_a_function", () => {
    expect(typeof docTailAppend).toBe("function");
  });

  it("syntax_plugin_wrapper_is_a_function", () => {
    expect(typeof syntaxPluginsList).toBe("function");
  });

  it("parser_plugin_wrappers_are_functions", () => {
    for (const fn of [parserPluginsList, parserRun, parserCancel]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("parser_plugin_error_codes_have_zh_text", () => {
    for (const code of ["plugin_not_found", "plugin_bad_manifest"]) {
      expect(IPC_ERROR_CODES).toContain(code);
      expect(/[\u4e00-\u9fff]/.test(ipcErrorZh(code))).toBe(true);
    }
  });

  it("viewer_wrappers_are_functions", () => {
    for (const fn of [viewerOpen, viewerRows, viewerClose, viewerExportCsv]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("viewer_error_codes_have_zh_text", () => {
    expect(IPC_ERROR_CODES).toContain("viewer_unsupported");
    expect(/[\u4e00-\u9fff]/.test(ipcErrorZh("viewer_unsupported"))).toBe(true);
  });

  it("recent_wrappers_are_functions", () => {
    for (const fn of [recentList, recentClear]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("blf_wrappers_are_functions", () => {
    for (const fn of [canParseBlf, exportBlfCsv, exportBlfJsonl]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("script_wrappers_are_functions", () => {
    for (const fn of [
      scriptList,
      scriptRead,
      scriptWrite,
      scriptDelete,
      scriptRun,
      scriptCancel,
    ]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("mf4_wrappers_are_functions", () => {
    for (const fn of [
      mf4Open,
      mf4Close,
      mf4Channels,
      mf4Summary,
      mf4Records,
      mf4ExportCsv,
      mf4ExportCancel,
      mf4Series,
    ]) {
      expect(typeof fn).toBe("function");
    }
  });

  it("filter_error_codes_have_zh_text", () => {
    // reused codes: invalid_pattern (compiled condition), unknown_request
    // (filter_cancel stale id), invalid_argument (doc_lines_at over cap).
    for (const code of ["invalid_pattern", "unknown_request", "invalid_argument"]) {
      expect(IPC_ERROR_CODES).toContain(code);
      expect(/[\u4e00-\u9fff]/.test(ipcErrorZh(code))).toBe(true);
    }
  });
});
