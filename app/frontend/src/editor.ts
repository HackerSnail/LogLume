//! Edit-mode editor (spec §4.3 / §8, ≤200MB path). `openEditable` pulls the
//! whole document through `doc_chunk` and mounts a CodeMirror 6 `EditorView`.
//! Exposes a small handle the tab/status-bar layer drives; no IPC knowledge
//! lives here beyond `loadAllText`. EOL is a save-time concern carried on the
//! handle (the shell owns line-ending write-back), seeded from the core's
//! detected style so a CRLF file is not silently rewritten to LF (spec §4.4).

import {
  EditorState,
  EditorSelection,
  Compartment,
  StateEffect,
  StateField,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  gutter,
  keymap,
  lineNumbers,
  highlightActiveLine,
  drawSelection,
  rectangularSelection,
  crosshairCursor,
  GutterMarker,
  type DecorationSet,
} from "@codemirror/view";
import {
  cursorCharLeft,
  cursorCharRight,
  cursorGroupLeft,
  cursorGroupRight,
  cursorLineDown,
  cursorLineUp,
  defaultKeymap,
  deleteGroupBackward,
  deleteGroupForward,
  history,
  historyKeymap,
  invertedEffects,
  isolateHistory,
  indentWithTab,
  selectCharLeft,
  selectCharRight,
  selectGroupLeft,
  selectGroupRight,
  selectLineDown,
  selectLineUp,
  selectSyntaxLeft,
  selectSyntaxRight,
  cursorSyntaxLeft,
  cursorSyntaxRight,
} from "@codemirror/commands";
import {
  gotoLine,
  selectNextOccurrence,
  selectSelectionMatches,
  highlightSelectionMatches,
} from "@codemirror/search";
import {
  bracketMatching,
  foldGutter,
  indentOnInput,
  syntaxHighlighting,
  defaultHighlightStyle,
  type LanguageSupport,
} from "@codemirror/language";
import { loadAllText, type DocInfo } from "./ipc";
import { editorClipboardRows } from "./clipboard";
import { editorNavigation, type EditorNavigation } from "./editor-navigation";
import { BOOKMARKS_PER_DOC_MAX, cleanBookmarks } from "./bookmarks-store";
import { autoModeId, autoModeIdForPath, resolveLanguage, type ModeId } from "./language";
import {
  bookmarkNext,
  bookmarkPrev,
  bookmarkToggle,
  clampFontSize,
  FONT_BASE,
  type LineOp,
} from "./editorops";
import { inverseRows, lineEdit, mapRowPosition, type RowMove } from "./line-edit";
import {
  classifyMove,
  extractMacroOps,
  lineAtY,
  overviewBuckets,
  MACRO_MAX_OPS,
  MACRO_PLAY_MAX,
  OVERVIEW_MAX_LINES,
  type MacroOp,
  type MoveBy,
  type CursorSpot,
  type RelativeEdit,
} from "./editortools";

// While Find owns the highlights, the ordinary selection plugin would
// otherwise mark substrings excluded by the case, word or range options.
const selectionHighlight = new Compartment();
export function setFindActive(view: EditorView, active: boolean): void {
  if (selectionHighlight.get(view.state) === undefined) return;
  view.dispatch({ effects: selectionHighlight.reconfigure(active ? [] : highlightSelectionMatches()) });
}

/** Editor font-size theme fragment (Plan 27 zoom); rebuilt on every step. */
function fontTheme(px: number) {
  return EditorView.theme({ "&": { fontSize: `${px}px` } });
}

/**
 * Selection ranges as line/column spots (1-based line, 0-based column).
 * Line/column keeps a recorded macro readable and lets it survive edits that
 * shift offsets earlier in the document.
 */
function spotsOf(state: EditorState): CursorSpot[] {
  return state.selection.ranges.map((r) => {
    const from = state.doc.lineAt(r.from);
    const to = state.doc.lineAt(r.to);
    return {
      fromLine: from.number,
      fromCol: r.from - from.from,
      toLine: to.number,
      toCol: r.to - to.from,
    };
  });
}

/** Stable signature of a cursor set — used to skip duplicate recordings. */
function cursorKey(spots: readonly CursorSpot[]): string {
  return spots.map((s) => `${s.fromLine}:${s.fromCol}-${s.toLine}:${s.toCol}`).join("|");
}

/** Spots back to offsets in the current document (clamped to the line ends). */
function spotToRange(state: EditorState, spot: CursorSpot): { from: number; to: number } {
  const fromLine = state.doc.line(Math.min(Math.max(spot.fromLine, 1), state.doc.lines));
  const toLine = state.doc.line(Math.min(Math.max(spot.toLine, 1), state.doc.lines));
  const from = fromLine.from + Math.min(spot.fromCol, fromLine.length);
  const to = toLine.from + Math.min(spot.toCol, toLine.length);
  return { from, to };
}

// ---- bookmarks (Plan 28) ----------------------------------------------------

/** Sorted char-offset anchors; follows edits via change mapping. */
const setBookmarks = StateEffect.define<readonly number[]>();
interface RowHistory {
  moves: readonly RowMove[];
  expected?: readonly number[];
  restore?: readonly number[];
}
const moveBookmarks = StateEffect.define<RowHistory>();

/** A dedupe, join or removal can collapse multiple anchors. Recover their
 * exact offsets on undo, but keep later manual bookmark changes authoritative. */
