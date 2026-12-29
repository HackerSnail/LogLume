import { afterEach, describe, expect, it, vi } from "vitest";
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
