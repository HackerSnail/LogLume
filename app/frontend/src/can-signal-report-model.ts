import { runWithProgress } from "./ipc";
import { readLimits } from "./can-limits";
import { FieldError, micros, pageSize, readTiming, type Progress, type Scope,
  type SeriesKey, type TimingInfo, type TimingSource } from "./can-timing-model";

export interface SignalOptions {
  scope: Scope;
  limits: {
    dbcId: number;
    signal?: string;
    position?: number;
    lower?: number;
    upper?: number;
    minFrames?: number;
    minSpanUs?: string;
    maxGapUs?: string;
  };
}
export interface SignalInfo extends TimingInfo {
  limits: {
    definitions: number;
    ignoredBounds: number;
    unmatched: number;
    noBounds: number;
    readings: number;
    inactive: number;
    short: number;
    badSelector: number;
    nonFinite: number;
    above: number;
    below: number;
    excluded: number;
    excludedFrames: number;
    splits: number;
    unknownSpan: number;
  };
}
export interface Definition {
  key: SeriesKey;
  message: string;
  messageIndex: number;
  dbcExtended: boolean;
  position: number;
  signal: string;
  unit: string;
  declaration: number;
  lower: number | null;
  upper: number | null;
}
export interface Point { line: number; value: number; raw: string; us: string | null }
export interface SignalGroup {
  group: number;
  field: Definition;
  frames: number;
  readings: number;
  inactive: number;
  short: number;
  badSelector: number;
  nonFinite: number;
  minimum: Point | null;
  maximum: Point | null;
  below: number;
  above: number;
  events: number;
  excluded: number;
  excludedFrames: number;
  splits: number;
  unknownSpan: number;
}
export const directions = { above: "超上限", below: "低于下限" };
export const clocks = { valid: "正常", missing_time: "缺时间戳", reversal: "时间倒退" };
export type Direction = keyof typeof directions;
export type ClockFilter = "valid" | "missing" | "reversed" | "unknown";
export interface Run {
  field: Definition;
  direction: Direction;
  firstLine: number;
  lastLine: number;
  peak: Point;
  excess: number | null;
  frames: number;
  startUs: string | null;
  endUs: string | null;
  spanUs: string | null;
  clock: keyof typeof clocks;
}
export type Sort = "events" | "frames" | "key" | "missing" | "readings" | "excluded";
export type Filter = "all" | "events" | "above" | "below" | "missing" | "empty" | "excluded";
export type SummaryQuery = { view: "signals"; sort: Sort; filter: Filter; search: string };
export type SignalQuery = SummaryQuery |
  { view: "runs"; group?: number; direction?: Direction; clock?: ClockFilter };
export const defaultSummary: SummaryQuery = { view: "signals", sort: "events", filter: "all", search: "" };
export type SignalPage = { view: "signals"; total: number; rows: SignalGroup[] } |
  { view: "runs"; total: number; rows: Run[] };

export const signalReport = {
  start(source: TimingSource, options: SignalOptions, progress: Progress, signal: AbortSignal): Promise<SignalInfo> {
    return runWithProgress("can_timing_open", { request: { source, ...options } }, progress, signal);
  },
  page(sessionId: number, query: SignalQuery, offset: number, progress: Progress, signal: AbortSignal): Promise<SignalPage> {
    return runWithProgress("can_timing_page", { sessionId, query, offset, limit: pageSize }, progress, signal);
  },
};

export function readSignalOptions(values: Record<string, string>, dbcId: number): SignalOptions {
  const { scope } = readTiming({ ...values, lower: "", upper: "" });
  if (scope.frameKind === "remote" || scope.frameKind === "error") {
    throw new FieldError("frameKind", "请选择普通 CAN 或 CAN FD 数据帧");
  }
  function positive(field: string, label: string): number | undefined {
    const value = values[field]?.trim();
    if (!value) return;
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw new FieldError(field, label + "需要正整数");
    return n;
  }
  const signal = values.signal?.trim() || undefined;
  const position = positive("position", "定义序号");
  const low = values.lower?.trim() || "", high = values.upper?.trim() || "";
  if ((position || low || high) && (scope.idFrom === undefined || scope.idFrom !== scope.idTo)) {
    throw new FieldError("ids", "按序号或自定义限值检查时，请选择一个 CAN ID");
  }
  const limits: SignalOptions["limits"] = { dbcId, signal, position };
  if (low || high) {
    if (!signal && !position) throw new FieldError("signal", "自定义限值需要信号名或定义序号");
    try {
      const { lower, upper } = readLimits(low, high);
      limits.lower = lower;
      limits.upper = upper;
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      throw new FieldError(e.message.startsWith("下限需要") ? "lower" : "upper", e.message);
    }
  }
  limits.minFrames = positive("minFrames", "最少连续帧数");
  limits.minSpanUs = micros("minSpan", values.minSpan ?? "");
  limits.maxGapUs = micros("maxGap", values.maxGap ?? "");
  return { scope, limits };
}
