import { afterEach, describe, expect, it, vi } from "vitest";
import { aiChatStream, canParse, canParseBlf, exportCsv, exportJsonl, parserRun, scriptRun } from "./ipc";
import { logFind, logFindClose, logFindPage, docMonitorProbe, docTailAppend, monitorAlertValidate, monitorAlertScan, docOpen, recentCatalog, recentPin, recentRemove, recentClear, docLinesAt, fifDocument, fifRun, type FifRequest, filterRun, exportLines, type QueryRequest, type QueryBatch, docSelectionExport, docSelectionText, docLinePage, loadAllText, loadWindow, ocrImage, type ChunkPayload, type OcrProgress } from "./ipc";

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc.invoke,
  Channel: class { onmessage?: (payload: ChunkPayload) => void },
}));

afterEach(() => {
  ipc.invoke.mockReset();
  vi.useRealTimers();
});

describe("recent files and session restores", () => {
  it("only suppresses history on restore and keeps path operations distinct", async () => {
    ipc.invoke.mockResolvedValueOnce(12).mockResolvedValue(undefined);
    await docOpen("a", vi.fn(), [1]);
    await docOpen("b", vi.fn(), [1], true, "UTF-16 BE", true);
    expect(ipc.invoke.mock.calls[0]).toEqual(["workspace_begin", {}]);
    expect(ipc.invoke.mock.calls[1][1]).toMatchObject({ workspace: 12, path: "a", restoring: false, monitor: false });
    expect(ipc.invoke.mock.calls[2][1]).toMatchObject({ workspace: 12, path: "b", restoring: true, encoding: "UTF-16 BE", monitor: true });
    await recentCatalog();
    await recentPin("a", true);
    await recentRemove("a");
    await recentClear();
    expect(ipc.invoke.mock.calls.slice(3)).toEqual([
      ["recent_catalog", {}], ["recent_pin", { path: "a", pinned: true }],
      ["recent_remove", { path: "a" }], ["recent_clear", {}],
    ]);
  });
});

describe("window lifetime", () => {
  it("shares a pending workspace across all kinds of open and retries setup after failure", async () => {
    vi.resetModules();
    const api = await import("./ipc");
    ipc.invoke.mockRejectedValueOnce({ code: "io", message: "未能初始化" });
    await expect(api.docNew()).rejects.toThrow("未能初始化");
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    ipc.invoke.mockClear();
    let ready!: (id: number) => void;
    ipc.invoke.mockReturnValueOnce(new Promise<number>(r => { ready = r; })).mockResolvedValue({});
    const pending = Promise.all([
      api.workspaceBegin(), api.docOpen("log", vi.fn()), api.docNew("draft"),
      api.dbcImport("bus.dbc"), api.mf4Open("data.mf4"), api.viewerOpen("book.xlsx"),
    ]);
    expect(ipc.invoke.mock.calls).toEqual([["workspace_begin", {}]]);
    ready(51);
    await pending;
    expect(ipc.invoke.mock.calls.slice(1).map(([name]) => name)).toEqual([
      "doc_open", "doc_new", "dbc_import", "mf4_open", "viewer_open",
    ]);
    for (const [, args] of ipc.invoke.mock.calls.slice(1)) expect(args.workspace).toBe(51);
    expect(await api.workspaceBegin()).toBe(51);
    expect(ipc.invoke).toHaveBeenCalledTimes(6);
  });
});

describe("OCR job cancellation", () => {
  it("forwards a cancel before the first job id once, even with late progress", async () => {
    const controller = new AbortController();
    const progress = vi.fn();
    let tick!: (p: OcrProgress) => void;
    let done!: () => void;
    ipc.invoke.mockImplementation((cmd, args) => {
      if (cmd !== "ocr_image") return Promise.resolve();
      tick = args.onProgress.onmessage;
      return new Promise<void>((resolve) => { done = resolve; });
    });
    const pending = ocrImage("test.png", "onnx", "auto", progress, controller.signal);
    controller.abort();
    tick({ requestId: 14, stage: "start", pct: 5 });
    tick({ requestId: 14, stage: "next", pct: 10 });
    expect(ipc.invoke).toHaveBeenCalledWith("search_cancel", { requestId: 14 });
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    expect(progress).not.toHaveBeenCalled();
    done();
    await pending;
  });

  it("removes the abort listener when the job completes", async () => {
    const controller = new AbortController();
    const progress = vi.fn();
    ipc.invoke.mockImplementation(async (_cmd, args) => {
      args.onProgress.onmessage({ requestId: 2, stage: "done", pct: 100 });
    });
    await ocrImage("test.png", "system", "auto", progress, controller.signal);
    controller.abort();
    expect(progress).toHaveBeenCalledOnce();
    expect(ipc.invoke).toHaveBeenCalledOnce();
  });
});

