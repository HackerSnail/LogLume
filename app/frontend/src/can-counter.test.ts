import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameJson } from "./ipc";
import type { Channel } from "./can-trace-data";
import { counterBounds, readCounter, scanCounter, type CounterRange } from "./can-counter";
import { counterColumns, counterRow, counterText } from "./can-counter-export";

const signal = new AbortController().signal;
const defaults = { start: "0", modulus: "16", step: "1" };
afterEach(() => vi.restoreAllMocks());

function sample(values: (bigint | number | null)[], times?: (number | undefined)[], bytes = false): CounterRange {
  const frames: FrameJson[] = values.map((value, i) => ({
    lineNumber: 2 * i + 10, timestampMs: times ? times[i] : i * 1.25, channel: 2, canId: 0x123, canIdHex: "0x123",
    dlc: 1, isRemote: false, isFd: false, errorFrame: false, msgName: "=UNSAFE",
    dataHex: value === null ? "" : Number(value).toString(16).padStart(2, "0"),
    signals: bytes || value === null ? [] : [{ dbcIndex: 7, name: "Alive", raw: Number(value),
      rawExact: typeof value === "bigint" ? String(value) : undefined, physical: 0, unit: "" }],
  }));
  const field: Channel = bytes ? { byte: 0, key: "b0", label: "字节 0", unit: "" }
    : { signal: 7, key: "s7", label: "Alive", unit: "" };
  const group = {
    source: { count: values.length, selected: 0, lastIndex: values.length - 1, index: { rows: frames, previous: [] } },
    rows: Uint32Array.from(values.keys()), cursor: 0, channels: [field],
  };
  return { group, field, span: { lo: 0, hi: values.length - 1 } };
}

