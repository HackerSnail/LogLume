//! Read-only virtual list for large files (spec §4.3, >200 MB path). Renders a
//! fixed-row-height window (visible ± `OVERSCAN` lines) with bounded prefetch.
//! A scaled scrollbar allows exact jumps past the browser's layout limit.
//!
//! Two view modes (M3 spec §4.2):
//!   * **contiguous** (default) — row slot k === original line k; text fetched
//!     by a windowed `loadWindow`; optionally overlays `filter_run` highlight
//!     ranges on matched lines (`highlight` on, `hideNon` off).
//!   * **subset** (filtered) — the list shows only the query's kept lines; slot
//!     k maps to `hits[k].line` (original number preserved in the gutter); text
//!     fetched per visible window via `loadLines` (never the whole match set).
//!
//! This is a *view*, not an editor: `isDirty()` is always false and there is no
//! caret. Interaction is scroll + `scrollToLine`/`scrollToHit`, plus a minimal
//! click / Shift+click row selection used by the AI "explain selected lines"
//! scenario (`selectedLines()` returns original 0-based indices).

import type { TabView } from "./tabs";
import { VirtualScroll } from "./virtualscroll";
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

  // ---- filter/subset view state (M3) ----
  private hits: LineHit[] | null = null;
  private hideNon = false;
  private hitMap: Map<number, Cu16Range[]> | null = null;

  // ---- minimal row selection (AI explain scenario) ----
  private selAnchor: number | null = null;
  private selHead: number | null = null;

  constructor(opts: ListViewOpts) {
    this.opts = opts;
    this.docId = opts.docId;

    this.root = document.createElement("div");
    this.root.className = "listview";
    this.root.tabIndex = 0; // focusable so keyboard scroll works; read-only otherwise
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
    this.refresh();
  }

  /** Current selected original-line range (inclusive, 0-based), or null. */
  selectedLines(): { from: number; to: number } | null {
    if (this.selAnchor === null) return null;
    const head = this.selHead ?? this.selAnchor;
    return normalizeSelection(this.selAnchor, head);
  }

  clearSelection(): void {
    this.selAnchor = null;
    this.selHead = null;
    this.render(true);
  }

  /** Select exactly one original 0-based line (right-click targets it). */
  selectLine(line0: number): void {
    this.selAnchor = line0;
    this.selHead = line0;
    this.render(true);
  }

  private onRowMouseDown(e: MouseEvent): void {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const row = target?.closest(".list-row") as HTMLElement | null;
    const raw = row?.dataset.line;
    if (raw === undefined) return;
    const line = Number(raw);
    if (!Number.isFinite(line)) return;
    if (e.shiftKey && this.selAnchor !== null) {
      e.preventDefault(); // keep the browser from painting a text selection
      this.selHead = line;
    } else {
      this.selAnchor = line;
      this.selHead = line;
    }
    this.render(true);
  }

  private inSelection(line: number): boolean {
    const sel = this.selectedLines();
    return sel !== null && line >= sel.from && line <= sel.to;
  }

  hasVisibleLines(): boolean {
    return this.viewTotal() > 0;
  }

  /** Number of slots in the current view (subset length, or full line count). */
  private viewTotal(): number {
    if (this.hits && this.hideNon) return this.hits.length;
    return this.opts.totalLines();
  }

  /** Re-measure total height and (re)render — call after open + on index progress. */
  refresh(): void {
    const total = this.viewTotal();
    this.scroll.update(Math.max(total, 1) * ROW_HEIGHT);
    this.root.style.setProperty("--line-digits", String(Math.max(5, String(this.opts.totalLines()).length)));
    this.render(true);
  }

  /** Drop the decoded cache and re-render — used by an encoding re-decode. */
  invalidate(render = true): void {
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
  setView(hits: LineHit[] | null, hideNon: boolean, highlight: boolean): void {
    this.seq++;
    this.hits = hits;
    this.hideNon = hits !== null && hideNon;
    this.hitMap = hits && highlight ? new Map(hits.map((h) => [h.line, h.ranges])) : null;
    // Switching mode changes total + slot↔line mapping; force a fresh window.
    this.renderFirst = -1;
    this.renderLast = -1;
    this.refresh();
  }

  /** Current vertical scroll offset (px) — kept across an external reload. */
  scrollTop(): number {
    return this.scroll.top;
  }

  /** Original 0-based line at the top of the viewport, including in a subset. */
  topLine(): number {
    const slot = Math.min(Math.floor(this.scroll.top / ROW_HEIGHT), Math.max(0, this.viewTotal() - 1));
    return this.hideNon ? this.hits?.[slot]?.line ?? 0 : slot;
  }

  /** Restore a scroll offset after a reload, even for subpixel native jumps. */
  setScrollTop(px: number): void {
    this.scroll.scrollTo(px);
    this.opts.onScrollTop?.(this.scroll.top, this.maxScrollTop());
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
  scrollToHit(hitIndex: number): void {
    if (!this.hits?.length) return;
    const slot = this.hideNon
      ? Math.min(Math.max(0, hitIndex), this.hits.length - 1)
      : this.hits[Math.min(Math.max(0, hitIndex), this.hits.length - 1)].line;
    this.setScrollTop(slot * ROW_HEIGHT);
  }

  /** Bring an absolute (0-based) line into view; keeps it near the top. In
   *  subset mode the original line maps to its nearest visible slot (spec §4.2:
   *  jump/F3 locate by `hits`, not raw line count). */
  scrollToLine(zeroBasedLine: number): void {
    if (this.hits && this.hideNon && this.hits.length) {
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
    const hits = this.hits as LineHit[];
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (hits[mid].line < line) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(lo, hits.length - 1);
  }

  /**
   * Scroll `index0` into view and flash-highlight the row once — the CanPanel
   * row→list linkage target (spec §7.4). The highlight is applied inside `paint`
   * (the row may still be an async fetch when this is called) and cleared on a
   * timer, so a fast scroll never strands the flash class on the wrong row.
   */
  revealLine(index0: number): void {
    this.flashIndex = this.hideNon && this.hits?.length ? this.hits[this.slotForLine(index0)].line : index0;
    this.scrollToLine(index0);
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
      if (!this.destroyed) this.render(false);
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
      const hits = this.hits as LineHit[];
      const need: number[] = [];
      for (let k = first; k < last; k++) {
        const line = hits[k].line;
        if (!this.cache.has(line)) need.push(line);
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
          const line = this.hits[i].line;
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
    row.append(gutter);
    const size = this.cache.get(line)?.sourceBytes;
    if (size != null) {
      const badge = document.createElement("span");
      badge.className = "list-clipped";
      badge.textContent = "仅预览行首";
      badge.title = "本行共 " + size.toLocaleString() + " 字节，列表仅显示开头部分";
      row.append(badge);
    }
    row.append(text);
  }

  private positionRows(first: number): void {
    this.rows.style.transform = `translateY(${this.scroll.position(first * ROW_HEIGHT)}px)`;
  }

  /** Build the DOM rows for slots `[first, last)` in subset mode. */
  private paintSubset(first: number, last: number, hits: LineHit[]): void {
    this.positionRows(first);
    this.rows.textContent = "";
    const frag = document.createDocumentFragment();
    for (let k = first; k < last; k++) {
      const hit = hits[k];
      const row = document.createElement("div");
      row.className = "list-row";
      if (hit.line === this.flashIndex) row.className += " list-flash";
      if (this.inSelection(hit.line)) row.className += " list-sel";
      row.dataset.line = String(hit.line);
      row.style.position = "absolute";
      row.style.top = `${(k - first) * ROW_HEIGHT}px`;
      row.style.height = `${ROW_HEIGHT}px`;
      row.style.whiteSpace = "pre";
      const gutter = document.createElement("span");
      gutter.className = "list-gutter";
      gutter.textContent = String(hit.line + 1); // original 1-based line number
      const text = document.createElement("span");
      text.className = "list-text";
      this.renderText(text, this.cache.get(hit.line)?.text ?? "", this.hitMap?.get(hit.line) ?? null);
      this.appendLine(row, gutter, text, hit.line);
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
      if (line >= indexed) {
        text.className += " list-pending";
        text.textContent = "（待索引…）";
      } else {
        this.renderText(text, this.cache.get(line)?.text ?? "", this.hitMap?.get(line) ?? null);
      }
      this.appendLine(row, gutter, text, line);
      frag.append(row);
    }
    this.rows.append(frag);
  }
}
