import type { Text } from "@codemirror/state";
import { BOOKMARKS_PER_DOC_MAX, cleanBookmarks } from "./bookmarks-store";
import type { RowIndex } from "./queryindex";

export const SAMPLE_LENGTH = 320;
const MAX_TEXT = 16 * 1024 * 1024;
const MAX_INTERVALS = 100_000;

export interface BookmarkRow {
  line: number;
  sample?: string;
  clipped?: boolean;
  mark?: [number, number];
}

export interface BookmarkRange {
  ranges: [number, number][];
  count: number;
}

export function preview(line: number, text: string, clipped = false): BookmarkRow {
  let end = Math.min(SAMPLE_LENGTH, text.length);
  if (end && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return { line, sample: text.slice(0, end), clipped: clipped || end < text.length };
}

export function editorPreview(doc: Text, line: number): BookmarkRow {
  const { from, to } = doc.line(line);
  const end = Math.min(from + SAMPLE_LENGTH, to);
  return preview(line, doc.sliceString(from, end), end < to);
}

export function filterMarks(rows: BookmarkRow[], filter: string, visible?: RowIndex): BookmarkRow[] {
  const term = filter.trim().toLowerCase();
  const exact = /^#\d+$/.test(term) ? Number(term.slice(1)) : undefined;
  return rows.filter(({ line, sample }) => {
    if (visible && !visible.has(line - 1)) return false;
    if (exact !== undefined) return exact === line;
    return !term || String(line).includes(term) || !!sample?.toLowerCase().includes(term);
  });
}

/** Convert checked 1-based lines to compact original ranges. Excluded rows
 * remain excluded from context even when two ranges span the same gap. */
export function expandMarks(
  lines: readonly number[], before: number, after: number, total: number, visible?: RowIndex,
): BookmarkRange {
  if (![before, after].every(n => Number.isInteger(n) && n >= 0 && n <= 1000)) {
    throw new Error("前后文分别可填 0 至 1000 行");
  }
  const merged: [number, number][] = [];
  for (const line of [...lines].sort((a, b) => a - b)) {
    if (!Number.isSafeInteger(line) || line < 1 || line > total) throw new Error("书签行仍在索引或已超出文件范围");
    if (visible && !visible.has(line - 1)) continue;
    const first = Math.max(0, line - 1 - before);
    const last = Math.min(total - 1, line - 1 + after);
    const previous = merged[merged.length - 1];
    if (previous && previous[1] + 1 >= first) previous[1] = Math.max(previous[1], last);
    else merged.push([first, last]);
  }
  const ranges: [number, number][] = [];
  let count = 0;
  for (const [first, last] of merged) {
    const parts: [number, number][] | null = visible
      ? visible.ranges(visible.lowerBound(first), visible.lowerBound(last + 1), MAX_INTERVALS - ranges.length)
      : [[first, last]];
    if (!parts) throw new Error("可见行超过 10 万个区间，请缩小前后文或减少勾选");
    for (const part of parts) {
      ranges.push(part);
      count += part[1] - part[0] + 1;
    }
  }
  return { ranges, count };
}

/** Report overflow without expanding a multi-million-line result. Never
 * silently retain only the first N hits. Existing bookmarks are included. */
export function addQueryMarks(existing: number[], matches: RowIndex): number[] {
  const extra = matches.length - existing.filter(line => matches.has(line - 1)).length;
  if (extra + existing.length > BOOKMARKS_PER_DOC_MAX) {
    throw new Error(`合计 ${(extra + existing.length).toLocaleString()} 条，超过 ${BOOKMARKS_PER_DOC_MAX} 条上限。请缩小查询范围`);
  }
  return cleanBookmarks([...existing, ...Array.from({ length: matches.length }, (_, i) => matches.at(i) + 1)]);
}

/** Copy from an immutable editor snapshot, with the same line numbering
 * and UTF-8 byte limit as the read-only record selection command. */
export function editorText(
  doc: Text, selected: BookmarkRange, numbered: boolean, separator = "\n", limit = MAX_TEXT,
): string {
  const tooLong = () => new Error("结果超过 16 MiB，请缩小范围");
  if (selected.count - 1 > limit) throw tooLong();
  const encoder = new TextEncoder();
  let bytes = 0;
  const result: string[] = [];
  // Work in blocks to bound replace() match arrays even for millions of
  // empty lines. A line lookup references CodeMirror's existing string.
  for (const [start, end] of selected.ranges) {
    for (let pos = start; pos <= end; pos += 4096) {
      const stop = Math.min(end, pos + 4095);
      const first = doc.line(pos + 1).from;
      const last = doc.line(stop + 1).to;
      if (result.length) bytes += separator.length;
      let n = pos + 1;
      const minPrefix = numbered ? (stop - pos + 1) * (String(n).length + 1) : 0;
      if (last - first + minPrefix > limit - bytes) throw tooLong();
      let text = doc.sliceString(first, last);
      if (numbered) text = `${n}\t` + text.replace(/\n/g, () => `${separator}${++n}\t`);
      else if (separator !== "\n") text = text.replaceAll("\n", separator);
      bytes += encoder.encode(text).length;
      if (bytes > limit) throw tooLong();
      result.push(text);
    }
  }
  return result.join(separator);
}
