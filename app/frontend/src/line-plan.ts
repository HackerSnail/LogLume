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
}

export function transformSlices(slices: Iterable<TextSlice>, op: LineOp): LineResult[] {
  const results: LineResult[] = [];
  let index = 0;
  for (const { text } of slices) {
    const result = changedRows(text.split("\n"), op);
    if (result) {
      const { lines, targets } = result;
      const entry: LineResult = { index, size: lines.length, targets };
      if (!targets || op === "join") entry.text = lines.join("\n");
      results.push(entry);
    }
    index++;
  }
  return results;
}
