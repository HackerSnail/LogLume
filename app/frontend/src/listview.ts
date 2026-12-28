//! Read-only virtual list for large files (spec §4.3, >200 MB path). Renders a
//! fixed-row-height window (visible ± `OVERSCAN` lines) with bounded prefetch.
//! A scaled scrollbar allows exact jumps past the browser's layout limit.
//!
//! Two view modes (M3 spec §4.2):
//!   * **contiguous** (default) — row slot k === original line k; text fetched
//!     by a windowed `loadWindow`; optionally overlays `filter_run` highlight
//!     ranges on matched lines (`highlight` on, `hideNon` off).
//!   * **subset** (filtered) — the list shows only the query's kept lines; slot
//!     k maps to `hits.rows.at(k)` (original number preserved in the gutter); text
//!     fetched per visible window via `loadLines` (never the whole match set).
//!
//! This is a *view*, not an editor: `isDirty()` is always false and there is no
//! caret. Selection and navigation use original 0-based indices, even
//! when the list shows a subset of the file.

import type { TabView } from "./tabs";
import { columnOffset } from "./jump";
import { isIMEEvent } from "./shell";
import { bookmarkNext, bookmarkPrev, bookmarkToggle } from "./editorops";
import { BOOKMARKS_PER_DOC_MAX, BOOKMARK_LIMIT_MESSAGE, cleanBookmarks } from "./bookmarks-store";
import type { RecordPoint } from "./recordindex";
import { VirtualScroll } from "./virtualscroll";
import { QueryHits } from "./queryindex";
import type { Cu16Range, IndexedText, LineHit } from "./ipc";

/** Fixed row height in px — the scroll↔line mapping is arithmetic, not binary. */
export const ROW_HEIGHT = 20;
/** Lines kept above/below the viewport before a refetch (plan: ±200). */
export const OVERSCAN = 200;

export interface ListViewOpts {
  docId: number;
  /** Live total line count — grows as the background index completes (Task 11). */
  totalLines: () => number;
  /** Lines whose byte offsets are indexed so far; `[indexedLines, totalLines)`
   *  renders as a "待索引" placeholder and is never fetched. Equals `totalLines`
   *  while indexing is synchronous (v1), streams ahead of it in Task 11. */
  indexedLines: () => number;
  /** Fetch one window of decoded lines (contiguous mode). Injected so the view
   *  has no IPC import. */
  loadWindow: (
    start: number,
    count: number,
  ) => Promise<{ first: number; lines: string[]; invalidCount: number; clipped?: [number, number][] }>;
  /** Fetch decoded text for a sparse set of original line indices (subset mode,
   *  `doc_lines_at`). Absent → subset mode is unavailable. Reports the batch's
   *  unmappable count so the ⚠ (spec §5.4) stays live in the filtered view. */
  loadLines?: (indices: number[]) => Promise<{ lines: IndexedText[]; invalidCount: number }>;
  /** Report decoded-but-unmappable counts for the live window (spec §5.4). */
  onInvalidCount?: (count: number) => void;
  /** Report scroll position (px) and max scroll after each scroll (tail follow). */
  onScrollTop?: (top: number, maxScroll: number) => void;
  /** Pin the live tail while layout changes, unless the user has paused. */
  followEnd?: () => boolean;
  onInspectLine?: (line: number) => void;
  onLocationMismatch?: () => void;
  onSubsetChange?: () => void;
  onPositionChange?: () => void;
  onCopySelection?: (numbered: boolean) => void;
  onBookmarksChanged?: (lines: number[]) => void;
  onBookmarkJump?: (line: number) => void;
  onBookmarkHint?: (message: string) => void;
}

/** True when the viewport is within `threshold` px of the bottom (0 max => true). */
export function isNearBottom(scrollTop: number, maxScroll: number, threshold = 48): boolean {
  const max = Math.max(0, maxScroll);
  return max - scrollTop <= threshold;
}

/**
 * Pure window math (unit-tested in `listview.test.ts`, no DOM). Returns the
 * half-open range `[first, last)` of *slots* to render for a given scroll
 * position, clamped to `[0, totalSlots)`.
 */
export function visibleWindow(
  scrollTop: number,
  viewportHeight: number,
  totalLines: number,
  rowHeight = ROW_HEIGHT,
  overscan = OVERSCAN,
): { first: number; last: number } {
  const firstRaw = Math.floor(scrollTop / rowHeight) - overscan;
  const lastRaw = Math.floor((scrollTop + viewportHeight) / rowHeight) + 1 + overscan;
  const first = Math.max(0, Math.min(firstRaw, totalLines));
  const last = Math.max(first, Math.min(lastRaw, totalLines));
  return { first, last };
}

