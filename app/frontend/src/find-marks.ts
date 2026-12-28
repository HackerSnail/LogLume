import { StateEffect, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { MatchIndex } from "./find-index";

const set = StateEffect.define<MatchIndex | null>();
const match = Decoration.mark({ class: "cm-find-hit" });
const current = Decoration.mark({ class: "cm-find-current" });
const listeners = new WeakMap<EditorView, (update: ViewUpdate) => void>();

/** A wrapped or very long line can have disjoint visible fragments. Never
 * draw a multi-line mark twice or traverse the off-screen gaps. */
function visible(view: EditorView, hits: MatchIndex | null): DecorationSet {
  if (!hits?.count) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  const sel = view.state.selection.main;
  let prior = -1;
  for (const { from, to } of view.visibleRanges) {
    let i = Math.max(prior + 1, hits.lowerBound(from, true));
    while (i < hits.count && ranges.length < 8192) {
      const span = hits.at(i);
      if (span.from >= to) break;
      const selected = span.from === sel.from && span.to === sel.to;
      ranges.push((selected ? current : match).range(span.from, span.to));
      prior = i++;
    }
  }
  return Decoration.set(ranges);
}

const marks = ViewPlugin.fromClass(class {
  decorations = Decoration.none;
  hits: MatchIndex | null = null;
  update(u: ViewUpdate): void {
    let draw = u.viewportChanged || u.docChanged || u.selectionSet;
    if (u.docChanged) this.hits = null;
    for (const tr of u.transactions) for (const effect of tr.effects) {
      if (effect.is(set)) { this.hits = effect.value; draw = true; }
    }
    if (draw) this.decorations = visible(u.view, this.hits);
    if (u.docChanged || u.selectionSet) listeners.get(u.view)?.(u);
  }
}, { decorations: plugin => plugin.decorations });

export function watchFind(view: EditorView, changed: (u: ViewUpdate) => void): () => void {
  listeners.set(view, changed);
  if (!view.plugin(marks)) view.dispatch({ effects: StateEffect.appendConfig.of(marks) });
  return () => listeners.delete(view);
}

export function paintFind(view: EditorView, hits: MatchIndex | null): void {
  if (view.plugin(marks)?.hits !== hits) view.dispatch({ effects: set.of(hits) });
}
