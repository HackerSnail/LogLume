import type { Text } from "@codemirror/state";
import { workerLineEdit, type LineScope } from "./line-edit";
import type { LineResult } from "./line-plan";

export type ReviewMode = "all" | "different" | "omitted";
type Counts = Record<ReviewMode, number>;

interface Part {
  start: Counts;
  first: number;
  next: number;
  size: number;
  result?: LineResult;
}

export const PAGE_ROWS = 40;

/** Resolve a page without flattening the edited document. Unchanged blocks
 * have no worker result and still contribute to the complete side-by-side view. */
export function lineReview(scope: LineScope, results: readonly LineResult[]) {
  const plan = workerLineEdit(scope, results);
  const counts: Counts = { all: 0, different: 0, omitted: 0 };
  const parts: Part[] = [];
  let cursor = 0;
  for (let i = 0; i < scope.inputs.length; i++) {
    const { first, last } = scope.inputs[i];
    const count = last - first + 1;
    const result = plan && results[cursor]?.index === i ? results[cursor++] : undefined;
    parts.push({ start: { ...counts }, first, next: first - counts.omitted, size: result?.size ?? count, result });
    counts.all += count;
    counts.different += result?.review?.different.length ?? 0;
    counts.omitted += result?.review?.omitted.length ?? 0;
  }
  const after = plan?.next ?? scope.state.doc;

  function row(mode: ReviewMode, index: number) {
    let low = 0, high = parts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (parts[mid].start[mode] <= index) low = mid;
      else high = mid;
    }
    const { start, first, next, result, size } = parts[low];
    const ordinal = index - start[mode];
    const offset = mode === "all" ? ordinal : result!.review![mode][ordinal];
    const dest = mode === "omitted" ? result!.targets![offset] : offset;
    const before = scope.state.doc.line(first + offset);
    const target = dest >= 0 && dest < size ? after.line(next + dest) : null;
    return { before, target, changed: mode === "omitted" || before.text !== target?.text };
  }
  function page(mode: ReviewMode, number: number) {
    const start = Math.max(0, Math.trunc(number) - 1) * PAGE_ROWS;
    const size = Math.min(PAGE_ROWS, counts[mode] - start);
    return Array.from({ length: Math.max(0, size) }, (_, i) => row(mode, start + i));
  }
  return { plan, counts, after, page };
}

export type LineReview = ReturnType<typeof lineReview>;

export function lineSample(text: string, showSpace: boolean) {
  if (!text) return "";
  if (text.length > 400) {
    const end = /[\uD800-\uDBFF]/.test(text[239]) ? 239 : 240;
    const start = /[\uDC00-\uDFFF]/.test(text[text.length - 160]) ? text.length - 159 : text.length - 160;
    text = text.slice(0, end) + "…" + text.slice(start);
  }
  return showSpace ? text.replace(/ /g, "·").replace(/\t/g, "→").replace(/　/g, "□") : text;
}

export function draftText(doc: Text) {
  const max = 16 * 1024 * 1024;
  const message = "生成副本限 16 MiB，可应用后另存为";
  if (doc.length > max) throw new Error(message);
  const text = doc.toString();
  if (new TextEncoder().encode(text).length > max) throw new Error(message);
  return text;
}
