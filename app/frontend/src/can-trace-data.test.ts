import { describe, expect, it } from "vitest";
import { CanViewIndex } from "./canseries";
import {
  collectGroup, compactNumber, envelope, frameAt, fullSpan, readValues, slideSpan, traceAxis, valueText,
  yFraction, zoomSpan, type Group,
} from "./can-trace-data";
import type { FrameJson } from "./ipc";

function frame(lineNumber: number, timestampMs?: number, patch: Partial<FrameJson> = {}): FrameJson {
  return {
    lineNumber, timestampMs, channel: 0, canId: 0x123, canIdHex: "0x123", dlc: 2, dataHex: "DEAD",
    isRemote: false, isFd: false, errorFrame: false, signals: [], ...patch,
  };
}
const signal = new AbortController().signal;

function group(...frames: FrameJson[]) {
  const index = new CanViewIndex({});
  index.appendFrom(frames);
  const { count, lastIndex } = index.groups[0];
  return collectGroup({ index, count, lastIndex, selected: 0 }, signal);
}

function values(g: Group, key: string) {
  return readValues(g, g.channels.find(c => c.key === key)!, signal);
}

describe("CAN trace selection", () => {
  it("uses the filtered previous-frame chain and the captured tail even during streaming", async () => {
    const index = new CanViewIndex({ dataHex: "AD" });
    const frames = [frame(10, 1), frame(11, 3, { channel: 1 }), frame(12, 4, { isFd: true }),
      frame(13, 6, { isExtended: true }), frame(14, 7, { dataHex: "FFFF" }), frame(15, 8)];
    index.appendFrom(frames);
    const { count, lastIndex } = index.groupFor(frames[5])!;
    frames.push(frame(16, 9));
    index.appendFrom(frames);
    const g = await collectGroup({ index, count, lastIndex, selected: 4 }, signal);
    expect(Array.from(g.rows)).toEqual([0, 4]);
    expect(g.cursor).toBe(1);
    expect(frameAt(g, 1).lineNumber).toBe(15);
    expect(await values(g, "interval")).toEqual(new Float64Array([NaN, 7]));
    expect(g.channels.map(c => c.key)).toEqual(["b0", "b1", "interval", "dlc"]);
  });

  it("distinguishes duplicate multiplexed names and breaks on absent and non-finite readings", async () => {
    const rpm = { name: "Speed", physical: 5, raw: 5, unit: "rpm" };
    const g = await group(frame(1, 0, { signals: [rpm] }),
      frame(2, 1, { signals: [{ ...rpm, dbcIndex: 3, physical: 8 }] }),
      frame(3, 2, { signals: [{ ...rpm, dbcIndex: 3, physical: null, rawFloat: "NaN", floatType: "f32" }] }),
      frame(4, 3, { dataHex: "FF", dlc: 1 }));
    expect(g.channels.slice(0, 2).map(c => c.label)).toEqual(["Speed（定义 1）", "Speed（定义 4）"]);
    expect(await values(g, "s0")).toEqual(new Float64Array([5, NaN, NaN, NaN]));
    expect(await values(g, "s3")).toEqual(new Float64Array([NaN, 8, NaN, NaN]));
    expect(await values(g, "b1")).toEqual(new Float64Array([173, 173, 173, NaN]));
    expect(await values(g, "dlc")).toEqual(new Float64Array([2, 2, 2, 1]));
    expect(valueText(g, g.channels[1], 2, NaN)).toBe("NaN");
    expect(valueText(g, g.channels[1], 3, NaN)).toBe("缺少信号");
  });

  it("does not bridge missing timestamps or reversals and preserves zero-length intervals", async () => {
    const g = await group(frame(1, 1), frame(2), frame(3, 4), frame(4, 2), frame(5, 2), frame(6, 2.5));
    expect(g.timeIssue).toContain("缺少时间戳 1 帧，时间倒退 1 次");
    expect(await values(g, "interval")).toEqual(new Float64Array([NaN, NaN, NaN, NaN, 0, .5]));
    const axis = traceAxis(g, fullSpan(6), true);
    expect(axis.timed).toBe(false);
    expect(axis.nearest(.5)).toBe(3);
  });

  it("uses nearest timestamps for irregular input and indices for a zero duration window", async () => {
    const g = await group(frame(1, 50), frame(2, 51), frame(3, 51), frame(4, 60));
    const axis = traceAxis(g, fullSpan(4), true);
    expect(axis).toMatchObject({ timed: true, start: 0, end: 10 });
    expect(axis.fraction(2)).toBe(.1);
    expect([-.5, .1, .5, .56, 2].map(axis.nearest)).toEqual([0, 1, 2, 3, 3]);
    expect(traceAxis(g, { lo: 1, hi: 2 }, true).timed).toBe(false);
    const single = traceAxis(await group(frame(1, 2)), fullSpan(1), true);
    expect(single.fraction(0)).toBe(.5);
    expect(single.nearest(1)).toBe(0);
  });

  it("supports the final CAN FD byte and aborting both phases of a read", async () => {
    const g = await group(frame(1, 1, { isFd: true, dataHex: "00".repeat(63) + "F0" }));
    expect((await values(g, "b63"))[0]).toBe(240);
    const c = new AbortController();
    c.abort();
    await expect(collectGroup(g.source, c.signal)).rejects.toMatchObject({ name: "AbortError" });
    await expect(readValues(g, g.channels[0], c.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("CAN trace chart math", () => {
  it("bounds the path by viewport width and retains the single-frame peak and mixed gaps", async () => {
    const n = 1_000_000, span = fullSpan(n);
    const g = await group(frame(1), frame(2));
    const axis = traceAxis(g, span, false);
    const data = new Float64Array(n);
    data[345_678] = -4;
    data[345_679] = NaN;
    data[345_680] = 11;
    const stats = envelope(data, span, axis, 400);
    expect(stats.pixels).toHaveLength(400);
    expect(stats.pixels.find(p => p.high === 345_680)).toMatchObject({ low: 345_678, gap: true });
    expect(stats).toMatchObject({ count: n - 1, low: 345_678, high: 345_680, gap: 345_679 });
    expect(stats.mean).toBeCloseTo(7 / (n - 1), 12);
  });

  it("makes singletons, extreme finite values and all-invalid windows inspectable", async () => {
    const g = await group(frame(1), frame(2));
    const max = Number.MAX_VALUE, span = fullSpan(2), axis = traceAxis(g, span, false);
    expect([max, 0, -max].map(n => yFraction(n, -max, max))).toEqual([0, .5, 1]);
    expect(yFraction(-5, -5, -5)).toBe(.5);
    expect(compactNumber(max)).not.toContain("Infinity");
    expect(envelope(new Float64Array([max, -max]), span, axis, 300).mean).toBe(0);
    expect(envelope(new Float64Array([NaN, Infinity]), span, axis, 300)).toMatchObject({
      count: 0, low: -1, high: -1, gap: 0, mean: NaN,
    });
  });

  it("zooms on the pointer, clamps to both edges and pans without losing a frame", () => {
    expect(zoomSpan(fullSpan(100), 100, 0, .5)).toEqual({ lo: 0, hi: 49 });
    expect(zoomSpan(fullSpan(100), 100, 99, .5)).toEqual({ lo: 50, hi: 99 });
    const mid = zoomSpan(fullSpan(101), 101, 50, .5);
    expect(mid).toEqual({ lo: 25, hi: 75 });
    expect(slideSpan(mid, 101, 500)).toEqual({ lo: 50, hi: 100 });
    expect(slideSpan(mid, 101, -500)).toEqual({ lo: 0, hi: 50 });
    expect(zoomSpan(mid, 101, 40, 3)).toEqual(fullSpan(101));
    expect(zoomSpan(fullSpan(1), 1, 0, .2)).toEqual(fullSpan(1));
  });
});
