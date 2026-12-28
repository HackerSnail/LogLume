import { buildReplaceRe, scanMatches, type MatchOptions } from "./replacetools";
import type { TextSlice } from "./text-job";

export interface MatchSpan { from: number; to: number }
export interface MatchData { words: Uint32Array; skipped: number }

// Each run stores its first offset, match width, stride, and exclusive
// cumulative match count. Repeated messages need no object per occurrence.
const WIDTH = 4;
const MAX_WORDS = 4 * 1024 * 1024;

export function indexMatches(input: Iterable<TextSlice>, options: MatchOptions, limit = MAX_WORDS): MatchData {
  const re = buildReplaceRe(options.find, options.mode, options.caseSensitive, options);
  if ("error" in re) throw new Error(re.error);
  let words = new Uint32Array(Math.min(limit, 256));
  let used = 0, count = 0, skipped = 0, last = -1, stop = 0;
  for (const { from, text } of input) {
    if (from < stop || !Number.isSafeInteger(from) || from + text.length > 0xffff_ffff) {
      throw new Error("文档或选区已变化，请重新查找");
    }
    stop = from + text.length;
    for (const match of scanMatches(text, re)) {
      const len = match[0].length;
      if (!len) { skipped++; continue; }
      const pos = from + match.index;
      const step = pos - last;
      if (used && words[used - 3] === len && (words[used - 2] === 0 || words[used - 2] === step)) {
        words[used - 2] = step;
        words[used - 1] = ++count;
      } else {
        if (used + WIDTH > limit) throw new Error("命中分布过于密集，位置索引超过 16 MiB，请缩小选区或细化条件");
        if (used + WIDTH > words.length) {
          const expanded = new Uint32Array(Math.min(words.length * 2, limit));
          expanded.set(words);
          words = expanded;
        }
        words[used++] = pos;
        words[used++] = len;
        words[used++] = 0;
        words[used++] = ++count;
      }
      last = pos;
    }
  }
  return { words: words.slice(0, used), skipped };
}

export class MatchIndex {
  readonly count: number;
  readonly skipped: number;
  private readonly data: Uint32Array;

  constructor({ words, skipped }: MatchData) {
    this.data = words;
    this.count = words.length ? words[words.length - 1] : 0;
    this.skipped = skipped;
  }

  /** Structured-cloned by postMessage. The original index stays usable
   * for navigation and selection while a capture job runs. */
  snapshot(): MatchData { return { words: this.data, skipped: this.skipped }; }

  /** Zero-based ordinal. No scan through previous pages. */
  at(index: number): MatchSpan {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) throw new RangeError("命中序号超出范围");
    const data = this.data;
    let lo = 0, hi = data.length / WIDTH;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (data[mid * WIDTH + 3] <= index) lo = mid + 1;
      else hi = mid;
    }
    const pos = lo * WIDTH;
    const from = data[pos] + (index - (pos ? data[pos - 1] : 0)) * data[pos + 2];
    return { from, to: from + data[pos + 1] };
  }

  /** First match starting at/after an offset, or ending strictly after it. */
  lowerBound(offset: number, overlap = false): number {
    const data = this.data;
    let lo = 0, hi = data.length / WIDTH;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (data[mid * WIDTH] <= offset) lo = mid + 1;
      else hi = mid;
    }
    if (!lo) return 0;
    const pos = (lo - 1) * WIDTH;
    const first = pos ? data[pos - 1] : 0;
    const end = data[pos + 3];
    const distance = offset - data[pos] - (overlap ? data[pos + 1] - 1 : 0);
    if (distance <= 0) return first;
    const stride = data[pos + 2];
    return stride ? Math.min(end, first + Math.ceil(distance / stride)) : end;
  }

  exact({ from, to }: MatchSpan): number | undefined {
    const index = this.lowerBound(from);
    if (index >= this.count) return;
    const hit = this.at(index);
    if (hit.from === from && hit.to === to) return index;
  }

  step(selection: MatchSpan, direction: 1 | -1): { index: number; wrapped: boolean } | null {
    if (!this.count) return null;
    const n = direction > 0 ? this.lowerBound(selection.to) : this.lowerBound(selection.from, true) - 1;
    return { index: (n + this.count) % this.count, wrapped: n < 0 || n >= this.count };
  }
}

export function literalInput(value: string, forceEscapes = false): { text: string; escapes: boolean } {
  const escapes = forceEscapes || /[\r\n\t]/.test(value);
  const text = escapes ? value.replaceAll("\\", "\\\\").replace(/\r\n?/g, "\n")
    .replaceAll("\n", "\\n").replaceAll("\t", "\\t") : value;
  return { text, escapes };
}
