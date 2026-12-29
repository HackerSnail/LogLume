// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { RowIndex } from "./queryindex";
import { BookmarkDialog } from "./bookmark-view";

const io = vi.hoisted(() => ({
  save: vi.fn(), report: vi.fn(), reply: vi.fn(), cancel: vi.fn(), preview: vi.fn(), read: vi.fn(), copy: vi.fn(), stream: vi.fn(), inspect: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: io.save }));
vi.mock("./ipc", () => ({
  docLinesAt: io.preview, docSelectionText: io.read,
  runWithProgress: io.report, call: io.reply, searchCancel: io.cancel, IpcError: class extends Error {},
}));
vi.mock("./recordview", () => ({ saveRecords: io.stream, showRecord: io.inspect }));
const el = (s: string) => document.querySelector<HTMLElement>(".bookmark-dialog " + s)!;
const act = (name: string) => el(`[data-action=${name}]`) as HTMLButtonElement;
const field = (name: string) => el(`[data-field=${name}]`) as HTMLInputElement;
const input = (value: string, name?: string) => {
  const target = name ? field(name) : el("[type=search]") as HTMLInputElement;
  target.value = value;
  target.dispatchEvent(new Event("input"));
};
const key = (key: string, options: KeyboardEventInit = {}, target = ".bm-list") =>
  el(target).dispatchEvent(new KeyboardEvent("keydown", { key, ...options, bubbles: true, cancelable: true }));