/** Normalize an anchor/head pair into an inclusive `[from, to]` range. */
export function normalizeSelection(
  anchor: number,
  head: number,
): { from: number; to: number } {
  return { from: Math.min(anchor, head), to: Math.max(anchor, head) };
}

/** A styled text segment: `hl` → wrap in a highlight span when painting. */
export interface TextSeg {
  text: string;
  hl: boolean;
}

/**
 * Pure (no DOM, unit-tested): split a line into styled segments by its UTF-16
 * highlight ranges. Ranges are cu16 (JS `String.slice` indices), so this is a
 * direct slice. Out-of-range/empty spans are dropped; overlapping/adjacent
 * spans are merged so no character is emitted twice and highlight never splits
 * a surrogate pair (backend ranges are char-aligned).
 */
export function sliceLineTextByRanges(text: string, ranges: Cu16Range[]): TextSeg[] {
  const segs: Array<[number, number]> = [];
  for (const r of ranges) {
    const s = Math.max(0, Math.min(r.cu16Start, text.length));
    const e = Math.max(0, Math.min(r.cu16Start + r.cu16Len, text.length));
    if (e > s) segs.push([s, e]);
  }
  if (segs.length === 0) return [{ text, hl: false }];
  segs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of segs) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  const out: TextSeg[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) out.push({ text: text.slice(cursor, s), hl: false });
    out.push({ text: text.slice(s, e), hl: true });
    cursor = e;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), hl: false });
  return out;
}

export class ListView implements TabView {
  readonly docId: number;
  readonly root: HTMLElement;

  private readonly spacer: HTMLElement;
  private readonly rows: HTMLElement;
  private readonly scroll: VirtualScroll;
  private readonly opts: ListViewOpts;

  /** Cache of original line index → text; shared by both view modes. */
  private cache = new Map<number, IndexedText>();
  /** Contiguous-mode cached span `[cacheStart, cacheEnd)`. */
  private cacheStart = -1;
  private cacheEnd = -1;
  /** Last `[first, last)` slots actually rendered — skip work when unmoved. */
  private renderFirst = -1;
  private renderLast = -1;
  /** Guards against overlapping async fetches racing a fast scroll. */
  private seq = 0;
  private destroyed = false;
  private scrollScheduled = false;
  private flashIndex = -1;
  private flashTimer = 0;
  private point?: RecordPoint & { line: number; scroll: boolean; source: RecordPoint };

  // ---- filter/subset view state (M3) ----
  private viewKey: QueryHits | LineHit[] | null = null;
  private hits: QueryHits | null = null;
  private hideNon = false;
  private hitMap: Map<number, Cu16Range[]> | null = null;
  private emptyAnchor = 0;

  // ---- whole-row selection ----
  private selAnchor: number | null = null;
  private selHead: number | null = null;
  private marks = new Set<number>(); // 1-based source lines, in ascending order

  constructor(opts: ListViewOpts) {
    this.opts = opts;
    this.docId = opts.docId;

    this.root = document.createElement("div");
    this.root.className = "listview";
    this.root.tabIndex = 0;
    this.root.setAttribute("role", "region");
    this.root.setAttribute("aria-label", "只读日志，方向键移动，Shift 扩选，回车查看整行");
    this.root.style.position = "relative";
    this.root.style.overflow = "auto";
    // Height is owned by the host layout (`styles.css`: `#tabs .listview` is a
    // bounded flex child). Never set a percentage/auto height here — that is
    // what let the box grow to the full spacer height and request the whole
    // file in one go (final-review C-1).

    this.spacer = document.createElement("div");
    this.spacer.style.position = "relative";
    this.spacer.style.width = "100%";

    this.rows = document.createElement("div");
    this.rows.style.position = "absolute";
    this.rows.style.left = "0";
    this.rows.style.right = "0";
    this.spacer.append(this.rows);
    this.root.append(this.spacer);

    this.scroll = new VirtualScroll(this.root, this.spacer, ROW_HEIGHT, (moved) => this.onScroll(moved), undefined, opts.followEnd);
    this.rows.addEventListener("mousedown", (e) => this.onRowMouseDown(e));
    this.rows.addEventListener("click", (e) => {
      const button = (e.target as Element).closest(".list-bookmark");
      if (!button) return;
      const raw = button.closest<HTMLElement>(".list-row")?.dataset.line;
      if (raw === undefined) return;
      if (e.detail < 2) this.toggleBookmark(Number(raw) + 1);
      this.root.focus({ preventScroll: true });
    });
    this.rows.addEventListener("dblclick", (e) => {
      if ((e.target as Element).closest("button")) return;
      const gutter = (e.target as Element).closest(".list-gutter");
      const row = gutter?.closest<HTMLElement>(".list-row");
      if (row?.dataset.line !== undefined) this.opts.onInspectLine?.(Number(row.dataset.line));
    });
    // Handle row navigation before VirtualScroll's default scrolling.
    this.root.addEventListener("keydown", (e) => this.onKeyDown(e), true);
    this.refresh();
  }

