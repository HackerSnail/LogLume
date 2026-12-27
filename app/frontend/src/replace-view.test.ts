// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { applyReviewed, changePreview, replaceJob } from "./replace-job";
import { ReplaceDialog } from "./replace-view";
import { planReplacements, type ReplacePlan } from "./replacetools";

vi.mock("./replace-job", async original => ({ ...await original<typeof import("./replace-job")>(), replaceJob: vi.fn() }));
const views: EditorView[] = [];
const el = (selector: string) => document.querySelector<HTMLElement>("#rp-modal " + selector)!;
const field = (name: string) => el(`[name=${name}]`) as HTMLInputElement;
const btn = (name: string) => el(`[data-act=${name}]`) as HTMLButtonElement;
const input = (name: string, text: string, event = "input") => {
  field(name).value = text;
  field(name).dispatchEvent(new Event(event, { bubbles: true }));
};
const status = () => el(".rp-status").textContent ?? "";
const count = () => el(".rp-count").textContent;
const until = (fn: () => void) => vi.waitFor(fn, { interval: 5 });
const done = () => until(() => expect(btn("stop").hidden).toBe(true));
const press = (key: string, extra: KeyboardEventInit = {}, target = ".rp-list") =>
  el(target).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...extra }));
function setup(text = "val 1\nkeep\nval 2\nval 3", ranges: [number, number][] = [[0, 0]]) {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: text, extensions: [history(), EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))) }),
  });
  views.push(view);
  const host = { view, id: 5, name: "run.cfg", valid: vi.fn(() => true),
    notify: vi.fn(), closed: vi.fn(), create: vi.fn().mockResolvedValue(true) };
  const dialog = new ReplaceDialog(host);
  input("find", "val");
  input("replacement", "changed");
  return { host, view, dialog, text: () => view.state.doc.toString() };
}

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(180);
  vi.mocked(replaceJob).mockImplementation(async (input, options) => planReplacements(
    input.map(({ from, to, doc }) => ({ from, text: doc.sliceString(from, to) })), options));
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("replace preview", () => {
  it("dispatches exactly the checked changes with a single undo, never running the regex again", async () => {
    const { host, view, text } = setup();
    const original = text();
    expect(btn("apply").disabled).toBe(true);
    press("Enter", { ctrlKey: true }, "[name=find]");
    await done();
    expect(count()).toContain("3 / 3");
    expect(el("[data-index='1'] b").textContent).toBe("3:1");
    press("ArrowDown");
    press(" ");
    expect(field("all").indeterminate).toBe(true);
    expect(count()).toContain("2 / 3");
    btn("apply").click();
    expect(replaceJob).toHaveBeenCalledOnce();
    expect(text()).toBe("changed 1\nkeep\nval 2\nchanged 3");
    expect(host.closed).toHaveBeenCalledOnce();
    expect(undo(view)).toBe(true);
    expect(text()).toBe(original);
  });

  it("applies only within captured selections by default, then switches to a full-document draft", async () => {
    const { host, text } = setup("val val val", [[0, 3], [4, 4], [8, 11]]);
    expect(field("scope").value).toBe("selection");
    btn("preview").click();
    await done();
    expect(count()).toContain("2 / 2");
    expect(el("[data-index='1'] b").textContent).toBe("1:9");
    input("scope", "all", "change");
    expect(btn("apply").disabled).toBe(true);
    btn("preview").click();
    await done();
    expect(count()).toContain("3 / 3");
    field("all").click();
    expect(btn("apply").disabled).toBe(true);
    el("[data-index='1'] .rp-check").click();
    btn("draft").click();
    await until(() => expect(host.closed).toHaveBeenCalledOnce());
    expect(host.create).toHaveBeenCalledWith("val changed val", "run-替换.cfg");
    expect(text()).toBe("val val val");
  });

  it("does not allow old plans to apply after conditions, editor text or the active tab change", async () => {
    const { host, text, view } = setup();
    btn("preview").click();
    await done();
    field("replacement").value = "stale";
    btn("apply").click();
    expect(status()).toContain("重新预览");
    expect(btn("apply").disabled).toBe(true);
    btn("preview").click();
    await done();
    const doc = view.state.doc;
    view.dispatch({ changes: { from: 0, insert: "!" } });
    expect(() => applyReviewed(view, doc, [{ from: 0, to: 1, insert: "oops" }])).toThrow(/重新打开/);
    host.valid.mockReturnValue(false);
    btn("apply").click();
    expect(status()).toContain("原文已变化");
    expect(text().startsWith("!val")).toBe(true);
    expect(host.closed).not.toHaveBeenCalled();
  });

  it("discards cancelled and late worker replies on edits or closure", async () => {
    const { dialog, host } = setup();
    let finish!: (result: ReplacePlan) => void;
    vi.mocked(replaceJob).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    btn("preview").click();
    const first = vi.mocked(replaceJob).mock.calls[0][2];
    btn("stop").click();
    expect(first.aborted).toBe(true);
    finish({ changes: [{ from: 0, to: 1, insert: "stale" }], matches: 1, unchanged: 0, skipped: 0 });
    await Promise.resolve();
    expect(status()).toContain("已停止");
    expect(btn("apply").disabled).toBe(true);
    btn("preview").click();
    input("replacement", "late");
    expect(vi.mocked(replaceJob).mock.calls[1][2].aborted).toBe(true);
    btn("preview").click();
    dialog.close();
    expect(vi.mocked(replaceJob).mock.calls[2][2].aborted).toBe(true);
    expect(host.closed).toHaveBeenCalledOnce();
  });

  it("reports bad patterns, no-ops and skipped empty matches and keeps original line numbers", async () => {
    setup("a\nb\na\nb");
    field("regex").click();
    input("find", "[");
    btn("preview").click();
    await done();
    expect(status()).toContain("正则无效");
    input("find", "a\\nb|$");
    input("replacement", "$&");
    btn("preview").click();
    await done();
    expect(status()).toContain("2 处内容相同");
    expect(status()).toContain("已跳过 1 处");
    expect(btn("draft").disabled).toBe(true);
    input("replacement", "<b>⚠</b>");
    btn("preview").click();
    await done();
    expect(el("[data-index='1'] b").textContent).toBe("3:1");
    expect(el(".rp-detail code:last-child").textContent).toBe("<b>⚠</b>");
    expect(document.querySelector(".rp-detail b")).toBeNull();
  });

  it("virtualizes many matches and supports range check, inversion and jump", async () => {
    const { view } = setup("val ".repeat(2500));
    btn("preview").click();
    await done();
    expect(document.querySelectorAll("#rp-modal [role=option]").length).toBeLessThan(20);
    press(" ");
    press("End");
    press(" ", { shiftKey: true });
    expect(btn("apply").disabled).toBe(true);
    btn("invert").click();
    expect(field("all").checked).toBe(true);
    press("Enter");
    expect(document.querySelector("#rp-modal")).toBeNull();
    expect(view.state.selection.main.from).toBe(2499 * 4);
    expect(view.state.selection.main.to).toBe(2499 * 4 + 3);
  });
});

it("bounds visible preview text without splitting surrogate pairs or changing coordinates", () => {
  const long = Text.of(["x", "🚗" + "a".repeat(100000) + "🚗"]);
  const change = { from: 4, to: 100004, insert: "abc🚗" };
  expect(changePreview(long, change, 4, 1)).toEqual({
    line: 2, column: 3, before: "", after: "", removed: "aaaa…", added: "abc…",
  });
});
