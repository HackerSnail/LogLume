import { frameKind, frameMatches, type CanFilter, type FrameKind } from "./canfilter";
import type { FrameJson, SignalValueJson } from "./ipc";

export const KIND_LABELS: Record<FrameKind, string> = {
  classic: "CAN", fd: "FD", remote: "RTR", error: "错误",
};

export function kindLabel(f: FrameJson): string {
  return (f.isExtended ? "扩展 " : "") + KIND_LABELS[frameKind(f)];
}

export function floatBits(signal?: SignalValueJson): string {
  if (!signal?.floatType) return "";
  return "0x" + BigInt(signal.rawExact ?? signal.raw).toString(16).toUpperCase()
    .padStart(signal.floatType === "f32" ? 8 : 16, "0");
}

export interface CanSeries {
  frame: FrameJson;
  count: number;
  lastIndex: number;
  intervals: number;
  reversals: number;
  totalMs: number;
  minMs: number;
  maxMs: number;
}

/** The ID, channel, format and type all fit exactly in a JS integer (40 bits).
 * Distinct channels or remote requests must never affect a data frame's period. */
function seriesKey(f: FrameJson): number {
  const type = f.errorFrame ? 3 : f.isRemote ? 2 : f.isFd ? 1 : 0;
  return ((f.canId * 256 + f.channel) * 2 + Number(!!f.isExtended)) * 4 + type;
}

/** Index only newly arrived frames. The previous index always refers to the
 * previous visible frame in the same series, even with other IDs interleaved. */
export class CanViewIndex {
  readonly rows: FrameJson[] = [];
  readonly groups: CanSeries[] = [];
  readonly previous: number[] = [];
  private readonly byKey = new Map<number, CanSeries>();
  private scanned = 0;
  minTimestamp: number | null = null;
  maxCount = 0;

  constructor(private readonly filter: CanFilter) {}

  groupFor(frame: FrameJson): CanSeries | undefined {
    return this.byKey.get(seriesKey(frame));
  }

  appendFrom(frames: readonly FrameJson[]): void {
    for (; this.scanned < frames.length; this.scanned++) {
      const frame = frames[this.scanned];
      if (!frameMatches(frame, this.filter)) continue;
      const ts = frame.timestampMs;
      if (ts !== undefined && (this.minTimestamp === null || ts < this.minTimestamp)) {
        this.minTimestamp = ts;
      }
      const key = seriesKey(frame);
      let group = this.byKey.get(key);
      if (!group) {
        group = { frame, count: 0, lastIndex: -1, intervals: 0, reversals: 0,
          totalMs: 0, minMs: Infinity, maxMs: -Infinity };
        this.groups.push(group);
        this.byKey.set(key, group);
      }
      const before = this.rows[group.lastIndex]?.timestampMs;
      // Do not bridge a missing timestamp or treat a clock reset as a period.
      if (before !== undefined && ts !== undefined) {
        const dt = ts - before;
        if (dt < 0) group.reversals++;
        else {
          group.intervals++;
          group.totalMs += dt;
          group.minMs = Math.min(dt, group.minMs);
          group.maxMs = Math.max(dt, group.maxMs);
        }
      }
      this.previous.push(group.lastIndex);
      group.lastIndex = this.rows.length;
      this.maxCount = Math.max(this.maxCount, ++group.count);
      this.rows.push(frame);
    }
  }
}

export const SUMMARY_HEADERS = ["通道", "ID", "帧类型", "消息", "帧数", "平均间隔", "最小间隔", "最大间隔", "时间倒退"];

export function seriesCells(group: CanSeries, hex: boolean, micros: boolean): string[] {
  const f = group.frame;
  const interval = (ms: number) => !group.intervals ? "—"
    : micros ? (ms * 1000).toFixed(0) : ms.toFixed(3);
  return [
    String(f.channel), hex ? f.canIdHex : String(f.canId), kindLabel(f), f.msgName ?? "—",
    String(group.count), interval(group.totalMs / group.intervals), interval(group.minMs),
    interval(group.maxMs), String(group.reversals),
  ];
}

export function summaryHeaders(micros: boolean): string[] {
  return SUMMARY_HEADERS.map((name) => name.endsWith("间隔") ? name + (micros ? " (µs)" : " (ms)") : name);
}

export function seriesTsv(groups: readonly CanSeries[], hex: boolean, micros: boolean): string {
  return [summaryHeaders(micros), ...groups.map((g) => seriesCells(g, hex, micros))]
    .map((cells) => cells.map((v) => v.replace(/[\t\r\n]/g, " ")).join("\t")).join("\n");
}

export const FRAME_HEIGHT = 24;
export const DETAIL_HEIGHT = 124;

/** Count open details strictly before the row, using sorted expanded indices. */
export function frameTop(row: number, expanded: readonly number[]): number {
  let lo = 0, hi = expanded.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (expanded[mid] < row) lo = mid + 1;
    else hi = mid;
  }
  return row * FRAME_HEIGHT + lo * DETAIL_HEIGHT;
}

export function frameWindow(top: number, height: number, count: number, expanded: readonly number[], overscan = 8) {
  const rowAt = (px: number) => {
    let lo = 0, hi = count;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (frameTop(mid + 1, expanded) <= px) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return { first: Math.max(0, rowAt(top) - overscan), last: Math.min(count, rowAt(top + height) + overscan + 1) };
}
