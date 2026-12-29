import { transformRows, type LineOp, type RowTransform } from "./editorops";
import type { TextSlice } from "./text-job";

export function changedRows(lines: string[], op: LineOp): RowTransform | null {
  const result = transformRows(lines, op);
  return lines.length === result.lines.length && lines.every((line, i) => line === result.lines[i])
    ? null : result;
}

/** A permutation or filter needs only the destination index of each old
 * row. Return text only for operations that create new strings. */
export interface LineResult {
  index: number;
  size: number;
  targets: Int32Array | null;
  text?: string;
  review?: ReviewOffsets;
}

export interface ReviewOffsets {
  different: Uint32Array;
  omitted: Uint32Array;
}

/** Position-by-position differences and actual removals tell two different
 * stories after filtering. Build both indexes off the UI thread, on demand. */
function reviewOffsets(before: string[], { lines, targets }: RowTransform): ReviewOffsets {
  const omitted = new Uint32Array(before.length - lines.length);
  const different = new Uint32Array(before.length);
  const seen = omitted.length ? new Uint8Array(lines.length) : null;
  let diff = 0, removed = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== lines[i]) different[diff++] = i;
    if (seen && targets) {
      const target = targets[i];
      if (target < 0 || seen[target]) omitted[removed++] = i;
      else seen[target] = 1;
    }
  }
  return { different: diff < before.length / 2 ? different.slice(0, diff) : different.subarray(0, diff), omitted };
}

export type LineRequest = LineOp | { preview: LineOp };

export function transformSlices(slices: Iterable<TextSlice>, request: LineRequest): LineResult[] {
  const op = typeof request === "string" ? request : request.preview;
  const results: LineResult[] = [];
  let index = 0;
  for (const { text } of slices) {
    const before = text.split("\n");
    const result = changedRows(before, op);
    if (result) {
      const { lines, targets } = result;
      const entry: LineResult = { index, size: lines.length, targets };
      if (!targets || op === "join") entry.text = lines.join("\n");
      if (typeof request !== "string") entry.review = reviewOffsets(before, result);
      results.push(entry);
    }
    index++;
  }
  return results;
}
