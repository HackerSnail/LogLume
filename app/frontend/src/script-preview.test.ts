// @vitest-environment jsdom
import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { previewText, scriptResults, scriptSample } from "./script-preview";
import type { ScriptPreview } from "./ipc";

describe("sample complete records for QuickJS", () => {
  it("does not flatten the entire editor and removes only the phantom EOF row", () => {
    const state = EditorState.create({ doc: "🚗\n\n中文\n" });
    const flatten = vi.spyOn(state.doc, "toString");
    expect(scriptSample(state, undefined, false, 20)).toEqual({
      kind: "editor", rows: [[1, "🚗"], [2, ""], [3, "中文"]],
    });
    expect(flatten).not.toHaveBeenCalled();
    expect(scriptSample(EditorState.create(), undefined, false, 10)).toEqual({ kind: "editor", rows: [] });
  });

  it("keeps full rows and original numbers without double counting overlaps or a trailing line start", () => {
    const state = EditorState.create({
      doc: "one\ntwo\nthree\nfour\nfive\n",
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([
        EditorSelection.range(1, 4), EditorSelection.range(8, 9), EditorSelection.range(11, 19),
        EditorSelection.cursor(22),
      ]),
    });
    expect(scriptSample(state, undefined, true, 20)).toEqual({
      kind: "editor", rows: [[1, "one"], [3, "three"], [4, "four"]],
    });
    expect(scriptSample(state, undefined, true, 1)).toEqual({ kind: "editor", rows: [[1, "one"]] });
  });

  it("only requests selected visible log indices, and sends no disk text", () => {
    const list = { sampleSelection: vi.fn().mockReturnValue([5000, 3200000]) };
    expect(scriptSample(undefined, list, false, 10)).toEqual({ kind: "head", count: 10 });
    expect(list.sampleSelection).not.toHaveBeenCalled();
    expect(scriptSample(undefined, list, true, 2)).toEqual({ kind: "selection", indices: [5000, 3200000] });
    expect(list.sampleSelection).toHaveBeenCalledWith(0, 2);
    expect(() => scriptSample(undefined, undefined, true, 5)).toThrow("选择");
  });

  it("enforces a byte limit on complete records and avoids looking past the count", () => {
    const state = EditorState.create({ doc: "ok\n" + "你".repeat(710000) });
    expect(scriptSample(state, undefined, false, 1)).toEqual({ kind: "editor", rows: [[1, "ok"]] });
    expect(() => scriptSample(state, undefined, false, 2)).toThrow("2 MiB");
    for (const n of [0, NaN, 0.2, 201]) expect(() => scriptSample(state, undefined, false, n)).toThrow("200");
  });
});

describe("sample output", () => {
  const data: ScriptPreview = {
    rows: [{ line: 3, input: "<img>", output: null }, { line: 6, input: "", output: "" },
      { line: 9, input: "old", output: "中文\n🚗" }],
    stats: { scanned: 3, written: 2, dropped: 1, cancelled: false, truncatedConsole: false, error: null },
    console: [{ level: "log", text: "first" }],
    failedLine: null,
  };
  function prepare() {
    const opts = {
      preview: vi.fn(), selected: true, reveal: vi.fn(), extract: vi.fn().mockResolvedValue(true),
      copy: vi.fn().mockResolvedValue(undefined),
    };
    const close = vi.fn().mockResolvedValue(false);
    const results = scriptResults(opts, "data.log", vi.fn(), close);
    const btn = (selector: string) => results.root.querySelector<HTMLButtonElement>(selector)!;
    return { opts, close, results, btn };
  }
  it("copies only output rows with the same final newline as a file export", async () => {
    expect(previewText(data.rows)).toBe("\n中文\n🚗\n");
    const { opts, results, btn } = prepare();
    results.show(data);
    expect(results.root.querySelector("img")).toBeNull();
    expect(results.root.querySelector(".skipped")!.textContent).toContain("跳过");
    btn(".script-copy").click();
    expect(opts.copy).toHaveBeenCalledWith("\n中文\n🚗\n");
    await Promise.resolve();
    btn(".script-extract").click();
    expect(opts.extract).toHaveBeenCalledWith("\n中文\n🚗\n");
    results.reset();
    expect(results.hasPreview()).toBe(false);
    expect(btn(".script-copy").hidden).toBe(true);
  });
  it("shows failed lines, requires close approval and blocks reuse of incomplete results", async () => {
    const { opts, results, btn, close } = prepare();
    results.show({ ...data, stats: { ...data.stats, error: "bad" }, failedLine: 72 });
    expect(btn(".script-extract").disabled).toBe(true);
    btn(".script-error .script-locate").click();
    await Promise.resolve();
    expect(opts.reveal).not.toHaveBeenCalled();
    close.mockResolvedValue(true);
    btn(".script-error .script-locate").click();
    await Promise.resolve();
    expect(opts.reveal).toHaveBeenCalledWith(72);
    results.show({ ...data, stats: { ...data.stats, cancelled: true } });
    expect(btn(".script-copy").disabled).toBe(true);
  });
});
