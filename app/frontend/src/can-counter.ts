import { frameAt, signalAt, timeDelta, type Channel, type Group, type Span } from "./can-trace-data";
import type { DbcSignal } from "./dbc-model";

export interface CounterRange { group: Group; field: Channel; span: Span }
export interface CounterSettings {
  start: bigint;
  modulus: bigint;
  step: bigint;
  maxGapMs?: number;
  bits?: { offset: number; width: number };
}

export interface CounterInput {
  start: string;
  modulus: string;
  step: string;
  maxGapMs?: string;
  offset?: string;
  width?: string;
}

const U64 = 1n << 64n;
const MIN = -(1n << 63n);
const magnitude = (x: bigint) => x >= 0n ? x : -x;

export function counterBounds(signal: Pick<DbcSignal, "length" | "kind">) {
  if (signal.kind !== "i" && signal.kind !== "u") throw new Error("浮点信号不能用作计数器");
  if (!Number.isInteger(signal.length) || signal.length < 1 || signal.length > 64) throw new Error("DBC 位宽无效");
  const modulus = 1n << BigInt(signal.length);
  return { start: signal.kind === "i" ? -(modulus / 2n) : 0n, modulus };
}

export function readCounter(input: CounterInput): CounterSettings {
  function integer(text: string, label: string) {
    if (!/^[+-]?\d{1,20}$/.test(text.trim())) throw new Error(label + "需要十进制整数");
    return BigInt(text.trim());
  }
  const start = integer(input.start, "起始值");
  const modulus = integer(input.modulus, "模数");
  const step = integer(input.step, "步长");
  if (modulus < 2n || modulus > U64) throw new Error("模数须为 2 至 18446744073709551616");
  if (start < MIN || start + modulus > U64) throw new Error("计数范围超出了 64 位原始值");
  if (step === 0n || magnitude(step) >= modulus) throw new Error("步长不能为 0，且绝对值须小于模数");
  const settings: CounterSettings = { start, modulus, step };
  if (input.offset !== undefined || input.width !== undefined) {
    const offset = Number(integer(input.offset ?? "", "起始位"));
    const width = Number(integer(input.width ?? "", "位宽"));
    if (offset < 0 || width < 1 || offset + width > 8) throw new Error("位段须在字节位 0 至 7 内，位宽至少为 1");
    if (start < 0n || start + modulus > (1n << BigInt(width))) throw new Error("计数范围超出了所选字节位段");
    settings.bits = { offset, width };
  }
  const text = input.maxGapMs?.trim();
  if (text) {
    const gap = Number(text);
    if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) || !Number.isFinite(gap) ||
        (gap === 0 && /[1-9]/.test(text.split(/[eE]/, 1)[0]))) throw new Error("最大间隔需要非负毫秒数");
    settings.maxGapMs = gap;
  }
  return settings;
}

export const counterLabels = {
  start: "起始", ok: "正常", wrap: "正常回绕", repeat: "重复", jump: "跳号",
  missing: "缺值", outside: "超出范围", gap: "时间中断",
};
export type CounterKind = keyof typeof counterLabels;
export type CounterFilter = CounterKind | "issues" | "mismatch" | "all";
const kinds = Object.keys(counterLabels) as CounterKind[];
const codes = Object.fromEntries(kinds.map((key, i) => [key, i])) as Record<CounterKind, number>;

export function isCounter(field: Channel) {
  return field.byte !== undefined || (field.signal !== undefined && !field.floatType);
}

function counterValue(range: CounterRange, settings: CounterSettings, index: number): bigint | undefined {
  const { field, group } = range;
  const frame = frameAt(group, index);
  if (field.byte !== undefined) {
    const pos = 2 * field.byte;
    if (frame.dataHex.length < pos + 2) return;
    const byte = Number.parseInt(frame.dataHex.slice(pos, pos + 2), 16);
    if (!Number.isInteger(byte)) return;
    const bits = settings.bits;
    return BigInt(bits ? (byte >> bits.offset) & ((1 << bits.width) - 1) : byte);
  }
  const value = signalAt(frame, field.signal!);
  if (!value) return;
  if (value.floatType) throw new Error("计数器只支持整数原始值和字节");
  if (value.rawExact !== undefined) return BigInt(value.rawExact);
  if (!Number.isSafeInteger(value.raw)) throw new Error("计数器缺少精确的整数原始值");
  return BigInt(value.raw);
}

function expectedValue(previous: bigint, settings: CounterSettings) {
  const { start, step, modulus } = settings;
  const next = previous + step;
  return next < start ? next + modulus : next >= start + modulus ? next - modulus : next;
}

function interrupted(ms: number, max?: number) {
  return max !== undefined && (!Number.isFinite(ms) || ms < 0 || ms > max);
}

