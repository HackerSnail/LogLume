import type { Text } from "@codemirror/state";
import type { MatchIndex } from "./find-index";
import { BOOKMARKS_PER_DOC_MAX } from "./bookmarks-store";
import { clipboardLine } from "./parser-results";
import { decimal } from "./decimal";
import { DistinctHits, HIT_LIMIT_MESSAGE, MAX_HIT_BYTES } from "./hit-text";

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

export interface HitStats { count: number; skipped?: number }
const SLICE = 64 * 1024;
const HEADER = "行号\t列号\t匹配文本";

/** Keep astral characters together even when a single match is many MiB. */
function* slices(doc: Text, start: number, end: number) {
  for (let pos = start; pos < end;) {
    let to = Math.min(end, pos + SLICE);
    let value = doc.sliceString(pos, to);
    if (to < end && /[\uD800-\uDBFF]$/.test(value)) {
      value = value.slice(0, -1);
      to--;
    }
    yield value;
    pos = to;
  }
}

function* tsvValue(doc: Text, from: number, to: number) {
  // Decide the prefix before emitting leading whitespace, including when
  // a tab/newline run crosses a block. Only a signed candidate can need
  // the whole numeric literal for the shared exact decimal check.
  for (const part of slices(doc, from, to)) {
    const first = part.trimStart()[0];
    if (!first) continue;
    if (first === "=" || first === "@" ||
        ((first === "+" || first === "-") && !decimal(doc.sliceString(from, to)))) yield "'";
    break;
  }
  let space = false;
  for (const part of slices(doc, from, to)) {
    const clean = (space ? part.replace(/^[\r\n\t]+/, "") : part).replace(/[\r\n\t]+/g, " ");
    space = /[\r\n\t]$/.test(part);
    if (clean) yield clean;
  }
}

function* entries(doc: Text, hits: MatchIndex, ranges: HitRanges, mode: HitFormat) {
  if (mode === "lines") {
    for (const { first, last, from, to } of hitLines(doc, hits, ranges)) yield { from, to, rows: last - first + 1 };
  } else {
    for (const [start, end] of ranges) for (let i = start; i < end; i++) {
      const { from, to } = hits.at(i);
      yield { from, to, rows: 1 };
    }
  }
}

/** One formatter for the clipboard, drafts and disk. Never expand all
 * hits into an array, even for dense matches on a single physical line. */
export async function* hitChunks(doc: Text, hits: MatchIndex, ranges: HitRanges, mode: HitFormat,
  signal: AbortSignal, progress?: (n: number) => void, unique = false, limit = Infinity): AsyncGenerator<string, HitStats> {
  signal.throwIfAborted();
  const seen = unique && mode === "matches" ? new DistinctHits() : undefined;
  const tsv = mode === "tsv";
  let count = 0, checks = 0, last = performance.now();
  let buffer = tsv ? HEADER : "";
  for (const { from, to, rows } of entries(doc, hits, ranges, mode)) {
    if ((++checks & 255) === 0 && performance.now() - last >= 10) {
      progress?.(count);
      await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      last = performance.now();
    }
    if (to - from > limit) throw tooLong();
    const value = seen || to - from <= SLICE ? doc.sliceString(from, to) : undefined;
    if (seen && !seen.add(value!)) continue;
    count += rows;
    if (tsv) {
      const line = doc.lineAt(from);
      buffer += `\r\n${line.number}\t${from - line.from + 1}\t`;
    } else if (count !== rows) buffer += "\n";
    if (to - from <= SLICE) buffer += tsv ? clipboardLine([value!]) : value!;
    else {
      for (const part of tsv ? tsvValue(doc, from, to) : slices(doc, from, to)) {
        buffer += part;
        if (buffer.length >= SLICE) {
          progress?.(count);
          yield buffer;
          signal.throwIfAborted();
          buffer = "";
        }
      }
    }
    if (buffer.length >= SLICE) {
      progress?.(count);
      yield buffer;
      signal.throwIfAborted();
      buffer = "";
    }
  }
  signal.throwIfAborted();
  if (!count) throw new Error("没有可提取的命中");
  if (buffer) yield buffer;
  return { count, ...(seen?.skipped ? { skipped: seen.skipped } : {}) };
}

export async function hitOutput(doc: Text, hits: MatchIndex, ranges: HitRanges, mode: HitFormat,
  signal: AbortSignal, progress?: (n: number) => void, limit = MAX_HIT_BYTES, unique = false) {
  signal.throwIfAborted();
  if (mode !== "lines" && (!unique || mode !== "matches") &&
      ranges.reduce((n, [a, b]) => n + b - a, 0) * 2 - 1 > limit) throw tooLong();
  const chunks = hitChunks(doc, hits, ranges, mode, signal, progress, unique, limit);
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let bytes = 0;
  for (;;) {
    const next = await chunks.next();
    signal.throwIfAborted();
    if (next.done) return { text: parts.join(""), ...next.value };
    bytes += encoder.encode(next.value).length;
    if (bytes > limit) throw tooLong();
    parts.push(next.value);
  }
}
