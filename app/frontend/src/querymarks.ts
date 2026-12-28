//! Viewport-only CodeMirror decoration for line queries. Never replace or
//! hide editable text. An edit clears the highlights in its own transaction.
import { StateEffect, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { QueryHits } from "./queryindex";

interface Marks {
  hits: QueryHits;
  highlight: boolean;
  active: number;
}

const updateMarks = StateEffect.define<Marks | null>();
const direct = Decoration.line({ class: "cm-query-match" });
const context = Decoration.line({ class: "cm-query-context" });
const current = Decoration.line({ class: "cm-query-current" });
const hit = Decoration.mark({ class: "line-hl" });

function decorate(view: EditorView, marks: Marks | null): DecorationSet {
  if (!marks) return Decoration.none;
  const { hits, highlight, active } = marks;
  const doc = view.state.doc;
  const spans: Range<Decoration>[] = [];
  let last = 0;
  for (const { from, to } of view.visibleRanges) {
    const first = Math.max(last + 1, doc.lineAt(from).number);
    last = doc.lineAt(to).number;
    for (let n = first; n <= last; n++) {
      if (!hits.rows.has(n - 1)) continue;
      const line = doc.line(n);
      if (n - 1 === active) spans.push(current.range(line.from));
      else if (highlight) spans.push((hits.matches.has(n - 1) ? direct : context).range(line.from));
      if (!highlight) continue;
      for (const range of hits.highlights.get(n - 1) ?? []) {
        const start = line.from + range.cu16Start;
        const end = Math.min(line.to, start + range.cu16Len);
        if (start >= line.from && start < end) spans.push(hit.range(start, end));
      }
    }
  }
  return Decoration.set(spans, true);
}

const queryMarks = ViewPlugin.fromClass(class {
  decorations = Decoration.none;
  marks: Marks | null = null;

  update(update: ViewUpdate): void {
    let changed = update.viewportChanged || update.docChanged;
    if (update.docChanged) this.marks = null;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is(updateMarks)) {
          this.marks = effect.value;
          changed = true;
        }
      }
    }
    if (changed) this.decorations = decorate(update.view, this.marks);
  }
}, { decorations: (plugin) => plugin.decorations });

export function setEditorQuery(view: EditorView, marks: Marks | null, jump = false): void {
  if (!view.plugin(queryMarks)) {
    if (!marks) return;
    view.dispatch({ effects: StateEffect.appendConfig.of(queryMarks) });
  }
  const effect = updateMarks.of(marks);
  if (!jump || !marks || marks.active < 0 || marks.active >= view.state.doc.lines) {
    view.dispatch({ effects: effect });
    return;
  }
  const line = view.state.doc.line(marks.active + 1);
  const anchor = line.from + Math.min(line.length, marks.hits.highlights.get(marks.active)?.[0]?.cu16Start ?? 0);
  view.dispatch({
    selection: { anchor }, userEvent: "navigate.query",
    effects: [effect, EditorView.scrollIntoView(anchor, { y: "center" })],
  });
}
