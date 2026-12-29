import { StateEffect, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** Keep the history independent of the editing engine on read-only tabs. */
export function editorNavigation(view: EditorView) {
  let pendingScroll = false;
  return {
    view,
    /** A scroll target forces CodeMirror to measure even while hidden.
     * A wrapped line then measures zero pixels and may render millions of
     * characters. Restore the selection now, but wait for a visible tab
     * before scrolling to its (possibly remapped) position. */
    restoreCursor(anchor: number) {
      pendingScroll = view.dom.hidden;
      view.dispatch({ selection: { anchor }, scrollIntoView: !pendingScroll });
    },
    revealRestoredCursor() {
      if (!pendingScroll || view.dom.hidden) return;
      pendingScroll = false;
      view.dispatch({ scrollIntoView: true });
    },
    revealSelection(anchor: number, head: number) {
      view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(head, { y: "center" }) });
      view.focus();
    },
    watchTransactions(record: (transaction: Transaction) => void) {
      view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
        for (const tr of update.transactions) record(tr);
      })) });
    },
  };
}

export type EditorNavigation = ReturnType<typeof editorNavigation>;
