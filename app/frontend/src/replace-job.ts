import { EditorSelection, type EditorState, type Text } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import ReplaceWorker from "./replace.worker?worker&inline";
import { runTextJob, type TextInput } from "./text-job";
import type { ReplaceRequest, ReplacePlan, Replacement } from "./replacetools";

export function selectionInputs(state: EditorState): TextInput[] {
  return state.selection.ranges.filter(r => !r.empty).map(({ from, to }) => ({ doc: state.doc, from, to }));
}

export function replaceJob(input: TextInput[], options: ReplaceRequest, signal: AbortSignal,
  progress: (sent: number, total: number) => void): Promise<ReplacePlan> {
  return runTextJob(() => new ReplaceWorker(), input, options, signal, progress);
}

function safeStart(text: string): number {
  return /^[\uDC00-\uDFFF]/.test(text) ? 1 : 0;
}
function safeEnd(text: string): number {
  return text.length - (/[\uD800-\uDBFF]$/.test(text) ? 1 : 0);
}
export function excerpt(text: string, clipped: boolean): string {
  return text.slice(safeStart(text), safeEnd(text)).replaceAll("\n", "↵").replaceAll("\t", "⇥") + (clipped ? "…" : "");
}

/** Read only bounded text around a visible change, even on a very long
 * line. Label positions in the original document, not in the selected slice. */
export function changePreview(doc: Text, change: Replacement, limit = 140, context = 18) {
  const { from, to, insert } = change;
  const start = doc.lineAt(from);
  const end = from === to ? start : doc.lineAt(to);
  const left = doc.sliceString(Math.max(start.from, from - context), from);
  const right = doc.sliceString(to, Math.min(end.to, to + context));
  return {
    line: start.number, column: from - start.from + 1,
    before: left.slice(safeStart(left)),
    after: right.slice(0, safeEnd(right)),
    removed: excerpt(doc.sliceString(from, Math.min(to, from + limit)), to - from > limit),
    added: excerpt(insert.slice(0, limit), insert.length > limit),
  };
}

export function revealChange(view: EditorView, { from, to }: Replacement): void {
  view.dispatch({ selection: EditorSelection.single(from, to), userEvent: "navigate.replacement",
    effects: EditorView.scrollIntoView(from, { y: "center" }) });
  view.focus();
}

/** Build the transaction only once, with no second regex evaluation. Keep
 * all untouched text mapped for history, bookmarks and additional cursors. */
export function applyReviewed(view: EditorView, doc: Text, changes: Replacement[]): void {
  if (view.state.doc !== doc || view.state.readOnly || !view.state.facet(EditorView.editable)) {
    throw new Error("原文已变化或只读，请重新打开替换预览");
  }
  if (!changes.length) throw new Error("请先勾选要替换的内容");
  view.dispatch({ changes, annotations: isolateHistory.of("full"), userEvent: "input.replace.all" });
}
