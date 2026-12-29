// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { language } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo, redo } from "@codemirror/commands";
import type { DocInfo } from "./ipc";
import { planPlaceholders, savedSnapshot } from "./save-loss";

// The mocked document text — most tests use "b\na", the multi-cursor ones
// need a longer buffer.
const mockState = vi.hoisted(() => ({ text: "b\na" }));

vi.mock("./ipc", () => ({
  loadAllText: async () => ({ text: mockState.text, invalidCount: 0 }),
}));

const { openEditable, bookmarkBatch, bookmarkPositions, editorAnchors } = await import("./editor");
const { resolveLanguage } = await import("./language");

beforeAll(() => {
  // jsdom lacks Range.getClientRects; `highlightSelectionMatches` needs it.
  (Range.prototype as unknown as { getClientRects: () => DOMRectList }).getClientRects =
    () => [] as unknown as DOMRectList;
});

function info(): DocInfo {
  return {
    docId: 1,
    revision: 1,
    size: 4,
    mtimeMillis: 0,
    encoding: "UTF-8",
    eol: "lf",
    mode: "edit",
    lineCountEstimate: 2,
    totalLines: 2,
  } as DocInfo;
}

async function mount(ext: string) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const handle = await openEditable({ parent, info: info(), ext });
  return handle;
}

/** Let the pending language `import()` + reconfigure dispatch settle. */
function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

