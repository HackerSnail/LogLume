// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { replaceJob } from "./replace-job";
import { MAX_CHANGES, MAX_INSERT, reviewReplacements, type ReplaceOptions } from "./replacetools";
import { applyBatch, checkedDocuments, planBatch, type ReplaceTarget } from "./replace-batch";

vi.mock("./replace-job", () => ({ replaceJob: vi.fn() }));
const views: EditorView[] = [];
const options: ReplaceOptions = { find: "A", mode: "literal", caseSensitive: true, replacement: "🚗" };
const plan = (targets: ReplaceTarget[], opts = options, signal = new AbortController().signal) =>
  planBatch(targets, opts, signal, vi.fn());
function target(text = "AB", extra: Extension = []): ReplaceTarget {
  const state = EditorState.create({ doc: text, extensions: [history(), extra] });
  const view = new EditorView({ state });
  const id = views.push(view);
  return { id, name: "a.txt", title: `/dir${id}/a.txt`, dirty: false, view, current: () => true, activate: vi.fn() };
}
const text = (t: ReplaceTarget) => t.view.state.doc.toString();
beforeEach(() => {
  vi.mocked(replaceJob).mockImplementation(async (input, opts) => reviewReplacements(
    input.map(({ from, to, doc }) => ({ from, text: doc.sliceString(from, to) })), opts));
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("reviewing changes across editors", () => {
  it("shares count and UTF-16 budgets, but never shares boundaries between documents", async () => {
    const a = target("AAA"), b = target("A"), c = target("B");
    const plans = await plan([a, b, c]);
    expect(vi.mocked(replaceJob).mock.calls[1][1].remaining).toEqual({ changes: MAX_CHANGES - 3, insert: MAX_INSERT - 6 });
    expect(vi.mocked(replaceJob).mock.calls[2][1].remaining).toEqual({ changes: MAX_CHANGES - 4, insert: MAX_INSERT - 8 });
    expect(plans.map(p => p.selected)).toEqual([3, 1, 0]);
    plans[0].checks[1] = 0;
    const items = checkedDocuments(plans);
    expect(items.map(i => i.changes.length)).toEqual([2, 1]);
    applyBatch(items);
    expect([a, b, c].map(text)).toEqual(["🚗A🚗", "🚗", "B"]);
    expect(undo(a.view)).toBe(true);
    expect([a, b].map(text)).toEqual(["AAA", "🚗"]);
    expect(undo(b.view)).toBe(true);
    expect(checkedDocuments(await plan([b, c], { ...options, mode: "regex", find: "A\\s*B" }))).toEqual([]);
    const anchored = await plan([b, c], { ...options, mode: "regex", find: "^", allowEmpty: true });
    expect(anchored.map(p => p.selected)).toEqual([1, 1]);
  });

  it("rejects the entire review on overflow, duplicate targets or an empty selection", async () => {
    const a = target(), b = target();
    await expect(plan([])).rejects.toThrow(/勾选/);
    await expect(plan([a, { ...b, id: a.id }])).rejects.toThrow(/重复/);
    await expect(plan([a, { ...b, view: a.view }])).rejects.toThrow(/重复/);
    vi.mocked(replaceJob).mockResolvedValueOnce({
      matches: MAX_CHANGES, unchanged: 0, skipped: 0,
      changes: Array(MAX_CHANGES).fill({ from: 0, to: 0, insert: "!" }),
    });
    await expect(plan([a, b])).rejects.toThrow(/dir2.*缩小范围.*本批还可改 0 处/);
    expect([a, b].map(text)).toEqual(["AB", "AB"]);
    expect(() => reviewReplacements([{ from: 0, text: "A" }], {
      ...options, remaining: { changes: 1, insert: 1 },
    })).toThrow(/码元/);
  });

  it("drops late worker results and checks earlier snapshots before returning", async () => {
    const a = target(), b = target();
    const controller = new AbortController();
    const cancelled = plan([a, b], options, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(replaceJob).toHaveBeenCalledOnce();
    const pending = plan([a, b]);
    a.view.dispatch({ changes: { from: 0, insert: "!" } });
    await expect(pending).rejects.toThrow(/dir1/);
    expect(text(a)).toBe("!AB");
  });

  it("preflights every transaction and never commits stale, ignored or invalid edits", async () => {
    const a = target(), b = target(), c = target("A", EditorState.changeFilter.of(() => false));
    const items = checkedDocuments(await plan([a, b, c]));
    expect(() => applyBatch(items)).toThrow(/拒绝/);
    expect(() => applyBatch([items[0], { ...items[1], changes: [{ from: 0, to: 8, insert: "" }] }])).toThrow(/位置/);
    b.current = () => false;
    expect(() => applyBatch(items)).toThrow(/dir2/);
    await expect(plan([a, target("A", EditorView.editable.of(false))])).rejects.toThrow(/不可编辑/);
    await expect(plan([a, target("A", EditorState.readOnly.of(true))])).rejects.toThrow(/不可编辑/);
    expect([a, b, c].map(text)).toEqual(["AB", "AB", "A"]);
    expect(undo(a.view)).toBe(false);
  });

  it("rolls back a failed dispatch without undoing an existing edit", async () => {
    const a = target(), b = target();
    a.view.dispatch({ changes: { from: 0, insert: "!" }, userEvent: "input.type" });
    const items = checkedDocuments(await plan([a, b]));
    vi.spyOn(b.view, "dispatch").mockImplementation(() => { throw new Error("broken dispatch"); });
    expect(() => applyBatch(items)).toThrow(/broken dispatch/);
    expect([a, b].map(text)).toEqual(["!AB", "AB"]);
    expect(undo(a.view)).toBe(true);
    expect(text(a)).toBe("AB");
  });

  it("does not remove an intervening third-party change while reporting a partial failure", async () => {
    const a = target(), b = target();
    const items = checkedDocuments(await plan([a, b]));
    vi.spyOn(b.view, "dispatch").mockImplementation(() => {
      a.view.dispatch({ changes: { from: 0, insert: "!" } });
      throw new Error("interrupted");
    });
    expect(() => applyBatch(items)).toThrow(/核对.*dir1/);
    expect([a, b].map(text)).toEqual(["!🚗B", "AB"]);
  });
});
