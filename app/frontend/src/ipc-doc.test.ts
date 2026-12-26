import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAllText, loadWindow, ocrImage, type ChunkPayload, type OcrProgress } from "./ipc";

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