describe("EditorHandle parity commands (Plan 27)", () => {
  it("reserves vertical space only with wrap enabled and releases it on toggle", async () => {
    const h = await openEditable({ parent: document.body, info: info(), ext: "txt", wrap: false },
      { text: "x".repeat(200000), invalidCount: 0 });
    try {
      const height = () => h.view.contentDOM.querySelector<HTMLElement>(".cm-line")!.style.minHeight;
      expect(height()).toBe("");
      h.setWrap(true);
      expect(parseFloat(height())).toBeGreaterThan(20000);
      h.setWrap(false);
      expect(height()).toBe("");
      expect(h.isDirty()).toBe(false);
    } finally { h.destroy(); }
  });

  it("treats imported draft text as unsaved until the first successful save", async () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const h = await openEditable({ parent, info: info(), ext: "txt", unsaved: true });
    expect(h.isDirty()).toBe(true);
    h.replaceText("");
    expect(h.isDirty()).toBe(false);
    h.replaceText("电流 12");
    expect(h.isDirty()).toBe(true);
    h.markSaved();
    expect(h.isDirty()).toBe(false);
    h.destroy();
  });

  it("clears the dirty dot on undo to the saved text and restores it on redo", async () => {
    const handle = await mount("txt");
    handle.view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(handle.isDirty()).toBe(true);
    expect(undo(handle.view)).toBe(true);
    expect(handle.isDirty()).toBe(false);
    expect(redo(handle.view)).toBe(true);
    expect(handle.isDirty()).toBe(true);
    handle.destroy();
  });

  it("marks only the exact text and line ending sent to an asynchronous save", async () => {
    const handle = await mount("txt");
    handle.replaceText("saving");
    const pending = handle.snapshot();
    handle.replaceText("saving and still typing");
    expect(handle.unchanged(pending)).toBe(false);
    handle.markSaved(pending);
    expect(handle.isDirty()).toBe(true);
    handle.replaceText("saving");
    expect(handle.isDirty()).toBe(false);
    const beforeEol = handle.snapshot();
    handle.setEol("crlf");
    handle.markSaved(beforeEol);
    expect(handle.isDirty()).toBe(true);
    expect(handle.eol()).toBe("CRLF");
    handle.setEol("LF");
    expect(handle.isDirty()).toBe(false);
    handle.setEol("mixed");
    handle.markSaved(handle.snapshot(), "crlf");
    expect(handle.eol()).toBe("CRLF");
    expect(handle.isDirty()).toBe(false);
    handle.destroy();
  });

  it("makes a confirmed lossy save reversible with its own save point and stable bookmarks", async () => {
    const h = await mount("txt");
    const text = "台架🚘\n".repeat(5000);
    h.replaceText(text, [5, 130, 4300]);
    const pos = h.view.state.doc.line(2500).from + 2;
    h.view.dispatch({ selection: { anchor: pos } });
    const before = h.snapshot();
    const loss = { count: 5000, characters: "🚘", utf8Confirmation: "v" };
    const changes = planPlaceholders(text, loss, editorAnchors(h.view));
    h.markSaved(savedSnapshot(h, before, changes));
    expect(h.getText()).toBe(text.replaceAll("🚘", "?"));
    expect(h.view.state.selection.main.head).toBe(h.view.state.doc.line(2500).from + 2);
    expect(h.bookmarkLines()).toEqual([5, 130, 4300]);
    expect(h.isDirty()).toBe(false);
    expect(undo(h.view)).toBe(true);
    expect(h.getText()).toBe(text);
    expect(h.bookmarkLines()).toEqual([5, 130, 4300]);
    expect(h.isDirty()).toBe(true);
    expect(redo(h.view)).toBe(true);
    expect(h.isDirty()).toBe(false);
    h.destroy();
  });

  it("retains new edits made during a lossy write against the actual on-disk text", async () => {
    const h = await mount("txt");
    h.replaceText("A🚘");
    const before = h.snapshot();
    const changes = planPlaceholders("A🚘", { count: 1, characters: "🚘", utf8Confirmation: "v" });
    h.replaceText("A🚘B");
    h.markSaved(savedSnapshot(h, before, changes));
    expect(h.getText()).toBe("A🚘B");
    expect(h.isDirty()).toBe(true);
    h.replaceText("A🚘");
    expect(h.isDirty()).toBe(true);
    h.replaceText("A?");
    expect(h.isDirty()).toBe(false);
    h.destroy();
  });

  it("runs large interactive changes on a snapshot while preserving marks and one-step undo", async () => {
    let pending!: import("./line-edit").LineTask;
    const before = "z\na\n".repeat(30_000);
    const h = await openEditable({ parent: document.createElement("div"), info: info(), ext: "txt",
      onLineTask: task => { pending = task; } }, { text: before, invalidCount: 0 });
    h.loadBookmarkLines([1, 3, 6, 60_001]);
    h.lineOp("dedupe");
    expect(h.getText()).toEqual(before);
    expect(pending.rows).toBe(60_000);
    const { transformSlices } = await import("./line-plan");
    const results = transformSlices(pending.inputs.map(({ doc, from, to }) => ({
      from, text: doc.sliceString(from, to),
    })), pending.op);
    expect(pending.apply(results)).toBe(true);
    expect(h.getText()).toEqual("z\na\n");
    expect(h.bookmarkLines()).toEqual([1, 2, 3]);
    expect(pending.apply(results)).toBe(false);
    expect(undo(h.view)).toBe(true);
    expect(h.getText()).toBe(before);
    expect(h.bookmarkLines()).toEqual([1, 3, 6, 60_001]);
    expect(redo(h.view)).toBe(true);
    expect(h.bookmarkLines()).toEqual([1, 2, 3]);
    h.destroy();
  });

  it("rejects a delayed write after the selection, text or view changes", async () => {
    let pending!: import("./line-edit").LineTask;
    const h = await openEditable({ parent: document.createElement("div"), info: info(), ext: "txt",
      onLineTask: task => { pending = task; } }, { text: "b\na\n".repeat(10_000), invalidCount: 0 });
    h.lineOp("sort-asc");
    h.view.dispatch({ selection: { anchor: 1 } });
    expect(pending.current()).toBe(false);
    h.lineOp("sort-asc");
    expect(pending.current()).toBe(true);
    h.view.dispatch({ changes: { from: 10, insert: "ok" } });
    expect(pending.current()).toBe(false);
    h.lineOp("sort-asc");
    h.destroy();
    expect(pending.current()).toBe(false);
    expect(pending.apply([])).toBe(false);
  });

  it("keeps large recorded commands synchronous and replays on the next document in order", async () => {
    const onLineTask = vi.fn();
    const h = await openEditable({ parent: document.createElement("div"), info: info(), ext: "txt", onLineTask },
      { text: "b\na\n".repeat(30_000), invalidCount: 0 });
    h.startRecording();
    h.lineOp("dedupe");
    h.lineOp("reverse");
    expect(h.stopRecording()).toBe(2);
    expect(h.getText()).toBe("a\nb\n");
    h.replaceText("2\n1\n".repeat(30_000));
    h.playMacro();
    expect(h.getText()).toBe("1\n2\n");
    expect(onLineTask).not.toHaveBeenCalled();
    h.destroy();
  });

  it("lineOp sorts the whole document when nothing is selected", async () => {
    const handle = await mount("txt");
    handle.lineOp("sort-asc");
    expect(handle.getText()).toBe("a\nb");
    handle.lineOp("reverse");
    expect(handle.getText()).toBe("b\na");
    handle.lineOp("dedupe");
    expect(handle.getText()).toBe("b\na");
    handle.destroy();
  });

  it("keeps the final separator out of sorting and moves the cursor and marks with their rows", async () => {
    const h = await mount("txt");
    h.replaceText("c\nb\na\nb\n", [1, 4, 5]);
    h.view.dispatch({ selection: { anchor: 1 } });
    h.lineOp("sort-asc");
    expect(h.getText()).toBe("a\nb\nb\nc\n");
    expect(h.bookmarkLines()).toEqual([3, 4, 5]);
    expect(h.view.state.selection.main.head).toBe(7);
    expect(undo(h.view)).toBe(true);
    expect(h.getText()).toBe("c\nb\na\nb\n");
    expect(h.bookmarkLines()).toEqual([1, 4, 5]);
    expect(redo(h.view)).toBe(true);
    expect(h.bookmarkLines()).toEqual([3, 4, 5]);
    h.toggleBookmark(1);
    undo(h.view);
    expect(h.bookmarkLines()).toEqual([1, 3, 4, 5]);
    h.destroy();
  });

  it("excludes a selection ending at the next line start and keeps the selection backwards", async () => {
    const h = await mount("txt");
    h.replaceText("zero\nb\na\n untouched \n");
    h.view.dispatch({ selection: { anchor: 9, head: 5 } });
    h.lineOp("reverse");
    expect(h.getText()).toBe("zero\na\nb\n untouched \n");
    expect(h.view.state.selection.main.anchor).toBe(9);
    expect(h.view.state.selection.main.head).toBe(5);
    const before = h.snapshot();
    h.lineOp("trim");
    expect(h.unchanged(before)).toBe(true);
    h.lineOp("upper");
    expect(h.getText()).toBe("zero\nA\nB\n untouched \n");
    h.destroy();
  });

  it("applies distinct selected blocks in one undo and restores collapsed bookmarks", async () => {
    const h = await mount("txt");
    h.replaceText("a\na\nsep\nb\nb\nc\n", [1, 2, 3, 5, 6]);
    const selection = EditorSelection.create([
      EditorSelection.range(0, 4), EditorSelection.range(12, 8),
    ], 1);
    h.view.dispatch({ selection });
    h.lineOp("dedupe");
    expect(h.getText()).toBe("a\nsep\nb\nc\n");
    expect(h.bookmarkLines()).toEqual([1, 2, 3, 4]);
    expect(h.view.state.selection.mainIndex).toBe(1);
    expect(h.view.state.selection.ranges.map(r => [r.anchor, r.head])).toEqual([[0, 2], [8, 6]]);
    undo(h.view);
    expect(h.getText()).toBe("a\na\nsep\nb\nb\nc\n");
    expect(h.view.state.selection.eq(selection)).toBe(true);
    expect(h.bookmarkLines()).toEqual([1, 2, 3, 5, 6]);
    redo(h.view);
    expect(h.bookmarkLines()).toEqual([1, 2, 3, 4]);
    h.destroy();
  });

  it("deletes a fully empty selected block, including at an unterminated EOF", async () => {
    const h = await mount("txt");
    h.replaceText("keep\n  \nnext\n  ", [1, 2, 3, 4]);
    h.view.dispatch({ selection: EditorSelection.create([EditorSelection.range(5, 8), EditorSelection.range(13, 15)]) });
    h.lineOp("drop-empty");
    expect(h.getText()).toBe("keep\nnext");
    expect(h.bookmarkLines()).toEqual([1, 2]);
    undo(h.view);
    expect(h.getText()).toBe("keep\n  \nnext\n  ");
    expect(h.bookmarkLines()).toEqual([1, 2, 3, 4]);
    h.destroy();
  });

  it("edits only the lines with carets, coalesces same-line carets and skips the EOF position", async () => {
    const h = await mount("txt");
    h.replaceText("aB\nMiXeD\ncd\n", [1, 3]);
    h.view.dispatch({ selection: EditorSelection.create([0, 1, 10, 12].map(p => EditorSelection.cursor(p)), 2) });
    h.lineOp("upper");
    expect(h.getText()).toBe("AB\nMiXeD\nCD\n");
    expect(h.view.state.selection.ranges.map(r => r.head)).toEqual([0, 1, 10, 12]);
    expect(h.view.state.selection.mainIndex).toBe(2);
    expect(h.bookmarkLines()).toEqual([1, 3]);
    h.destroy();
  });

  it("does not add undo entries or reset selection for operations with no change", async () => {
    const h = await mount("txt");
    h.view.dispatch({ selection: { anchor: 1 } });
    h.lineOp("trim");
    h.lineOp("dedupe");
    expect(h.view.state.selection.main.head).toBe(1);
    expect(h.isDirty()).toBe(false);
    expect(undo(h.view)).toBe(false);
    h.destroy();
  });

  it("toggles word wrap", async () => {
    const handle = await mount("txt");
    expect(handle.isWrap()).toBe(false);
    handle.setWrap(true);
    expect(handle.isWrap()).toBe(true);
    handle.setWrap(false);
    expect(handle.isWrap()).toBe(false);
    handle.destroy();
  });

  it("bookmarks the cursor line and walks with wraparound", async () => {
    const handle = await mount("txt"); // doc "b\na"
    handle.toggleBookmark();
    expect(bookmarkPositions(handle.view)).toEqual([0]);

    // only bookmark: next/prev both wrap back onto itself
    expect(handle.nextBookmark()).toBe(true);
    expect(handle.view.state.selection.main.head).toBe(0);

    // cursor to line 2 → bookmark it; prev walks back to line 1
    handle.view.dispatch({ selection: { anchor: 2 } });
    handle.toggleBookmark();
    expect(bookmarkPositions(handle.view)).toEqual([0, 2]);
    expect(handle.prevBookmark()).toBe(true);
    expect(handle.view.state.selection.main.head).toBe(0);

    handle.clearBookmarks();
    expect(bookmarkPositions(handle.view)).toEqual([]);
    expect(handle.nextBookmark()).toBe(false);
    handle.destroy();
  });

  it("restores bookmarks by line and reports changes (Plan 38)", async () => {
    const changes: number[][] = [];
    const handle = await openEditable({
      parent: document.createElement("div"),
      info: info(),
      ext: "txt",
      onBookmarksChanged: (lines) => changes.push(lines),
    });
    document.body.append(handle.root);

    // out-of-range lines are dropped; the rest land on line starts
    handle.loadBookmarkLines([9, 2, 1]);
    expect(bookmarkPositions(handle.view)).toEqual([0, 2]);
    expect(handle.bookmarkLines()).toEqual([1, 2]);

    handle.view.dispatch({ selection: { anchor: 2 } });
    handle.toggleBookmark();
    expect(changes).toEqual([[1]]);
    handle.clearBookmarks();
    expect(changes).toEqual([[1], []]);
    handle.destroy();
  });
});

