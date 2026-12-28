// CanPanel view-filter engine (spec §7.4). Pure predicate over decoded frames:
// it never mutates the input array or its frame objects, and an unset axis is
// simply not applied. All active axes combine with AND. This is the headless,
// fully-testable half of the filter; the toolbar lives in canfields.ts.

import type { FrameJson, SignalValueJson } from "./ipc";

export type FrameKind = "classic" | "fd" | "remote" | "error";

export function frameKind(frame: FrameJson): FrameKind {
  return frame.errorFrame ? "error" : frame.isRemote ? "remote" : frame.isFd ? "fd" : "classic";
}

export interface CanFilter {
  channel?: number;
  frameKind?: FrameKind;
  extended?: boolean;
  /** Uppercase hex with no separators. Only whole bytes may match. */
  dataHex?: string;
  /** Inclusive lower bound on `canId`. */
  idFrom?: number;
  /** Inclusive upper bound on `canId`. `idFrom > idTo` matches nothing. */
  idTo?: number;
  /** Exact message name (frames without a `msgName` are dropped when set). */
  msgName?: string;
  /** Presence checks need just a name. Comparisons have exactly one operand. */
  signalName?: string;
  /** One-based DBC declaration position. Absence matches across branches. */
  signalPosition?: number;
  signalOp?: ">" | "<" | ">=" | "<=" | "==" | "!=" | "present" | "missing" | "nonfinite" | "unmapped";
  signalValue?: number;
  /** Canonical decimal across the IPC boundary, including unsigned 64-bit values. */
  signalRaw?: string;
  signalEnum?: string;
  signalEnumCode?: string;
  /** Inclusive time window on `timestampMs` (frames without one are dropped). */
  timeFromMs?: number;
  timeToMs?: number;
}

