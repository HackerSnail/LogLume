// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { JumpHistory, Navigation, type Place } from "./navigation";
import { editorWrap } from "./editor-wrap";
import { editorNavigation } from "./editor-navigation";
import { ListView } from "./listview";

const point = (id: number, head: number, anchor = head): Place => ({ id, kind: "editor", anchor, head });

describe("jump history", () => {
  it("limits both directions, ignores duplicates, skips the current position and clears a branch", () => {
    const stack = new JumpHistory(3);
    for (let i = 0; i < 6; i++) {
      stack.remember(point(3, i));
      stack.remember(point(3, i));
    }
    expect(stack.entries("back")).toEqual([5, 4, 3].map(n => point(3, n)));
    expect(stack.move(point(3, 5), "back")).toEqual(point(3, 4));
    expect(stack.entries("forward")).toEqual([point(3, 5)]);
    stack.remember(point(3, 4), point(3, 4));
    expect(stack.entries("forward")).toHaveLength(1);
    stack.remember(point(3, 4), point(1, 1));
    expect(stack.entries("forward")).toHaveLength(0);
    expect(stack.move(point(1, 1), "back")).toEqual(point(3, 4));
    expect(stack.move(point(3, 4), "back")).toEqual(point(3, 3));
    expect(stack.move(point(3, 3), "back")).toBeUndefined();
  });

  it("keeps intermediate destinations when skipping steps, and ignores stale choices", () => {
    const stack = new JumpHistory();
    for (let i = 0; i < 4; i++) stack.remember(point(i, 0));
    const target = stack.entries("back")[2];
    expect(stack.move(point(4, 0), "back", target)).toEqual(point(1, 0));
    expect(stack.entries("forward")).toEqual([2, 3, 4].map(i => point(i, 0)));
    stack.drop(3);
    expect(stack.entries("forward")).toEqual([point(2, 0), point(4, 0)]);
    expect(stack.move(point(1, 0), "back", target)).toBeUndefined();
    expect(stack.move(point(1, 0), "back")).toEqual(point(0, 0));
  });

  it("rebases directed selections in both stacks and leaves other tabs untouched", () => {
    const stack = new JumpHistory();
    stack.remember(point(4, 1, 4));
    stack.remember(point(3, 1, 4));
    stack.remember(point(3, 7));
    stack.move(point(3, 3, 1), "back");
    const state = EditorState.create({ doc: "01234567" });
    const tr = state.update({ changes: [{ from: 1, insert: "XY" }, { from: 4, insert: "!" }] });
    stack.map(3, tr.changes);
    expect(stack.entries("back")).toEqual([point(3, 3, 6), point(4, 1, 4)]);
    expect(stack.entries("forward")).toEqual([point(3, 5, 3)]);
    stack.map(3, tr.state.update({ changes: { from: 0, to: 7 } }).changes);
    expect(stack.entries("back")).toEqual([point(3, 0), point(4, 1, 4)]);
    expect(stack.entries("forward")).toEqual([point(3, 0)]);
  });
});

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(f => f()));

function fixture() {
  const doc = Array.from({ length: 80 }, (_, i) => `row${i}`).join("\n");
  const editors = [0, 1].map(() => new EditorView({ state: EditorState.create({ doc }) }));
  const list = new ListView({
    docId: 2, totalLines: () => 1000, indexedLines: () => 1000,
    loadWindow: async (first, count) => ({ first, lines: Array(count).fill("12345"), invalidCount: 0 }),
  });
  Object.defineProperty(list.root, "clientHeight", { value: 200 });
  list.refresh();
  cleanup.push(() => { editors.forEach(e => e.destroy()); list.destroy(); });
  const notify = vi.fn();
  let id = 0;
  const showLine = vi.fn();
  function activate(next: number) {
    if (id !== next) nav.remember(id);
    id = next;
  }
  const bindings = editors.map(editorNavigation);
  const nav = new Navigation({
    active: () => id, activate, enabled: () => true, editor: i => bindings[i], list: i => i === 2 ? list : undefined,
    notify, showLine, label: i => `文件${i}`,
  });
  bindings.forEach((editor, i) => nav.watchEditor(i, editor));
  function jump(line: number, userEvent = "navigate.line") {
    const view = editors[id];
    view.dispatch({ selection: { anchor: view.state.doc.line(line).from }, userEvent });
  }
  const current = () => [id, editors[id]?.state.selection.main.head];
  return { nav, editors, list, jump, activate, current, notify, showLine };
}