function movedAnchors(tr: Transaction, prev: readonly number[], effect: RowHistory): readonly number[] {
  const { moves, expected, restore } = effect;
  if (expected && restore && expected.length === prev.length && expected.every((v, i) => prev[i] === v)) {
    return restore;
  }
  const next = new Set<number>();
  for (const pos of prev) {
    const target = mapRowPosition(tr.startState.doc, tr.newDoc, moves, pos);
    if (target != null) next.add(target);
  }
  return [...next].sort((a, b) => a - b);
}

interface BookmarkAnchors {
  anchors: readonly number[];
  starts: ReadonlySet<number>;
}
const bookmarksPos = StateField.define<BookmarkAnchors>({
  create: () => ({ anchors: [], starts: new Set() }),
  update(value, tr) {
    const replacement = tr.effects.find((effect) => effect.is(setBookmarks));
    const move = tr.effects.find((effect) => effect.is(moveBookmarks));
    if (!replacement && !move && (!tr.docChanged || !value.anchors.length)) return value;
    // Keep the original character as the anchor. If a prefix is typed and
    // Enter follows in a separate transaction, the bookmark follows the text.
    // Two anchors on a joined line draw one marker but can split again on undo.
    const anchors = replacement?.value ?? (move ? movedAnchors(tr, value.anchors, move.value)
      : [...new Set(value.anchors.map(p => tr.changes.mapPos(p, 1)))]);
    const starts = new Set<number>();
    for (const p of anchors) starts.add(tr.newDoc.lineAt(p).from);
    return { anchors, starts };
  },
});
const rowHistory = invertedEffects.of(tr => {
  const move = tr.effects.find(e => e.is(moveBookmarks));
  if (!move) return [];
  const restore = tr.startState.field(bookmarksPos).anchors;
  return [moveBookmarks.of({
    moves: inverseRows(move.value.moves), expected: movedAnchors(tr, restore, move.value), restore,
  })];
});
const bookmarkDeco = EditorView.decorations.compute([bookmarksPos], (state) => {
  const bms = [...state.field(bookmarksPos).starts];
  const deco: DecorationSet = Decoration.set(
    bms.map((pos) => Decoration.line({ class: "cm-bookmarked-line" }).range(pos)),
    true,
  );
  return deco;
});
class BookmarkMarker extends GutterMarker {
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-bookmark-marker";
    span.title = "移除行书签";
    return span;
  }
}
const bookmarkMarker = new BookmarkMarker();
function bookmarkGutter(toggle: (line: number) => void) {
  return gutter({
    class: "cm-bookmark-gutter",
    renderEmptyElements: true,
    lineMarker: (view, line) =>
      view.state.field(bookmarksPos).starts.has(line.from) ? bookmarkMarker : null,
    lineMarkerChange: (u) => u.startState.field(bookmarksPos) !== u.state.field(bookmarksPos),
    domEventHandlers: {
      mousedown(view, line, event) {
        if ((event as MouseEvent).button !== 0) return false;
        toggle(view.state.doc.lineAt(line.from).number);
        view.focus();
        return true;
      },
    },
  });
}

function jumpBookmark(view: EditorView, pos: number): boolean {
  view.dispatch({
    selection: { anchor: pos }, userEvent: "navigate.bookmark",
    effects: EditorView.scrollIntoView(pos, { y: "center" }),
  });
  view.focus();
  return true;
}

function nextBookmarkCmd(view: EditorView): boolean {
  const b = bookmarkNext(bookmarkPositions(view), view.state.doc.lineAt(view.state.selection.main.head).from);
  return b === null ? false : jumpBookmark(view, b);
}

function prevBookmarkCmd(view: EditorView): boolean {
  const b = bookmarkPrev(bookmarkPositions(view), view.state.doc.lineAt(view.state.selection.main.head).from);
  return b === null ? false : jumpBookmark(view, b);
}

function clearBookmarksCmd(view: EditorView): boolean {
  view.dispatch({ effects: setBookmarks.of([]) });
  return true;
}

/** Anchor char offsets → sorted 1-based line numbers (Plan 38 persistence). */
function bookmarkAnchorsToLines(state: EditorState, anchors: readonly number[]): number[] {
  const lines = anchors.map((p) => state.doc.lineAt(p).number);
  return [...new Set(lines)].sort((a, b) => a - b);
}

/** Read-only bookmark anchors (sorted char offsets) — test/inspection hook. */
export function bookmarkPositions(view: EditorView): readonly number[] {
  return [...view.state.field(bookmarksPos).starts];
}

/** Large substitutions may be grouped, but never straddle a bookmarked
 * character, selection end or cursor. Undo then maps each one exactly. */
export function editorAnchors(view: EditorView): number[] {
  const { state } = view;
  return [...state.field(bookmarksPos).anchors,
    ...state.selection.ranges.flatMap(r => [r.from, r.to])];
}

/** A batch can remove a line and later restore it. Keep the original offsets
 * (including multiple anchors on a joined line) until the editor changes. */
