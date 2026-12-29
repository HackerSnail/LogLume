import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultLimits, excess, excessText, orderExcursions, type LimitQuery } from "./can-limit-order";
import { readLimits, scanLimits } from "./can-limits";
import { fullSpan, type Group } from "./can-trace-data";
import type { TraceRange } from "./can-trace-export";
import type { FrameJson } from "./ipc";

function range(values: number[], times?: (number | undefined)[]): TraceRange {
  const frames = values.map((_, i) => ({
    lineNumber: 2 * i + 10, timestampMs: times ? times[i] : i * 1.25,
  } as FrameJson));
  const field = { key: "s0", signal: 0, label: "Voltage", unit: "V" };
  const group: Group = {
    source: { count: values.length, selected: 0, lastIndex: values.length - 1, index: { rows: frames, previous: [] } },
    rows: Uint32Array.from(values.keys()), cursor: 0, channels: [field],
  };
  return { group, field, span: fullSpan(values.length), values: Float64Array.from(values) };
}

const signal = new AbortController().signal;
afterEach(() => { vi.restoreAllMocks(); });

describe("CAN limit checks on captured samples", () => {
  it("validates optional, signed, equal and scientific-notation bounds", () => {
    expect(readLimits("  -.25 ", " +1.20e-2 ")).toEqual({ lower: -.25, upper: .012 });
    expect(readLimits("", "0")).toEqual({ lower: undefined, upper: 0 });
    expect(readLimits("0", "0")).toEqual({ lower: 0, upper: 0 });
    expect(readLimits("1.", "")).toEqual({ lower: 1 });
    expect(() => readLimits("", " ")).toThrow("至少");
    expect(() => readLimits("-1", "-2")).toThrow("下限");
    for (const invalid of ["NaN", "0xFF", "1e999", "1e-999", "-", "5 V", "Infinity"]) {
      expect(() => readLimits("", invalid)).toThrow("上限");
    }
  });

  it("treats boundary samples as normal, splits sides and gaps, and keeps the first tied peak", async () => {
    const input = range([2, 1, 0, 0, 10, 20, NaN, 20, 8, -Infinity, -1]);
    const result = await scanLimits(input, { lower: 2, upper: 8 }, signal);
    expect(result).toMatchObject({ below: 4, above: 3, missing: 2, count: 4, unknownTime: 0, longest: 0 });
    expect(result.at(0)).toMatchObject({ lo: 1, hi: 3, peak: 2, below: true, elapsed: 2.5 });
    expect(result.at(1)).toMatchObject({ lo: 4, hi: 5, peak: 5, below: false, elapsed: 1.25 });
    expect(result.at(2)).toMatchObject({ lo: 7, hi: 7, peak: 7, elapsed: 0 });
    expect(result.at(3)).toMatchObject({ lo: 10, hi: 10, peak: 10, below: true });
    expect([0, 1, 3, 4, 6, 7, 8, 10].map(n => result.near(n))).toEqual([0, 0, 0, 1, 2, 2, 3, 3]);
    expect(() => result.at(4)).toThrow();
  });

  it("checks the entire run's clock, not just the first and last samples", async () => {
    const data = range([0, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 8, 0, 0],
      [1, 3, 2, 9, 3, 4, undefined, 15, 0, .1, .3, 20, -Number.MAX_VALUE, Number.MAX_VALUE]);
    const result = await scanLimits(data, { lower: 1 }, signal);
    expect(result.unknownTime).toBe(3);
    expect(result.at(0)).toMatchObject({ issue: "时间倒退", elapsed: undefined });
    expect(result.at(1)).toMatchObject({ issue: "缺少时间戳", elapsed: undefined });
    expect(result.at(2)).toMatchObject({ elapsed: .2 });
    expect(result.at(3)).toMatchObject({ issue: "时间跨度过大", elapsed: undefined });
    expect(result.longest).toBe(2);
  });

  it("clips runs at the selected span and treats no valid timestamps as unknown", async () => {
    const data = range([10, 4, 6, 8, 9], []);
    data.span = { lo: 1, hi: 3 };
    const result = await scanLimits(data, { upper: 3 }, signal);
    expect(result).toMatchObject({ count: 1, above: 3, longest: -1, unknownTime: 1 });
    expect(result.at(0)).toMatchObject({ lo: 1, hi: 3, peak: 3, elapsed: undefined });
    const none = await scanLimits(data, { upper: 8 }, signal);
    expect(none.count).toBe(0);
    expect(none.near(1)).toBe(-1);
  });

  it("crosses page boundaries even for one excursion per frame and cancels between chunks", async () => {
    const data = range(Array.from({ length: 9216 }, (_, i) => i % 2 ? -1 : 1));
    const result = await scanLimits(data, readLimits("0", "0"), signal);
    expect(result.count).toBe(9216);
    for (const i of [0, 1023, 1024, 5119, 9215]) {
      expect(result.at(i)).toMatchObject({ lo: i, hi: i, peak: i, below: !!(i % 2), elapsed: 0 });
      expect(result.near(i)).toBe(i);
    }
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now += 10);
    const controller = new AbortController();
    const task = scanLimits(data, { upper: 0 }, controller.signal);
    controller.abort();
    await expect(task).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("sustained CAN limit violations", () => {
  it("accepts optional inclusive thresholds and rejects fractional or unsafe frame counts and invalid times", () => {
    expect(readLimits("2", "", { minFrames: " 03 ", minMs: "0", maxGapMs: "1e-2" }))
      .toMatchObject({ minFrames: 3, minMs: 0, maxGapMs: .01 });
    expect(readLimits("2", "", { minFrames: "  ", minMs: "", maxGapMs: "" })).toEqual(readLimits("2", ""));
    for (const bad of ["0", "-1", ".5", "2.5", "1e5", "1.0", "9007199254740992", "3x"]) {
      expect(() => readLimits("", "0", { minFrames: bad })).toThrow("连续帧数");
    }
    for (const bad of ["-0.01", "NaN", "1ms", "1e999", "1e-999", "0x10"]) {
      expect(() => readLimits("1", "", { minMs: bad })).toThrow("最短跨度");
      expect(() => readLimits("1", "", { maxGapMs: bad })).toThrow("最大间隔");
    }
  });

  it("counts, navigates and ranks only complete runs passing both tests", async () => {
    const data = range([2, 0, 10, 11, 5, 2, 1, 1, NaN, 19, 20, 22, 0, 1, 2, 3],
      [1, 1000, 1100, 1200, 1250, 1300, 1310, 1320, 1330, 1340, 1345, 1350, 1360, 1370, 1390, 1391]);
    const result = await scanLimits(data, { lower: 4, upper: 6, minFrames: 3, minMs: 20 }, signal);
    expect(result).toMatchObject({ count: 2, below: 7, above: 0, missing: 1, excluded: 3, excludedFrames: 7,
      longest: 1, unknownTime: 0 });
    expect(result.at(0)).toMatchObject({ lo: 5, hi: 7, peak: 6, elapsed: 20 });
    expect(result.at(1)).toMatchObject({ lo: 12, hi: 15, peak: 12, elapsed: 31 });
    expect([0, 7, 9, 12, 15].map(n => result.near(n))).toEqual([0, 0, 1, 1, 1]);
  });

  it("keeps unknown spans with only a frame filter and distinguishes a zero span from unavailable", async () => {
    const data = range([8, 8, 1, 9, 9, 1, 7, 7, 1, 7], [0, undefined, 0, 2, 1, 0, 5, 5, 0, 7]);
    const frames = await scanLimits(data, { upper: 5, minFrames: 2 }, signal);
    expect(frames).toMatchObject({ count: 3, unknownTime: 2, above: 6, longest: 2, excluded: 1, excludedClock: 0 });
    const timed = await scanLimits(data, { upper: 5, minMs: 0 }, signal);
    expect(timed).toMatchObject({ count: 2, unknownTime: 0, above: 3, excluded: 2, excludedClock: 2, longest: 0 });
    const none = await scanLimits(data, { upper: 5, minMs: 1 }, signal);
    expect(none).toMatchObject({ count: 0, above: 0, excluded: 4, excludedFrames: 7, excludedClock: 2, longest: -1 });
  });

  it("splits before testing duration when adjacent samples are too far apart or clocks cannot be compared", async () => {
    const data = range([7, 8, 9, 10, 11, 12, 7, 8, 6, 5, 7],
      [.1, .3, 50, 50.2, undefined, 52, 51, 51, 51.2, 500, 800]);
    const result = await scanLimits(data, { upper: 5, maxGapMs: .2 }, signal);
    expect(result).toMatchObject({ count: 6, above: 10, splits: 4, unknownTime: 1, excluded: 0 });
    expect(result.at(0)).toMatchObject({ lo: 0, hi: 1, elapsed: .2 });
    expect(result.at(1)).toMatchObject({ lo: 2, hi: 3, elapsed: .2 });
    expect(result.at(2)).toMatchObject({ lo: 4, hi: 4, issue: "缺少时间戳" });
    expect(result.at(3)).toMatchObject({ lo: 5, hi: 5, elapsed: 0 });
    expect(result.at(4)).toMatchObject({ lo: 6, hi: 8, peak: 7, elapsed: .2 });
    const selected = await scanLimits(data, { upper: 5, maxGapMs: .2, minFrames: 2, minMs: .2 }, signal);
    expect(selected).toMatchObject({ count: 3, above: 7, splits: 4, unknownTime: 0, excluded: 3 });
    expect(selected.at(2)).toMatchObject({ lo: 6, hi: 8, peak: 7, elapsed: .2 });
  });
});

describe("CAN excursion ranking", () => {
  const options = (changes: Partial<LimitQuery>): LimitQuery => ({ ...defaultLimits, ...changes });
  const sample = () => scanLimits(range(
    [-4, -3, 9, 10, 2, -1, 12, 13, -6, 1, 11, 10, 11],
    [0, 2, 3, 4, 5, 6, 7, undefined, 8, 9, 12, 11, 13],
  ), { lower: 0, upper: 8 }, signal);

  it("avoids any scan in the default order and filters independently by side and clock", async () => {
    const report = await sample();
    const at = vi.spyOn(report, "at");
    expect(await orderExcursions(report, defaultLimits, signal)).toEqual({ count: 6, frames: 11 });
    expect(at).not.toHaveBeenCalled();
    const selected = await orderExcursions(report, options({ side: "above", clock: "issue", desc: true }), signal);
    expect(selected).toEqual({ indices: Uint32Array.of(5, 3), count: 2, frames: 5 });
    const none = await orderExcursions(report, options({ side: "below", clock: "issue" }), signal);
    expect(none).toEqual({ indices: Uint32Array.of(), count: 0, frames: 0 });
    const valid = await orderExcursions(report, options({ clock: "valid" }), signal);
    expect(valid).toEqual({ indices: Uint32Array.of(0, 1, 2, 4), count: 4, frames: 6 });
  });

  it("compares against the correct bound, breaks ties by original order and puts unusable times last", async () => {
    const report = await sample();
    const ids = async (sort: LimitQuery["sort"], desc = true) =>
      Array.from((await orderExcursions(report, options({ sort, desc }), signal)).indices!);
    expect(await ids("excess")).toEqual([4, 3, 0, 5, 1, 2]);
    expect(await ids("peak")).toEqual([3, 5, 1, 2, 0, 4]);
    expect(await ids("peak", false)).toEqual([4, 0, 2, 1, 5, 3]);
    expect(await ids("elapsed")).toEqual([0, 1, 2, 4, 3, 5]);
    expect(await ids("elapsed", false)).toEqual([2, 4, 1, 0, 3, 5]);
    expect(await ids("frames")).toEqual([5, 0, 1, 3, 2, 4]);
    expect(await ids("ordinal")).toEqual([5, 4, 3, 2, 1, 0]);
  });

  it("can compare even two differences exceeding the largest finite double", async () => {
    const report = await scanLimits(range([-1e308, 1e308, -1.75e308, 1e308, 0]), { lower: 1e308 }, signal);
    const order = await orderExcursions(report, options({ sort: "excess", desc: true }), signal);
    expect(order.indices).toEqual(Uint32Array.of(1, 0, 2));
    expect(excessText(excess(report, report.at(1)))).toBe("超出数值范围");
    expect(excessText(excess(report, report.at(2)))).toBe("1e+308");
  });

  it("merges partially filled blocks stably and releases the main thread for cancellation", async () => {
    const values = Array.from({ length: 25_041 }, (_, i) => (i % 2 ? 1 : -1) * (i * 173 % 89 + 1));
    const report = await scanLimits(range(values), { lower: 0, upper: 0 }, signal);
    const query = options({ sort: "excess", desc: true, side: "above" });
    const ordered = await orderExcursions(report, query, signal);
    const expected = values.map((_, i) => i).filter(i => values[i] > 0).sort((a, b) => values[b] - values[a]);
    expect(Array.from(ordered.indices!)).toEqual(expected);
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now += 9);
    const controller = new AbortController();
    const pending = orderExcursions(report, query, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(orderExcursions(report, defaultLimits, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
