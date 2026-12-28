import { EditorSelection, type EditorState } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { CtxRow } from "./contextmenu";
import { clipboardRows, type Notify } from "./field-clipboard";
export { fieldClipboardRows } from "./field-clipboard";

/** Copy each nonempty range. With cursors only, use each source line once. */
function editorCopy(state: EditorState, linewise: boolean): string {
  const { selection, doc } = state;
  if (!linewise) {
    return selection.ranges.filter(r => !r.empty)
      .map(r => state.sliceDoc(r.from, r.to)).join(state.lineBreak);
  }
  const lines = new Map<number, string>();
  for (const { head } of selection.ranges) {
    const line = doc.lineAt(head);
    lines.set(line.number, line.text);
  }
  return [...lines.values()].join(state.lineBreak) + state.lineBreak;
}

function cutLines(state: EditorState) {
  const { doc } = state;
  const blocks: { from: number; to: number }[] = [];
  for (const { head } of state.selection.ranges) {
    const line = doc.lineAt(head);
    const last = blocks[blocks.length - 1];
    if (last && line.from <= last.to + 1) last.to = line.to;
    else blocks.push({ from: line.from, to: line.to });
  }
  // If a selected block includes the unterminated last line, take the
  // preceding break. Adjacent selected lines have already been coalesced.
  for (const block of blocks) {
    if (block.to < doc.length) block.to++;
    else if (block.from) block.from--;
  }
  return { changes: blocks };
}

function editorPaste(state: EditorState, input: string) {
  const text = state.toText(input);
  // Use CodeMirror positions, where CRLF occupies one document offset.
  if (state.selection.ranges.length === 1 || text.lines !== state.selection.ranges.length) {
    return state.replaceSelection(text);
  }
  let n = 0;
  return state.changeByRange(({ from, to }) => {
    const insert = text.line(++n).text;
    return { changes: { from, to, insert }, range: EditorSelection.cursor(from + insert.length, -1) };
  });
}

export function editorClipboardRows(view: EditorView, active: () => boolean, notify: Notify): CtxRow[] {
  const { doc, selection } = view.state;
  const linewise = selection.ranges.every(r => r.empty);
  return clipboardRows({
    node: view.contentDOM, linewise, canCopy: !linewise || !!doc.length,
    current: () => active() && !view.composing && view.state.doc === doc && view.state.selection.eq(selection),
    writable: () => !view.state.readOnly && view.state.facet(EditorView.editable),
    read: () => editorCopy(view.state, linewise),
    replace: (text, cut) => {
      const state = view.state;
      const change = cut ? (linewise ? cutLines(state) : state.replaceSelection("")) : editorPaste(state, text);
      view.dispatch(change, { scrollIntoView: true, userEvent: cut ? "delete.cut" : "input.paste",
        annotations: isolateHistory.of("full") });
    },
    selectAll: () => view.dispatch({ selection: { anchor: 0, head: doc.length } }),
  }, notify);
}