export function bookmarkBatch(view: EditorView): (lines: number[]) => void {
  const doc = view.state.doc;
  const original = new Map<number, number[]>();
  for (const pos of view.state.field(bookmarksPos).anchors) {
    const line = doc.lineAt(pos).number;
    const group = original.get(line);
    if (group) group.push(pos);
    else original.set(line, [pos]);
  }
  return lines => {
    if (view.state.doc !== doc) return;
    const anchors = cleanBookmarks(lines, doc.lines).flatMap(n => original.get(n) ?? [doc.line(n).from]);
    view.dispatch({ effects: setBookmarks.of(anchors) });
  };
}

/** CodeMirror Text is immutable. Capture it without flattening large buffers. */
export interface EditorSnapshot {
  doc: EditorState["doc"];
  eol: string;
}

export interface EditorHandle extends EditorNavigation {
  readonly docId: number;
  readonly view: EditorView;
  clipboardRows(active: () => boolean, notify: (msg: string) => void): ReturnType<typeof editorClipboardRows>;
  anchors(): number[];
  bookmarkBatch(): (lines: number[]) => void;
  /** Same element as `view.dom` — lets `TabStrip` treat editors/lists uniformly. */
  readonly root: HTMLElement;
  getText(): string;
  isDirty(): boolean;
  snapshot(): EditorSnapshot;
  unchanged(snapshot: EditorSnapshot): boolean;
  /** Mark exactly the version written to disk, preserving edits made during IO. */
  markSaved(snapshot?: EditorSnapshot, appliedEol?: string, diskText?: string): void;
  /** CodeMirror normalized a bare CR into a line break missing from the file index. */
  normalizedLines(): boolean;
  /** Replace the whole buffer (encoding re-decode re-render); marks dirty. */
  replaceText(text: string, bookmarkLines?: number[]): void;
  /** Reconfigure only the language extension — keeps undo history + scroll. */
  setMode(mode: ModeId | null): void;
  setEol(eol: string): void;
  eol(): string;
  focus(): void;
  /** Scroll a 1-based source line into view and place the cursor there (CanPanel §7.4). */
  revealLine(line1: number): void;
  /** Toggle word wrap (Plan 27). */
  setWrap(on: boolean): void;
  /** Current wrap flag (kept in JS; jsdom cannot observe the CSS effect). */
  isWrap(): boolean;
  /** One line operation over the selection's line range (whole doc if empty). */
  lineOp(op: LineOp): void;
  /** Nudge the editor font size (Plan 27 zoom); clamped. */
  zoomFont(delta: number): void;
  /** Back to the base font size. */
  fontReset(): void;
  /** Toggle the cursor line or the specified 1-based line. */
  toggleBookmark(line?: number): void;
  /** Jump to the next/previous bookmark (wraparound); false when none. */
  nextBookmark(): boolean;
  prevBookmark(): boolean;
  clearBookmarks(): void;
  /** Current bookmarks as 1-based line numbers, ascending (Plan 38). */
  bookmarkLines(): number[];
  /** Replace bookmarks with these 1-based lines; out-of-range lines are
   *  dropped (the file may have shrunk between sessions). */
  loadBookmarkLines(lines: number[]): void;
  // ---- Plan 29 editor tools ----
  /** Begin capturing user input transactions; false if already recording. */
  startRecording(): boolean;
  /** Stop and return the captured op count. */
  stopRecording(): number;
  isRecording(): boolean;
  /** Copy of the last finished macro (empty while recording). */
  macroOps(): MacroOp[];
  /**
   * Replay a macro `times` times from the current cursor — the last recorded
   * one, or `ops` (a saved macro) when given (Plan 30).
   */
  playMacro(times?: number, ops?: MacroOp[]): void;
  /**
   * Replay the last recorded macro until neither doc length nor the cursor
   * moves any more; returns the number of plays (Plan 31). Hard-capped.
   */
  playMacroToEnd(): number;
  /** Toggle the overview strip; returns the new state. */
  setMinimap(on: boolean): boolean;
  isMinimap(): boolean;
  /** Actual resolved mode, including the one picked on first open. */
  currentMode(): ModeId | null;
  destroy(): void;
}

export interface OpenEditableOpts {
  parent: HTMLElement;
  info: DocInfo;
  /** File extension (no dot) used to pick the starting syntax mode. */
  ext: string;
  /** Full path, for whole-file modes like Dockerfile / CMakeLists.txt. */
  path?: string;
  /** Generated or recovered text has no saved disk version yet. */
  unsaved?: boolean;
  /** Initial word-wrap state (persisted UI flag; default off = CodeMirror default). */
  wrap?: boolean;
  /** Fires on transitions into and out of the dirty state. */
  onDirty?: () => void;
  /** Fires on EVERY edit (drives the 2s crash-recovery idle timer). */
  onEdit?: () => void;
  /** Decoded U+FFFD replacement count from the full load (spec §5). */
  onInvalid?: (count: number) => void;
  /** A missing optional grammar must not prevent editing the text. */
  onLanguageError?: (error: unknown) => void;
  /** Bookmarks changed (toggle/clear) → current 1-based lines (Plan 38). */
  onBookmarksChanged?: (lines: number[]) => void;
  onBookmarkLimit?: () => void;
  /** Active cursor count changed (1 = single cursor, N = multi-cursor). */
  onCursors?: (count: number) => void;
}

/**
 * Load and mount `info` for editing. Fetches every block (async) before building
 * the view, so the first paint shows the full document. Returns a handle once
 * the editor is live.
 */
