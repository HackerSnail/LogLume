import { StateEffect, type ChangeDesc, type EditorState, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Command } from "./palette";
import type { ListView } from "./listview";

interface EditorPlace { id: number; kind: "editor"; anchor: number; head: number }
interface LogPlace { id: number; kind: "log"; line: number; column: number; length: number }
export type Place = EditorPlace | LogPlace;
type Direction = "back" | "forward";

export function editorPlace(id: number, state: EditorState): EditorPlace {
  const { anchor, head } = state.selection.main;
  return { id, kind: "editor", anchor, head };
}

function same(a: Place | undefined, b: Place): boolean {
  if (a?.id !== b.id) return false;
  return a.kind === "editor"
    ? b.kind === "editor" && a.anchor === b.anchor && a.head === b.head
    : b.kind === "log" && a.line === b.line && a.column === b.column && a.length === b.length;
}

/** No paths, source text, scroll DOM or editor states are retained. The
 * current position is read live when travelling, including manual moves. */
export class JumpHistory {
  private back: Place[] = [];
  private forward: Place[] = [];
  lastEdit?: EditorPlace;

  constructor(private limit = 100) {}

  private push(stack: Place[], place: Place): void {
    if (same(stack[stack.length - 1], place)) return;
    stack.push(place);
    if (stack.length > this.limit) stack.shift();
  }

  remember(previous: Place, next?: Place): void {
    if (next && same(previous, next)) return;
    this.push(this.back, previous);
    this.forward.length = 0;
  }

  entries(direction: Direction, current?: Place): Place[] {
    const entries = this[direction].slice().reverse();
    while (current && same(entries[0], current)) entries.shift();
    return entries;
  }

  /** Picking a row several steps away keeps every intermediate stop in
   * the opposite stack. A stale picker entry cannot pop another item. */
  move(here: Place, direction: Direction, target = this.entries(direction, here)[0]): Place | undefined {
    const src = this[direction], dest = direction === "back" ? this.forward : this.back;
    if (!target || !src.includes(target)) return;
    let place = here;
    while (src.length) {
      const next = src.pop()!;
      if (!same(place, next)) this.push(dest, place);
      place = next;
      if (place === target) return place;
    }
  }

  anchors(id: number): number[] {
    const points: number[] = [];
    for (const p of [...this.back, ...this.forward, this.lastEdit]) {
      if (p?.id === id && p.kind === "editor") points.push(p.anchor, p.head);
    }
    return points;
  }

  /** Rebase saved offsets instead of retaining the previous document.
   * Insertions before a selection move it. Edits at its end stay outside. */
  map(id: number, change: ChangeDesc): void {
    const rebase = (p: Place) => {
      if (p.id !== id || p.kind !== "editor") return;
      const { anchor, head } = p;
      const from = change.mapPos(Math.min(anchor, head), 1);
      const to = anchor === head ? from : Math.max(from, change.mapPos(Math.max(anchor, head), -1));
      p.anchor = anchor > head ? to : from;
      p.head = anchor > head ? from : to;
    };
    this.back.forEach(rebase);
    this.forward.forEach(rebase);
    if (this.lastEdit) rebase(this.lastEdit);
  }

  drop(id?: number): void {
    const keep = (p: Place) => id !== undefined && p.id !== id;
    this.back = this.back.filter(keep);
    this.forward = this.forward.filter(keep);
    if (this.lastEdit && !keep(this.lastEdit)) this.lastEdit = undefined;
  }
}

interface Host {
  active(): number | undefined;
  editor(id: number): EditorView | undefined;
  list(id: number): ListView | undefined;
  label(id: number): string;
  enabled(): boolean;
  activate(id: number): void;
  showLine(id: number, line: number): void;
  notify(text: string): void;
}

function isJump(tr: Transaction): boolean {
  if (!tr.selection || tr.docChanged) return false;
  if (tr.isUserEvent("navigate") || tr.isUserEvent("select.search")) return true;
  if (!tr.isUserEvent("select") || !tr.selection.main.empty) return false;
  const doc = tr.startState.doc;
  return Math.abs(doc.lineAt(tr.selection.main.head).number - doc.lineAt(tr.startState.selection.main.head).number) >= 10;
}

