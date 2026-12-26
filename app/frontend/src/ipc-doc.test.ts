import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAllText, loadWindow, type ChunkPayload } from "./ipc";

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc.invoke,
  Channel: class { onmessage?: (payload: ChunkPayload) => void },
}));

afterEach(() => {
  ipc.invoke.mockReset();
  vi.useRealTimers();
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