describe("EditorHandle tools (Plan 29)", () => {
  it("records and replays a macro", async () => {
    const handle = await mount("txt"); // doc "b\na"
    expect(handle.startRecording()).toBe(true);
    expect(handle.startRecording()).toBe(false); // already recording
    // type "X" at the cursor (line 1 start)
    handle.view.dispatch({ changes: { from: 0, insert: "X" }, userEvent: "input.type" });
    expect(handle.isRecording()).toBe(true);
    expect(handle.stopRecording()).toBeGreaterThan(0);
    expect(handle.isRecording()).toBe(false);

    // replay at line 2 start: "X" is inserted there
    handle.view.dispatch({ selection: { anchor: 2 } });
    handle.playMacro(1);
    expect(handle.getText()).toContain("X");

    // a second play with an empty macro is a no-op
    handle.playMacro(1);
    handle.destroy();
  });

  it("records moves, delete direction and line ops (Plan 30)", async () => {
    const handle = await mount("txt"); // doc "b\na"
    handle.view.dispatch({ selection: { anchor: 0 } });
    expect(handle.startRecording()).toBe(true);

    // type "X" at 0 (real typing carries the selection along → head 1)
    handle.view.dispatch({
      changes: { from: 0, insert: "X" },
      selection: { anchor: 1 },
      userEvent: "input.type",
    });
    // ArrowLeft: head 1 → 0 (same line, col -1)
    handle.view.dispatch({ selection: { anchor: 0 }, userEvent: "input.move" });
    // Delete key removes "X" forward
    handle.view.dispatch({ changes: { from: 0, to: 1 }, userEvent: "delete.forward" });
    // palette command rides handle.lineOp → recorded as a named action
    handle.lineOp("reverse"); // doc is "b\na" again after the forward delete
    expect(handle.stopRecording()).toBe(4);
    expect(handle.macroOps()).toHaveLength(4);

    // reset and replay from a clean doc
    handle.replaceText("b\na");
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.playMacro(1, handle.macroOps());
    // X inserted at 0 → left → forward delete of "X" → line reverse of ["b", "a"]
    expect(handle.getText()).toBe("a\nb");

    // backward deletes replay backwards, not forwards
    handle.replaceText("b\na");
    handle.startRecording();
    handle.view.dispatch({ selection: { anchor: 3 } });
    handle.view.dispatch({ changes: { from: 2, to: 3 }, userEvent: "delete.backward" });
    handle.stopRecording();
    handle.replaceText("b\na");
    handle.view.dispatch({ selection: { anchor: 3 } });
    handle.playMacro(1);
    expect(handle.getText()).toBe("b\n");
    handle.destroy();
  });

  it("runs a macro to the end of the file (Plan 31)", async () => {
    const handle = await mount("txt"); // doc "b\na", 2 lines
    // record a single "down" move
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.startRecording();
    handle.view.dispatch({ selection: { anchor: 3 }, userEvent: "input.move" });
    handle.stopRecording();

    handle.view.dispatch({ selection: { anchor: 0 } });
    // play 1: head 0 → 3 (line 2); play 2: no progress → stop
    expect(handle.playMacroToEnd()).toBe(2);
    expect(handle.view.state.selection.main.head).toBe(3);

    // no recorded macro → 0
    const empty = await mount("txt");
    expect(empty.playMacroToEnd()).toBe(0);
    empty.destroy();
    handle.destroy();
  });

  it("records selection extension and word delete via keymap (Plan 32)", async () => {
    const handle = await mount("txt");
    handle.replaceText("hello world");
    handle.view.dispatch({ selection: { anchor: 11 } });
    handle.startRecording();
    // Ctrl+Backspace rides the hooked keymap binding (Mod-Backspace)
    handle.view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", ctrlKey: true, cancelable: true, bubbles: true }),
    );
    expect(handle.stopRecording()).toBe(1);
    expect(handle.macroOps()).toEqual([{ kind: "del-word", dir: "backward" }]);

    // replay on a fresh doc: deletes the word before the cursor
    handle.replaceText("hello world");
    handle.view.dispatch({ selection: { anchor: 11 } });
    handle.playMacro(1);
    expect(handle.getText()).toBe("hello ");
    handle.destroy();
  });

  it("records shift-selection and replays the replace pattern (Plan 32)", async () => {
    const handle = await mount("txt");
    handle.replaceText("hello world");
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.startRecording();
    // real arrow keys emit userEvent "select" (spec §0)
    handle.view.dispatch({ selection: { anchor: 0, head: 1 }, userEvent: "select" });
    handle.view.dispatch({ selection: { anchor: 0, head: 2 }, userEvent: "select" });
    // typing over the selection: one transaction, delete+insert ops
    handle.view.dispatch({
      changes: { from: 0, to: 2, insert: "X" },
      selection: { anchor: 1 },
      userEvent: "input.replace",
    });
    handle.stopRecording();
    expect(handle.macroOps()).toEqual([
      { kind: "move", by: "right", select: true },
      { kind: "move", by: "right", select: true },
      { kind: "delete", count: 2, dir: "forward" },
      { kind: "insert", text: "X" },
    ]);

    handle.replaceText("hello world");
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.playMacro(1);
    expect(handle.getText()).toBe("Xllo world");
    handle.destroy();
  });

  it("uses the detected syntax for symbols on the first open and accepts prefetched text", async () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const onInvalid = vi.fn();
    const text = "class Motor:\n    def stop(self): pass";
    const handle = await openEditable({ parent, info: info(), ext: "py", onInvalid }, { text, invalidCount: 3 });
    expect(onInvalid).toHaveBeenCalledWith(3);
    expect(handle.getText()).toBe(text);
    const { extractSymbols } = await import("./symbols");
    const outline = () => extractSymbols(
      text.split("\n").map((text, i) => ({ n: i + 1, text })), handle.currentMode(),
    );
    const expected = [
      { name: "Motor", line: 1, kind: "class" },
      { name: "stop", line: 2, kind: "function" },
    ];
    expect(outline()).toEqual(expected);
    handle.setMode(null);
    expect(outline()).toEqual([]);
    handle.setMode("python");
    expect(outline()).toEqual(expected);
    handle.destroy();
  });
});