export async function openEditable(
  opts: OpenEditableOpts,
  content?: Awaited<ReturnType<typeof loadAllText>>,
): Promise<EditorHandle> {
  const total = opts.info.totalLines ?? opts.info.lineCountEstimate;
  const { text, invalidCount } = content ?? await loadAllText(opts.info.docId, total);
  opts.onInvalid?.(invalidCount);

  let dirty = false;
  let normalized = /\r(?!\n)/.test(text);
  let eol = (opts.info.eol || "lf").toUpperCase();
  let saved: EditorSnapshot;
  // Language lives in a Compartment so a mode switch reconfigures it in place —
  // `setState` would drop undo history, scroll, and wrongly mark the doc dirty.
  const langConf = new Compartment();
  // Wrap + font-size live in Compartments too (Plan 27): both toggle at runtime
  // without rebuilding the view (undo/scroll survive).
  const wrapConf = new Compartment();
  const fontConf = new Compartment();
  let wrapOn = opts.wrap ?? false;
  // Plan 29 editor tools state.
  let macro: MacroOp[] | null = null; // non-null while recording
  let recorded: MacroOp[] = []; // last finished macro
  let minimapOn = true;
  let currentMode = opts.path ? autoModeIdForPath(opts.path) : autoModeId(opts.ext);
  let overviewRedrawQueued = false;
  // Language packages load on demand, so a mode switch resolves asynchronously;
  // the token makes a slow early request lose to a later one instead of
  // overwriting it.
  let modeToken = 0;
  let destroyed = false;

  const snapshot = (): EditorSnapshot => ({ doc: view.state.doc, eol });
  const refreshDirty = (): void => {
    const changed = saved.eol !== eol || !saved.doc.eq(view.state.doc);
    if (changed === dirty) return;
    dirty = changed;
    opts.onDirty?.();
  };
  const onDocChanged = (): void => {
    refreshDirty();
    opts.onEdit?.();
  };

  const languageFor = (mode: ModeId | null, token: number) =>
    resolveLanguage(mode).catch((error: unknown) => {
      if (!destroyed && token === modeToken) opts.onLanguageError?.(error);
      return null;
    });
  const lang = await languageFor(currentMode, modeToken);
  // Single font-size holder shared by the wheel handler and `zoomFont`.
  const zoom = { size: FONT_BASE };
  // True while a keymap-hooked word command is dispatching, so the follow-up
  // transaction is not captured twice (Plan 32).
  let suppressCapture = false;
  // Signature of the cursor set last written into the macro — keeps repeated
  // select transactions from piling up duplicate `cursors` ops.
  let lastCursorKey = "";
  const headClass = (tr: Transaction, h0: number, h1: number): ReturnType<typeof classifyMove> => {
    const bl = tr.startState.doc.lineAt(h0);
    const al = tr.state.doc.lineAt(h1);
    return classifyMove(
      { line: bl.number, col: h0 - bl.from },
      { line: al.number, col: h1 - al.from },
      al.length,
    );
  };
  const recordHooked = (op: MacroOp, cmd: (v: EditorView) => boolean): boolean => {
    if (macro !== null && macro.length < MACRO_MAX_OPS) macro.push(op);
    suppressCapture = true;
    try {
      return cmd(view);
    } finally {
      suppressCapture = false;
    }
  };
  const toggleBookmark = (line?: number): void => {
    const state = view.state;
    const pos = line === undefined ? state.doc.lineAt(state.selection.main.head).from : state.doc.line(line).from;
    const { anchors, starts } = state.field(bookmarksPos);
    if (anchors.length >= BOOKMARKS_PER_DOC_MAX && !starts.has(pos)) {
      opts.onBookmarkLimit?.();
      return;
    }
    const next = starts.has(pos)
      ? anchors.filter(anchor => state.doc.lineAt(anchor).from !== pos)
      : bookmarkToggle(anchors, pos);
    view.dispatch({ effects: setBookmarks.of(next) });
    opts.onBookmarksChanged?.(bookmarkAnchorsToLines(view.state, next));
  };
  const view = new EditorView({
    state: buildState(
      text,
      lang,
      langConf,
      wrapConf,
      fontConf,
      zoom,
      opts.wrap ?? false,
      onDocChanged,
      {
        toggleBookmark,
        capture: (tr) => {
          if (suppressCapture || macro === null || macro.length >= MACRO_MAX_OPS) return;
          // Backspace must replay as a backward delete, not a forward one.
          const dir = tr.isUserEvent("delete.backward") ? "backward" : "forward";
          const multi = tr.startState.selection.ranges.length > 1 || tr.state.selection.ranges.length > 1;
          if (multi) {
            // Multi-cursor edit: fold the per-cursor changes. Identical
            // changes (typing/paste/backspace at several cursors) collapse to
            // the single-cursor op kinds; differing ones need `multi-edit`.
            const edits: RelativeEdit[] = [];
            const pre = tr.startState.selection.ranges;
            tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
              const idx = edits.length;
              const range = pre[idx] ?? pre[pre.length - 1];
              const head = range ? range.head : fromA;
              const lo = range ? Math.min(range.anchor, range.head) : fromA;
              const hi = range ? Math.max(range.anchor, range.head) : toA;
              edits.push({
                from: Math.min(fromA, lo) - head,
                to: Math.max(toA, hi) - head,
                text: tr.state.sliceDoc(fromB, toB),
              });
            });
            if (edits.length === 0) return;
            const same = edits.every(
              (e) => e.from === edits[0].from && e.to === edits[0].to && e.text === edits[0].text,
            );
            if (same) {
              const e = edits[0];
              const removed = e.to - e.from;
              macro!.push(...extractMacroOps([{ removed, inserted: e.text }], dir));
            } else {
              macro!.push({ kind: "multi-edit", edits });
            }
            return;
          }
          tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
            if (macro!.length >= MACRO_MAX_OPS) return;
            macro!.push(
              ...extractMacroOps(
                [{ removed: toA - fromA, inserted: tr.state.sliceDoc(fromB, toB) }],
                dir,
              ),
            );
          });
        },
        captureCursors: (tr) => {
          if (suppressCapture || macro === null || macro.length >= MACRO_MAX_OPS) return;
          const before = tr.startState.selection.ranges.length;
          const after = tr.state.selection.ranges.length;
          // Single-cursor selections are not recorded (a plain click is not a
          // macro step); only multi-cursor sets and the switch back to one
          // cursor matter.
          if (before === 1 && after === 1) return;
          const spots = spotsOf(tr.state);
          const key = cursorKey(spots);
          if (key === lastCursorKey) return;
          lastCursorKey = key;
          macro!.push({ kind: "cursors", spots });
        },
        cursorCount: (n) => opts.onCursors?.(n),
        captureMove: (tr) => {
          if (suppressCapture || macro === null || macro.length >= MACRO_MAX_OPS) return;
          const s0 = tr.startState.selection.main;
          const s1 = tr.state.selection.main;
          if (s0.head === s1.head) return;
          const by = headClass(tr, s0.head, s1.head);
          if (by) macro.push({ kind: "move", by });
        },
        captureSelect: (tr) => {
          if (suppressCapture || macro === null || macro.length >= MACRO_MAX_OPS) return;
          const s0 = tr.startState.selection.main;
          const s1 = tr.state.selection.main;
          // A pure extension keeps the anchor; clicks move it (→ not recorded).
          if (s1.anchor !== s0.anchor || s1.head === s0.head) return;
          const by = headClass(tr, s0.head, s1.head);
          if (by) macro.push({ kind: "move", by, select: true });
        },
        wordMove: (by, cmd) => recordHooked({ kind: "move", by }, cmd),
        wordDelete: (dir, cmd) => recordHooked({ kind: "del-word", dir }, cmd),
        queueOverview: queueOverviewRedraw,
        minimapOn: () => minimapOn,
      },
    ),
    parent: opts.parent,
  });
  saved = snapshot();
  if (opts.unsaved && view.state.doc.length) {
    saved = { doc: EditorState.create().doc, eol };
    dirty = true;
  }

  // ---- overview strip (Plan 29) ----------------------------------------------

  const overview = document.createElement("canvas");
  overview.className = "cm-overview";
  view.dom.appendChild(overview);
  const viewDom = view.dom as HTMLElement & { style: CSSStyleDeclaration };
  viewDom.style.position = "relative";

  function queueOverviewRedraw(): void {
    if (overviewRedrawQueued || destroyed) return;
    overviewRedrawQueued = true;
    requestAnimationFrame(() => {
      overviewRedrawQueued = false;
      drawOverview();
    });
  }

  function drawOverview(): void {
    const px = overview.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    overview.width = Math.max(1, Math.trunc(overview.clientWidth * dpr));
    overview.height = Math.max(1, Math.trunc(px * dpr));
    const ctx = overview.getContext("2d");
    if (!ctx || px <= 0) return;
    const d = view.state.doc;
    const total = d.lines;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, overview.clientWidth, px);
    if (total > OVERVIEW_MAX_LINES) return; // guard: viewport frame only
    const buckets = overviewBuckets(total, px);
    const w = overview.clientWidth;
    for (const [from, to] of buckets) {
      // Non-empty line ratio → intensity; blank runs show as background.
      let nonEmpty = 0;
      for (let n = from; n <= to; n++) if (d.line(n).text.trim() !== "") nonEmpty++;
      const ratio = nonEmpty / Math.max(1, to - from + 1);
      const yTop = ((from - 1) / total) * px;
      const yH = Math.max(1, ((to - from + 1) / total) * px);
      ctx.fillStyle = `rgba(128,140,155,${0.25 + ratio * 0.55})`;
      ctx.fillRect(0, yTop, w, yH);
    }
    // Viewport window.
    const ranges = view.visibleRanges;
    if (ranges.length > 0) {
      const yTop = ((d.lineAt(ranges[0]!.from).number - 1) / total) * px;
      const yBot = (d.lineAt(ranges[ranges.length - 1]!.to).number / total) * px;
      ctx.fillStyle = "rgba(47,111,235,0.22)";
      ctx.fillRect(0, yTop, w, Math.max(2, yBot - yTop));
    }
  }

  function overviewJump(clientY: number, initial = false): void {
    const rect = overview.getBoundingClientRect();
    const line = lineAtY(clientY - rect.top, rect.height, view.state.doc.lines);
    const ln = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
    view.dispatch({
      selection: { anchor: ln.from }, userEvent: initial ? "navigate.overview" : undefined,
      effects: EditorView.scrollIntoView(ln.from, { y: "center" }),
    });
  }
  overview.addEventListener("pointerdown", (e) => {
    overview.setPointerCapture(e.pointerId);
    overviewJump(e.clientY, true);
    const move = (ev: PointerEvent) => overviewJump(ev.clientY);
    const up = () => {
      overview.removeEventListener("pointermove", move);
      overview.removeEventListener("pointerup", up);
    };
    overview.addEventListener("pointermove", move);
    overview.addEventListener("pointerup", up);
  });

  return {
    docId: opts.info.docId,
    ...editorNavigation(view),
    clipboardRows: (active, notify) => editorClipboardRows(view, active, notify),
    anchors: () => editorAnchors(view),
    bookmarkBatch: () => bookmarkBatch(view),
    root: view.dom,
    getText: () => view.state.doc.toString(),
    isDirty: () => dirty,
    snapshot,
    unchanged: (before) => before.doc === view.state.doc && before.eol === eol,
    normalizedLines: () => normalized,
    markSaved: (before = snapshot(), appliedEol = before.eol, diskText = "") => {
      normalized = /\r(?!\n)/.test(diskText);
      saved = { doc: before.doc, eol: appliedEol.toUpperCase() };
      if (eol === before.eol) eol = saved.eol;
      refreshDirty();
    },
    replaceText: (next, lines) => {
      const state = view.state;
      const text = state.toText(next);
      const marks = lines ?? bookmarkAnchorsToLines(state, state.field(bookmarksPos).anchors);
      view.dispatch({
        changes: { from: 0, to: state.doc.length, insert: text }, userEvent: "load",
        effects: setBookmarks.of(cleanBookmarks(marks, text.lines).map((n) => text.line(n).from)),
      });
    },
    setMode: (mode: ModeId | null) => {
      currentMode = mode;
      const token = ++modeToken;
      void languageFor(mode, token).then((next) => {
        if (destroyed || token !== modeToken) return;
        view.dispatch({ effects: langConf.reconfigure(next ?? []) });
      });
    },
    setEol: (next: string) => {
      const value = next.toUpperCase();
      if (value === eol) return;
      eol = value;
      onDocChanged();
    },
    eol: () => eol,
    focus: () => view.focus(),
    revealLine: (line1: number) => {
      // Clamp to a real line, then jump the cursor + center it — the 1-based
      // contract matches FrameJson.lineNumber (CodeMirror lines are 1-based).
      const ln = view.state.doc.line(Math.max(1, Math.min(line1, view.state.doc.lines)));
      view.dispatch({
        selection: { anchor: ln.from }, userEvent: "navigate.source",
        effects: EditorView.scrollIntoView(ln.from, { y: "center" }),
      });
      view.focus();
    },
    setWrap: (on: boolean) => {
      wrapOn = on;
      view.dispatch({ effects: wrapConf.reconfigure(on ? EditorView.lineWrapping : []) });
    },
    isWrap: () => wrapOn,
    lineOp: (op: LineOp) => {
      if (macro !== null && macro.length < MACRO_MAX_OPS) macro.push({ kind: "line", op });
      applyLineOpToView(view, op);
    },
    zoomFont: (delta: number) => {
      zoom.size = clampFontSize(zoom.size + delta);
      view.dispatch({ effects: fontConf.reconfigure(fontTheme(zoom.size)) });
    },
    fontReset: () => {
      zoom.size = FONT_BASE;
      view.dispatch({ effects: fontConf.reconfigure(fontTheme(zoom.size)) });
    },
    toggleBookmark,
    nextBookmark: () => nextBookmarkCmd(view),
    prevBookmark: () => prevBookmarkCmd(view),
    clearBookmarks: () => {
      clearBookmarksCmd(view);
      opts.onBookmarksChanged?.([]);
    },
    bookmarkLines: () =>
      bookmarkAnchorsToLines(view.state, bookmarkPositions(view)),
    loadBookmarkLines: (lines) => {
      const anchors = cleanBookmarks(lines, view.state.doc.lines).map((n) => view.state.doc.line(n).from);
      view.dispatch({ effects: setBookmarks.of(anchors) });
    },
    startRecording: () => {
      if (macro !== null) return false;
      macro = [];
      lastCursorKey = "";
      // Starting with several cursors already active: the replay has to know
      // the cursor set before the first recorded step.
      const spots = spotsOf(view.state);
      if (spots.length > 1) {
        lastCursorKey = cursorKey(spots);
        macro.push({ kind: "cursors", spots });
      }
      return true;
    },
    stopRecording: () => {
      const ops = macro ?? [];
      recorded = ops;
      macro = null;
      return ops.length;
    },
    isRecording: () => macro !== null,
    macroOps: () => recorded.slice(),
    playMacro: (times = 1, ops?: MacroOp[]) => {
      replayOps(view, ops ?? recorded, times);
    },
    setMinimap: (on: boolean) => {
      minimapOn = on;
      overview.style.display = on ? "" : "none";
      if (on) queueOverviewRedraw();
      return minimapOn;
    },
    isMinimap: () => minimapOn,
    playMacroToEnd: () => {
      if (recorded.length === 0) return 0;
      let runs = 0;
      for (; runs < MACRO_PLAY_MAX; runs++) {
        const before = {
          len: view.state.doc.length,
          head: view.state.selection.main.head,
        };
        // reuse the same playback path (ops default to `recorded`)
        replayOps(view, recorded, 1);
        const after = {
          len: view.state.doc.length,
          head: view.state.selection.main.head,
        };
        if (after.len === before.len && after.head === before.head) {
          runs++; // that last play did happen, it just made no progress
          break;
        }
      }
      return runs;
    },
    currentMode: () => currentMode,
    destroy: () => {
      destroyed = true; // a language still in flight must not touch a dead view
      view.destroy();
    },
  };
}