  /** Current selected original-line range (inclusive, 0-based), or null. */
  selectedLines(): { from: number; to: number } | null {
    if (this.selAnchor === null) return null;
    const head = this.selHead ?? this.selAnchor;
    return normalizeSelection(this.selAnchor, head);
  }

  /** Status updates must never materialize all runs of a sparse selection. */
  selectionCount(): number {
    const sel = this.selectedLines();
    if (!sel) return 0;
    const rows = this.visibleSubset();
    return rows ? rows.lowerBound(sel.to + 1) - rows.lowerBound(sel.from) : sel.to - sel.from + 1;
  }

  /** No array of every row for Ctrl+A or a multi-million-line Shift+click.
   * A null ranges field means too many separate intervals for one request. */
  selectionRanges(maxIntervals = 100_000): { count: number; ranges: [number, number][] | null } | null {
    const sel = this.selectedLines();
    if (!sel) return null;
    if (!this.hits || !this.hideNon) return { count: sel.to - sel.from + 1, ranges: [[sel.from, sel.to]] };
    const first = this.lowerBound(sel.from);
    const end = this.lowerBound(sel.to + 1);
    const count = end - first;
    if (count === 0) return null;
    return { count, ranges: this.hits.rows.ranges(first, end, maxIntervals) };
  }

  /** Bounded selection plus context in *visible* rows only. */
  sampleSelection(pad: number, limit: number): number[] {
    const sel = this.selectedLines();
    if (!sel) return [];
    const subset = this.hits && this.hideNon;
    const first = Math.max(0, (subset ? this.lowerBound(sel.from) : sel.from) - pad);
    const end = Math.min(first + limit, this.viewTotal(),
      (subset ? this.lowerBound(sel.to + 1) : sel.to + 1) + pad);
    return Array.from({ length: end - first }, (_, i) => this.lineAtSlot(first + i));
  }

  private lineAtSlot(slot: number): number {
    return this.hits && this.hideNon ? this.hits.rows.at(slot) : slot;
  }

  private updateSelection(): void {
    for (const row of this.rows.querySelectorAll<HTMLElement>(".list-row")) {
      const line = Number(row.dataset.line);
      row.classList.toggle("list-sel", this.inSelection(line));
      row.classList.toggle("list-head", line === this.selHead);
    }
    this.opts.onPositionChange?.();
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (e.defaultPrevented || e.target !== this.root || e.altKey || isIMEEvent(e)) return;
    const total = this.viewTotal();
    if (!total) return;
    const accel = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (accel && !e.shiftKey && key === "a") {
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      this.selAnchor = this.lineAtSlot(0);
      this.selHead = this.lineAtSlot(total - 1);
      this.updateSelection();
    } else if (accel && key === "c" && this.opts.onCopySelection && this.selAnchor !== null) {
      const text = window.getSelection();
      if (!e.shiftKey && text && !text.isCollapsed && this.root.contains(text.anchorNode)) return;
      e.preventDefault();
      this.opts.onCopySelection(e.shiftKey);
    } else if (!accel && key === "enter" && this.selHead !== null && this.opts.onInspectLine) {
      e.preventDefault();
      this.opts.onInspectLine(this.selHead);
    } else if (!accel && key === "escape" && this.selAnchor !== null) {
      e.preventDefault();
      this.clearSelection();
    } else if (key === "home" || key === "end" ||
               (!accel && ["arrowdown", "arrowup", "pagedown", "pageup"].includes(key))) {
      e.preventDefault();
      this.moveSelection(key, e.shiftKey, total);
    }
  }

  private moveSelection(key: string, extend: boolean, total: number): void {
    window.getSelection()?.removeAllRanges();
    // With Shift keep the original anchor, even after scrolling away. Plain
    // movement resumes at the viewport if the old head is no longer visible.
    const line = extend && this.selHead !== null ? this.selHead : this.findStartLine() - 1;
    const current = this.hideNon ? this.slotForLine(line) : line;
    const byPage = key === "pageup" || key === "pagedown";
    const step = byPage ? Math.max(1, Math.floor(this.scroll.height / ROW_HEIGHT) - 1) : 1;
    const delta = key === "arrowup" || key === "pageup" ? -step : step;
    const next = key === "home" ? 0 : key === "end" ? total - 1 :
      Math.max(0, Math.min(total - 1, current + delta));
    this.selHead = this.lineAtSlot(next);
    this.selAnchor = extend ? this.selAnchor ?? line : this.selHead;
    const before = this.scroll.top;
    if (byPage) this.scroll.scrollTo(before + delta * ROW_HEIGHT);
    this.scroll.revealRow(next);
    if (before !== this.scroll.top) {
      this.opts.onScrollTop?.(this.scroll.top, this.maxScrollTop());
      this.render(false);
    }
    this.updateSelection();
  }

