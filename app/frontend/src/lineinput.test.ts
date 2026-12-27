import { describe, expect, it, vi } from "vitest";
import { lineInput, StreamJob } from "./lineinput";

function buffer(text: string, dirty = false, normalized = false) {
  return {
    isDirty: () => dirty, normalizedLines: () => normalized,
    snapshot: vi.fn().mockReturnValue({ doc: { toString: () => text } }),
  };
}

describe("local analysis input", () => {
  const file = { path: "E:/file.log", revision: 42, encoding: "GBK" };

  it("does not copy the buffer or send a giant log when the disk matches", () => {
    const editor = buffer("disk");
    for (const view of [editor, undefined]) {
      expect(lineInput(file, view)).toEqual({ revision: 42, encoding: "GBK", text: null });
    }
    expect(editor.snapshot).not.toHaveBeenCalled();
  });

  it("sends the exact dirty, empty, line-normalized or untitled document", () => {
    for (const text of ["", "can0 101#FA\n\n🚗", "new\n"]) {
      expect(lineInput(file, buffer(text, true)).text).toBe(text);
      expect(lineInput(file, buffer(text, false, true)).text).toBe(text);
      expect(lineInput({ ...file, path: "untitled://new/log" }, buffer(text)).text).toBe(text);
    }
    expect(() => lineInput(undefined, undefined)).toThrow();
    expect(() => lineInput({ ...file, path: "untitled://new/log" }, undefined)).toThrow();
  });
});

describe("early job cancellation", () => {
  it("remembers a stop until this request id arrives and never cancels another task", () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const job = new StreamJob(4, cancel);
    job.stop();
    expect(job.stopped).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    job.bind(0);
    job.bind(2);
    job.stop();
    expect(cancel.mock.calls).toEqual([[0]]);
  });

  it("handles completion, repeated cancellation, and a late id", () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const first = new StreamJob(1, cancel);
    first.bind(13);
    first.stop();
    first.stop();
    const second = new StreamJob(1, cancel);
    second.finish();
    second.bind(14);
    second.stop();
    expect(cancel.mock.calls).toEqual([[13]]);
  });
});
