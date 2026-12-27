import { EditorSelection, type EditorState } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { CtxRow } from "./contextmenu";

type Action = "cut" | "copy" | "paste";
type Notify = (message: string) => void;
type Box = HTMLInputElement | HTMLTextAreaElement;

interface Target {
  node: HTMLElement;
  linewise?: boolean;
  canCopy: boolean;
  writable(): boolean;
  current(): boolean;
  read(): string;
  replace(text: string, cut: boolean): void;
  selectAll(): void;
}

// A slow permission prompt may resolve after a new operation on the same
// field. Only the most recent request may edit the captured selection.
const requests = new WeakMap<HTMLElement, object>();

function clipboardRows(target: Target, notify: Notify): CtxRow[] {
  const { node } = target;
  const valid = () => node.isConnected && target.current();
  const run = async (action: Action) => {
    const cut = action === "cut";
    const paste = action === "paste";
    const label = cut ? "剪切" : paste ? "粘贴" : "复制";
    const writable = () => action === "copy" || target.writable();
    if (!valid() || !writable() || (!paste && !target.canCopy)) return notify("内容或选区已变化，请重新操作");
    node.focus({ preventScroll: true });
    const focused = () => node.ownerDocument.activeElement === node;
    if (!valid() || !writable() || !focused()) return notify("目标已变化，请重新操作");
    const ticket = {};
    requests.set(node, ticket);
    let text = "";
    try {
      if (paste) text = await navigator.clipboard.readText();
      else await navigator.clipboard.writeText(target.read());
    } catch {
      notify(`${label}失败，剪贴板不可用`);
      return;
    }
    if (action === "copy") return notify("已复制");
    if (requests.get(node) !== ticket || !valid() || !focused() || !writable()) {
      notify(cut ? "已复制，原文或选区已变化，未删除内容" : "原文或选区已变化，已取消粘贴");
      return;
    }
    if (paste && !text) return notify("剪贴板中没有可粘贴的文本");
    try { target.replace(text, cut); }
    catch (error) { notify(error instanceof Error ? error.message : `${label}失败`); }
  };
  const suffix = target.linewise ? "整行" : "";
  return [
    { label: "剪切" + suffix, hint: "Ctrl+X", icon: "i-cut", disabled: !target.canCopy || !target.writable(),
      run: () => void run("cut") },
    { label: "复制" + suffix, hint: "Ctrl+C", icon: "i-copy", disabled: !target.canCopy,
      run: () => void run("copy") },
    { label: "粘贴", hint: "Ctrl+V", icon: "i-paste", disabled: !target.writable(), run: () => void run("paste") },
    { label: "全选", hint: "Ctrl+A", icon: "i-select-all", run: () => {
      if (!valid()) return;
      requests.delete(node);
      node.focus({ preventScroll: true });
      target.selectAll();
    } },
  ];
}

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

/** Leave controls without a text selection API (numbers, dates, checkboxes)
 * to the webview. Search inputs inside a CodeMirror panel are fields too. */
export function fieldClipboardRows(box: Box, notify: Notify): CtxRow[] | null {
  const { type, value, selectionStart: from, selectionEnd: to } = box;
  if (from === null || to === null || box.disabled) return null;
  const writable = () => !box.disabled && !box.readOnly && !box.matches(":disabled");
  const current = () => !box.disabled && box.type === type && box.value === value &&
    box.selectionStart === from && box.selectionEnd === to;
  const rows = clipboardRows({
    node: box, canCopy: from !== to && type !== "password", current, writable,
    read: () => value.slice(from, to),
    replace(text, cut) {
      const input = text.replace(/\r\n?|\n/g, box instanceof HTMLTextAreaElement ? "\n" : "");
      if (!cut && !input) throw new Error("单行输入框无法粘贴空行");
      if (!cut && box.maxLength >= 0 && value.length - (to - from) + input.length > box.maxLength) {
        throw new Error(`粘贴后将超过 ${box.maxLength} 字符上限，请缩短文本`);
      }
      // Native insertion keeps form-field undo history on supported webviews.
      if (document.execCommand?.(cut ? "delete" : "insertText", false, input)) return;
      if (!current() || !writable() || document.activeElement !== box) return;
      box.setRangeText(input, from, to, "end");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    },
    selectAll: () => box.select(),
  }, notify);
  rows.unshift({ label: "撤销", hint: "Ctrl+Z", icon: "i-undo", disabled: !writable(),
    run: () => {
      if (!box.isConnected || !current() || !writable()) return;
      requests.delete(box);
      box.focus({ preventScroll: true });
      if (document.activeElement === box) document.execCommand?.("undo");
    } });
  return rows;
}