describe("counter continuity of filtered CAN frames", () => {
  it("checks the entire 64-bit integer domain, signed wrap, bit bounds and settings", () => {
    expect(counterBounds({ length: 64, kind: "u" })).toEqual({ start: 0n, modulus: 1n << 64n });
    expect(counterBounds({ length: 64, kind: "i" })).toEqual({ start: -(1n << 63n), modulus: 1n << 64n });
    expect(() => counterBounds({ length: 32, kind: "f32" })).toThrow("浮点");
    for (const bad of [{ modulus: "1" }, { modulus: "18446744073709551617" }, { step: "16" }, { step: "-16" },
      { step: "0" }, { step: "1.0" }, { start: "-9223372036854775809" }, { start: "18446744073709551601" },
      { maxGapMs: "-0.1" }, { maxGapMs: "1e-700" }, { maxGapMs: "1e700" }, { offset: "1", width: "8" },
      { offset: "0", width: "3" }, { offset: "0", width: "4", start: "-1" }]) {
      expect(() => readCounter({ ...defaults, ...bad })).toThrow();
    }
    expect(readCounter({ ...defaults, start: " 1 ", modulus: "15", step: "+2", maxGapMs: "1e-7", offset: "4", width: "4" }))
      .toEqual({ start: 1n, modulus: 15n, step: 2n, bits: { offset: 4, width: 4 }, maxGapMs: 1e-7 });
  });

  it("does not infer lost frames from resets, missing samples or reserved codes", async () => {
    const input = sample([14, 15, 0, 0, 3, null, 1, 21, 4, 5, 0]);
    const report = await scanCounter(input, readCounter(defaults), signal);
    expect(report.totals).toEqual({ start: 3, ok: 2, wrap: 1, repeat: 1, jump: 2, missing: 1, outside: 1, gap: 0 });
    expect(report.compared).toBe(6);
    expect(report.at(3)).toMatchObject({ previous: 0n, value: 0n, expected: 1n, skipped: undefined, kind: "repeat" });
    expect(report.at(4)).toMatchObject({ previous: 0n, value: 3n, expected: 1n, skipped: 2n, kind: "jump" });
    expect(report.at(6).expected).toBeUndefined();
    expect(report.at(7)).toMatchObject({ kind: "outside", value: 21n, expected: undefined });
    expect(report.at(10)).toMatchObject({ expected: 6n, skipped: 10n });
    expect(await report.select("issues", signal)).toEqual(Uint32Array.of(3, 4, 5, 7, 10));
    expect(await report.select("mismatch", signal)).toEqual(Uint32Array.of(3, 4, 10));
    expect(await report.select("wrap", signal)).toEqual(Uint32Array.of(2));
    expect(report.count("all")).toBe(11);
  });

  it("uses exact raw codes, even if scaled values are identical or numbers have the same rounded representation", async () => {
    const mod = 1n << 64n;
    const report = await scanCounter(sample([mod - 3n, mod - 1n, 0n, 1n]), { modulus: mod, step: 1n, start: 0n }, signal);
    expect(report.at(1)).toMatchObject({ kind: "jump", previous: mod - 3n, expected: mod - 2n, value: mod - 1n, skipped: 1n });
    expect(report.at(2).kind).toBe("wrap");
    const tsv = counterText(report, Uint32Array.of(1, 2), true).split("\n").map(row => row.split("\t"));
    expect(tsv[0]).toHaveLength(counterColumns(true).length + 1);
    expect(tsv[1].slice(0, 8)).toEqual(["12", "10", "2", "跳号", String(mod - 3n), String(mod - 2n), String(mod - 1n), "1"]);
    expect(tsv[1]).toContain("'=UNSAFE");
    expect(tsv[1]).toContain(String(mod));
    expect(tsv[2][tsv[0].indexOf("DBC 定义序号")]).toBe("8");
    expect(tsv[2][tsv[0].indexOf("期望值")]).toBe("0");
    const bad = sample([Number(mod)]);
    await expect(scanCounter(bad, readCounter(defaults), signal)).rejects.toThrow("精确");
    bad.field.floatType = "f64";
    await expect(scanCounter(bad, readCounter(defaults), signal)).rejects.toThrow("整数");
  });

  it("supports nonzero origins, negative and non-unit steps without assigning a skipped count to ambiguous jumps", async () => {
    const args = readCounter({ start: "-8", modulus: "16", step: "-1" });
    const report = await scanCounter(sample([-7, -8, 7, 4, 5, 5]), args, signal);
    expect(report.at(2)).toMatchObject({ kind: "wrap", expected: 7n });
    expect(report.at(3)).toMatchObject({ kind: "jump", expected: 6n, skipped: 2n });
    expect(report.at(4)).toMatchObject({ skipped: 14n });
    const skip = await scanCounter(sample([14, 1, 3, 4, 2]), { start: 1n, step: 2n, modulus: 15n }, signal);
    expect(skip.at(1)).toMatchObject({ kind: "wrap", expected: 1n });
    expect(skip.at(3)).toMatchObject({ kind: "jump", expected: 5n, skipped: undefined });
  });

  it("checks sub-byte fields only within the selected span and shows actual previous source positions", async () => {
    const input = sample([0x00, 0xef, 0xf2, 0x08, 0x28, null, 0x11], undefined, true);
    input.span = { lo: 1, hi: 5 };
    const report = await scanCounter(input, readCounter({ ...defaults, offset: "4", width: "4" }), signal);
    expect(await report.select("all", signal)).toEqual(Uint32Array.of(1, 2, 3, 4, 5));
    expect(report.at(1)).toMatchObject({ kind: "start", before: undefined, previous: undefined, value: 14n });
    expect(report.at(3)).toMatchObject({ kind: "wrap", value: 0n });
    expect(report.at(4)).toMatchObject({ kind: "jump", expected: 1n, value: 2n, skipped: 1n });
    expect(report.at(5)).toMatchObject({ kind: "missing", value: undefined });
    const row = counterRow(report, 4);
    expect(row.line).toBe(18);
    expect(row.cells.slice(-11)).toEqual(["0", "4", "4", "0", "16", "1", "", "2", "6", "08", "28"]);
    expect(() => report.at(0)).toThrow();
    expect(() => report.at(6)).toThrow();
  });

  it("breaks before comparing across a time discontinuity only when requested and respects an inclusive gap", async () => {
    const range = sample([0, 1, 3, 4, 8, 9, 1, 2], [.1, .3, 5, 5.2, undefined, 8, 7, 7]);
    const report = await scanCounter(range, readCounter({ ...defaults, maxGapMs: ".2" }), signal);
    expect(await report.select("gap", signal)).toEqual(Uint32Array.of(2, 4, 5, 6));
    expect(report.at(2)).toMatchObject({ clock: "超过最大间隔", expected: undefined });
    expect(report.at(4)).toMatchObject({ clock: "时间不可用" });
    expect(report.at(6)).toMatchObject({ clock: "时间倒退" });
    expect(report.at(7)).toMatchObject({ kind: "ok", ms: 0 });
    expect(report.compared).toBe(3);
    const ordered = await scanCounter(range, readCounter(defaults), signal);
    expect(ordered.at(6)).toMatchObject({ kind: "jump", expected: 10n, clock: "时间倒退" });
    expect(ordered.totals.gap).toBe(0);
  });

  it("allows cancellation while reading and filtering dense reports", async () => {
    const input = sample(Array(33_001).fill(10));
    const report = await scanCounter(input, readCounter(defaults), signal);
    expect(report.count("repeat")).toBe(33_000);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock += 9);
    const c = new AbortController();
    const reading = scanCounter(input, readCounter(defaults), c.signal);
    const selecting = report.select("issues", c.signal);
    c.abort();
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    await expect(selecting).rejects.toMatchObject({ name: "AbortError" });
  });
});