describe("EditorHandle.setMode", () => {
  it("refreshes new, replaced and missing syntax parsers with the edit and undo history intact", async () => {
    const { registerPluginLanguages, refreshSyntax } = await import("./syntax-catalog");
    const handle = await mount("ecu75");
    const { view } = handle;
    const plugin = {
      name: "ECU", id: "car", extensions: ["ecu75"], rules: [], lineComment: null, keywords: ["A"],
    };
    try {
      view.dispatch({ changes: { from: 0, insert: "A " }, selection: { anchor: 2 } });
      const doc = view.state.doc;
      registerPluginLanguages([plugin]);
      expect(refreshSyntax(handle, "a.ecu75")).toBe(true);
      await flush();
      const first = view.state.facet(language);
      expect(first).not.toBeNull();
      registerPluginLanguages([{ ...plugin, keywords: ["B"] }]);
      expect(refreshSyntax(handle, "a.ecu75", "plugin:car")).toBe(true);
      await flush();
      expect(view.state.facet(language)).not.toBe(first);
      registerPluginLanguages([]);
      expect(refreshSyntax(handle, "a.ecu75", "plugin:car")).toBe(true);
      await flush();
      expect(view.state.facet(language)).toBeNull();
      expect(view.state.doc).toBe(doc);
      expect(view.state.selection.main.head).toBe(2);
      expect(handle.isDirty()).toBe(true);
      expect(undo(view)).toBe(true);
      expect(handle.getText()).toBe(mockState.text);
    } finally { handle.destroy(); registerPluginLanguages([]); }
  });

  it("mounts the language for the file extension", async () => {
    const handle = await mount("py");
    expect(handle.view.state.facet(language)?.name).toBe("python");
    handle.destroy();
  });

  it("keeps the file editable on grammar failure and can retry without losing edits", async () => {
    const failure = new Error("grammar unavailable");
    const grammar = vi.fn().mockImplementationOnce(() => { throw failure; });
    vi.doMock("@codemirror/lang-css", async () => {
      const { css } = await vi.importActual<typeof import("@codemirror/lang-css")>("@codemirror/lang-css");
      return { css: grammar.mockImplementation(css) };
    });
    const parent = document.createElement("div");
    document.body.append(parent);
    const onLanguageError = vi.fn();
    try {
      const h = await openEditable({ parent, info: info(), ext: "css", onLanguageError });
      expect(h.view.state.facet(language)).toBeNull();
      expect(onLanguageError).toHaveBeenCalledWith(failure);
      h.replaceText("a { color: red }");
      h.setMode("css");
      await vi.waitFor(() => expect(h.view.state.facet(language)?.name).toBe("css"));
      expect(grammar).toHaveBeenCalledTimes(2);
      expect(h.getText()).toBe("a { color: red }");
      expect(h.isDirty()).toBe(true);
      h.destroy();
    } finally {
      vi.doUnmock("@codemirror/lang-css");
      parent.remove();
    }
  });

  it("keeps the last mode when switches race", async () => {
    await resolveLanguage("python");
    await resolveLanguage("json");
    const handle = await mount("txt");
    expect(handle.view.state.facet(language)).toBeNull();

    handle.setMode("python");
    handle.setMode("json");
    await flush();
    expect(handle.view.state.facet(language)?.name).toBe("json");

    handle.setMode("python");
    await flush();
    expect(handle.view.state.facet(language)?.name).toBe("python");
    handle.destroy();
  });

  it("ignores a language that lands after destroy", async () => {
    await resolveLanguage("rust"); // already cached: the dispatch would land if unguarded
    const handle = await mount("txt");
    handle.setMode("rust");
    handle.destroy();
    await flush();
    expect(handle.view.state.facet(language)).toBeNull();
  });
});

