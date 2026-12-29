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

function multiple() {
  const targets = ["val A\nval AA", "b\nval B", "val 草稿", "skip"].map((doc, i) => {
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc, extensions: [history()] }) });
    views.push(view);
    return { id: i + 5, name: "same.txt", title: "dir" + i + "/same.txt", dirty: i === 2, view,
      current: vi.fn(() => true), activate: vi.fn() };
  });
  const host = { ...targets[0], multiple: true, targets: () => targets.filter(t => t.current()),
    valid: vi.fn(() => true), notify: vi.fn(), closed: vi.fn(), create: vi.fn().mockResolvedValue(true) };
  const dialog = new ReplaceDialog(host);
  input("find", "val");
  input("replacement", "changed");
  return { host, targets, dialog, texts: () => targets.map(t => t.view.state.doc.toString()) };
}
const file = (id: number) => el(`.rp-doc[data-id='${id}'] button`);
const check = (id: number) => el(`.rp-doc[data-id='${id}'] input`) as HTMLInputElement;
const decide = (action: string) => document.querySelector<HTMLButtonElement>(`.rp-confirm [data-choice=${action}]`)!;

describe("multiple document dialog", () => {
  it("retains individual checks between files and confirms only selected changes with full paths", async () => {
    const { host, texts, targets } = multiple();
    expect(field("scope").value).toBe("tabs");
    expect(btn("draft").hidden).toBe(true);
    expect(count()).toContain("4 / 4");
    btn("preview").click();
    await done();
    expect(count()).toContain("3 份 · 已勾选 4 / 4");
    press("ArrowDown");
    press(" ");
    expect(check(5).indeterminate).toBe(true);
    file(6).click();
    expect(el(".rp-file").textContent).toBe("dir1/same.txt");
    expect(el(".rp-list b").textContent).toBe("2:1");
    check(7).click();
    expect(check(8).disabled).toBe(true);
    file(5).click();
    expect(el(".rp-list .current").dataset.index).toBe("1");
    expect(el(".rp-list .current").getAttribute("aria-selected")).toBe("false");
    file(8).click();
    expect(count()).toContain("2 份 · 已勾选 2 / 4");
    expect(btn("reveal").disabled).toBe(true);
    btn("apply").click();
    expect(document.activeElement).toBe(decide("cancel"));
    expect(Array.from(document.querySelectorAll("#rp-confirm-files bdi"), el => el.textContent)).toEqual([
      "dir0/same.txt", "dir1/same.txt",
    ]);
    decide("cancel").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    expect(document.activeElement?.id).toBe("rp-confirm-files");
    decide("cancel").click();
    await until(() => expect(btn("apply").disabled).toBe(false));
    expect(texts()).toEqual(["val A\nval AA", "b\nval B", "val 草稿", "skip"]);
    btn("apply").click();
    decide("apply").click();
    await until(() => expect(host.closed).toHaveBeenCalledOnce());
    expect(texts()).toEqual(["changed A\nval AA", "b\nchanged B", "val 草稿", "skip"]);
    expect(replaceJob).toHaveBeenCalledTimes(4);
    expect(undo(targets[1].view)).toBe(true);
    expect(texts().slice(0, 2)).toEqual(["changed A\nval AA", "b\nval B"]);
  });

  it("distinguishes selecting files from selecting their changes and allows returning to single scope", async () => {
    multiple();
    field("files").click();
    expect(btn("preview").disabled).toBe(true);
    btn("dirty").click();
    expect(count()).toContain("1 / 4");
    file(5).click();
    btn("preview").click();
    await done();
    expect(count()).toContain("3 / 3");
    field("files").click();
    expect(btn("apply").disabled).toBe(true);
    field("all").click();
    expect(count()).toContain("2 / 3");
    expect(field("files").indeterminate).toBe(true);
    btn("again").click();
    expect(count()).toContain("2 / 4");
    expect(check(7).checked).toBe(true);
    input("scope", "all", "change");
    btn("preview").click();
    await done();
    expect(btn("draft").hidden).toBe(false);
    expect(count()).toContain("2 / 2");
  });

  it("cannot apply a stale confirmation or silently add excluded files during a reload", async () => {
    const { targets, texts, dialog, host } = multiple();
    check(7).click();
    btn("preview").click();
    await done();
    dialog.invalidate(7);
    expect(btn("apply").disabled).toBe(false);
    btn("apply").click();
    targets[1].current.mockReturnValue(false);
    dialog.invalidate(6);
    decide("apply").click();
    await until(() => expect(btn("preview").disabled).toBe(false));
    expect(status()).toContain("重新预览");
    expect(btn("apply").disabled).toBe(true);
    expect(count()).toContain("2 / 3");
    expect(check(7).checked).toBe(false);
    expect(texts()[0]).toBe("val A\nval AA");
    expect(host.closed).not.toHaveBeenCalled();
  });

  it("jumps to the chosen document and exact original selection", async () => {
    const { targets, host } = multiple();
    btn("preview").click();
    await done();
    file(6).click();
    press("Enter");
    expect(host.closed).toHaveBeenCalledOnce();
    expect(targets[1].activate).toHaveBeenCalledOnce();
    expect(targets[1].view.state.selection.main).toMatchObject({ from: 2, to: 5 });
  });
});
