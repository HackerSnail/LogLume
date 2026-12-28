import { Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { runTextJob, textJobHandler, type TextSlice } from "./text-job";

function setup() {
  const compute = vi.fn((slices: Iterable<TextSlice>, option: string) => {
    if (option === "fail") throw new Error("worker error");
    return [...slices];
  });
  const worker = {
    onmessage: vi.fn(), terminate: vi.fn(),
    postMessage: vi.fn((data: unknown) => receive({ data } as Parameters<typeof receive>[0])),
  };
  const receive = textJobHandler(compute, data => worker.onmessage({ data }));
  const start = vi.fn(() => worker as unknown as Worker);
  return { worker, start, compute, controller: new AbortController() };
}

describe("local snapshot workers", () => {
  it("delivers empty slices, offsets and emoji crossing chunk boundaries without splitting ranges", async () => {
    const { start, worker, controller } = setup();
    const text = "a".repeat(1024 * 1024 - 1) + "🚗" + "e".repeat(4 * 1024 * 1024);
    const doc = Text.of(["0" + text + "!"]);
    const progress = vi.fn();
    const result = await runTextJob(start, [{ doc, from: 1, to: doc.length - 1 }, { doc, from: 2, to: 2 }],
      "ok", controller.signal, progress);
    expect(result).toEqual([{ from: 1, text }, { from: 2, text: "" }]);
    expect(progress).toHaveBeenLastCalledWith(text.length, text.length);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("terminates between chunks on cancellation and never runs the task", async () => {
    const { start, worker, controller, compute } = setup();
    const doc = Text.of(["a".repeat(5 * 1024 * 1024)]);
    const task = runTextJob(start, [{ doc, from: 0, to: doc.length }], "ok", controller.signal);
    controller.abort();
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(compute).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledOnce();
    await expect(runTextJob(start, [], "ok", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(start).toHaveBeenCalledOnce();
  });

  it("yields between batches even for tiny or empty selections", async () => {
    const { start, worker, controller, compute } = setup();
    const doc = Text.of(["x"]);
    const input = Array.from({ length: 2000 }, (_, i) => ({ doc, from: 0, to: i % 2 }));
    const task = runTextJob(start, input, "ok", controller.signal);
    expect(worker.postMessage.mock.calls.length).toBeLessThan(input.length);
    controller.abort();
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
    expect(compute).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("propagates errors and terminates even for a bad range or a clone failure", async () => {
    const { start, worker, controller } = setup();
    await expect(runTextJob(start, [], "fail", controller.signal)).rejects.toThrow("worker error");
    await expect(runTextJob(start, [{ doc: Text.empty, from: 0, to: 1 }], "ok", controller.signal))
      .rejects.toThrow("范围");
    worker.postMessage.mockImplementationOnce(() => { throw new Error("clone"); });
    await expect(runTextJob(start, [], "ok", controller.signal)).rejects.toThrow("clone");
    expect(worker.terminate).toHaveBeenCalledTimes(3);
  });

  it("ignores a result delivered after termination", async () => {
    const { start, worker, controller } = setup();
    worker.postMessage.mockImplementation(() => {});
    const result = runTextJob(start, [], "ok", controller.signal);
    controller.abort();
    worker.onmessage({ data: { ok: true, result: [] } });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
});