  clearSelection(): void {
    this.selAnchor = null;
    this.selHead = null;
    this.updateSelection();
  }

  /** Select exactly one original 0-based line (right-click targets it). */
  selectLine(line0: number): void {
    if (!this.hasVisibleLines()) return;
    const target = this.hideNon ? this.lineAtSlot(this.slotForLine(line0)) : line0;
    this.selAnchor = target;
    this.selHead = target;
    this.updateSelection();
  }

  private onRowMouseDown(e: MouseEvent): void {
    if (e.button !== 0 || (e.target as Element).closest("button")) return;
    const target = e.target as HTMLElement | null;
    const row = target?.closest(".list-row") as HTMLElement | null;
    const raw = row?.dataset.line;
    if (raw === undefined) return;
    const line = Number(raw);
    if (!Number.isFinite(line)) return;
    if (e.shiftKey && this.selAnchor !== null) {
      e.preventDefault(); // keep the browser from painting a text selection
      window.getSelection()?.removeAllRanges();
      this.root.focus({ preventScroll: true });
      this.selHead = line;
    } else {
      this.selAnchor = line;
      this.selHead = line;
    }
    this.updateSelection();
  }

  private inSelection(line: number): boolean {
    const sel = this.selectedLines();
    return sel !== null && line >= sel.from && line <= sel.to;
  }

  /** Use source lines even when the active query has hidden most records. */
  bookmarkLines(): number[] {
    return [...this.marks];
  }

  loadBookmarkLines(lines: number[]): void {
    this.marks = new Set(cleanBookmarks(lines));
    for (const button of this.rows.querySelectorAll<HTMLButtonElement>(".list-bookmark")) {
      const row = button.closest<HTMLElement>(".list-row")!;
      this.paintBookmark(row, button, Number(row.dataset.line));
    }
  }

  toggleBookmark(line = this.findStartLine()): void {
    if (!this.hasVisibleLines()) {
      this.opts.onBookmarkHint?.("没有可见行，请先调整查询范围");
      return;
    }
    if (!Number.isSafeInteger(line) || line < 1) return;
    if (!this.marks.has(line)) {
      if (line > this.opts.indexedLines()) {
        this.opts.onBookmarkHint?.("该行仍在索引，请稍后再添加书签");
        return;
      }
      if (this.marks.size >= BOOKMARKS_PER_DOC_MAX) {
        this.opts.onBookmarkHint?.(BOOKMARK_LIMIT_MESSAGE);
        return;
      }
    }
    const lines = bookmarkToggle(this.bookmarkLines(), line);
    this.loadBookmarkLines(lines);
    this.opts.onBookmarksChanged?.(lines);
  }

  clearBookmarks(): void {
    this.loadBookmarkLines([]);
    this.opts.onBookmarksChanged?.([]);
  }

  nextBookmark(): boolean { return this.walkBookmarks(false); }
  prevBookmark(): boolean { return this.walkBookmarks(true); }

  private walkBookmarks(back: boolean): boolean {
    const subset = this.visibleSubset();
    const lines = this.bookmarkLines().filter(n => !subset || subset.has(n - 1));
    const at = this.findStartLine();
    const line = (back ? bookmarkPrev : bookmarkNext)(lines, at);
    if (line === null) return false;
    if (this.opts.onBookmarkJump) this.opts.onBookmarkJump(line);
    else {
      this.revealLine(line - 1, 2);
      this.selectLine(line - 1);
    }
    this.root.focus({ preventScroll: true });
    return true;
  }

  private paintBookmark(row: HTMLElement, button: HTMLButtonElement, index: number): void {
    const marked = this.marks.has(index + 1);
    row.classList.toggle("list-bookmarked", marked);
    button.setAttribute("aria-pressed", String(marked));
    button.title = `${marked ? "移除" : "添加"}第 ${index + 1} 行书签`;
    button.setAttribute("aria-label", button.title);
  }

  /** Positions are original line numbers. Never retain the search pattern,
   * expected text or the current view's filtered slot in jump history. */
  navigationPoint(): { line: number; column: number; length: number } {
    const line = this.findStartLine();
    const p = this.point?.line === line - 1 ? this.point : undefined;
    return { line, column: p?.column ?? 1, length: p?.length ?? 0 };
  }

  clampLine(line: number): number {
    return Math.max(1, Math.min(line, this.opts.totalLines()));
  }