describe("document IPC payloads", () => {
  it("validates a live rule, forwards its document revision and can cancel before the first report", async () => {
    const rule = { mode: "regex" as const, pattern: "超时|timeout", word: false, caseSensitive: false };
    const request = { rule, docId: 0, revision: 5, encoding: "GBK", first: null };
    const stop = new AbortController();
    const progress = vi.fn();
    ipc.invoke.mockImplementation(async (name, args) => {
      if (name === "monitor_alert_scan") {
        stop.abort();
        args.onProgress.onmessage({ requestId: 18 });
        return null;
      }
    });
    await monitorAlertValidate(rule);
    expect(await monitorAlertScan(request, progress, stop.signal)).toBeNull();
    expect(progress).not.toHaveBeenCalled();
    expect(ipc.invoke.mock.calls).toEqual([
      ["monitor_alert_validate", { rule }],
      ["monitor_alert_scan", { request, onProgress: expect.anything() }],
      ["search_cancel", { requestId: 18 }],
    ]);
  });

  it("probes only the requested monitor IDs and reads a changed tail separately", async () => {
    const result = [{ docId: 2, revision: 42, status: "changed" }];
    ipc.invoke.mockResolvedValueOnce(result);
    expect(await docMonitorProbe([0, 2])).toBe(result);
    await docTailAppend(2);
    expect(ipc.invoke.mock.calls).toEqual([
      ["doc_monitor_probe", { docIds: [0, 2] }],
      ["doc_tail_append", { docId: 2 }],
    ]);
  });

  it("routes log positions to the right request and remembers stop before the first tick", async () => {
    const request = {
      docId: 7, revision: 37, encoding: "UTF-8", pattern: "temp", word: true, caseSensitive: false,
      regex: false, rows: null, startLine: 1, backwards: false,
    };
    const controller = new AbortController();
    const progress = vi.fn();
    ipc.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "log_find") {
        controller.abort();
        args.onProgress.onmessage({ requestId: 0 });
        return null;
      }
    });
    expect(await logFind(request, progress, controller.signal)).toBeNull();
    await logFindPage(7, 5, 1024);
    await logFindClose(7, 5);
    expect(progress).not.toHaveBeenCalled();
    expect(ipc.invoke.mock.calls).toEqual([
      ["log_find", { request, onProgress: expect.anything() }],
      ["search_cancel", { requestId: 0 }],
      ["log_find_page", { docId: 7, requestId: 5, ordinal: 1024 }],
      ["log_find_close", { docId: 7, requestId: 5 }],
    ]);
  });

  it("forwards the same bounded selection, encoding and revision to all range actions", async () => {
    const selection = { docId: 5, revision: 13, encoding: "UTF-16LE", ranges: [[4, 4]] as [number, number][] };
    const controller = new AbortController();
    const progress = vi.fn();
    ipc.invoke.mockImplementation(async (cmd, args) => {
      if (cmd !== "doc_selection_export") return;
      controller.abort();
      args.onProgress.onmessage({ requestId: 17, bytes: 0, total: 5000 });
      args.onProgress.onmessage({ requestId: 17, bytes: 100, total: 5000 });
      return false;
    });
    await docLinePage(selection, 44);
    await docSelectionText(selection, true);
    expect(await docSelectionExport(selection, "out.log", progress, controller.signal)).toBe(false);
    expect(ipc.invoke.mock.calls).toEqual([
      ["doc_line_page", { selection, page: 44 }],
      ["doc_selection_text", { selection, numbered: true }],
      ["doc_selection_export", { selection, targetPath: "out.log", onProgress: expect.anything() }],
      ["search_cancel", { requestId: 17 }],
    ]);
    expect(progress).not.toHaveBeenCalled();
  });

  it("returns the final empty editor row only if it is part of the visible window", async () => {
    ipc.invoke.mockImplementation(async (_cmd, { lineStart, onData }) => {
      onData.onmessage({ startLine: lineStart, text: "last\r\n", invalidCount: 0 });
    });
    expect((await loadWindow(2, 8, 1)).lines).toEqual(["last"]);
    expect((await loadWindow(2, 8, 2)).lines).toEqual(["last", ""]);
  });

  it("requests preview clipping only for the viewer and refuses clipped editor data", async () => {
    ipc.invoke.mockImplementation(async (_cmd, { lineStart, onData }) => {
      onData.onmessage({ startLine: lineStart, text: "prefix\n", invalidCount: 0, clipped: [[lineStart, 5_000_000_000]] });
    });
    const view = await loadWindow(7, 19, 1);
    expect(view.lines).toEqual(["prefix"]);
    expect(view.clipped).toEqual([[19, 5_000_000_000]]);
    expect(ipc.invoke.mock.calls[0][1].preview).toBe(true);
    await expect(loadAllText(7, 1)).rejects.toThrow("分块不完整");
    expect(ipc.invoke.mock.calls[1][1].preview).toBe(false);
  });

  it("accepts data after the invocation and ignores duplicate callbacks", async () => {
    vi.useFakeTimers();
    ipc.invoke.mockImplementation(async (_cmd, { lineStart, onData }) => {
      const chunk = { startLine: lineStart, text: lineStart === 0 ? "first\n" : "last", invalidCount: 1 };
      setTimeout(() => {
        onData.onmessage(chunk);
        onData.onmessage(chunk);
      }, 50);
    });
    const result = loadAllText(2, 2, 1);
    await vi.advanceTimersByTimeAsync(150);
    await expect(result).resolves.toEqual({ text: "first\nlast", invalidCount: 2 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a lost second chunk instead of opening a truncated editable document", async () => {
    vi.useFakeTimers();
    ipc.invoke.mockImplementation(async (_cmd, { lineStart, onData }) => {
      if (!lineStart) onData.onmessage({ startLine: 0, text: "first\n", invalidCount: 0 });
    });
    const outcome = expect(loadAllText(3, 2, 1)).rejects.toMatchObject({ payload: { code: "io" } });
    await vi.advanceTimersByTimeAsync(10_001);
    await outcome;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not display a different block under the requested line numbers", async () => {
    ipc.invoke.mockImplementation(async (_cmd, { onData }) => {
      onData.onmessage({ startLine: 42, text: "bad", invalidCount: 0 });
    });
    await expect(loadWindow(7, 20, 1)).rejects.toThrow(/分块/);
    await expect(loadAllText(7, 10, 0)).rejects.toThrow(RangeError);
  });
});