/** Replay a macro op list `times` times from the current cursor (Plan 30–32). */
function replayOps(view: EditorView, ops: readonly MacroOp[], times: number): void {
  if (ops.length === 0) return;
  for (let t = 0; t < times; t++) {
    for (const op of ops) {
      if (op.kind === "insert") {
        applyInsert(view, op.text);
      } else if (op.kind === "delete") {
        applyDelete(view, op.count, op.dir);
      } else if (op.kind === "del-word") {
        (op.dir === "backward" ? deleteGroupBackward : deleteGroupForward)(view);
      } else if (op.kind === "move") {
        applyMove(view, op.by, op.select === true);
      } else if (op.kind === "cursors") {
        applyCursors(view, op.spots);
      } else if (op.kind === "multi-edit") {
        applyMultiEdit(view, op.edits);
      } else {
        applyLineOpToView(view, op.op);
      }
    }
  }
}

/** Insert text at every cursor; each cursor lands after the inserted text. */
function applyInsert(view: EditorView, text: string): void {
  const { state } = view;
  const ranges = state.selection.ranges;
  const changes = ranges.map((r) => ({ from: r.head, to: r.head, insert: text }));
  if (changes.length === 0) return;
  const cs = state.changes(changes);
  view.dispatch({
    changes: cs,
    selection: EditorSelection.create(
      ranges.map((r) => EditorSelection.cursor(cs.mapPos(r.head, 1))),
    ),
  });
}

