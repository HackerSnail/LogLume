import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamText } from "./text-stream";

const bridge = vi.hoisted(() => ({ run: vi.fn(), reply: vi.fn(), cancel: vi.fn() }));
vi.mock("./ipc", () => ({
  runWithProgress: bridge.run, call: bridge.reply, searchCancel: bridge.cancel,
}));

function setup() {
  const stop = new AbortController();
  const current = vi.fn(() => true);
  const progress = vi.fn();
  const closed = vi.fn();
  async function* source(): AsyncGenerator<string, { count: number }> {
    try {
      yield "中文";
      yield "\n🚙";
      return { count: 2 };
    } finally { closed(); }
  }
  const run = (input = source()) => streamText(input, { path: "out", docId: 9, signal: stop.signal, current, progress });
  return { stop, current, progress, closed, run };
}

function backend(change?: (p: { serial: number; phase: string; bytes: number }) => void) {
  const received: (string | null)[] = [];
  bridge.run.mockImplementationOnce((cmd, args, notify) => new Promise<boolean>(resolve => {
    expect(cmd).toBe("export_text_stream");
    expect(args).toEqual({ request: { targetPath: "out", docId: 9 } });
    let bytes = 0, serial = 0, phase = "pull";
    const ask = () => {
      const p = { serial: ++serial, phase, bytes, requestId: 5 };
      change?.(p);
      notify(p);
    };
    bridge.cancel.mockImplementation(async () => resolve(false));
    bridge.reply.mockImplementation(async (cmd, p) => {
      expect(cmd).toBe("selection_report_reply");
      expect(p.requestId).toBe(5);
      received.push(p.text);
      if (p.text === null) resolve(false);
      else if (phase === "commit") resolve(true);
      else {
        if (!p.text) phase = "commit";
        bytes += new TextEncoder().encode(p.text).length;
        queueMicrotask(ask);
      }
      return true;
    });
    ask();
  }));
  return received;
}

beforeEach(() => vi.resetAllMocks());

describe("generated UTF-8 file stream", () => {
  it("echoes full UTF-8 sizes, awaits asynchronous producers, and confirms only a complete stream", async () => {
    const { run, closed, progress } = setup();
    const values = backend();
    expect(await run()).toEqual({ count: 2 });
    expect(values).toEqual(["中文", "\n🚙", "", ""]);
    expect(progress.mock.calls).toEqual([[0, false], [6, false], [11, false], [11, true]]);
    expect(closed).toHaveBeenCalledOnce();
  });

  it.each(["offset", "order", "stale", "early", "extra"])("refuses a broken handshake (%s)", async kind => {
    const { run, closed, current } = setup();
    const values = backend(p => {
      if (p.serial === 2) {
        if (kind === "offset") p.bytes--;
        if (kind === "order") p.serial++;
        if (kind === "early") p.phase = "commit";
      }
      if (p.phase === "commit") {
        if (kind === "stale") current.mockReturnValue(false);
        if (kind === "extra") p.phase = "pull";
      }
    });
    await expect(run()).rejects.toThrow();
    expect(values[values.length - 1]).toBeNull();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("does not publish an accidental empty chunk, oversized value or a partial generator failure", async () => {
    for (const item of ["", "测".repeat(400000), null]) {
      const { run } = setup();
      const values = backend();
      async function* bad() {
        yield "good";
        if (item === null) throw new Error("parse failed");
        yield item;
        return { count: 2 };
      }
      await expect(run(bad())).rejects.toThrow();
      expect(values).toEqual(["good", null]);
    }
  });

  it("does not start a stopped export, and releases the producer when the consumer stops", async () => {
    const { stop, run, closed } = setup();
    stop.abort();
    expect(await run()).toBeNull();
    expect(bridge.run).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    const next = setup();
    const values = backend(p => { if (p.serial === 2) next.stop.abort(); });
    expect(await next.run()).toBeNull();
    expect(values).toEqual(["中文"]);
    expect(bridge.cancel).toHaveBeenCalledWith(5);
    expect(next.closed).toHaveBeenCalledOnce();
  });
});