describe("Editor selection modes", () => {
  it("allows multiple selections so Ctrl+click cursors survive", async () => {
    const handle = await mount("txt");
    expect(handle.view.state.facet(EditorState.allowMultipleSelections)).toBe(true);
    handle.destroy();
  });

  it("keeps every range of a multi-cursor selection", async () => {
    const handle = await mount("txt");
    // Ctrl+click adds a range via EditorSelection.addRange; without
    // allowMultipleSelections the state update collapses the selection to its
    // main range, so the extra cursor disappears.
    handle.view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(0),
        EditorSelection.cursor(2),
      ]),
    });
    expect(handle.view.state.selection.ranges.length).toBe(2);
    handle.destroy();
  });

  it("registers the Alt+drag rectangular selection style", async () => {
    const handle = await mount("txt");
    // rectangularSelection() registers a mouse selection style that claims
    // Alt+left-button drags.
    expect(handle.view.state.facet(EditorView.mouseSelectionStyle).length).toBeGreaterThan(0);
    handle.destroy();
  });
});

describe("Macro recording with several cursors", () => {
  const DOC = "aaaa\nbbbb\ncccc";

  beforeEach(() => {
    mockState.text = DOC;
  });

  afterEach(() => {
    mockState.text = "b\na";
  });

  it("records the cursor set and replays the edit at every cursor", async () => {
    const handle = await mount("txt");
    handle.view.dispatch({ selection: { anchor: 0 } });
    expect(handle.startRecording()).toBe(true);

    // Ctrl+click: a selection-only transaction that adds a second cursor.
    handle.view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(6)]),
      userEvent: "select.pointer",
    });
    // Typing with both cursors: one transaction, two changed ranges.
    handle.view.dispatch({
      changes: [
        { from: 1, to: 1, insert: "X" },
        { from: 6, to: 6, insert: "X" },
      ],
      userEvent: "input.type",
    });
    expect(handle.stopRecording()).toBe(2);
    const ops = handle.macroOps();
    expect(ops[0].kind).toBe("cursors");
    expect(ops[1]).toEqual({ kind: "insert", text: "X" });

    handle.replaceText(DOC);
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.playMacro(1, ops);
    expect(handle.getText()).toBe("aXaaa\nbXbbb\ncccc");
    handle.destroy();
  });

  it("replays a multi-cursor backspace at every cursor", async () => {
    const handle = await mount("txt");
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.startRecording();
    handle.view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.cursor(7)]),
      userEvent: "select.pointer",
    });
    handle.view.dispatch({
      changes: [
        { from: 1, to: 2 },
        { from: 6, to: 7 },
      ],
      userEvent: "delete.backward",
    });
    handle.stopRecording();
    const ops = handle.macroOps();
    expect(ops[1]).toEqual({ kind: "delete", count: 1, dir: "backward" });

    handle.replaceText(DOC);
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.playMacro(1, ops);
    expect(handle.getText()).toBe("aaa\nbbb\ncccc");
    handle.destroy();
  });

  it("keeps per-cursor edits that differ from each other", async () => {
    const handle = await mount("txt");
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.startRecording();
    // One cursor holds a selection, the other is empty → the two edits differ.
    handle.view.dispatch({
      selection: EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.cursor(6)]),
      userEvent: "select.pointer",
    });
    handle.view.dispatch({
      changes: [
        { from: 0, to: 2, insert: "X" },
        { from: 6, to: 6, insert: "X" },
      ],
      userEvent: "input.type",
    });
    handle.stopRecording();
    const ops = handle.macroOps();
    expect(ops[1].kind).toBe("multi-edit");

    handle.replaceText(DOC);
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.playMacro(1, ops);
    expect(handle.getText()).toBe("Xaa\nbXbbb\ncccc");
    handle.destroy();
  });

  it("records the switch back to a single cursor", async () => {
    const handle = await mount("txt");
    handle.view.dispatch({ selection: { anchor: 0 } });
    handle.startRecording();
    handle.view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(6)]),
      userEvent: "select.pointer",
    });
    // A plain click collapses the cursor set again.
    handle.view.dispatch({ selection: { anchor: 2 }, userEvent: "select.pointer" });
    handle.stopRecording();
    const ops = handle.macroOps();
    expect(ops).toHaveLength(2);
    expect(ops[1]).toMatchObject({ kind: "cursors" });
    expect((ops[1] as { spots: unknown[] }).spots).toHaveLength(1);
    handle.destroy();
  });
});

