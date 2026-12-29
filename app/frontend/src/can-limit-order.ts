import type { Excursion, Excursions } from "./can-limits";

export interface LimitQuery {
  side: "all" | "below" | "above";
  clock: "all" | "valid" | "issue";
  sort: "ordinal" | "elapsed" | "frames" | "peak" | "excess";
  desc: boolean;
}

export const defaultLimits: LimitQuery = { side: "all", clock: "all", sort: "ordinal", desc: false };

export interface LimitOrder {
  // Undefined means every run in its original order, with no index allocation.
  indices?: Uint32Array;
  count: number;
  frames: number;
}

export function excess(report: Excursions, run: Excursion): number {
  const v = report.range.values[run.peak];
  return run.below ? report.limits.lower! - v : v - report.limits.upper!;
}

export const excessText = (n: number) => Number.isFinite(n) ? String(n) : "超出数值范围";

const pause = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const BLOCK = 4096;

/** Sort small blocks natively and merge cooperatively. Keep the original
 * ordinal as a tie breaker in both directions. Unknown times always go last. */
async function sortIndices(
  indices: Uint32Array, compare: (a: number, b: number) => number, signal: AbortSignal,
) {
  let next = performance.now() + 8;
  const n = indices.length;
  for (let i = 0; i < n; i += BLOCK) {
    indices.subarray(i, i + BLOCK).sort(compare);
    if (performance.now() >= next) {
      await pause();
      signal.throwIfAborted();
      next = performance.now() + 8;
    }
  }
  if (n <= BLOCK) return indices;
  let from = indices, to: Uint32Array = new Uint32Array(n);
  for (let width = BLOCK; width < n; width *= 2) {
    for (let start = 0; start < n; start += width * 2) {
      const mid = Math.min(start + width, n), end = Math.min(mid + width, n);
      let a = start, b = mid;
      for (let i = start; i < end; i++) {
        to[i] = b >= end || (a < mid && compare(from[a], from[b]) <= 0) ? from[a++] : from[b++];
        if ((i & (BLOCK - 1)) === 0 && performance.now() >= next) {
          await pause();
          signal.throwIfAborted();
          next = performance.now() + 8;
        }
      }
    }
    [from, to] = [to, from];
  }
  return from;
}

export async function orderExcursions(report: Excursions, query: LimitQuery, signal: AbortSignal): Promise<LimitOrder> {
  signal.throwIfAborted();
  const { side, clock, sort, desc } = query;
  if (side === "all" && clock === "all" && sort === "ordinal" && !desc) {
    return { count: report.count, frames: report.below + report.above };
  }
  const output = new Uint32Array(report.count);
  const keys = sort !== "ordinal" ? new Float64Array(report.count) : undefined;
  let overflow: Map<number, number> | undefined;
  let count = 0, frames = 0, next = performance.now() + 8;
  for (let i = 0; i < report.count; i++) {
    if ((i & (BLOCK - 1)) === 0 && performance.now() >= next) {
      await pause();
      signal.throwIfAborted();
      next = performance.now() + 8;
    }
    const index = sort === "ordinal" && desc ? report.count - 1 - i : i;
    const run = report.at(index);
    if (side !== "all" && (side === "below") !== run.below) continue;
    if (clock !== "all" && (clock === "valid") !== (run.elapsed !== undefined)) continue;
    const size = run.hi - run.lo + 1;
    frames += size;
    output[count++] = index;
    if (!keys) continue;
    if (sort === "frames") keys[index] = size;
    else if (sort === "elapsed") keys[index] = run.elapsed ?? NaN;
    else if (sort === "peak") keys[index] = report.range.values[run.peak];
    else {
      const difference = keys[index] = excess(report, run);
      // Finite opposite-signed endpoints can overflow. Only one side can
      // overflow for ordered bounds, so magnitude breaks those ties exactly.
      if (!Number.isFinite(difference)) {
        (overflow ??= new Map()).set(index, Math.abs(report.range.values[run.peak]));
      }
    }
  }
  const indices = count * 3 < report.count ? output.slice(0, count) : output.subarray(0, count);
  if (!keys || count < 2) return { indices, count, frames };
  const compare = (a: number, b: number) => {
    const x = keys[a], y = keys[b];
    if (Number.isNaN(x)) return Number.isNaN(y) ? a - b : 1;
    if (Number.isNaN(y)) return -1;
    const delta = x === Infinity && y === Infinity ? overflow!.get(a)! - overflow!.get(b)! : x - y;
    return (desc ? -delta : delta) || a - b;
  };
  return { indices: await sortIndices(indices, compare, signal), count, frames };
}