export class CounterReport {
  // One byte per captured sample. Read the original values and source locations
  // only for the visible page or a batch requested by the exporter.
  private states: Uint8Array;
  readonly totals = { start: 0, ok: 0, wrap: 0, repeat: 0, jump: 0, missing: 0, outside: 0, gap: 0 };

  constructor(readonly range: CounterRange, readonly settings: CounterSettings) {
    this.states = new Uint8Array(range.span.hi - range.span.lo + 1);
  }

  record(index: number, kind: CounterKind) {
    this.states[index - this.range.span.lo] = codes[kind];
    this.totals[kind]++;
  }

  get compared() { const t = this.totals; return t.ok + t.wrap + t.repeat + t.jump; }

  private matches(kind: CounterKind, filter: CounterFilter) {
    if (filter === "all") return true;
    if (filter === "issues") return kind !== "start" && kind !== "ok" && kind !== "wrap";
    if (filter === "mismatch") return kind === "repeat" || kind === "jump";
    return filter === kind;
  }

  count(filter: CounterFilter) {
    return kinds.reduce((n, key) => n + (this.matches(key, filter) ? this.totals[key] : 0), 0);
  }

  async select(filter: CounterFilter, signal: AbortSignal): Promise<Uint32Array> {
    signal.throwIfAborted();
    const accepted = kinds.map(kind => this.matches(kind, filter));
    const rows = new Uint32Array(this.count(filter));
    if (!rows.length) return rows;
    let next = performance.now() + 8;
    for (let i = 0, at = 0; i < this.states.length; i++) {
      if (accepted[this.states[i]]) rows[at++] = this.range.span.lo + i;
      if ((i & 16383) === 0 && performance.now() >= next) {
        await new Promise<void>(done => setTimeout(done, 0));
        signal.throwIfAborted();
        next = performance.now() + 8;
      }
    }
    return rows;
  }

  at(index: number) {
    const { range, settings } = this;
    const { span, group } = range;
    if (!Number.isInteger(index) || index < span.lo || index > span.hi) throw new Error("计数检查帧序号无效");
    const kind = kinds[this.states[index - span.lo]];
    const frame = frameAt(group, index);
    const before = index > span.lo ? frameAt(group, index - 1) : undefined;
    const ms = timeDelta(frame.timestampMs, before?.timestampMs);
    const previous = before ? counterValue(range, settings, index - 1) : undefined;
    const value = counterValue(range, settings, index);
    const compared = kind === "ok" || kind === "wrap" || kind === "repeat" || kind === "jump";
    const expected = compared ? expectedValue(previous!, settings) : undefined;
    const clock = !before ? "" : !Number.isFinite(ms) ? "时间不可用" : ms < 0 ? "时间倒退" : kind === "gap" ? "超过最大间隔" : "";
    // A count difference is ambiguous after a reset or full cycle. Only give
    // the skipped code count in one cycle for unit steps, never a loss count.
    let skipped: bigint | undefined;
    if (kind === "jump" && magnitude(settings.step) === 1n) {
      const delta = settings.step > 0n ? value! - previous! : previous! - value!;
      skipped = (delta < 0n ? delta + settings.modulus : delta) - 1n;
    }
    return { kind, frame, before, ms, previous, value, expected, clock, skipped };
  }
}

/** Compare in filtered file order. Start fresh at the left edge, after every
 * invalid sample, and on the far side of any requested time discontinuity. */
export async function scanCounter(range: CounterRange, settings: CounterSettings, signal: AbortSignal) {
  signal.throwIfAborted();
  const { span, field, group } = range;
  if (!isCounter(field)) throw new Error("请选择一个字节或 DBC 整数信号");
  const report = new CounterReport(range, settings);
  const end = settings.start + settings.modulus;
  let previous: bigint | undefined, timestamp: number | undefined;
  let next = performance.now() + 8;
  for (let i = span.lo; i <= span.hi; i++) {
    const value = counterValue(range, settings, i);
    const now = frameAt(group, i).timestampMs;
    let kind: CounterKind;
    if (value === undefined || value < settings.start || value >= end) {
      kind = value === undefined ? "missing" : "outside";
      previous = undefined;
    } else {
      if (previous === undefined) kind = "start";
      else if (interrupted(timeDelta(now, timestamp), settings.maxGapMs)) kind = "gap";
      else if (previous === value) kind = "repeat";
      else if (expectedValue(previous, settings) !== value) kind = "jump";
      else {
        const wrapped = settings.step > 0n ? value < previous : value > previous;
        kind = wrapped ? "wrap" : "ok";
      }
      previous = value;
    }
    timestamp = now;
    report.record(i, kind);
    if ((i & 4095) === 0 && performance.now() >= next) {
      await new Promise<void>(done => setTimeout(done, 0));
      signal.throwIfAborted();
      next = performance.now() + 8;
    }
  }
  return report;
}