  /** Use a visible selection as the starting row, otherwise the viewport. */
  findStartLine(): number {
    const top = this.topLine();
    const selected = this.selHead;
    if (selected === null || selected < top) return top + 1;
    const slot = this.hideNon ? this.slotForLine(selected) : selected;
    return (slot * ROW_HEIGHT < this.scroll.top + this.scroll.height ? selected : top) + 1;
  }

  visibleSubset(): QueryHits["rows"] | undefined {
    return this.hideNon ? this.hits?.rows : undefined;
  }

  /** An older search must never erase a newer jump or directory hit. */
  clearPoint(source: RecordPoint): void {
    if (this.point?.source !== source) return;
    this.point = undefined;
    if (!this.destroyed) this.render(true);
  }

  hasVisibleLines(): boolean {
    return this.viewTotal() > 0;
  }

  /** Number of slots in the current view (subset length, or full line count). */
  private viewTotal(): number {
    if (this.hits && this.hideNon) return this.hits.rows.length;
    return this.opts.totalLines();
  }

  /** Re-measure total height and (re)render — call after open + on index progress. */
  refresh(): void {
    const total = this.viewTotal();
    // The final index may be shorter than the initial estimate. Never keep
    // an out-of-range copy target, even in a background tab.
    if (!this.hideNon && this.selAnchor !== null && this.selHead !== null) {
      if (Math.min(this.selAnchor, this.selHead) >= total) this.selAnchor = this.selHead = null;
      else {
        this.selAnchor = Math.min(this.selAnchor, total - 1);
        this.selHead = Math.min(this.selHead, total - 1);
      }
    }
    this.scroll.update(Math.max(total, 1) * ROW_HEIGHT);
    this.opts.onPositionChange?.();
    this.root.style.setProperty("--line-digits", String(Math.max(5, String(this.opts.totalLines()).length)));
    this.render(true);
  }

  /** Drop the decoded cache and re-render — used by an encoding re-decode. */
  invalidate(render = true): void {
    this.point = undefined;
    this.seq++;
    this.cache.clear();
    this.cacheStart = -1;
    this.cacheEnd = -1;
    if (render) this.render(true);
  }

  /** An append may only complete the previous line. Invalidate it even if
   * the number of rows has not changed. Keep the rest of the viewport hot. */
  refreshTail(previousLines: number): void {
    this.seq++;
    const first = Math.max(0, previousLines - 1);
    this.cache.delete(first);
    this.cacheEnd = Math.min(this.cacheEnd, first);
    this.refresh();
  }

  /**
   * Apply a `filter_run` result. `hits=null` clears the query (plain list).
   * Otherwise: `hideNon` → render only kept lines (subset mode); `highlight` →
   * overlay match ranges on the visible lines (both modes). The hit array is
   * retained for F3/Shift+F3 cycling regardless of `hideNon`.
   */
  setView(hits: QueryHits | LineHit[] | null, hideNon: boolean, highlight: boolean): void {
    this.seq++;
    const top = this.topLine();
    this.emptyAnchor = top;
    const subset = this.visibleSubset();
    if (hideNon !== this.hideNon || (hideNon && hits !== this.viewKey)) {
      this.selAnchor = this.selHead = null;
    }
    this.viewKey = hits;
    this.hits = Array.isArray(hits) ? QueryHits.from(hits) : hits;
    this.hideNon = hits !== null && hideNon;
    this.hitMap = this.hits && highlight ? this.hits.highlights : null;
    this.renderFirst = this.renderLast = -1;
    this.scroll.update(Math.max(this.viewTotal(), 1) * ROW_HEIGHT);
    this.scrollToLine(top);
    if (this.visibleSubset() !== subset) this.opts.onSubsetChange?.();
  }

  /** Current vertical scroll offset (px) — kept across an external reload. */
  scrollTop(): number {
    return this.scroll.top;
  }

  /** Original 0-based line at the top of the viewport, including in a subset. */
  topLine(): number {
    const slot = Math.min(Math.floor(this.scroll.top / ROW_HEIGHT), Math.max(0, this.viewTotal() - 1));
    return this.hideNon ? this.hits?.rows.length ? this.hits.rows.at(slot) : this.emptyAnchor : slot;
  }

  /** Restore a scroll offset after a reload, even for subpixel native jumps. */
  setScrollTop(px: number): void {
    this.scroll.scrollTo(px);
    this.opts.onScrollTop?.(this.scroll.top, this.maxScrollTop());
    this.opts.onPositionChange?.();
    this.render(true);
  }

  /** Highest scrollable offset (0 when the content fits). */
  maxScrollTop(): number {
    return this.scroll.max;
  }

  /** Pin the viewport to the newest lines (tail follow). */
  scrollToBottom(): void {
    // A hidden tab has no layout (clientHeight 0); scrolling it would clamp to 0
    // and lose the pinned position when it becomes visible again.
    if (this.root.clientHeight === 0) return;
    this.setScrollTop(this.maxScrollTop());
  }