describe("line query editor integration", () => {
  it("refers to editor rows for bare CR files until their normalized text is saved", async () => {
    const prev = mockState.text;
    mockState.text = "old\rnew\r\nlast";
    const h = await mount("txt");
    mockState.text = prev;
    try {
      expect(h.normalizedLines()).toBe(true);
      expect(h.getText()).toBe("old\nnew\nlast");
      h.markSaved();
      expect(h.normalizedLines()).toBe(false);
      h.markSaved(h.snapshot(), "LF", "a\rb");
      expect(h.normalizedLines()).toBe(true);
    } finally { h.destroy(); }
  });

  it("marks matches and context without changing the text and clears on the next edit", async () => {
    const { QueryHits } = await import("./queryindex");
    const { setEditorQuery } = await import("./querymarks");
    const h = await mount("txt");
    try {
      h.replaceText("before\n🚗故障\nskip\nerror");
      h.markSaved();
      const hits = new QueryHits(true);
      hits.add({
        rows: [[0, 1], [3, 3]], matches: [[1, 1], [3, 3]], sequence: 0,
        highlights: [{ line: 1, ranges: [{ cu16Start: 2, cu16Len: 2 }] }],
      });
      setEditorQuery(h.view, { hits, highlight: true, active: 1 }, true);
      expect(h.view.state.selection.main.head).toBe(h.view.state.doc.line(2).from + 2);
      expect(h.root.querySelector(".cm-query-context")?.textContent).toBe("before");
      expect(h.root.querySelector(".cm-query-current .line-hl")?.textContent).toBe("故障");
      expect(h.root.querySelector(".cm-query-match")?.textContent).toBe("error");
      expect(h.isDirty()).toBe(false);
      setEditorQuery(h.view, { hits, highlight: false, active: 3 }, true);
      expect(h.root.querySelector(".line-hl")).toBeNull();
      expect(h.root.querySelector(".cm-query-current")?.textContent).toBe("error");
      h.view.dispatch({ changes: { from: 0, insert: "new\n" } });
      expect(h.root.querySelector(".cm-query-current")).toBeNull();
    } finally { h.destroy(); }
  });
});