const notice = () => el(".bm-notice").textContent;
const until = (fn: () => void) => vi.waitFor(fn, { interval: 5 });
const page = (indices: number[]) => ({ lines: indices.map(index => ({ index, text: "row " + (index + 1) })) });
const setup = (overrides: Partial<ConstructorParameters<typeof BookmarkDialog>[0]> = {}) => {
  const host = {
    id: 9, name: "work.log", path: "/tmp/work.log", revision: 3, encoding: "GBK", eol: "crlf",
    lines: [1, 3, 5], current: 2, available: () => ({ count: 5, done: true }),
    valid: () => true, apply: vi.fn(), jump: vi.fn(), create: vi.fn().mockResolvedValue(true), closed: vi.fn(),
    ...overrides,
  };
  return { dialog: new BookmarkDialog(host), host };
};

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(170);
  vi.stubGlobal("navigator", { clipboard: { writeText: io.copy } });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  io.preview.mockImplementation(async (_, indices) => page(indices));
  io.read.mockResolvedValue("完整行");
  io.save.mockResolvedValue("/tmp/out.txt");
  io.stream.mockResolvedValue("已导出");
  io.reply.mockResolvedValue(true);
  io.cancel.mockResolvedValue(undefined);
  io.report.mockImplementation(async (_, { request }, tick) => {
    const editor = request.sections[0].editorUnits != null;
    if (editor) for (const serial of [1, 2]) tick({ requestId: 1, serial, index: 0, phase: "pull" });
    tick({ requestId: 1, serial: editor ? 3 : 1, index: 0, phase: "commit" });
    return true;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

describe("extracting an in-memory alert snapshot", () => {
  function alerts() {
    const mark = vi.fn(() => "新增书签");
    const jump = vi.fn();
    const create = vi.fn().mockResolvedValue(true);
    const valid = vi.fn(() => true);
    const prefix = { origin: 1, revision: 8, records: 30, size: 8000, head: Array(8).fill(0), tail: Array(8).fill(0), digest: Array(32).fill(0) };
    const values = ["较早", "<img src=x>", "列".repeat(110) + "🚙", "最后"];
    const hits = [1, 3, 20, 30].map((line, i) => ({
      line, column: i + 10, length: 3, level: null, text: values[i] + "ERR",
      mark: [values[i].length, values[i].length + 3] as [number, number],
    })).reverse();
    const dialog = BookmarkDialog.fromAlerts({ id: 17, name: "step.log", path: "step.log", encoding: "GBK",
      current: 20, hits, prefix, mark, jump, valid, create, closed: vi.fn() });
    return { dialog, prefix, mark, jump, valid, create, hits };
  }

  it("uses ordered frozen samples, positions the chosen hit and passes its original boundary to full row inspection", async () => {
    const { hits, prefix } = alerts();
    expect(hits[0].line).toBe(30);
    expect(io.preview).not.toHaveBeenCalled();
    expect(el(".current").dataset.line).toBe("20");
    expect(el(".current mark").textContent).toBe("ERR");
    expect(el(".current code").textContent).toBe("…列列列列列列🚙ERR");
    expect(el(".current code").title).toBe(hits[1].text);
    expect(document.querySelector("img")).toBeNull();
    expect(el(".bm-snapshot").textContent).toContain("第 30 行");
    expect(act("remove").hidden).toBe(true);
    act("inspect").click();
    await until(() => expect(io.inspect).toHaveBeenCalledWith(
      { docId: 17, revision: 8, encoding: "GBK", ranges: [[19, 19]], prefix },
      "step.log", { column: 12, length: 3, expected: "ERR" }));
  });

  it("merges context at both file edges and never leaks filtered rows into marks or output", async () => {
    const { prefix, mark, create } = alerts();
    input("1", "before");
    input("2", "after");
    expect(el(".bm-count").textContent).toContain("11 行");
    input("最后");
    act("mark").click();
    expect(mark).toHaveBeenCalledWith([30]);
    act("export").click();
    await until(() => expect(io.stream).toHaveBeenCalledWith({
      docId: 17, revision: 8, encoding: "GBK", ranges: [[28, 29]], prefix,
    }, "step-提醒.log", expect.any(Function)));
    input("");
    key(" ");
    act("mark").click();
    expect(mark).toHaveBeenLastCalledWith([1, 3, 20]);
    key("c", { ctrlKey: true, shiftKey: true });
    await until(() => expect(io.copy).toHaveBeenCalledWith("完整行"));
    expect(io.read).toHaveBeenCalledWith({
      docId: 17, revision: 8, encoding: "GBK", ranges: [[0, 4], [18, 21]], prefix,
    }, true);
    act("extract").click();
    await until(() => expect(create).toHaveBeenCalledWith("完整行", "step-提醒.txt"));
  });

  it("streams numbered UTF-8 rows from the alert boundary without reading into the clipboard", async () => {
    const { prefix } = alerts();
    input("#20");
    input("2", "before");
    act("exportNumbered").click();
    await until(() => expect(notice()).toContain("已导出"));
    expect(io.save).toHaveBeenCalledWith({ defaultPath: "step-提醒-含行号.txt" });
    expect(io.report.mock.calls[0][1].request).toEqual({
      numbered: true, targetPath: "/tmp/out.txt", sections: [{
        selection: { docId: 17, revision: 8, encoding: "GBK", ranges: [[17, 19]], prefix }, title: "",
      }],
    });
    expect(io.read).not.toHaveBeenCalled();
    expect(io.stream).not.toHaveBeenCalled();
  });

  it("disables stale output, navigation and marking even when a read is in flight", async () => {
    const { valid, mark, jump } = alerts();
    act("copy").click();
    valid.mockReturnValue(false);
    await until(() => expect(notice()).toContain("已更换"));
    expect(io.copy).not.toHaveBeenCalled();
    for (const button of ["mark", "inspect", "jump", "export", "copy", "extract"]) expect(act(button).disabled).toBe(true);
    key("Enter");
    expect(mark).not.toHaveBeenCalled();
    expect(jump).not.toHaveBeenCalled();
  });
});

describe("bookmark list", () => {
  it("edits only the checked rows in the current filter and restores selection on undo", async () => {
    const { host } = setup();
    await until(() => expect(notice()).toContain("回车"));
    expect(el(".current").dataset.line).toBe("3");
    key(" ");
    expect(field("all").indeterminate).toBe(true);
    input("#5");
    act("remove").click();
    expect(host.apply).toHaveBeenLastCalledWith([1, 3]);
    expect(act("copy").disabled).toBe(true);
    expect(el(".bm-empty").textContent).toContain("没有符合");
    act("undo").click();
    expect(host.apply).toHaveBeenLastCalledWith([1, 3, 5]);
    input("");
    expect(el(".bm-total").textContent).toContain("2 / 3");
    expect(el("[data-line='3']").getAttribute("aria-selected")).toBe("false");
    key("Enter", {}, "[type=search]");
    expect(host.jump).toHaveBeenCalledWith(5);
    expect(host.closed).toHaveBeenCalledOnce();
  });

  it("limits checked context to the visible intersection, adds direct hits and supports keyboard copy", async () => {
    const visible = new RowIndex(), matches = new RowIndex();
    visible.append(1, 2);
    visible.append(4, 4);
    matches.append(1, 1);
    matches.append(4, 4);
    const { host } = setup({ visible, matches, lines: [1, 5] });
    expect(el(".bm-total").textContent).toContain("1 / 1");
    act("add").click();
    expect(host.apply).toHaveBeenCalledWith([1, 2, 5]);
    input("20", "before");
    input("20", "after");
    expect(el(".bm-count").textContent).toContain("3 行");
    key("c", { ctrlKey: true, shiftKey: true });
    await until(() => expect(io.copy).toHaveBeenCalledWith("完整行"));
    expect(io.read).toHaveBeenCalledWith({
      docId: 9, encoding: "GBK", revision: 3, ranges: [[1, 2], [4, 4]],
    }, true);
    field("visible").click();
    act("export").click();
    await until(() => expect(io.stream).toHaveBeenCalledWith(expect.objectContaining({ ranges: [[0, 4]] }),
      "work-书签.log", expect.any(Function)));
  });

  it("does not expand or truncate millions of query matches", () => {
    const matches = new RowIndex();
    matches.append(0, 2999999);
    const { host } = setup({ matches, lines: [] });
    expect(act("jump").disabled).toBe(true);
    act("add").click();
    expect(notice()).toContain("超过 2000");
    expect(host.apply).not.toHaveBeenCalled();
    expect(act("undo").hidden).toBe(true);
  });

  it("pages large lists, toggles with Space and jumps to the current row independently of checks", async () => {
    const { host } = setup({ lines: Array.from({ length: 2000 }, (_, i) => i + 1),
      available: () => ({ count: 2000, done: true }) });
    await until(() => expect(notice()).toContain("回车"));
    expect(document.querySelectorAll(".bm-list [role=option]").length).toBeLessThan(20);
    field("all").click();
    expect(act("copy").disabled).toBe(true);
    key("End");
    key(" ");
    expect(el(".bm-list").getAttribute("aria-activedescendant")).toBe("bm-row-2000");
    key("Home");
    key(" ");
    expect(el(".bm-total").textContent).toContain("2 / 2000");
    key("a", { metaKey: true });
    expect(field("all").checked).toBe(true);
    key("PageDown");
    key("ArrowDown");
    key("Enter");
    expect(host.jump).toHaveBeenCalledWith(6);
  });

  it.each(["crlf", "MIXED", "LF"])("uses an unsaved snapshot with %s line endings for export", async eol => {
    const doc = Text.of(["未保存", "skip", "🚗", "x", "end"]);
    const { host } = setup({ doc, eol });
    act("export").click();
    await until(() => expect(notice()).toContain("已导出 UTF-8 文本"));
    expect(io.report.mock.calls[0][1].request.targetPath).toBe("/tmp/out.txt");
    const sep = eol === "LF" ? "\n" : "\r\n";
    expect(io.reply.mock.calls[0][1].text).toBe(["未保存", "🚗", "end"].join(sep));
    input("1", "after");
    act("exportNumbered").click();
    await until(() => expect(io.reply).toHaveBeenCalledTimes(6));
    expect(io.reply.mock.calls[3][1].text).toBe(["1\t未保存", "2\tskip", "3\t🚗", "4\tx", "5\tend"].join(sep));
    input("0", "after");
    expect(io.preview).not.toHaveBeenCalled();
    input("未保存");
    act("extract").click();
    await until(() => expect(host.create).toHaveBeenCalledWith("未保存", "work-书签.txt"));
    expect(host.closed).toHaveBeenCalledOnce();
  });
});

describe("deferred reads and stale bookmark snapshots", () => {
  it("loads new rows after indexing, unlocks context and prunes undo past the real end", async () => {
    let available = { count: 2, done: false };
    const { dialog, host } = setup({ available: () => available });
    await until(() => expect(el("[data-line='1'] code").textContent).toBe("row 1"));
    expect(io.preview).toHaveBeenCalledWith(9, [0]);
    expect(act("copy").disabled).toBe(true);
    input("#1");
    input("2", "after");
    expect(act("copy").disabled).toBe(true);
    available = { count: 3, done: false };
    dialog.indexed();
    await until(() => expect(act("copy").disabled).toBe(false));
    expect(io.preview).toHaveBeenLastCalledWith(9, [2]);
    input("#3");
    act("remove").click();
    available = { count: 4, done: true };
    dialog.indexed();
    act("undo").click();
    expect(host.apply).toHaveBeenLastCalledWith([1, 3]);
    expect(el(".bm-count").textContent).toContain("合计 2 行");
  });

  it("refreshes the range even if no additional sample is needed", async () => {
    let done = false;
    const { dialog } = setup({ lines: [1], available: () => ({ count: 1, done }) });
    await until(() => expect(notice()).toContain("回车"));
    input("5", "after");
    expect(act("copy").disabled).toBe(true);
    done = true;
    dialog.indexed();
    expect(act("copy").disabled).toBe(false);
    expect(io.preview).toHaveBeenCalledOnce();
  });

  it("does not apply a late failure to a new empty set, and retries a failed preview", async () => {
    let fail!: (e: Error) => void;
    io.preview.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { host } = setup();
    act("remove").click();
    expect(host.apply).toHaveBeenCalledWith([]);
    fail(new Error("stale page"));
    await Promise.resolve();
    expect(notice()).not.toContain("stale");
    io.preview.mockRejectedValueOnce(new Error("temporary failure"));
    act("undo").click();
    await until(() => expect(notice()).toBe("temporary failure"));
    expect(act("retry").hidden).toBe(false);
    act("retry").click();
    await until(() => expect(el(".current code").textContent).toBe("row 3"));
    expect(act("retry").hidden).toBe(true);
    expect(notice()).toContain("回车");
  });

  it("drops late copy data after a source change, and ignores pending preview after close", async () => {
    let resolve!: (value: string) => void;
    io.read.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    let valid = true;
    const { dialog, host } = setup({ valid: () => valid });
    act("copy").click();
    expect(act("copy").disabled).toBe(true);
    valid = false;
    resolve("obsolete");
    await until(() => expect(notice()).toContain("已改变"));
    expect(io.copy).not.toHaveBeenCalled();
    expect(act("remove").disabled).toBe(true);
    dialog.close();
    dialog.close();
    expect(host.closed).toHaveBeenCalledOnce();
    let finish!: (value: ReturnType<typeof page>) => void;
    io.preview.mockReturnValueOnce(new Promise(r => { finish = r; }));
    setup().dialog.close();
    finish(page([0, 2, 4]));
    await Promise.resolve();
    expect(document.querySelector(".bookmark-dialog")).toBeNull();
  });

  it.each(["button", "escape", "close", "invalidate"])("cancels an active stream via %s", async action => {
    const { dialog } = setup({ doc: Text.of(["one", "two", "three", "four", "five"]) });
    io.report.mockImplementationOnce((_, __, tick, signal: AbortSignal) => new Promise(resolve => {
      tick({ requestId: 9, phase: "read", index: 0, bytes: 100, total: 200 });
      signal.addEventListener("abort", () => resolve(false), { once: true });
    }));
    act("export").click();
    await until(() => expect(notice()).toContain("50%"));
    expect(act("cancel").hidden).toBe(false);
    expect(act("exportNumbered").disabled).toBe(true);
    if (action === "close") dialog.close();
    else if (action === "invalidate") dialog.invalidate();
    else if (action === "button") act("cancel").click();
    else key("Escape");
    expect(io.report.mock.calls[0][3].aborted).toBe(true);
    if (action === "close") expect(document.querySelector(".bookmark-dialog")).toBeNull();
    else {
      await until(() => expect(act("cancel").hidden).toBe(true));
      expect(notice()).toContain(action === "invalidate" ? "已改变" : "已取消导出");
      expect(act("export").disabled).toBe(action === "invalidate");
    }
  });

  it("rejects stale snapshots returning from a save dialog and lets cancellation be retried", async () => {
    const { dialog } = setup({ doc: Text.of(["one", "two", "three", "four", "five"]) });
    io.save.mockResolvedValueOnce(null);
    act("export").click();
    await until(() => expect(act("export").disabled).toBe(false));
    expect(io.report).not.toHaveBeenCalled();
    act("export").click();
    dialog.invalidate();
    await Promise.resolve();
    expect(io.report).not.toHaveBeenCalled();
    expect(notice()).toContain("已改变");
  });
});
