// CanPanel view-filter engine (spec §7.4). Pure predicate over decoded frames:
// it never mutates the input array or its frame objects, and an unset axis is
// simply not applied. All active axes combine with AND. This is the headless,
// fully-testable half of the filter; the toolbar lives in canfields.ts.

import type { FrameJson } from "./ipc";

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
  /** Signal condition: only active together with `signalOp` + `signalValue`. */
  signalName?: string;
  signalOp?: ">" | "<" | ">=" | "<=" | "==";
  signalValue?: number;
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

function matchesSignal(frame: FrameJson, f: CanFilter): boolean {
  if (f.signalName === undefined || f.signalOp === undefined || f.signalValue === undefined) {
    return true;
  }
  const hit = frame.signals.find((s) => s.name === f.signalName);
  if (hit?.physical == null || !Number.isFinite(hit.physical)) return false;
  switch (f.signalOp) {
    case ">":
      return hit.physical > f.signalValue;
    case "<":
      return hit.physical < f.signalValue;
    case ">=":
      return hit.physical >= f.signalValue;
    case "<=":
      return hit.physical <= f.signalValue;
    case "==":
      // Same bit-exact comparison as the exporter's SignalOp::Eq.
      return Object.is(hit.physical, f.signalValue);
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
  for (const field of ["signalValue", "timeFromMs", "timeToMs"] as const) {
    if (!read(field)) continue;
    const n = Number(read(field));
    if (!Number.isFinite(n)) {
      return { field, message: field === "signalValue" ? "信号值请填有效数字" : "时间请填毫秒数" };
    }
    f[field] = n;
  }
  if (f.timeFromMs !== undefined && f.timeToMs !== undefined && f.timeFromMs > f.timeToMs) {
    return { field: "timeToMs", message: "结束时间不能早于起始时间" };
  }
  const name = read("signalName");
  if (name || f.signalValue !== undefined) {
    if (!name || f.signalValue === undefined) {
      return { field: name ? "signalValue" : "signalName", message: "请同时填写信号名和比较值" };
    }
    f.signalName = name;
    const op = read("signalOp") || ">";
    if (op !== ">" && op !== "<" && op !== ">=" && op !== "<=" && op !== "==") {
      return { field: "signalOp", message: "请选择信号比较方式" };
    }
    f.signalOp = op;
  }
  return { filter: f };
}