/**
 * Delete `count` characters at every cursor. A non-empty range is replaced by
 * its own content first — "select a range, then type" records as delete+insert
 * and the replay deletes the live selection (spec §1).
 */
function applyDelete(view: EditorView, count: number, dir: "forward" | "backward"): void {
  const { state } = view;
  const ranges = state.selection.ranges;
  const changes: Array<{ from: number; to: number }> = [];
  for (const r of ranges) {
    if (!r.empty) {
      changes.push({ from: r.from, to: r.to });
      continue;
    }
    const from = dir === "backward" ? Math.max(0, r.head - count) : r.head;
    const to = dir === "backward" ? r.head : Math.min(state.doc.length, r.head + count);
    if (from !== to) changes.push({ from, to });
  }
  if (changes.length === 0) return;
  const cs = state.changes(changes);
  view.dispatch({
    changes: cs,
    selection: EditorSelection.create(
      ranges.map((r) => EditorSelection.cursor(cs.mapPos(r.head, 1))),
    ),
  });
}

/** Set the cursor set (multi-cursor) from recorded line/column spots. */
function applyCursors(view: EditorView, spots: readonly CursorSpot[]): void {
  if (spots.length === 0) return;
  const { state } = view;
  const ranges = spots.map((spot) => {
    const { from, to } = spotToRange(state, spot);
    return EditorSelection.range(from, to);
  });
  view.dispatch({ selection: EditorSelection.create(ranges), scrollIntoView: true });
}