export class Navigation {
  private history = new JumpHistory();
  private muted = false;

  constructor(private host: Host) {}

  private current(): Place | undefined {
    const id = this.host.active();
    if (id === undefined) return;
    const view = this.host.editor(id);
    if (view) return editorPlace(id, view.state);
    const list = this.host.list(id);
    if (list) return { id, kind: "log", ...list.navigationPoint() };
  }

  /** Before hiding a tab or moving a list, while the viewport is measurable. */
  remember(id: number): void {
    if (this.muted || !this.host.enabled() || id !== this.host.active()) return;
    const here = this.current();
    if (here) this.history.remember(here);
  }

  watchEditor(id: number, view: EditorView): void {
    view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of(update => {
      for (const tr of update.transactions) this.transaction(id, tr);
    })) });
  }

  transaction(id: number, tr: Transaction): void {
    if (tr.isUserEvent("load")) { this.drop(id); return; }
    if (tr.docChanged) {
      this.history.map(id, tr.changes);
      // Batch replacements may leave the caret far away from the edits.
      let pos = -1;
      const head = tr.state.selection.main.head;
      tr.changes.iterChangedRanges((_a, _b, start, end) => {
        if (pos < 0) pos = end;
        if (head >= start && head <= end) pos = head;
      });
      if (pos >= 0) this.history.lastEdit = { id, kind: "editor", anchor: pos, head: pos };
    } else if (!this.muted && this.host.enabled() && id === this.host.active() && isJump(tr)) {
      this.history.remember(editorPlace(id, tr.startState), editorPlace(id, tr.state));
    }
  }

  drop(id?: number): void { this.history.drop(id); }

  anchors(id: number): number[] { return this.history.anchors(id); }

  /** A tab change followed by a source reveal is a single jump. */
  arrive(previous: number | undefined, run: () => void): void {
    if (previous === this.host.active()) run();
    else this.withoutRecording(run);
  }

  get recording(): boolean { return !this.muted; }

  withoutRecording<T>(run: () => T): T {
    const previous = this.muted;
    this.muted = true;
    try { return run(); } finally { this.muted = previous; }
  }

  private visit(place: Place): void {
    this.withoutRecording(() => {
      this.host.activate(place.id);
      if (this.host.active() !== place.id) return;
      if (place.kind === "editor") {
        const view = this.host.editor(place.id);
        if (!view) return;
        const { anchor, head } = place;
        view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(head, { y: "center" }) });
        view.focus();
      } else {
        const list = this.host.list(place.id);
        if (!list) return;
        const line = list.clampLine(place.line);
        this.host.showLine(place.id, line);
        list.revealLine(line - 1, 2, place.column > 1 || place.length ? {
          column: place.column, length: place.length,
        } : undefined);
        list.selectLine(line - 1);
        list.root.focus({ preventScroll: true });
      }
    });
  }

  go(direction: Direction, target?: Place): void {
    const here = this.current();
    const place = here && this.history.move(here, direction, target);
    if (place) this.visit(place);
    else this.host.notify(target ? "跳转记录已失效" : direction === "back" ? "没有更早的位置" : "没有更新的位置");
  }

  lastEdit(): void {
    const here = this.current();
    const target = this.history.lastEdit;
    if (!target || !here) { this.host.notify("当前没有可返回的编辑位置"); return; }
    this.history.remember(here, target);
    this.visit(target);
  }

  commands(): Command[] {
    const here = this.current();
    const commands: Command[] = [];
    for (const direction of ["back", "forward"] as const) {
      for (const p of this.history.entries(direction, here)) {
        const label = this.host.label(p.id);
        let line: number, column: number;
        if (p.kind === "editor") {
          const doc = this.host.editor(p.id)?.state.doc;
          if (!doc) continue;
          const row = doc.lineAt(p.head);
          line = row.number;
          column = p.head - row.from + 1;
        } else ({ line, column } = p);
        commands.push({
          id: `visit-${commands.length}`, title: `${label} · ${line}:${column}`,
          hint: direction === "back" ? "后退" : "前进", run: () => this.go(direction, p),
        });
      }
    }
    return commands;
  }
}
