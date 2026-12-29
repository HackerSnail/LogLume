import { call, runWithProgress, type LineInput } from "./ipc";
import { parseCanFilter, type CanFilter, type FrameKind } from "./canfilter";

export type TimingSource = { kind: "blf"; path: string } |
  { kind: "document"; docId: number; input: LineInput; sourceKind: string; regex?: string };
export type Scope = Pick<CanFilter, "idFrom" | "idTo" | "channel" | "extended" | "frameKind"> &
  { first?: number; last?: number };
export interface TimingOptions { scope: Scope; minUs?: string; maxUs?: string }
export interface TimingInfo {
  sessionId: number;
  decoded: number;
  skipped: number;
  selected: number;
  intervals: number;
  groups: number;
  issues: number;
  missing: number;
  tooShort: number;
  tooLong: number;
  reversals: number;
}
export interface SeriesKey { channel: number; id: number; extended: boolean; kind: FrameKind }
interface Pair { previousLine: number; line: number; us: string }
export interface Group {
  group: number;
  key: SeriesKey;
  frames: number;
  intervals: number;
  meanUs: string | null;
  shortest: Pair | null;
  longest: Pair | null;
  issues: number;
  zeros: number;
  missing: number;
  reversals: number;
  tooShort: number;
  tooLong: number;
  dlcChanges: number;
}
export const issues = { too_short: "过短", too_long: "过长", reversal: "时间倒退", missing_time: "缺时间戳" };
export const kinds = { classic: "CAN", fd: "CAN FD", remote: "远程请求", error: "错误帧" };
export type Issue = keyof typeof issues;
export interface Detail {
  key: SeriesKey;
  previousLine: number | null;
  line: number;
  deltaUs: string | null;
  issue: Issue;
}
export type Sort = "key" | "issues" | "frames" | "longest" | "shortest";
export type Query = { view: "series"; sort: Sort } | { view: "events"; group?: number; issue?: Issue };
export type Page = { view: "series"; total: number; rows: Group[] } |
  { view: "events"; total: number; rows: Detail[] };
export type Progress = (p: { requestId: number; done: number; matched: number; total: number }) => void;
export const pageSize = 100;
export const timing = {
  start(source: TimingSource, options: TimingOptions, progress: Progress, signal: AbortSignal): Promise<TimingInfo> {
    return runWithProgress("can_timing_open", { request: { source, ...options } }, progress, signal);
  },
  page(sessionId: number, query: Query, offset: number, progress: Progress, signal: AbortSignal): Promise<Page> {
    return runWithProgress("can_timing_page", { sessionId, query, offset, limit: pageSize }, progress, signal);
  },
  prepare(sessionId: number, query: Query | import("./can-signal-report-model").SignalQuery, targetPath: string, progress: Progress, signal: AbortSignal):
    Promise<{ id: number; written: number }> {
    return runWithProgress("can_timing_export", { sessionId, query, targetPath }, progress, signal);
  },
  finish(sessionId: number, id: number, publish: boolean): Promise<void> {
    return call("can_timing_finish", { sessionId, id, publish });
  },
  close(sessionId: number): Promise<void> {
    return call("can_timing_close", { sessionId });
  },
};

export class FieldError extends Error {
  constructor(readonly field: string, message: string) { super(message); }
}

/** Convert decimal text before crossing IPC. Never round sub-µs limits. */
export function micros(field: string, text: string): string | undefined {
  if (!text.trim()) return;
  const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(text.trim());
  if (!m) throw new FieldError(field, "请填非负毫秒数，最多三位小数");
  const us = (m[1] + (m[2] ?? "").padEnd(3, "0")).replace(/^0+/, "") || "0";
  if (us.length > 20 || BigInt(us) > (1n << 64n) - 1n) throw new FieldError(field, "毫秒数超出范围");
  return us;
}

export function readTiming(values: Record<string, string>): TimingOptions {
  const minUs = micros("lower", values.lower ?? "");
  const maxUs = micros("upper", values.upper ?? "");
  if (minUs && maxUs && BigInt(minUs) > BigInt(maxUs)) throw new FieldError("upper", "周期上限不能小于下限");
  const id = (values.ids ?? "").trim();
  const parts = id.split("..").map(s => s.trim());
  if (parts.length > 2 || (id && !parts.some(Boolean))) throw new FieldError("ids", "请填单个 ID 或范围，例如 0x120..0x12F");
  const parsed = parseCanFilter({ idFrom: parts[0], idTo: parts[1] ?? parts[0],
    channel: values.channel, extended: values.extended, frameKind: values.frameKind });
  if ("message" in parsed) throw new FieldError(parsed.field.startsWith("id") ? "ids" : parsed.field, parsed.message);
  const scope: Scope = parsed.filter;
  const span = values.range?.trim();
  if (span) {
    const m = /^(\d*)\s*:\s*(\d*)$/.exec(span);
    const first = m?.[1] ? Number(m[1]) : undefined;
    const last = m?.[2] ? Number(m[2]) : undefined;
    if (!m || (first === undefined && last === undefined)
      || [first, last].some(v => v !== undefined && (v < 1 || !Number.isSafeInteger(v)))
      || (first !== undefined && last !== undefined && first > last)) {
      throw new FieldError("range", "请填有效的起止行或帧序号，例如 10:200、10: 或 :200");
    }
    scope.first = first;
    scope.last = last;
  }
  return { scope, minUs, maxUs };
}

export const hex = (v?: number) => v === undefined ? "" : "0x" + v.toString(16).toUpperCase();
export const keyName = (k: SeriesKey) => `CAN${k.channel} · ${hex(k.id)}`;
export const formatName = (k: SeriesKey) => `${k.extended ? "扩展" : "标准"} · ${kinds[k.kind]}`;
export function initialIds(f: CanFilter): string {
  return f.idFrom === f.idTo ? hex(f.idFrom) : `${hex(f.idFrom)}..${hex(f.idTo)}`;
}