describe("restoring an editor session", () => {
  it("keeps a hidden wrapped line virtual and scrolls only once after activation, using the mapped selection", () => {
    const seen: boolean[] = [];
    const view = new EditorView({ doc: "start\n" + "中🚗".repeat(120000),
      extensions: [editorWrap, EditorView.updateListener.of(u => {
        for (const tr of u.transactions) seen.push(tr.scrollIntoView);
      })] });
    cleanup.push(() => view.destroy());
    const nav = editorNavigation(view);
    view.dom.hidden = true;
    nav.restoreCursor(250002);
    expect(view.state.selection.main.head).toBe(250002);
    nav.revealRestoredCursor();
    expect(seen).toEqual([false]);
    expect(view.contentDOM.textContent!.length).toBeLessThan(50000);
    view.dispatch({ changes: { from: 0, insert: "abc" } });
    view.dom.hidden = false;
    nav.revealRestoredCursor();
    nav.revealRestoredCursor();
    expect(view.state.selection.main.head).toBe(250005);
    expect(seen).toEqual([false, false, true]);
  });

  it("reserves the initial height of a wrapped record only while it is large", () => {
    const view = new EditorView({ doc: "first\n" + "x".repeat(100000), extensions: [editorWrap] });
    cleanup.push(() => view.destroy());
    const heights = () => [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")].map(el => el.style.minHeight);
    expect(heights()[0]).toBe("");
    expect(parseFloat(heights()[1])).toBeGreaterThan(10000);
    view.dispatch({ changes: { from: 6, to: view.state.doc.length, insert: "short" } });
    expect(heights()).toEqual(["", ""]);
  });

  it("restores visible tabs immediately and never replays a previous hidden location", () => {
    const view = new EditorView({ doc: "012345" });
    cleanup.push(() => view.destroy());
    const nav = editorNavigation(view);
    const calls = vi.spyOn(view, "dispatch");
    view.dom.hidden = true;
    nav.restoreCursor(1);
    view.dom.hidden = false;
    nav.restoreCursor(3);
    nav.revealRestoredCursor();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(calls).toHaveBeenLastCalledWith({ selection: { anchor: 3 }, scrollIntoView: true });
  });
});

describe("navigation between open documents", () => {
  it("returns across tabs in one step and restores the search selection with its direction", () => {
    const { nav, editors, activate, current, jump } = fixture();
    editors[0].dispatch({ selection: EditorSelection.single(9, 5), userEvent: "select.search" });
    activate(1);
    nav.arrive(0, () => jump(7));
    expect(nav.commands().map(c => c.title)).toEqual(["文件0 · 2:1", "文件0 · 1:1"]);
    nav.go("back");
    expect(current()).toEqual([0, 5]);
    expect(editors[0].state.selection.main.anchor).toBe(9);
    nav.go("forward");
    expect(current()).toEqual([1, 30]);
  });

  it("counts long moves but ignores short cursor moves and restores the latest actual edit", () => {
    const { nav, editors, activate, current, jump } = fixture();
    jump(2, "select");
    jump(3, "select");
    expect(nav.commands()).toEqual([]);
    jump(19, "select");
    expect(nav.commands()[0].title).toBe("文件0 · 3:1");
    editors[0].dispatch({ changes: [{ from: 2, insert: "done" }, { from: 7, insert: "!" }] });
    activate(1);
    nav.lastEdit();
    expect(current()).toEqual([0, 6]);
    nav.go("back");
    expect(current()).toEqual([1, 0]);
    editors[0].dispatch({ changes: { from: 0, to: editors[0].state.doc.length, insert: "loaded" }, userEvent: "load" });
    expect(nav.commands()).toEqual([]);
    nav.lastEdit();
    expect(current()).toEqual([1, 0]);
  });

  it("keeps the original read-only row and match column without storing expected text", () => {
    const { nav, list, activate, current, showLine } = fixture();
    activate(2);
    list.revealLine(600, 2, { column: 2, length: 2, expected: "23" });
    list.selectLine(600);
    activate(1);
    expect(nav.commands()[0].title).toBe("文件2 · 601:2");
    list.setView([{ line: 0, ranges: [] }], true, true);
    showLine.mockImplementation(() => list.setView(null, false, false));
    nav.go("back");
    expect(showLine).toHaveBeenCalledWith(2, 601);
    expect(list.navigationPoint()).toEqual({ line: 601, column: 2, length: 2 });
    nav.go("forward");
    expect(current()).toEqual([1, 0]);
  });

  it("drops closed tabs and rejects their old commands without moving", () => {
    const { nav, activate, current, jump, notify } = fixture();
    jump(3);
    activate(1);
    const old = nav.commands()[0];
    nav.drop(0);
    old.run();
    expect(current()).toEqual([1, 0]);
    expect(notify).toHaveBeenCalledWith("跳转记录已失效");
    expect(nav.commands()).toEqual([]);
  });
});
