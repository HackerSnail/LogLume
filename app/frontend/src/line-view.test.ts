// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import type { LineResult } from "./line-plan";
import { LineBar } from "./line-view";

const jobs = vi.hoisted(() => vi.fn());
vi.mock("./text-job", () => ({ runTextJob: jobs }));
vi.mock("./line.worker?worker&inline", () => ({ default: class {} }));

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach(close => close());
  jobs.mockReset();
});

async function setup() {
  let finish!: (result: LineResult[]) => void;
  let fail!: (error: Error) => void;
  const started = new Promise<void>(resolve => {
    jobs.mockImplementation((_start, _input, _op, _signal, progress) => {
      progress(2, 4);
      resolve();
      return new Promise<LineResult[]>((yes, no) => { finish = yes; fail = no; });
    });
  });
  const task = { inputs: [{ doc: Text.of(["A", "B"]), from: 0, to: 3 }],
    rows: 2, op: "reverse" as const, current: vi.fn(() => true), apply: vi.fn(() => true) };
  const host = { active: vi.fn(() => true), focus: vi.fn(), notify: vi.fn(), closed: vi.fn() };
  const bar = new LineBar(7, task, host);
  document.body.append(bar.root);
  cleanup.push(() => bar.close());
  const done = bar.run();
  await started;
  const signal = jobs.mock.calls[0][3] as AbortSignal;
  return { done, bar, task, host, finish, fail, signal };
}

describe("background line commands", () => {
  it("shows preparation progress, applies once and removes the progress bar", async () => {
    const { done, bar, task, host, finish } = await setup();
    expect(bar.root.textContent).toContain("50%");
    const result = [{ index: 0, size: 2, targets: new Int32Array([1, 0]) }];
    finish(result);
    await done;
    expect(task.apply).toHaveBeenCalledWith(result);
    expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("一步撤销"));
    expect(bar.root.isConnected).toBe(false);
    expect(host.closed).toHaveBeenCalledOnce();
  });

  it.each(["Escape", "stop", "changed selection", "closed", "inactive", "stale snapshot"])(
    "never writes back after %s, even when a result arrives late", async reason => {
      const { done, bar, task, host, finish, signal } = await setup();
      if (reason === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      if (reason === "stop") bar.root.querySelector("button")!.click();
      if (reason === "changed selection") { task.current.mockReturnValue(false); bar.selectionChanged(); }
      if (reason === "closed") bar.close();
      if (reason === "inactive") host.active.mockReturnValue(false);
      else if (reason === "stale snapshot") task.current.mockReturnValue(false);
      else expect(signal.aborted).toBe(true);
      finish([]);
      await done;
      expect(signal.aborted).toBe(true);
      expect(task.apply).not.toHaveBeenCalled();
      expect(host.closed).toHaveBeenCalledOnce();
    },
  );

  it("separates no-op, cancellation and worker errors", async () => {
    const noChange = await setup();
    noChange.task.apply.mockReturnValue(false);
    noChange.finish([]);
    await noChange.done;
    expect(noChange.host.notify).toHaveBeenCalledWith(expect.stringContaining("无需更改"));
    const cancelled = await setup();
    cancelled.bar.close();
    cancelled.fail(new Error("late"));
    await cancelled.done;
    expect(cancelled.host.notify).not.toHaveBeenCalled();
    const error = await setup();
    error.fail(new Error("error"));
    await error.done;
    expect(error.task.apply).not.toHaveBeenCalled();
    expect(error.host.notify).toHaveBeenCalledWith("error");
    expect(error.bar.root.isConnected).toBe(false);
  });
});
