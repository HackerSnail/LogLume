// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { replaceJob } from "./replace-job";
import { MAX_CHANGES, MAX_INSERT, reviewReplacements, type ReplaceOptions } from "./replacetools";
import { applyBatch, applyHistory, checkedDocuments, planBatch, reviewHistory, type ReplaceTarget } from "./replace-batch";
import { replaceHistory } from "./replace-effect";
import { confirmHistory } from "./replace-documents";

vi.mock("./replace-job", () => ({ replaceJob: vi.fn() }));
const views: EditorView[] = [];
const options: ReplaceOptions = { find: "A", mode: "literal", caseSensitive: true, replacement: "🚗" };
const plan = (targets: ReplaceTarget[], opts = options, signal = new AbortController().signal) =>
  planBatch(targets, opts, signal, vi.fn());
function target(text = "AB", extra: Extension = []): ReplaceTarget {
  const state = EditorState.create({ doc: text, extensions: [history(), replaceHistory, extra] });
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

  it("restricts matches to the exact result lines, keeping absolute offsets for undo and capture groups", async () => {
    const a = target("A ignored\n🔧 A A\nA\nAB");
    a.lines = [2, 3];
    const items = checkedDocuments(await plan([a], { ...options, mode: "regex", find: "(A)", replacement: "<$1>" }));
    expect(items[0].changes).toEqual([
      { from: 13, to: 14, insert: "<A>" }, { from: 15, to: 16, insert: "<A>" }, { from: 17, to: 18, insert: "<A>" },
    ]);
    expect(checkedDocuments(await plan([a], { ...options, mode: "regex", find: "A\\nA" }))).toEqual([]);
    expect(() => applyBatch([{ ...items[0], changes: [{ from: 0, to: 1, insert: "" }] }])).toThrow(/超出结果行/);
    expect(() => applyBatch([{ ...items[0], changes: [{ from: 16, to: 17, insert: "" }] }])).toThrow(/超出结果行/);
    const receipt = applyBatch(items);
    expect(text(a)).toBe("A ignored\n🔧 <A> <A>\n<A>\nAB");
    applyHistory(reviewHistory(receipt, [a], "undo"));
    expect(text(a)).toBe("A ignored\n🔧 A A\nA\nAB");
  });

  it("refuses missing or invalid line scopes and accepts an empty source line for zero-width insertion", async () => {
    const a = target("A\n\nA");
    for (const lines of [[], [0], [1.5], [4], [2, 1], [3, 3]]) {
      a.lines = lines;
      await expect(plan([a])).rejects.toThrow(/结果行/);
    }
    a.lines = [2];
    applyBatch(checkedDocuments(await plan([a], { ...options, mode: "regex", find: "^", allowEmpty: true })));
    expect(text(a)).toBe("A\n🚗\nA");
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

describe("undo and redo the last replacement batch", () => {
  it("replays the exact events, preserving earlier edits and ignoring selection moves", async () => {
    const a = target(), b = target("AAA");
    a.view.dispatch({ changes: { from: 0, insert: "edit " }, userEvent: "input.type" });
    const receipt = applyBatch(checkedDocuments(await plan([a, b])));
    expect(receipt.map(e => e.count)).toEqual([1, 3]);
    expect(Object.keys(receipt[0]).sort()).toEqual(["count", "id", "mark", "title"]);
    b.view.dispatch({ selection: { anchor: 2 } });
    for (let i = 0; i < 3; i++) {
      const review = reviewHistory(receipt, [b, a], "undo");
      expect(review.skipped).toEqual([]);
      expect([a, b].map(text)).toEqual(["edit 🚗B", "🚗🚗🚗"]);
      applyHistory(review);
      expect([a, b].map(text)).toEqual(["edit AB", "AAA"]);
      applyHistory(reviewHistory(receipt, [a, b], "redo"));
    }
    expect(undo(a.view)).toBe(true);
    expect(text(a)).toBe("edit AB");
    expect(undo(a.view)).toBe(true);
    expect(text(a)).toBe("AB");
  });

  it("skips unavailable, individually undone, remapped and newly edited tabs, including identical text", async () => {
    const a = target(), b = target(), c = target(), d = target(), e = target(), f = target();
    const receipt = applyBatch(checkedDocuments(await plan([a, b, c, d, e, f])));
    b.view.dispatch({ changes: { from: 0, to: 2, insert: "🚗" }, userEvent: "input.type" });
    expect(undo(c.view)).toBe(true);
    d.view.dispatch({ changes: { from: 0, insert: "prefix" }, annotations: Transaction.addToHistory.of(false) });
    e.current = () => false;
    const review = reviewHistory(receipt, [a, b, c, d, e], "undo");
    expect(review.items.map(i => i.entry.id)).toEqual([a.id]);
    expect(review.skipped.map(s => s.reason)).toEqual([
      "有其他编辑或记录已变", "已撤销", "有其他编辑或记录已变", "标签已关闭、只读或忙碌", "标签已关闭、只读或忙碌",
    ]);
    applyHistory(review);
    expect([a, b, c, d, e, f].map(text)).toEqual(["AB", "🚗B", "AB", "prefix🚗B", "🚗B", "🚗B"]);
    expect(reviewHistory(receipt, [a, b, c, d, e, f], "redo").items.map(i => i.entry.id)).toEqual([a.id, c.id]);
    const copy = target();
    copy.id = a.id;
    applyBatch(checkedDocuments(await plan([copy])));
    expect(reviewHistory(receipt, [copy], "undo").items).toHaveLength(0);
  });

  it("prevents committing a confirmation once another edit has landed", async () => {
    const a = target(), b = target();
    const receipt = applyBatch(checkedDocuments(await plan([a, b])));
    const review = reviewHistory(receipt, [a, b], "undo");
    b.view.dispatch({ changes: { from: 0, insert: "new " } });
    expect(() => applyHistory(review)).toThrow(/dir2/);
    expect([a, b].map(text)).toEqual(["🚗B", "new 🚗B"]);
    expect(undo(b.view)).toBe(true);
    applyHistory(reviewHistory(receipt, [a, b], "undo"));
    expect([a, b].map(text)).toEqual(["AB", "AB"]);
    b.view.dispatch({ changes: { from: 0, insert: "branch" } });
    applyHistory(reviewHistory(receipt, [a, b], "redo"));
    expect([a, b].map(text)).toEqual(["🚗B", "branchAB"]);
  });

  it("rolls back partial undo and partial redo with the opposite history command", async () => {
    const a = target(), b = target();
    const receipt = applyBatch(checkedDocuments(await plan([a, b])));
    for (const direction of ["undo", "redo"] as const) {
      const before = [a, b].map(text);
      const spy = vi.spyOn(b.view, "dispatch").mockImplementationOnce(() => { throw new Error("failed"); });
      expect(() => applyHistory(reviewHistory(receipt, [a, b], direction))).toThrow("failed");
      expect([a, b].map(text)).toEqual(before);
      spy.mockRestore();
      applyHistory(reviewHistory(receipt, [a, b], direction));
      expect([a, b].map(text)).toEqual(Array(2).fill(direction === "undo" ? "AB" : "🚗B"));
    }
  });

  it("lists skipped paths, defaults to cancel and gives no apply option with nothing eligible", async () => {
    const a = target(), b = target();
    const receipt = applyBatch(checkedDocuments(await plan([a, b])));
    const check = confirmHistory(reviewHistory(receipt, [a], "undo"));
    expect(document.querySelector("#rp-confirm-files .skipped")?.textContent).toContain(b.title);
    expect(document.querySelector("#save-decision-title")?.textContent).toContain("撤销 1 份文档中的 1 处");
    expect((document.activeElement as HTMLElement).dataset.choice).toBe("cancel");
    (document.activeElement as HTMLElement).click();
    expect(await check).toBe("cancel");
    const none = confirmHistory(reviewHistory(receipt, [a, b], "redo"));
    expect(document.querySelector(".rp-confirm [data-choice=apply]")).toBeNull();
    expect(document.querySelectorAll(".rp-confirm .skipped")).toHaveLength(2);
    (document.activeElement as HTMLElement).click();
    expect(await none).toBe("cancel");
    expect([a, b].map(text)).toEqual(["🚗B", "🚗B"]);
  });
});