describe("line query IPC", () => {
  const req: QueryRequest = {
    docId: 3, revision: 13, encoding: "UTF-8", matchAny: false, caseSensitive: true, before: 0, after: 0,
    conditions: [{ mode: "include", kind: "literal", text: "fault" }],
  };
  const part: QueryBatch = { rows: [[0, 1]], matches: null, highlights: [], sequence: 0 };
  const stats = { kept: 2, selected: 2, scanned: 4, cancelled: false, batches: 1, truncated: false };

  it("waits for late batches, ignores callbacks after completion and releases the timer", async () => {
    vi.useFakeTimers();
    const collect = vi.fn();
    ipc.invoke.mockImplementation(async (_cmd, args) => {
      setTimeout(() => args.onBatch.onmessage(part), 10);
      setTimeout(() => args.onBatch.onmessage(part), 100);
      return stats;
    });
    const pending = filterRun(req, collect, vi.fn());
    expect(collect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120);
    expect(await pending).toEqual(stats);
    expect(collect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects reordered, repeated, malformed and lost batches", async () => {
    vi.useFakeTimers();
    for (const input of [[1], [0, 0], [0], []]) {
      ipc.invoke.mockImplementation(async (_cmd, args) => {
        for (const sequence of input) args.onBatch.onmessage({ ...part, sequence });
        return stats;
      });
      const job = filterRun(req, () => { if (input.length === 1 && input[0] === 0) throw new Error("bad"); }, vi.fn());
      const failure = expect(job).rejects.toThrow("查询结果传输不完整");
      await vi.advanceTimersByTimeAsync(11000);
      await failure;
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("cancels queries and exports via their own command even before the first progress tick", async () => {
    for (const exporting of [false, true]) {
      ipc.invoke.mockClear();
      const ctl = new AbortController();
      const tick = vi.fn();
      const batch = vi.fn();
      ipc.invoke.mockImplementation(async (cmd, args) => {
        if (cmd.endsWith("_cancel")) return;
        ctl.abort();
        args.onProgress.onmessage({ requestId: 32 });
        args.onProgress.onmessage({ requestId: 32 });
        args.onBatch?.onmessage(part);
        return { ...stats, cancelled: true };
      });
      const done = exporting ? await exportLines(req, "out.log", tick, ctl.signal)
        : await filterRun(req, batch, tick, ctl.signal);
      expect(done.cancelled).toBe(true);
      expect(ipc.invoke).toHaveBeenCalledTimes(2);
      expect(ipc.invoke).toHaveBeenLastCalledWith(exporting ? "export_cancel" : "filter_cancel", { requestId: 32 });
      expect(tick).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
    }
  });

  it("rejects sparse pages with missing or misordered lines", async () => {
    for (const received of [[2], [7, 2], [2, 7]]) {
      ipc.invoke.mockImplementation(async (_cmd, args) => {
        args.onData.onmessage({ lines: received.map((index) => ({ index, text: "x" })), invalidCount: 0 });
      });
      const page = docLinesAt(3, [2, 7]);
      if (received.join(",") === "2,7") expect((await page).lines).toHaveLength(2);
      else await expect(page).rejects.toThrow("查询行位置已变化");
    }
    expect(await docLinesAt(3, [])).toEqual({ lines: [], invalidCount: 0 });
    expect(ipc.invoke).toHaveBeenCalledTimes(3);
  });
});

describe("directory search IPC", () => {
  const request: FifRequest = {
    root: "C:\\logs", pattern: "DTC", mode: "literal", word: true, caseSensitive: false, recursive: true,
    hiddenDirs: false, include: "*.log", exclude: "cache", maxHits: 10000,
  };
  it("sends one open tab and a genuinely empty editor independently from its search settings", async () => {
    const document = { docId: 27, name: "same.log", input: { revision: 3, encoding: "GBK", text: "" } };
    const q = { ...request, root: "" };
    ipc.invoke.mockImplementationOnce(async (name, args) => {
      expect(name).toBe("fif_run");
      expect(args.request).toBe(q);
      expect(args.document).toEqual(document);
      return { batches: 0, cancelled: false };
    });
    const result = await fifDocument(q, document, vi.fn(), vi.fn(), new AbortController().signal);
    expect(result.cancelled).toBe(false);
  });

  it("waits for the last group after the command resolves and rejects gaps", async () => {
    vi.useFakeTimers();
    const batch = vi.fn();
    ipc.invoke.mockImplementationOnce(async (name, args) => {
      expect(name).toBe("fif_run");
      expect(args.request).toBe(request);
      setTimeout(() => args.onBatch.onmessage({ sequence: 0, files: [] }), 20);
      return { batches: 1, cancelled: false };
    });
    const pending = fifRun(request, batch, vi.fn());
    await vi.advanceTimersByTimeAsync(30);
    await pending;
    expect(batch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    ipc.invoke.mockImplementationOnce(async (_, args) => {
      args.onBatch.onmessage({ sequence: 3, files: [] });
      return { batches: 1, cancelled: false };
    });
    await expect(fifRun(request, batch, vi.fn())).rejects.toThrow("传输不完整");
    expect(batch).toHaveBeenCalledOnce();
  });

  it("forwards a stop issued before the first file even if there are no hits", async () => {
    const controller = new AbortController();
    const tick = vi.fn();
    ipc.invoke.mockImplementation(async (name, args) => {
      if (name === "search_cancel") return;
      controller.abort();
      args.onProgress.onmessage({ requestId: 93 });
      args.onProgress.onmessage({ requestId: 93 });
      return { batches: 0, cancelled: true };
    });
    const stats = await fifRun(request, vi.fn(), tick, controller.signal);
    expect(stats.cancelled).toBe(true);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    expect(ipc.invoke).toHaveBeenLastCalledWith("search_cancel", { requestId: 93 });
    expect(tick).not.toHaveBeenCalled();
  });
});

describe("streamed local analysis", () => {
  const input = { revision: 4, encoding: "UTF-16 BE", text: "" };
  const can = { docId: 2, sourceKind: "candump", input };
  const plugin = {
    id: "fields", name: "Fields", extensions: ["log"], source: "file-ref", version: "rev",
    columns: [{ key: "message", label: "消息" }],
  };
  const stats = { decoded: 3, skipped: 2, cancelled: false, error: null };

  it("sends the empty editor text rather than falling back to disk across all tools", async () => {
    ipc.invoke.mockResolvedValue(1);
    const events = { onBatch: vi.fn(), onDone: vi.fn(), onConsole: vi.fn(), onProgress: vi.fn() };
    await canParse({ ...can, ...events });
    await exportCsv({ ...can, ...events, targetPath: "a.csv", filter: {} });
    await exportJsonl({ ...can, ...events, targetPath: "b.jsonl", filter: {} });
    await scriptRun({ ...can, ...events, targetPath: "c.txt", code: "function onLine(l){return l;}" });
    await parserRun({ ...can, ...events, plugin });
    expect(ipc.invoke).toHaveBeenLastCalledWith("parser_run", expect.objectContaining({ plugin }));
    expect(ipc.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "can_parse", "export_csv", "export_jsonl", "script_run", "parser_run",
    ]);
    for (const [, args] of ipc.invoke.mock.calls) expect(args).toMatchObject({ input, docId: 2 });
  });

  it("delivers a sparse field schema before its batch and waits for remaining rows", async () => {
    ipc.invoke.mockResolvedValue(7);
    const log: string[] = [];
    const plugin = { builtin: "auto" as const, from: 2, to: null, keys: [], contains: "", errorsOnly: false };
    await parserRun({ docId: 2, input, plugin, onConsole: vi.fn(),
      onColumns: cols => log.push(cols.map(c => c.key).join(",")), onBatch: r => log.push(r[0].cells.join(",")),
      onDone: () => log.push("done") });
    const args = ipc.invoke.mock.calls[0][1];
    const columns = [{ key: "id", label: "ID" }];
    args.onBatch.onmessage({ columns, rows: [{ line: 2, cells: ["1"] }] });
    args.onDone.onmessage({ rows: 2 });
    const late = { columns: [...columns, { key: "x", label: "X" }], rows: [{ line: 3, cells: ["2","ok"] }] };
    args.onBatch.onmessage(late);
    args.onBatch.onmessage(late);
    expect(log).toEqual(["id","1","id,x","2,ok","done"]);
  });

  it("waits for the last batch, suppresses duplicate completion and ignores late frames", async () => {
    vi.useFakeTimers();
    ipc.invoke.mockResolvedValue(0);
    const onBatch = vi.fn();
    const onDone = vi.fn();
    await canParse({ ...can, onBatch, onDone });
    const args = ipc.invoke.mock.calls[0][1];
    args.onDone.onmessage(stats);
    args.onBatch.onmessage([{}, {}]);
    expect(onDone).not.toHaveBeenCalled();
    args.onBatch.onmessage([{}]);
    args.onDone.onmessage(stats);
    args.onBatch.onmessage([{}]);
    expect(onDone.mock.calls).toEqual([[stats]]);
    expect(onBatch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a lost or excessive batch, while cancellation needs no missing rows", async () => {
    vi.useFakeTimers();
    ipc.invoke.mockResolvedValue(7);
    const events = { onBatch: vi.fn(), onConsole: vi.fn(), onDone: vi.fn() };
    await parserRun({ docId: 1, input, plugin, ...events });
    const first = ipc.invoke.mock.calls[0][1];
    first.onDone.onmessage({ ...stats, lines: 3, rows: 2 });
    await vi.advanceTimersByTimeAsync(10001);
    expect(events.onDone.mock.calls[0][0].error).toContain("传输不完整");
    await canParseBlf({ path: "f.blf", ...events });
    const second = ipc.invoke.mock.calls[1][1];
    second.onBatch.onmessage([1, 2, 3, 4]);
    second.onDone.onmessage(stats);
    expect(events.onDone.mock.calls[1][0].error).toContain("传输不完整");
    await canParse({ ...can, ...events });
    ipc.invoke.mock.calls[2][1].onDone.onmessage({ ...stats, cancelled: true });
    expect(events.onDone).toHaveBeenLastCalledWith({ ...stats, cancelled: true });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("per-request assistant channels", () => {
  const req = { reqId: 14, messages: [], destination: { baseUrl: "http://127.0.0.1", model: "demo" } };

  it("waits for the terminal callback, ignoring other requests and post-terminal data", async () => {
    vi.useFakeTimers();
    const got = vi.fn();
    ipc.invoke.mockImplementation(async (cmd, args) => {
      expect(cmd).toBe("ai_chat_stream");
      const send = args.onEvent.onmessage;
      send({ reqId: 15, kind: "done" });
      setTimeout(() => {
        send({ reqId: 14, kind: "chunk", delta: "ok" });
        send({ reqId: 14, kind: "done" });
        send({ reqId: 14, kind: "error" });
      }, 120);
    });
    const result = aiChatStream(req, got);
    await vi.advanceTimersByTimeAsync(120);
    await result;
    expect(got.mock.calls.map(([e]) => e.kind)).toEqual(["chunk", "done"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects missing terminal events and ignores late callbacks", async () => {
    vi.useFakeTimers();
    ipc.invoke.mockResolvedValue(undefined);
    const got = vi.fn();
    const result = expect(aiChatStream(req, got)).rejects.toThrow("未收到完整回复");
    await vi.advanceTimersByTimeAsync(5001);
    await result;
    ipc.invoke.mock.calls[0][1].onEvent.onmessage({ reqId: 14, kind: "done" });
    expect(got).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
