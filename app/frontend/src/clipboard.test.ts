// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { editorClipboardRows, fieldClipboardRows } from "./clipboard";
import type { CtxMenuItem, CtxRow } from "./contextmenu";

const readText = vi.fn<() => Promise<string>>();
const writeText = vi.fn<(text: string) => Promise<void>>();
const notify = vi.fn();
const views: EditorView[] = [];
const until = (fn: () => void) => vi.waitFor(fn, { interval: 5 });
function item(rows: CtxRow[], label: string) {
  const item = rows.find(r => typeof r === "object" && r.label === label) as CtxMenuItem;
  expect(item).toBeTruthy();
  return item;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const pending = new Promise<T>(r => { resolve = r; });
  return { pending, resolve };
}
function editor(doc: string, ranges: [number, number][], readonly = false) {
  const view = new EditorView({
    state: EditorState.create({ doc,
      extensions: [history(), EditorState.allowMultipleSelections.of(true), EditorState.readOnly.of(readonly)],
      selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))),
    }), parent: document.body,
  });
  views.push(view);
  const menu = (active = () => true) => editorClipboardRows(view, active, notify);
  return { view, menu, text: () => view.state.doc.toString() };
}
function field(tag: "input" | "textarea" = "input") {
  const box = document.createElement(tag);
  box.value = "012345";
  document.body.append(box);
  box.setSelectionRange(1, 3);
  return { box, menu: () => fieldClipboardRows(box, notify)! };
}
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
});
beforeEach(() => {
  vi.stubGlobal("navigator", { clipboard: { readText, writeText } });
  readText.mockResolvedValue("x");
  writeText.mockResolvedValue(undefined);
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("editor clipboard menu", () => {
  it("does not delete after another edit while the clipboard permission is pending", async () => {
    const { view, menu, text } = editor("abcde", [[1, 3]]);
    const write = deferred<void>();
    writeText.mockReturnValueOnce(write.pending);
    item(menu(), "剪切").run();
    expect(writeText).toHaveBeenCalledWith("bc");
    view.dispatch({ changes: { from: 0, insert: "🚗" } });
    write.resolve();
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("未删除")));
    expect(text()).toBe("🚗abcde");
  });

  it.each(["selection", "tab", "focus", "detached"])("refuses a late paste after %s changes", async what => {
    const { view, menu, text } = editor("abcde", [[1, 3]]);
    const read = deferred<string>();
    readText.mockReturnValueOnce(read.pending);
    let active = true;
    item(menu(() => active), "粘贴").run();
    expect(readText).toHaveBeenCalledOnce();
    if (what === "tab") active = false;
    if (what === "selection") view.dispatch({ selection: { anchor: 0 } });
    if (what === "focus") field().box.focus();
    if (what === "detached") view.dom.remove();
    read.resolve("late");
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("已取消")));
    expect(text()).toBe("abcde");
  });

  it("requires a successful write, preserves all ranges and undoes a cut in one step", async () => {
    const { view, menu, text } = editor("abc def ghi", [[0, 3], [4, 4], [11, 8]]);
    writeText.mockRejectedValueOnce(new Error("permission denied"));
    item(menu(), "剪切").run();
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("不可用")));
    expect(text()).toBe("abc def ghi");
    item(menu(), "剪切").run();
    await until(() => expect(text()).toBe(" def "));
    expect(writeText).toHaveBeenLastCalledWith("abc\nghi");
    expect(undo(view)).toBe(true);
    expect(text()).toBe("abc def ghi");
    expect(view.state.selection.ranges).toHaveLength(3);
  });

  it("normalizes CRLF before positioning single or multiple cursors and matches equal row counts", async () => {
    const { view, menu, text } = editor("abc", [[2, 3]]);
    readText.mockResolvedValue("中\r\n🚗");
    item(menu(), "粘贴").run();
    await until(() => expect(text()).toBe("ab中\n🚗"));
    expect(view.state.selection.main.head).toBe(6);
    const multi = editor("123 456", [[0, 3], [4, 7]]);
    item(multi.menu(), "粘贴").run();
    await until(() => expect(multi.text()).toBe("中 🚗"));
    expect(multi.view.state.selection.ranges.map(r => r.head)).toEqual([1, 4]);
    readText.mockResolvedValueOnce("!");
    item(multi.menu(), "粘贴").run();
    await until(() => expect(multi.text()).toBe("中! 🚗!"));
  });

  it("cuts whole lines once per source row, coalescing adjacent cursors including the final row", async () => {
    const { view, menu, text } = editor("abc\nkeep\nde\nfg", [[0, 0], [2, 2], [9, 9], [13, 13]]);
    item(menu(), "剪切整行").run();
    await until(() => expect(text()).toBe("keep"));
    expect(writeText).toHaveBeenCalledWith("abc\nde\nfg\n");
    expect(undo(view)).toBe(true);
    expect(text()).toBe("abc\nkeep\nde\nfg");
    const blank = editor("a\n", [[2, 2]]);
    item(blank.menu(), "剪切整行").run();
    await until(() => expect(blank.text()).toBe("a"));
    expect(writeText).toHaveBeenLastCalledWith("\n");
  });

  it("does not read the clipboard on a stale menu or delete anything for an empty paste", async () => {
    const { view, menu, text } = editor("abc", [[0, 2]]);
    const rows = menu();
    view.dispatch({ selection: { anchor: 0, head: 1 } });
    item(rows, "粘贴").run();
    expect(readText).not.toHaveBeenCalled();
    readText.mockResolvedValue("");
    item(menu(), "粘贴").run();
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("没有可粘贴")));
    expect(text()).toBe("abc");
    const locked = editor("abc", [[0, 1]], true);
    expect(item(locked.menu(), "剪切").disabled).toBe(true);
    expect(item(locked.menu(), "粘贴").disabled).toBe(true);
    expect(item(locked.menu(), "复制").disabled).toBe(false);
  });
});

