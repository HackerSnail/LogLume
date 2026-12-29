// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FifTab } from "./ipc";
import type { FoundLines } from "./find-lines";
import { applyMarks, manageMarks, reviewMarks, type MarkSource } from "./find-result-marks";
import { BOOKMARKS_PER_DOC_MAX } from "./bookmarks-store";

const tab = (docId: number): FifTab => ({
  docId, path: `/${docId}/<log>`, position: docId, name: "<log>", revision: 1, version: 1,
  kind: docId === 3 ? "draft" : "file", lines: 10, encoding: "UTF-8",
});
const range: FoundLines = {
  groups: [{ tab: tab(1), lines: [1, 3, 7] }, { tab: tab(2), lines: [3, 5] }, { tab: tab(3), lines: [8] }],
  count: 6, partial: true, options: { find: "warn", replacement: "", mode: "literal", caseSensitive: true },
};
function source(initial: number[]) {
  let marks = initial;
  return {
    current: vi.fn((_n: number) => true), read: () => marks, anchors: () => marks.length,
    set: vi.fn((lines: number[]) => { marks = lines; }), save: vi.fn((_lines: number[]) => true),
  } satisfies MarkSource;
}
function setup() {
  const a = source([1, 9]), b = source([2]), c = source([]);
  const lookup = (t: FifTab) => [a, b, { ...c, save: undefined }][t.docId - 1];
  return { a, b, c, lookup };
}
const button = (id: string) => document.querySelector<HTMLButtonElement>(`.ff-mark-dialog [data-choice=${id}]`)!;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { document.body.replaceChildren(); });

describe("bookmarks from tab searches", () => {
  it("merges without replacing unrelated marks, excludes stale lines and delays persistence for unsaved tabs", () => {
    const { a, b, c, lookup } = setup();
    a.current.mockImplementation(line => line !== 7);
    const groups = reviewMarks(range, lookup);
    expect(groups[0]).toMatchObject({ add: [3], remove: [1], skipped: 1 });
    expect(groups[2].title).toContain("草稿");
    expect(applyMarks(groups, "add")).toContain("新增 4 条书签 · 1 份未保存文档");
    expect(a.read()).toEqual([1, 3, 9]);
    expect(b.read()).toEqual([2, 3, 5]);
    expect(c.read()).toEqual([8]);
    expect(c.save).not.toHaveBeenCalled();
    expect(a.save).toHaveBeenCalledWith([1, 3, 9]);
    expect(applyMarks(reviewMarks(range, lookup).slice(0, 2), "remove")).toContain("移除 4 条");
    expect(a.read()).toEqual([9]);
    expect(b.read()).toEqual([2]);
    expect(c.read()).toEqual([8]);
  });

  it("prevents a stale approval from changing any file and reports a local storage failure", () => {
    const { a, b, lookup } = setup();
    const groups = reviewMarks(range, lookup);
    b.current.mockReturnValue(false);
    expect(() => applyMarks(groups, "add")).toThrow(/重新核对/);
    expect(a.set).not.toHaveBeenCalled();
    b.current.mockReturnValue(true);
    b.set([5]);
    expect(() => applyMarks(groups, "add")).toThrow(/重新核对/);
    expect(a.set).not.toHaveBeenCalled();
    a.save.mockImplementation(() => { throw new Error("quota"); });
    expect(applyMarks(reviewMarks(range, lookup), "add")).toContain("1 份文档的书签未能持久保存");
    expect(b.save).toHaveBeenCalledWith([3, 5]);
  });

  it("respects multiple underlying anchors even when they now appear on a single line", () => {
    const { a, lookup } = setup();
    a.anchors = () => BOOKMARKS_PER_DOC_MAX - 1;
    const groups = reviewMarks(range, lookup);
    expect(groups[0].overflow).toBe(true);
    expect(() => applyMarks(groups, "add")).toThrow(/超过/);
    expect(a.set).not.toHaveBeenCalled();
    expect(applyMarks([groups[0]], "remove")).toContain("移除 1 条");
    expect(a.read()).toEqual([9]);
  });

  it("restores already applied files on a failed update before writing to storage", () => {
    const { a, b, c, lookup } = setup();
    b.set.mockImplementationOnce(() => { throw new Error("could not set"); });
    expect(() => applyMarks(reviewMarks(range, lookup), "add")).toThrow("could not set");
    expect(a.read()).toEqual([1, 9]);
    expect(a.save).not.toHaveBeenCalled();
    expect(c.set).not.toHaveBeenCalled();
  });

  it("selects only eligible additions, requires opt-in for removal and excludes disabled actions from Tab navigation", async () => {
    const { a, b, c, lookup } = setup();
    b.anchors = () => BOOKMARKS_PER_DOC_MAX;
    const pending = manageMarks(range, lookup);
    const panel = document.querySelector("#ff-marks")!;
    expect(panel.querySelector("log")).toBeNull();
    expect(panel.textContent).toContain("/1/<log>");
    expect(panel.textContent).toContain("超过书签上限");
    expect(panel.querySelectorAll(".fm-list :checked")).toHaveLength(2);
    expect(document.querySelector("#save-decision-detail")?.textContent).toContain("不完整");
    const select = panel.querySelector("select")!;
    select.value = "remove";
    select.dispatchEvent(new Event("change"));
    expect(button("apply").disabled).toBe(true);
    button("cancel").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(select);
    panel.querySelector<HTMLInputElement>("[name=all]")!.click();
    expect(button("apply").disabled).toBe(false);
    expect(panel.querySelectorAll(".fm-list :checked")).toHaveLength(1);
    button("apply").click();
    expect(await pending).toContain("移除 1 条");
    expect(a.read()).toEqual([9]);
    expect(b.read()).toEqual([2]);
    expect(c.read()).toEqual([]);
  });

  it("shows unavailable sources, allows cancellation and changes no bookmarks", async () => {
    const { a, lookup } = setup();
    const pending = manageMarks(range, t => t.docId === 1 ? lookup(t) : undefined);
    expect(document.querySelector("#ff-marks")?.textContent).toContain("跳过 2 行");
    button("cancel").click();
    expect(await pending).toBeUndefined();
    expect(a.set).not.toHaveBeenCalled();
  });
});