/** Per-cursor edits that differ from each other (multi-cursor recording). */
function applyMultiEdit(view: EditorView, edits: readonly RelativeEdit[]): void {
  const { state } = view;
  const ranges = state.selection.ranges;
  if (ranges.length === 0 || edits.length === 0) return;
  const changes = ranges.map((r, i) => {
    const e = edits[Math.min(i, edits.length - 1)];
    const from = Math.max(0, Math.min(state.doc.length, r.head + e.from));
    const to = Math.max(from, Math.min(state.doc.length, r.head + e.to));
    return { from, to, insert: e.text };
  });
  const cs = state.changes(changes);
  view.dispatch({
    changes: cs,
    selection: EditorSelection.create(
      ranges.map((r) => EditorSelection.cursor(cs.mapPos(r.head, 1))),
    ),
  });
}

/** One named line operation over the selection's line range (Plan 27 semantics). */
function applyLineOpToView(view: EditorView, op: LineOp): void {
  if (view.state.readOnly) return;
  const plan = lineEdit(view.state, op);
  if (!plan) return;
  view.dispatch({
    changes: plan.changes, selection: plan.selection,
    effects: moveBookmarks.of({ moves: plan.moves }),
    userEvent: "input.lines", annotations: isolateHistory.of("full"),
  });
}

/** Replay one recorded cursor move (Plan 30/32); plain steps ride CM commands. */
function applyMove(view: EditorView, by: MoveBy, select: boolean): void {
  if (by === "line-start" || by === "line-end") {
    const { state } = view;
    const ranges = state.selection.ranges.map((r) => {
      const line = state.doc.lineAt(r.head);
      const head = by === "line-start" ? line.from : line.to;
      return select ? EditorSelection.range(r.anchor, head) : EditorSelection.cursor(head);
    });
    view.dispatch({ selection: EditorSelection.create(ranges), scrollIntoView: true });
    return;
  }
  const map: Partial<Record<Exclude<MoveBy, "line-start" | "line-end">, (v: EditorView) => boolean>> =
    select
      ? { left: selectCharLeft, right: selectCharRight, up: selectLineUp, down: selectLineDown }
      : {
          left: cursorCharLeft,
          right: cursorCharRight,
          up: cursorLineUp,
          down: cursorLineDown,
          "word-left": cursorGroupLeft,
          "word-right": cursorGroupRight,
        };
  map[by]?.(view);
}