describe("form and search field clipboard menu", () => {
  it("protects password and read-only fields, delegates unsupported controls", () => {
    const { box, menu } = field();
    (box as HTMLInputElement).type = "password";
    box.select();
    expect(item(menu(), "复制").disabled).toBe(true);
    expect(item(menu(), "剪切").disabled).toBe(true);
    expect(item(menu(), "粘贴").disabled).toBe(false);
    item(menu(), "复制").run();
    expect(writeText).not.toHaveBeenCalled();
    (box as HTMLInputElement).type = "text";
    box.readOnly = true;
    expect(item(menu(), "粘贴").disabled).toBe(true);
    expect(item(menu(), "撤销").disabled).toBe(true);
    (box as HTMLInputElement).type = "number";
    expect(menu()).toBeNull();
  });

  it("dispatches input in the fallback, preserves textarea newlines and respects maxlength", async () => {
    const { box, menu } = field("textarea");
    const input = vi.fn();
    box.oninput = input;
    box.maxLength = 6;
    readText.mockResolvedValue("a\r\nb");
    item(menu(), "粘贴").run();
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("上限")));
    expect(input).not.toHaveBeenCalled();
    expect(box.value).toBe("012345");
    box.maxLength = 7;
    item(menu(), "粘贴").run();
    await until(() => expect(box.value).toBe("0a\nb345"));
    expect(input).toHaveBeenCalledOnce();
    expect(box.selectionStart).toBe(4);
  });

  it("drops paste data when a newer request is pending even for the same unchanged field", async () => {
    const { box, menu } = field();
    const first = deferred<string>(), second = deferred<string>();
    readText.mockReturnValueOnce(first.pending).mockReturnValueOnce(second.pending);
    item(menu(), "粘贴").run();
    item(menu(), "粘贴").run();
    first.resolve("stale");
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("已取消")));
    expect(box.value).toBe("012345");
    second.resolve("新\r\n值");
    await until(() => expect(box.value).toBe("0新值345"));
  });

  it.each(["value", "selection", "readOnly"])("does not cut after %s changes", async what => {
    const { box, menu } = field();
    const write = deferred<void>();
    writeText.mockReturnValueOnce(write.pending);
    item(menu(), "剪切").run();
    expect(writeText).toHaveBeenCalledWith("12");
    if (what === "value") box.value = "new";
    if (what === "selection") box.select();
    if (what === "readOnly") box.readOnly = true;
    const expected = box.value;
    write.resolve();
    await until(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("未删除")));
    expect(box.value).toBe(expected);
  });
});
