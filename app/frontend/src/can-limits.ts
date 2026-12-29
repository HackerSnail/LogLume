import { frameAt, timeDelta, type Span } from "./can-trace-data";
import type { TraceRange } from "./can-trace-export";

export interface Limits {
  lower?: number;
  upper?: number;
  minFrames?: number;
  minMs?: number;
  maxGapMs?: number;
}

interface RunFilters { minFrames?: string; minMs?: string; maxGapMs?: string }
export interface LimitsOverlay {
  limits: Limits;
  span: Span;
  selected?: Span;
}

export function readLimits(low: string, high: string, filters: RunFilters = {}): Limits {
  const parse = (input: string, name: string) => {
    const text = input.trim();
    if (!text) return;
    const value = Number(text);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) || !Number.isFinite(value) ||
        (value === 0 && /[1-9]/.test(text.split(/[eE]/, 1)[0]))) {
      throw new Error(name + "需要有效的有限十进制数");
    }
    return value;
  };
  const lower = parse(low, "下限"), upper = parse(high, "上限");
  if (lower === undefined && upper === undefined) throw new Error("请至少填写一个界限");
  if (lower !== undefined && upper !== undefined && lower > upper) throw new Error("下限不能高于上限");
  const limits: Limits = { lower, upper };
  const frames = filters.minFrames?.trim();
  if (frames) {
    const n = Number(frames);
    if (!/^\d+$/.test(frames) || !Number.isSafeInteger(n) || n < 1) throw new Error("连续帧数需要正整数");
    limits.minFrames = n;
  }
  for (const [key, name] of [["minMs", "最短跨度"], ["maxGapMs", "最大间隔"]] as const) {
    const value = parse(filters[key] ?? "", name);
    if (value === undefined) continue;
    if (value < 0) throw new Error(name + "不能小于 0 ms");
    limits[key] = value;
  }
  return limits;
}

export interface Excursion extends Span {
  peak: number;
  below: boolean;
  elapsed?: number;
  issue?: string;
}

const PAGE = 1024;
const MISSING = 1, REVERSED = 2, OVERFLOW = 4;

/** Keep four indices/flags per run in fixed-size pages. Even a signal that
 * alternates between extremes every frame doesn't need one object per row. */
export class Excursions {
  private pages: Uint32Array[] = [];
  count = 0;
  below = 0;
  above = 0;
  missing = 0;
  unknownTime = 0;
  excluded = 0;
  excludedFrames = 0;
  excludedClock = 0;
  splits = 0;
  longest = -1;
  private duration = -1;

  constructor(readonly range: TraceRange, readonly limits: Limits) {}

  add(lo: number, hi: number, peak: number, flags: number) {
    const { group } = this.range;
    const dt = timeDelta(frameAt(group, hi).timestampMs, frameAt(group, lo).timestampMs);
    if (!flags && !Number.isFinite(dt)) flags |= OVERFLOW;
    // Apply both criteria to whole runs, before assigning a page, ordinal or
    // longest-run marker. An explicit zero still requires a usable clock.
    const n = hi - lo + 1;
    const { lower, minMs, minFrames } = this.limits;
    const noClock = minMs !== undefined && flags !== 0;
    if (n < (minFrames ?? 1) || noClock || (minMs !== undefined && dt < minMs)) {
      this.excluded++;
      this.excludedFrames += n;
      if (noClock) this.excludedClock++;
      return;
    }
    if (lower !== undefined && this.range.values[peak] < lower) this.below += n;
    else this.above += n;
    if (flags) this.unknownTime++;
    else if (dt > this.duration) {
      this.duration = dt;
      this.longest = this.count;
    }
    const pos = this.count % PAGE * 4;
    if (pos === 0) this.pages.push(new Uint32Array(PAGE * 4));
    const page = this.pages[this.pages.length - 1];
    page[pos] = lo;
    page[pos + 1] = hi;
    page[pos + 2] = peak;
    page[pos + 3] = flags;
    this.count++;
  }

  at(index: number): Excursion {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) throw new Error("越界段序号无效");
    const page = this.pages[Math.floor(index / PAGE)];
    const pos = index % PAGE * 4;
    const lo = page[pos], hi = page[pos + 1], peak = page[pos + 2], flags = page[pos + 3];
    const { values, group } = this.range;
    const below = this.limits.lower !== undefined && values[peak] < this.limits.lower;
    const elapsed = flags ? undefined : timeDelta(frameAt(group, hi).timestampMs, frameAt(group, lo).timestampMs);
    const issue = flags & MISSING ? "缺少时间戳" : flags & REVERSED ? "时间倒退" : flags & OVERFLOW ? "时间跨度过大" : undefined;
    return { lo, hi, peak, below, elapsed, issue };
  }

  /** Prefer the excursion containing the current frame, then the next one. */
  near(cursor: number) {
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid).hi < cursor) lo = mid + 1;
      else hi = mid;
    }
    return lo === this.count ? this.count - 1 : lo;
  }
}

/** Work on the captured readings in order, never on downsampled plot pixels.
 * With a gap limit, require a comparable clock for each adjacent pair. */
export async function scanLimits(range: TraceRange, limits: Limits, signal: AbortSignal): Promise<Excursions> {
  signal.throwIfAborted();
  const { group, values, span } = range;
  const result = new Excursions(range, limits);
  const lower = limits.lower ?? -Infinity, upper = limits.upper ?? Infinity;
  let direction = 0, start = 0, peak = 0, flags = 0, previous = NaN;
  let yieldAt = performance.now() + 8;
  for (let i = span.lo; i <= span.hi; i++) {
    const v = values[i];
    const side = !Number.isFinite(v) ? 0 : v < lower ? -1 : v > upper ? 1 : 0;
    const now = side ? frameAt(group, i).timestampMs ?? NaN : NaN;
    let split = false;
    if (side && direction === side && limits.maxGapMs !== undefined) {
      const gap = timeDelta(now, previous);
      split = !Number.isFinite(gap) || gap < 0 || gap > limits.maxGapMs;
      if (split) result.splits++;
    }
    if (side !== direction || split) {
      if (direction) result.add(start, i - 1, peak, flags);
      direction = side;
      start = peak = i;
      flags = 0;
      previous = NaN;
    }
    if (side) {
      if (side < 0 ? v < values[peak] : v > values[peak]) peak = i;
      if (!Number.isFinite(now)) flags |= MISSING;
      else if (now < previous) flags |= REVERSED;
      previous = now;
    } else if (!Number.isFinite(v)) result.missing++;
    if ((i & 4095) === 0 && performance.now() > yieldAt) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
      yieldAt = performance.now() + 8;
    }
  }
  if (direction) result.add(start, span.hi, peak, flags);
  return result;
}