  /** Bring a slot into view: subset mode uses the slot index, plain mode the
   *  line index. Used by F3/Shift+F3 (caller tracks which hit index is current). */
  scrollToHit(hitIndex: number, before = 0): void {
    const matches = this.hits?.matches;
    if (!matches?.length) return;
    const original = matches.at(Math.min(Math.max(0, hitIndex), matches.length - 1));
    this.revealLine(original, before);
    this.selectLine(original);
  }

  /** Bring an absolute (0-based) line into view; keeps it near the top. In
   *  subset mode the original line maps to its nearest visible slot (spec §4.2:
   *  jump/F3 locate by `hits`, not raw line count). */
  scrollToLine(zeroBasedLine: number): void {
    if (this.hits && this.hideNon) {
      this.setScrollTop(this.slotForLine(zeroBasedLine) * ROW_HEIGHT);
      return;
    }
    const total = this.opts.totalLines();
    const line = Math.min(Math.max(0, zeroBasedLine), Math.max(0, total - 1));
    this.setScrollTop(line * ROW_HEIGHT);
  }

  /** Subset mode: first slot whose original line is >= `line` (clamped); hits
   *  are ascending by original line, so a binary search is exact. */
  private slotForLine(line: number): number {
    return Math.max(0, Math.min(this.lowerBound(line), this.viewTotal() - 1));
  }

  private lowerBound(line: number): number {
    return this.hits?.rows.lowerBound(line) ?? line;
  }

