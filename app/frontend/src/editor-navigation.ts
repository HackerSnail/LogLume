import { StateEffect, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** Keep the history independent of the editing engine on read-only tabs. */
export function editorNavigation(view: EditorView) {
  return {
    view,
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
