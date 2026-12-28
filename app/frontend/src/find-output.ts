import type { Text } from "@codemirror/state";
import type { MatchIndex } from "./find-index";
import { BOOKMARKS_PER_DOC_MAX } from "./bookmarks-store";
import { clipboardLine } from "./parser-results";
import { HitText, HIT_LIMIT_MESSAGE, MAX_HIT_BYTES } from "./hit-text";

/** Zero-based, half-open ordinal ranges. Even "check all" on a very dense
 * search needs just one pair. Captured arrays are immutable during output. */
export type HitRanges = readonly (readonly [number, number])[];
export class HitChecks {
  private spans: HitRanges = [];
  private anchor = -1;
  private on = false;
  count = 0;

  constructor(readonly total: number) {}

  get ranges(): HitRanges { return this.spans; }
  get targets(): HitRanges { return this.count ? this.spans : [[0, this.total]]; }

  has(i: number): boolean {
    let lo = 0, hi = this.spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.spans[mid][1] <= i) lo = mid + 1;
      else hi = mid;
    }
    return lo < this.spans.length && this.spans[lo][0] <= i;
  }

  all(on: boolean): void {
    this.spans = on && this.total ? [[0, this.total]] : [];
    this.count = on ? this.total : 0;
    this.anchor = -1;
  }

  toggle(i: number, extend = false): void {
    if (!Number.isSafeInteger(i) || i < 0 || i >= this.total) return;
    if (!extend || this.anchor < 0) {
      this.anchor = i;
      this.on = !this.has(i);
    }
    let start = Math.min(this.anchor, i);
    let end = Math.max(this.anchor, i) + 1;
    const next: [number, number][] = [];
    let inserted = false;
    for (const [a, b] of this.spans) {
      if (b < start) next.push([a,b]);
      else if (a > end) {
        if (this.on && !inserted) { next.push([start,end]); inserted = true; }
        next.push([a,b]);
      } else if (this.on) {
        start = Math.min(a,start);
        end = Math.max(b,end);
      } else {
        if (a < start) next.push([a,start]);
        if (b > end) next.push([end,b]);
      }
    }
    if (this.on && !inserted) next.push([start,end]);
    this.spans = next;
    this.count = next.reduce((n,[a,b]) => n + b - a, 0);
  }
}

export type HitFormat = "matches" | "lines" | "tsv";
const tooLong = () => new Error(HIT_LIMIT_MESSAGE);

/** Each original line occurs at most once. A newline belongs to its
 * preceding line. Skip straight over runs that fit on an emitted line,
 * retaining a later hit that starts there but crosses into the next line. */
export function* hitLines(doc: Text, hits: MatchIndex, ranges: HitRanges) {
  let after = 0, last = 0;
  for (const [start, end] of ranges) {
    for (let i = Math.max(start, after); i < end; i = after) {
      const hit = hits.at(i);
      const first = Math.max(last + 1, doc.lineAt(hit.from).number);
      const line = doc.lineAt(hit.to - 1);
      last = line.number;
      after = Math.max(i + 1, hits.lowerBound(line.to + 1, true));
      if (last >= first) yield { first, last, from: doc.line(first).from, to: line.to };
    }
  }
}

export function hitBookmarks(doc: Text, hits: MatchIndex, ranges: HitRanges, existing: number[]): number[] {
  const lines = new Set(existing);
  for (const { first, last } of hitLines(doc, hits, ranges)) {
    for (let n = first; n <= last; n++) {
      lines.add(n);
      if (lines.size > BOOKMARKS_PER_DOC_MAX) {
        throw new Error(`合计超过 ${BOOKMARKS_PER_DOC_MAX} 条书签，请先勾选部分命中`);
      }
    }
  }
  return [...lines].sort((a,b) => a - b);
}

/** Build bounded pieces, never an array containing millions of JS strings.
 * Byte accounting is in UTF-8, including separators and the TSV header. */
export async function hitOutput(doc: Text, hits: MatchIndex, ranges: HitRanges, mode: HitFormat,
  signal: AbortSignal, progress?: (n: number) => void, limit = MAX_HIT_BYTES, unique = false) {
  signal.throwIfAborted();
  const output = mode === "tsv" ? new HitText(false,limit,"\r\n","行号\t列号\t匹配文本")
    : new HitText(unique && mode === "matches",limit);
  const append = (from: number, to: number, rows: number) => {
    if (to - from > limit) throw tooLong();
    const value = doc.sliceString(from,to);
    if (mode === "tsv") {
      const line = doc.lineAt(from);
      output.append(clipboardLine([String(line.number), String(from - line.from + 1), value]));
    } else output.append(value, rows);
  };
  let last = performance.now(), checks = 0;
  const due = () => (++checks & 255) === 0 && performance.now() - last >= 10;
  const pause = async () => {
    progress?.(output.count);
    await new Promise(resolve => setTimeout(resolve,0));
    signal.throwIfAborted();
    last = performance.now();
  };
  if (mode === "lines") {
    for (const { first, last, from, to } of hitLines(doc, hits, ranges)) {
      append(from, to, last - first + 1);
      if (due()) await pause();
    }
  } else {
    const n = ranges.reduce((sum,[a,b]) => sum + b - a, 0);
    if ((!unique || mode !== "matches") && n * 2 - 1 > limit) throw tooLong();
    for (const [start,end] of ranges) {
      for (let i = start; i < end; i++) {
        const { from, to } = hits.at(i);
        append(from,to,1);
        if (due()) await pause();
      }
    }
  }
  signal.throwIfAborted();
  return output.finish();
}