describe("bookmark remapping", () => {
  it("retains joined anchors through batch remove and restore, rejecting a stale batch", async () => {
    const handle = await mount("txt");
    try {
      handle.loadBookmarkLines([1, 2]);
      handle.view.dispatch({ changes: { from: 1, to: 2, insert: "" } });
      const apply = bookmarkBatch(handle.view);
      apply([]);
      expect(handle.bookmarkLines()).toEqual([]);
      apply([1]);
      expect(handle.bookmarkLines()).toEqual([1]);
      handle.view.dispatch({ changes: { from: 1, insert: "\n" } });
      apply([]);
      expect(handle.bookmarkLines()).toEqual([1, 2]);
    } finally { handle.destroy(); }
  });

  it("stays at the start of the original text after an insert and merges duplicate anchors on join", async () => {
    mockState.text = "abc\ndef\nghi";
    const handle = await mount("txt");
    try {
      handle.loadBookmarkLines([2, 3]);
      handle.view.dispatch({ changes: { from: 4, insert: "new\nprefix " } });
      expect(handle.bookmarkLines()).toEqual([3, 4]);
      expect(bookmarkPositions(handle.view)).toEqual([8, 19]);
      handle.view.dispatch({ changes: { from: 18, to: 19, insert: "" } });
      expect(bookmarkPositions(handle.view)).toEqual([8]);
      handle.toggleBookmark(3);
      expect(handle.bookmarkLines()).toEqual([]);
    } finally {
      handle.destroy();
      mockState.text = "b\na";
    }
  });

  it("follows the original text across separate prefix and newline transactions and undo", async () => {
    const handle = await mount("txt");
    handle.loadBookmarkLines([2]);
    handle.view.dispatch({ changes: { from: 2, insert: "prefix" } });
    expect(bookmarkPositions(handle.view)).toEqual([2]);
    handle.view.dispatch({ changes: { from: 8, insert: "\n" } });
    expect(handle.bookmarkLines()).toEqual([3]);
    expect(bookmarkPositions(handle.view)).toEqual([9]);
    undo(handle.view);
    expect(handle.bookmarkLines()).toEqual([2]);
    redo(handle.view);
    expect(handle.bookmarkLines()).toEqual([3]);
    handle.destroy();
  });

  it("restores by line when reloading or decoding again and skips the current line on Shift+F2", async () => {
    const handle = await mount("txt");
    handle.loadBookmarkLines([1, 2]);
    handle.replaceText("longer first\nlonger second");
    expect(bookmarkPositions(handle.view)).toEqual([0, 13]);
    handle.view.dispatch({ selection: { anchor: 17 } });
    handle.prevBookmark();
    expect(handle.view.state.selection.main.head).toBe(0);
    handle.replaceText("only", [2]);
    expect(handle.bookmarkLines()).toEqual([]);
    handle.destroy();
  });
});