function buildState(
  text: string,
  lang: LanguageSupport | null,
  langConf: Compartment,
  wrapConf: Compartment,
  fontConf: Compartment,
  zoom: { size: number },
  wrap: boolean,
  onDocChanged: () => void,
  tools: {
    toggleBookmark(line: number): void;
    capture(tr: Transaction): void;
    captureMove(tr: Transaction): void;
    captureSelect(tr: Transaction): void;
    captureCursors(tr: Transaction): void;
    cursorCount(count: number): void;
    wordMove(by: "word-left" | "word-right", cmd: (v: EditorView) => boolean): boolean;
    wordDelete(dir: "forward" | "backward", cmd: (v: EditorView) => boolean): boolean;
    queueOverview(): void;
    minimapOn(): boolean;
  },
): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      lineNumbers(),
      highlightActiveLine(),
      history(),
      rowHistory,
      foldGutter(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      rectangularSelection(),
      // rectangularSelection one range per line is required when producing the block selection,
      // otherwise the multi range selection will be collapsed to main by the state update.
      EditorState.allowMultipleSelections.of(true),
      crosshairCursor(),
      wrapConf.of(wrap ? EditorView.lineWrapping : []),
      selectionHighlight.of(highlightSelectionMatches()),
      bookmarksPos,
      bookmarkDeco,
      bookmarkGutter(tools.toggleBookmark),
      keymap.of([
        // Word moves/deletes ride the same commands as defaultKeymap (spec §2):
        // the hooks only record while a macro recording is active.
        { key: "Mod-ArrowLeft", mac: "Alt-ArrowLeft", run: () => tools.wordMove("word-left", cursorGroupLeft), shift: selectGroupLeft, preventDefault: true },
        { key: "Mod-ArrowRight", mac: "Alt-ArrowRight", run: () => tools.wordMove("word-right", cursorGroupRight), shift: selectGroupRight, preventDefault: true },
        { key: "Alt-ArrowLeft", mac: "Ctrl-ArrowLeft", run: () => tools.wordMove("word-left", cursorSyntaxLeft), shift: selectSyntaxLeft },
        { key: "Alt-ArrowRight", mac: "Ctrl-ArrowRight", run: () => tools.wordMove("word-right", cursorSyntaxRight), shift: selectSyntaxRight },
        { key: "Mod-Backspace", mac: "Alt-Backspace", run: () => tools.wordDelete("backward", deleteGroupBackward), preventDefault: true },
        { key: "Mod-Delete", mac: "Alt-Delete", run: () => tools.wordDelete("forward", deleteGroupForward), preventDefault: true },
        ...defaultKeymap,
        ...historyKeymap,
        // The tab-owned find bar handles Ctrl+F, F3 and Escape
        // in the shell. Retain the independent selection commands.
        { key: "Mod-Shift-l", run: selectSelectionMatches },
        { key: "Mod-Alt-g", run: gotoLine },
        { key: "Mod-d", run: selectNextOccurrence, preventDefault: true },
        indentWithTab,
      ]),
      // Ctrl+wheel font zoom (Plan 27): intercept before the browser page-zoom.
      EditorView.domEventHandlers({
        wheel: (event, view) => {
          if (!event.ctrlKey) return false;
          event.preventDefault();
          zoom.size = clampFontSize(zoom.size + (event.deltaY < 0 ? 1 : -1));
          view.dispatch({
            effects: fontConf.reconfigure(fontTheme(zoom.size)),
          });
          return true;
        },
      }),
      // Language (may be none → PlainText) and the default highlight style coexist:
      // `lang-*` packages only emit tags, they carry no style, so the style must
      // always be present (spec §8).
      langConf.of(lang ?? []),
      fontConf.of(fontTheme(zoom.size)),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      EditorView.updateListener.of((u) => {
        // Macro capture (Plan 29–32): fold user edits, cursor moves and
        // selection extensions into ops. Not gated on u.docChanged — a pure
        // cursor move must be captured too. CM cursor commands emit "select"
        // (NOT "input.move", which only our own synthetic transactions use).
        for (const tr of u.transactions) {
          if (!tr.docChanged) {
            if (tr.isUserEvent("input.move")) {
              tools.captureMove(tr);
            } else if (tr.isUserEvent("select")) {
              tools.captureSelect(tr);
              tools.captureCursors(tr);
            }
            continue;
          }
          if (!u.docChanged) continue;
          if (
            tr.isUserEvent("input.type") ||
            tr.isUserEvent("input.replace") ||
            tr.isUserEvent("delete.backward") ||
            tr.isUserEvent("delete.forward")
          ) {
            tools.capture(tr);
          }
        }
        if (u.docChanged) onDocChanged();
        if (u.selectionSet || u.docChanged) {
          tools.cursorCount(u.state.selection.ranges.length);
        }
        if (u.docChanged || u.viewportChanged || u.geometryChanged) {
          if (tools.minimapOn()) tools.queueOverview();
        }
      }),
    ],
  });
}
