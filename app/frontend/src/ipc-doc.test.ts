import { afterEach, describe, expect, it, vi } from "vitest";
import { docSelectionExport, docSelectionText, docLinePage, loadAllText, loadWindow, ocrImage, type ChunkPayload, type OcrProgress } from "./ipc";

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc.invoke,
  Channel: class { onmessage?: (payload: ChunkPayload) => void },
}));

afterEach(() => {
  ipc.invoke.mockReset();
  vi.useRealTimers();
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
