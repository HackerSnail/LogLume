import type { CanViewIndex } from "./canseries";
import type { FrameJson, SignalValueJson } from "./ipc";

export interface TraceSource {
  index: Pick<CanViewIndex, "rows" | "previous">;
  count: number;
  lastIndex: number;
  selected: number;
}

export interface Channel {
  key: string;
  label: string;
  unit: string;
  signal?: number;
  signalName?: string;
  floatType?: SignalValueJson["floatType"];
  byte?: number;
}

export interface TraceSeries {
  field: Channel;
  values: Float64Array;
}

export interface Group {
  source: TraceSource;
  /** Offsets into the filtered table, in file order. Frame payloads stay there. */
  rows: Uint32Array;
  cursor: number;
  channels: Channel[];
  timeIssue?: string;
}

export interface Span { lo: number; hi: number }

export function frameAt(group: Group, at: number): FrameJson {
  return group.source.index.rows[group.rows[at]];
}

export function signalAt(frame: FrameJson, definition: number): SignalValueJson | undefined {
  const signals = frame.signals;
  if (definition < signals.length && (signals[definition].dbcIndex ?? definition) === definition) {
    return signals[definition];
  }
  // Gaps in declaration order can only move a signal to an earlier slot.
  for (let i = 0; i < Math.min(signals.length, definition); i++) {
    if (signals[i].dbcIndex === definition) return signals[i];
  }
  return undefined;
}

const breathe = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Walk just the selected group via the existing previous-frame chain. The
 * captured count and tail are fixed, even while more batches arrive. */
export async function collectGroup(source: TraceSource, abort: AbortSignal): Promise<Group> {
  abort.throwIfAborted();
  const { count, index, selected } = source;
  const rows = new Uint32Array(count);
  const signals = new Map<number, SignalValueJson>();
  let bytes = 0, cursor = 0, row = source.lastIndex, missing = 0, reversals = 0;
  let next: number | undefined;
  let yieldAt = performance.now() + 8;
  for (let i = count - 1; i >= 0; i--) {
    const f = index.rows[row];
    if (!f) throw new Error("报文已变化，请重新打开趋势图");
    if (row === selected) cursor = i;
    rows[i] = row;
    bytes = Math.max(bytes, f.dataHex.length / 2);
    for (let j = 0; j < f.signals.length; j++) {
      const sig = f.signals[j], definition = sig.dbcIndex ?? j;
      if (!signals.has(definition)) signals.set(definition, sig);
    }
    const ts = f.timestampMs;
    if (ts === undefined || !Number.isFinite(ts)) missing++;
    else if (next !== undefined && ts > next) reversals++;
    next = ts;
    row = index.previous[row];
    if ((i & 4095) === 0 && performance.now() > yieldAt) {
      await breathe();
      abort.throwIfAborted();
      yieldAt = performance.now() + 8;
    }
  }
  if (!count) throw new Error("没有可显示的帧");
  const names = new Set<string>(), duplicate = new Set<string>();
  for (const sig of signals.values()) {
    if (names.has(sig.name)) duplicate.add(sig.name);
    names.add(sig.name);
  }
  const channels: Channel[] = [];
  for (const [pos, sig] of Array.from(signals).sort((a, b) => a[0] - b[0])) {
    const label = sig.name + (duplicate.has(sig.name) ? `（定义 ${pos + 1}）` : "");
    channels.push({ key: "s" + pos, signal: pos, signalName: sig.name, floatType: sig.floatType, label, unit: sig.unit });
  }
  for (let i = 0; i < bytes; i++) channels.push({ key: "b" + i, label: "字节 " + i, byte: i, unit: "" });
  channels.push({ key: "interval", label: "相邻帧间隔", unit: "ms" }, { key: "dlc", label: "DLC", unit: "" });
  const issues: string[] = [];
  if (missing) issues.push(`缺少时间戳 ${missing} 帧`);
  if (reversals) issues.push(`时间倒退 ${reversals} 次`);
  if (!issues.length) {
    const duration = index.rows[rows[count - 1]].timestampMs! - index.rows[rows[0]].timestampMs!;
    if (count === 1) issues.push("仅一帧");
    else if (!duration) issues.push("时间戳全部相同");
    else if (!Number.isFinite(duration)) issues.push("时间跨度超出范围");
  }
  return { source, rows, cursor, channels, timeIssue: issues.join("，") || undefined };
}

/** In the ordinary ns-aligned range, subtract integer ns before converting
 * back to ms. Fall back to doubles for finer inputs and long epoch stamps. */
export function timeDelta(now?: number, before?: number): number {
  if (now === undefined || before === undefined) return NaN;
  const a = Math.round(now * 1e6), b = Math.round(before * 1e6);
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && Number.isSafeInteger(a - b) &&
      a / 1e6 === now && b / 1e6 === before) return (a - b) / 1e6;
  return now - before;
}

export function valueAt(group: Group, field: Channel, i: number): number {
  const f = frameAt(group, i);
  if (field.signal !== undefined) return signalAt(f, field.signal)?.physical ?? NaN;
  if (field.byte !== undefined) {
    const offset = field.byte * 2;
    return offset + 2 <= f.dataHex.length ? Number.parseInt(f.dataHex.slice(offset, offset + 2), 16) : NaN;
  }
  if (field.key === "dlc") return f.dlc;
  const before = i ? frameAt(group, i - 1).timestampMs : undefined;
  const dt = timeDelta(f.timestampMs, before);
  return dt >= 0 ? dt : NaN;
}

