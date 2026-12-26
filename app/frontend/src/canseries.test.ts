import { describe, expect, it } from "vitest";
import {
  CanViewIndex, DETAIL_HEIGHT, FRAME_HEIGHT, frameTop, frameWindow, seriesCells, seriesTsv,
} from "./canseries";
import type { FrameJson } from "./ipc";

function frame(lineNumber: number, timestampMs?: number, patch: Partial<FrameJson> = {}): FrameJson {
  return {
    lineNumber, timestampMs, channel: 0, canId: 0x123, canIdHex: "0x123", dlc: 2, dataHex: "DEAD",
    isRemote: false, isFd: false, errorFrame: false, signals: [], ...patch,
  };
}

describe("CanViewIndex", () => {
  it("indexes incremental batches once and keeps interleaved series apart", () => {
    const frames = [frame(1, 10), frame(2, 11, { channel: 1 }), frame(3, 12, { isFd: true }),
      frame(4, 13, { isExtended: true }), frame(5, 14, { isRemote: true }),
      frame(6, 15, { errorFrame: true }), frame(7, 16, { canId: 0x1fffffff, channel: 255 })];
    const index = new CanViewIndex({});
    index.appendFrom(frames);
    const group = index.groups[0];
    frames.push(frame(8, 20), frame(9, 30, { channel: 1 }), frame(10, 35));
    index.appendFrom(frames);
    index.appendFrom(frames);
    expect(index.rows).toEqual(frames);
    expect(index.groups).toHaveLength(7);
    expect(index.groups[0]).toBe(group);
    expect(index.previous).toEqual([-1, -1, -1, -1, -1, -1, -1, 0, 1, 7]);
    expect(group).toMatchObject({ count: 3, totalMs: 25, minMs: 10, maxMs: 15, intervals: 2 });
    expect(index.maxCount).toBe(3);
    expect(seriesCells(group, true, false)).toEqual(["0", "0x123", "CAN", "—", "3", "12.500", "10.000", "15.000", "0"]);
  });

  it("does not bridge unknown timestamps or count clock resets as valid periods", () => {
    const index = new CanViewIndex({});
    index.appendFrom([frame(1, 20), frame(2), frame(3, 50), frame(4, 0), frame(5, 0), frame(6, 1.25)]);
    expect(index.minTimestamp).toBe(0);
    expect(index.groups[0]).toMatchObject({ count: 6, intervals: 2, totalMs: 1.25, minMs: 0, maxMs: 1.25, reversals: 1 });
    expect(seriesCells(index.groups[0], false, true).slice(5)).toEqual(["625", "0", "1250", "1"]);
  });

  it("compares visible frames only and serializes every group as one TSV row", () => {
    const index = new CanViewIndex({ dataHex: "AD" });
    index.appendFrom([frame(1, 10, { msgName: "Engine\tRPM\n" }), frame(2, 0, { dataHex: "0000" }),
      frame(3, 30, { isRemote: false, isExtended: true }), frame(4, 20)]);
    expect(index.previous).toEqual([-1, -1, 0]);
    expect(index.minTimestamp).toBe(10);
    const rows = seriesTsv(index.groups, false, true).split("\n");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("平均间隔 (µs)");
    expect(rows[1].split("\t")).toEqual(["0", "291", "CAN", "Engine RPM ", "2", "10000", "10000", "10000", "0"]);
    expect(rows[2]).toContain("扩展 CAN\t—\t1\t—\t—\t—\t0");
  });
});

describe("frameWindow", () => {
  it("locates rows and expanded details without scanning a million entries", () => {
    const open = [0, 7, 100, 850_000];
    const top = frameTop(850_000, open);
    expect(top).toBe(850_000 * FRAME_HEIGHT + 3 * DETAIL_HEIGHT);
    expect(frameTop(850_001, open)).toBe(top + FRAME_HEIGHT + DETAIL_HEIGHT);
    const inside = frameWindow(top + FRAME_HEIGHT, DETAIL_HEIGHT - 1, 1_000_000, open);
    expect(inside).toEqual({ first: 849_992, last: 850_009 });
    const bottom = frameWindow(frameTop(999_990, open), 10 * FRAME_HEIGHT, 1_000_000, open);
    expect(bottom).toEqual({ first: 999_982, last: 1_000_000 });
    expect(frameWindow(0, 300, 0, [])).toEqual({ first: 0, last: 0 });
  });
});