  /**
   * Scroll `index0` into view and flash-highlight the row once — the CanPanel
   * row→list linkage target (spec §7.4). The highlight is applied inside `paint`
   * (the row may still be an async fetch when this is called) and cleared on a
   * timer, so a fast scroll never strands the flash class on the wrong row.
   */
  revealLine(index0: number, before = 0, point?: RecordPoint): void {
    this.point = point && { ...point, line: index0, scroll: true, source: point };
    this.flashIndex = this.hideNon && this.hits?.rows.length ? this.hits.rows.at(this.slotForLine(index0)) : index0;
    if (before > 0) {
      const slot = this.hideNon ? this.slotForLine(index0) : index0;
      const lead = Math.min(before, Math.max(0, Math.floor(this.scroll.height / ROW_HEIGHT) - 1));
      this.setScrollTop(Math.max(0, slot - lead) * ROW_HEIGHT);
    } else this.scrollToLine(index0);
    window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => {
      this.flashIndex = -1;
      if (!this.destroyed) this.render(true);
    }, 700);
  }

  // ---- TabView surface (read-only: never dirty, cheap focus/destroy) ----------

  isDirty(): boolean {
    return false;
  }

  focus(): void {
    this.refresh();
    this.root.focus();
  }

  destroy(): void {
    this.destroyed = true;
    this.scroll.destroy();
    window.clearTimeout(this.flashTimer);
    this.cache.clear();
    this.root.remove();
  }

  // ---- internals --------------------------------------------------------------

  private onScroll(moved: boolean): void {
    if (moved) this.opts.onScrollTop?.(this.scroll.top, this.maxScrollTop());
    if (this.scrollScheduled) return;
    this.scrollScheduled = true;
    requestAnimationFrame(() => {
      this.scrollScheduled = false;
      if (this.destroyed) return;
      this.opts.onPositionChange?.();
      this.render(false);
    });
  }

  /**
   * Render the visible window of slots. `force` re-renders even when the range
   * is unchanged (after a height/encoding/mode change). Subset mode fetches per
   * sparse window via `loadLines`; contiguous mode via a windowed `loadWindow`.
   */
  private render(force: boolean): void {
    const subset = this.hits !== null && this.hideNon;
    const total = this.viewTotal();
    const { first, last } = visibleWindow(this.scroll.top, this.scroll.height, total);
    if (!force && first === this.renderFirst && last === this.renderLast) {
      this.positionRows(first);
      return;
    }
    // Returning to an already cached range must also supersede an unfinished
    // read for a distant window. No new IPC is issued in that case.
    this.seq++;
    this.renderFirst = first;
    this.renderLast = last;

    if (subset) {
      const hits = this.hits as QueryHits;
      const need: number[] = [];
      for (let k = first; k < last; k++) {
        const line = hits.rows.at(k);
        if (line < this.opts.indexedLines() && !this.cache.has(line)) need.push(line);
      }
      if (need.length && this.opts.loadLines) {
        void this.fetchSubsetAndRender(need);
        return;
      }
      this.paintSubset(first, last, hits);
      return;
    }

    const indexed = Math.min(this.opts.indexedLines(), total);
    const needEnd = Math.min(last, indexed);
    if (needEnd > first && (first < this.cacheStart || needEnd > this.cacheEnd)) {
      // Read past both edges, so a short wheel movement can reuse this page.
      void this.fetchAndRender(Math.max(0, first - OVERSCAN), Math.min(indexed, needEnd + OVERSCAN));
      return;
    }
    this.paint(first, last, indexed);
  }

  private async fetchSubsetAndRender(indices: number[]): Promise<void> {
    const mySeq = this.seq;
    const load = this.opts.loadLines;
    if (!load) return;
    let res: { lines: IndexedText[]; invalidCount: number };
    try {
      res = await load(indices);
    } catch {
      if (this.destroyed || mySeq !== this.seq) return;
      this.renderFirst = -1;
      this.renderLast = -1;
      return;
    }
    if (this.destroyed || mySeq !== this.seq) return;
    this.opts.onInvalidCount?.(res.invalidCount); // spec §5.4 persistent ⚠ in filtered view
    for (const it of res.lines) this.cache.set(it.index, it);
    const total = this.viewTotal();
    const w = visibleWindow(this.scroll.top, this.scroll.height, total);
    // A sparse scan can cover millions of hits. Only retain this page and
    // invalidate the old contiguous cache bounds when evicting those entries.
    if (this.cache.size > Math.max(1024, 3 * (w.last - w.first))) {
      const page = new Map<number, IndexedText>();
      if (this.hits) {
        for (let i = w.first; i < w.last; i++) {
          const line = this.hits.rows.at(i);
          const text = this.cache.get(line);
          if (text !== undefined) page.set(line, text);
        }
      }
      this.cache = page;
      this.cacheStart = this.cacheEnd = -1;
    }
    // Native scrolling can happen before the queued animation frame.
    if (w.first !== this.renderFirst || w.last !== this.renderLast) {
      this.render(true);
      return;
    }
    if (this.hits && this.hideNon) this.paintSubset(w.first, w.last, this.hits);
  }

  private async fetchAndRender(first: number, needEnd: number): Promise<void> {
    const mySeq = this.seq;
    let res: { first: number; lines: string[]; invalidCount: number; clipped?: [number, number][] };
    try {
      res = await this.opts.loadWindow(first, needEnd - first);
    } catch {
      if (this.destroyed || mySeq !== this.seq) return;
      // A failed fetch must not leave `renderFirst/renderLast` claiming the
      // window is painted: the next scroll into the same range would hit the
      // `!force && first===renderFirst && last===renderLast` short-circuit and
      // the view would stay stuck on stale content forever (final-review N-4).
      this.renderFirst = -1;
      this.renderLast = -1;
      return;
    }
    if (this.destroyed || mySeq !== this.seq) return; // superseded by a newer scroll
    this.opts.onInvalidCount?.(res.invalidCount); // spec §5.4 persistent ⚠
    this.cache = new Map();
    const clipped = new Map(res.clipped);
    for (let i = 0; i < res.lines.length; i++) {
      const index = res.first + i;
      this.cache.set(index, { index, text: res.lines[i], sourceBytes: clipped.get(index) });
    }
    const gotEnd = res.first + res.lines.length;
    this.cacheStart = res.first;
    this.cacheEnd = gotEnd;
    const total = this.viewTotal();
    const w = visibleWindow(this.scroll.top, this.scroll.height, total);
    // Native scrolling can happen before the queued animation frame.
    if (w.first !== this.renderFirst || w.last !== this.renderLast) {
      this.render(true);
      return;
    }
    this.paint(w.first, w.last, Math.min(this.opts.indexedLines(), total));
  }

  /** Build a `.list-text` span's children, honouring highlight ranges when set. */
  private renderText(textEl: HTMLElement, text: string, ranges: Cu16Range[] | null): void {
    if (!ranges || ranges.length === 0) {
      textEl.textContent = text;
      return;
    }
    textEl.textContent = "";
    for (const seg of sliceLineTextByRanges(text, ranges)) {
      if (seg.hl) {
        const s = document.createElement("span");
        s.className = "line-hl";
        s.textContent = seg.text;
        textEl.append(s);
      } else {
        textEl.append(seg.text);
      }
    }
  }

  private appendLine(row: HTMLElement, gutter: HTMLElement, text: HTMLElement, line: number): void {
    if (this.hits && (this.hideNon || this.hitMap) && this.hits.rows.has(line)) {
      row.classList.add(this.hits.matches.has(line) ? "list-query-match" : "list-context");
    }
    if (line === this.selHead) row.classList.add("list-head");
    gutter.title = "单击选中行，Shift+单击扩选，双击查看全文";
    const mark = document.createElement("button");
    mark.type = "button";
    mark.tabIndex = -1;
    mark.className = "list-bookmark";
    this.paintBookmark(row, mark, line);
    gutter.prepend(mark);
    row.append(gutter);
    const size = this.cache.get(line)?.sourceBytes;
    if (size != null) {
      const badge = document.createElement("button");
      badge.type = "button";
      badge.addEventListener("click", () => this.opts.onInspectLine?.(line));
      badge.className = "list-clipped";
      badge.textContent = "仅预览行首 · 查看全文";
      badge.title = "本行共 " + size.toLocaleString() + " 字节，点击分页查看或导出完整行";
      row.append(badge);
    }
    row.append(text);
  }

  private positionRows(first: number): void {
    this.rows.style.transform = `translateY(${this.scroll.position(first * ROW_HEIGHT)}px)`;
  }

  private paintRowText(text: HTMLElement, line: number, indexed: number): void {
    if (line >= indexed) {
      text.className += " list-pending";
      text.textContent = "（待索引…）";
    } else {
      const value = this.cache.get(line)?.text ?? "";
      const ranges = this.hitMap?.get(line) ?? null;
      if (this.point?.line !== line || !this.cache.has(line)) {
        this.renderText(text, value, ranges);
        return;
      }
      const p = this.point;
      const at = columnOffset(value, p.column);
      if (p.expected !== undefined && (p.column !== at + 1 || at + p.length > value.length || !value.startsWith(p.expected, at))) {
        this.point = undefined;
        this.opts.onLocationMismatch?.();
        this.renderText(text, value, ranges);
        return;
      }
      const end = at + Math.min(p.length, value.length - at);
      const mark = document.createElement("mark");
      mark.className = "list-point";
      mark.textContent = value.slice(at, end);
      mark.title = "第 " + (at + 1).toLocaleString() + " 列";
      if (!ranges) text.replaceChildren(value.slice(0, at), mark, value.slice(end));
      else {
        const left = document.createElement("span");
        const right = document.createElement("span");
        this.renderText(left, value.slice(0, at), ranges);
        this.renderText(right, value.slice(end), ranges.map(r => ({
          cu16Start: r.cu16Start - end, cu16Len: r.cu16Len,
        })));
        text.append(left, mark, right);
      }
      if (p.scroll) requestAnimationFrame(() => {
        if (this.point !== p || !mark.isConnected || !this.root.clientWidth) return;
        p.scroll = false;
        const x = mark.getBoundingClientRect().left - this.root.getBoundingClientRect().left;
        this.root.scrollLeft += x - Math.max(100, this.root.clientWidth / 3);
      });
    }
  }

  /** Build the DOM rows for slots `[first, last)` in subset mode. */
  private paintSubset(first: number, last: number, hits: QueryHits): void {
    this.positionRows(first);
    this.rows.textContent = "";
    const frag = document.createDocumentFragment();
    for (let k = first; k < last; k++) {
      const line = hits.rows.at(k);
      const row = document.createElement("div");
      row.className = "list-row";
      if (line === this.flashIndex) row.className += " list-flash";
      if (this.inSelection(line)) row.className += " list-sel";
      row.dataset.line = String(line);
      row.style.position = "absolute";
      row.style.top = `${(k - first) * ROW_HEIGHT}px`;
      row.style.height = `${ROW_HEIGHT}px`;
      row.style.whiteSpace = "pre";
      const gutter = document.createElement("span");
      gutter.className = "list-gutter";
      gutter.textContent = String(line + 1); // original 1-based line number
      const text = document.createElement("span");
      text.className = "list-text";
      this.paintRowText(text, line, this.opts.indexedLines());
      this.appendLine(row, gutter, text, line);
      frag.append(row);
    }
    this.rows.append(frag);
  }

  /** Build the DOM rows for `[first, last)` in contiguous mode. */
  private paint(first: number, last: number, indexed: number): void {
    this.positionRows(first);
    this.rows.textContent = "";
    const frag = document.createDocumentFragment();
    for (let line = first; line < last; line++) {
      const row = document.createElement("div");
      row.className = "list-row";
      if (line === this.flashIndex) row.className += " list-flash";
      if (this.inSelection(line)) row.className += " list-sel";
      row.dataset.line = String(line);
      row.style.position = "absolute";
      row.style.top = `${(line - first) * ROW_HEIGHT}px`;
      row.style.height = `${ROW_HEIGHT}px`;
      row.style.whiteSpace = "pre";
      const gutter = document.createElement("span");
      gutter.className = "list-gutter";
      gutter.textContent = String(line + 1); // raw 1-based line number
      const text = document.createElement("span");
      text.className = "list-text";
      this.paintRowText(text, line, indexed);
      this.appendLine(row, gutter, text, line);
      frag.append(row);
    }
    this.rows.append(frag);
  }
}