export async function readValues(group: Group, field: Channel, abort: AbortSignal): Promise<Float64Array> {
  abort.throwIfAborted();
  const values = new Float64Array(group.rows.length);
  let yieldAt = performance.now() + 8;
  for (let i = 0; i < values.length; i++) {
    const v = valueAt(group, field, i);
    values[i] = Number.isFinite(v) ? v : NaN;
    if ((i & 8191) === 0 && performance.now() > yieldAt) {
      await breathe();
      abort.throwIfAborted();
      yieldAt = performance.now() + 8;
    }
  }
  return values;
}

export function fullSpan(length: number): Span {
  return { lo: 0, hi: length - 1 };
}

/** The zoom anchor stays fixed until the window meets an edge. */
export function zoomSpan(span: Span, length: number, anchor: number, factor: number): Span {
  const n = span.hi - span.lo + 1;
  const size = Math.min(length, Math.max(2, Math.round(n * factor)));
  const ratio = n > 1 ? (Math.max(span.lo, Math.min(span.hi, anchor)) - span.lo) / (n - 1) : .5;
  const lo = Math.max(0, Math.min(length - size, Math.round(anchor - ratio * (size - 1))));
  return { lo, hi: lo + size - 1 };
}

export function slideSpan(span: Span, length: number, delta: number): Span {
  const offset = Math.min(length - 1 - span.hi, Math.max(-span.lo, delta));
  return { lo: span.lo + offset, hi: span.hi + offset };
}

export function traceAxis(group: Group, span: Span, time: boolean) {
  const { lo, hi } = span;
  const first = frameAt(group, 0).timestampMs ?? 0;
  const at = (i: number) => frameAt(group, i).timestampMs! - first;
  const timed = time && !group.timeIssue && at(hi) > at(lo);
  const coordinate = timed ? at : (i: number) => i + 1;
  const start = coordinate(lo), end = coordinate(hi);
  const fraction = (i: number) => lo === hi ? .5 : (coordinate(i) - start) / (end - start);
  const nearest = (x: number) => {
    if (x <= 0 || hi === lo) return lo;
    if (x >= 1) return hi;
    if (!timed) return Math.round(lo + x * (hi - lo));
    const t = start + x * (end - start);
    let a = lo, b = hi;
    while (a < b) {
      const mid = Math.floor((a + b) / 2);
      if (coordinate(mid) < t) a = mid + 1;
      else b = mid;
    }
    return a > lo && t - coordinate(a - 1) <= coordinate(a) - t ? a - 1 : a;
  };
  return { timed, start, end, fraction, nearest };
}

export type TraceAxis = ReturnType<typeof traceAxis>;

export interface Pixel {
  first: number;
  last: number;
  low: number;
  high: number;
  gap: boolean;
  gapAt: number;
}

export interface Envelope {
  pixels: Pixel[];
  count: number;
  mean: number;
  low: number;
  high: number;
  gap: number;
}

/** O(view width) drawing data, preserving even a one-sample transient.
 * If a pixel contains gaps, draw its extrema as unconnected samples. */
export function envelope(values: Float64Array, span: Span, axis: TraceAxis, width: number): Envelope {
  const pixels: Pixel[] = [];
  let lastColumn = -1, bucket!: Pixel;
  let count = 0, mean = 0, low = -1, high = -1, gap = -1;
  const resolution = Math.max(1, Math.floor(width) - 1);
  for (let i = span.lo; i <= span.hi; i++) {
    const column = Math.round(resolution * axis.fraction(i));
    if (column !== lastColumn) {
      bucket = { first: -1, last: -1, low: -1, high: -1, gap: false, gapAt: -1 };
      pixels.push(bucket);
      lastColumn = column;
    }
    const v = values[i];
    if (!Number.isFinite(v)) {
      bucket.gap = true;
      bucket.gapAt = i;
      if (gap === -1) gap = i;
      continue;
    }
    if (bucket.first < 0) bucket.first = bucket.low = bucket.high = i;
    bucket.last = i;
    if (v < values[bucket.low]) bucket.low = i;
    if (v > values[bucket.high]) bucket.high = i;
    if (low < 0 || v < values[low]) low = i;
    if (high < 0 || v > values[high]) high = i;
    count++;
    const diff = v - mean;
    mean += Number.isFinite(diff) ? diff / count : v / count - mean / count;
  }
  return { pixels, count, mean: count ? mean : NaN, low, high, gap };
}

export function yFraction(v: number, min: number, max: number): number {
  if (min === max) return .5;
  if (!Number.isFinite(max - min)) return (max / 2 - v / 2) / (max / 2 - min / 2);
  return (max - v) / (max - min);
}

/** Human-readable axis labels only. Copy and inspection retain the actual values. */
export function compactNumber(v: number, digits = 6): string {
  if (!Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  const rounded = v.toPrecision(digits);
  return Number.isFinite(Number(rounded)) ? String(Number(rounded)) : rounded;
}

export function valueText(group: Group, field: Channel, i: number, n: number): string {
  const f = frameAt(group, i);
  if (field.signal !== undefined) {
    const s = signalAt(f, field.signal);
    if (!s) return "缺少信号";
    if (!Number.isFinite(n)) return s.rawFloat && /^(?:NaN|-?inf)$/.test(s.rawFloat) ? s.rawFloat : "物理值无效";
    const label = s.enumMissing ? "枚举未定义" : s.enumText === "" ? "枚举空文本" : s.enumText;
    return [String(n), field.unit, label].filter(Boolean).join(" ");
  }
  if (!Number.isFinite(n)) return field.byte === undefined ? "间隔不可用" : "缺少字节";
  if (field.byte !== undefined) return `${n} · 0x${f.dataHex.slice(field.byte * 2, field.byte * 2 + 2)}`;
  return field.unit ? `${compactNumber(n, 12)} ${field.unit}` : String(n);
}