export function sameCanFilter(a: CanFilter, b: CanFilter): boolean {
  if (a === b) return true;
  const keys = Object.keys(a) as (keyof CanFilter)[];
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

function matchesId(canId: number, f: CanFilter): boolean {
  if (f.idFrom !== undefined && canId < f.idFrom) return false;
  if (f.idTo !== undefined && canId > f.idTo) return false;
  // Reversed closed range can never hold; short-circuit so it matches nothing.
  if (f.idFrom !== undefined && f.idTo !== undefined && f.idFrom > f.idTo) return false;
  return true;
}

/** Signed magnitude, including -0x80. Never round-trip a raw limit through Number. */
export function signalInteger(text: string): string | undefined {
  const m = /^([+-]?)(0x[0-9a-f]+|[0-9]+)$/i.exec(text.trim());
  if (!m) return;
  const hex = /^0x/i.test(m[2]);
  const digits = m[2].slice(hex ? 2 : 0).replace(/^0+/, "") || "0";
  if (digits.length > (hex ? 16 : 20)) return;
  const n = BigInt(hex ? "0x" + digits : digits) * (m[1] === "-" ? -1n : 1n);
  return n >= -(1n << 63n) && n < 1n << 64n ? String(n) : undefined;
}

/** Compare already-normalized decimal strings. Avoid a BigInt parse per frame. */
function compareInteger(a: string, b: string): number {
  if (a === b) return 0;
  const negative = a.startsWith("-");
  if (negative !== b.startsWith("-")) return negative ? -1 : 1;
  return (negative ? -1 : 1) * ((a.length - b.length) || (a < b ? -1 : 1));
}

export function enumCode(signal: SignalValueJson): string | undefined {
  if (signal.enumText === undefined) return;
  if (signal.floatType) return signal.enumCode;
  return signal.rawExact ?? (Number.isSafeInteger(signal.raw) ? String(signal.raw) : undefined);
}

function matchesSignal(frame: FrameJson, f: CanFilter): boolean {
  const { signalName, signalPosition, signalOp: op } = f;
  if (!op || (signalName === undefined && op !== "nonfinite" && op !== "unmapped")) return true;
  for (let i = 0; i < frame.signals.length; i++) {
    const hit = frame.signals[i];
    if (signalPosition !== undefined && (hit.dbcIndex ?? i) + 1 !== signalPosition) continue;
    if (signalName !== undefined && hit.name !== signalName) continue;
    if (op === "missing") return false;
    if (op === "present") return true;
    if (op === "unmapped") {
      if (hit.enumMissing) return true;
    } else if (op === "nonfinite") {
      if (hit.physical == null || !Number.isFinite(hit.physical)) return true;
    } else if (signalComparison(hit, f, op)) return true;
  }
  return op === "missing";
}

function signalComparison(hit: SignalValueJson, f: CanFilter,
  op: ">" | "<" | ">=" | "<=" | "==" | "!="): boolean {
  const { signalRaw, signalEnum, signalValue } = f;
  if (signalEnum !== undefined) {
    if (hit.enumText === undefined) return false;
    return op === "==" ? hit.enumText === signalEnum : op === "!=" && hit.enumText !== signalEnum;
  }
  let order: number, equal: boolean;
  if (f.signalEnumCode !== undefined || signalRaw !== undefined) {
    const key = f.signalEnumCode !== undefined ? enumCode(hit) :
      hit.rawExact ?? (Number.isSafeInteger(hit.raw) ? String(hit.raw) : undefined);
    if (key === undefined) return false;
    order = compareInteger(key, f.signalEnumCode ?? signalRaw!);
    equal = order === 0;
  } else {
    if (signalValue === undefined || hit.physical == null || !Number.isFinite(hit.physical)) return false;
    order = hit.physical - signalValue;
    equal = Object.is(hit.physical, signalValue);
  }
  switch (op) {
    case ">": return order > 0;
    case "<": return order < 0;
    case ">=": return order >= 0;
    case "<=": return order <= 0;
    case "==": return equal;
    case "!=": return !equal;
  }
}

function matchesTime(frame: FrameJson, f: CanFilter): boolean {
  if (f.timeFromMs === undefined && f.timeToMs === undefined) return true;
  if (frame.timestampMs === undefined) return false;
  if (f.timeFromMs !== undefined && frame.timestampMs < f.timeFromMs) return false;
  if (f.timeToMs !== undefined && frame.timestampMs > f.timeToMs) return false;
  return true;
}

function containsBytes(data: string, needle: string): boolean {
  let pos = data.indexOf(needle);
  while (pos >= 0 && pos % 2 !== 0) pos = data.indexOf(needle, pos + 1);
  return pos >= 0;
}

export function frameMatches(frame: FrameJson, f: CanFilter): boolean {
  return matchesId(frame.canId, f) &&
    (f.channel === undefined || frame.channel === f.channel) &&
    (f.extended === undefined || !!frame.isExtended === f.extended) &&
    (f.frameKind === undefined || frameKind(frame) === f.frameKind) &&
    (f.dataHex === undefined || containsBytes(frame.dataHex, f.dataHex)) &&
    (f.msgName === undefined || frame.msgName === f.msgName) &&
    matchesSignal(frame, f) &&
    matchesTime(frame, f);
}

/** Filter `frames` by `f` without mutating the input or its elements. */
export function applyCanFilter(frames: readonly FrameJson[], f: CanFilter): FrameJson[] {
  return frames.filter((frame) => frameMatches(frame, f));
}

export function groupFilter(f: CanFilter, frame: FrameJson): CanFilter {
  return {
    ...f, idFrom: frame.canId, idTo: frame.canId, channel: frame.channel,
    frameKind: frameKind(frame), extended: !!frame.isExtended,
  };
}

export type CanFilterResult =
  | { filter: CanFilter }
  | { field: string; message: string };

/** Validate the entire row before changing the view or starting an export. */
export function parseCanFilter(values: Record<string, string>): CanFilterResult {
  const f: CanFilter = {};
  const read = (key: string) => values[key]?.trim() ?? "";
  for (const field of ["idFrom", "idTo"] as const) {
    const input = read(field);
    if (!input) continue;
    const n = /^\d+$/.test(input) ? Number(input)
      : /^(?:0x)?[a-f0-9]+$/i.test(input) ? parseInt(input, 16) : NaN;
    if (!Number.isInteger(n) || n > 0x1fffffff) {
      return { field, message: "报文 ID 请填 0 到 0x1FFFFFFF 之间的十进制或十六进制数" };
    }
    f[field] = n;
  }
  if (f.idFrom !== undefined && f.idTo !== undefined && f.idFrom > f.idTo) {
    return { field: "idTo", message: "结束 ID 不能小于起始 ID" };
  }
  const channel = read("channel");
  if (channel) {
    if (!/^\d+$/.test(channel) || Number(channel) > 255) {
      return { field: "channel", message: "通道请填 0 到 255 之间的整数" };
    }
    f.channel = Number(channel);
  }
  const kind = read("frameKind");
  if (kind === "classic" || kind === "fd" || kind === "remote" || kind === "error") f.frameKind = kind;
  if (read("extended")) f.extended = read("extended") === "extended";
  const data = read("dataHex").replace(/^0x/i, "");
  if (read("dataHex")) {
    const bytes = data.split(/[\s:.,-]+/);
    if (bytes.some((s) => !/^(?:[a-f0-9]{2})+$/i.test(s)) || bytes.join("").length > 128) {
      return { field: "dataHex", message: "数据请填 1 到 64 个十六进制字节，例如 DE AD BE EF" };
    }
    f.dataHex = bytes.join("").toUpperCase();
  }
  if (read("msgName")) f.msgName = read("msgName");
  for (const field of ["timeFromMs", "timeToMs"] as const) {
    if (!read(field)) continue;
    const n = Number(read(field));
    if (!Number.isFinite(n)) {
      return { field, message: "时间请填毫秒数" };
    }
    f[field] = n;
  }
  if (f.timeFromMs !== undefined && f.timeToMs !== undefined && f.timeFromMs > f.timeToMs) {
    return { field: "timeToMs", message: "结束时间不能早于起始时间" };
  }
  const name = read("signalName");
  const position = read("signalPosition");
  if (position) {
    if (!/^\d+$/.test(position) || !Number.isSafeInteger(Number(position)) || Number(position) < 1) {
      return { field: "signalPosition", message: "信号定义序号从 1 开始，留空可匹配全部同名定义" };
    }
    if (!name) return { field: "signalName", message: "指定定义序号时请同时填写信号名称" };
    f.signalPosition = Number(position);
  }
  const mode = read("signalKind") || "physical";
  if (mode === "nonfinite" || mode === "unmapped") {
    if (name) f.signalName = name;
    f.signalOp = mode;
    return { filter: f };
  }
  const presence = mode === "present" || mode === "missing";
  const value = mode === "enum" ? values.signalValue ?? "" : read("signalValue");
  if (!name && !value && !presence) return { filter: f };
  if (presence) {
    if (!name) return { field: "signalName", message: "请填写信号名称" };
    return { filter: { ...f, signalName: name, signalOp: mode } };
  }
  if (!value) return { field: "signalValue", message: "请填写信号比较值" };
  const op = read("signalOp") || (mode === "enum" ? "==" : ">");
  if (op !== ">" && op !== "<" && op !== ">=" && op !== "<=" && op !== "==" && op !== "!=") {
    return { field: "signalOp", message: "请选择信号比较方式" };
  }
  f.signalOp = op;
  if (mode === "enum") {
    if (op !== "==" && op !== "!=") return { field: "signalOp", message: "枚举仅支持相等或不等" };
    f.signalEnum = value;
  } else if (mode === "raw" || mode === "enumCode") {
    const raw = signalInteger(value);
    const label = mode === "raw" ? "原始值" : "枚举代码";
    if (raw === undefined) return { field: "signalValue", message: label + "请填 64 位整数，支持十进制或 0x 十六进制" };
    if (mode === "raw") f.signalRaw = raw;
    else f.signalEnumCode = raw;
  } else {
    const n = Number(value);
    if (!Number.isFinite(n)) return { field: "signalValue", message: "信号值请填有效数字" };
    f.signalValue = n;
  }
  if (!name) return { field: "signalName", message: "请填写信号名称" };
  f.signalName = name;
  return { filter: f };
}
