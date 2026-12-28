import { describe, it, expect } from "vitest";
import { applyCanFilter, frameMatches, groupFilter, parseCanFilter, signalInteger, type CanFilter } from "./canfilter";
import type { FrameJson, SignalValueJson } from "./ipc";

// Fixed frames covering the filter's axes: an in-range/EngineData frame with a
// Speed signal, an extended frame with no msgName, and a timestamp-less frame.
function sig(name: string, physical: number): SignalValueJson {
  return { name, raw: physical, physical, unit: "degC" };
}
function frame(over: Partial<FrameJson> = {}): FrameJson {
  return {
    lineNumber: 1,
    channel: 1,
    canId: 0x1a0,
    canIdHex: "0x1A0",
    dlc: 8,
    dataHex: "DEADBEEF",
    isRemote: false,
    isFd: false,
    errorFrame: false,
    msgName: "EngineData",
    signals: [sig("Speed", 100), sig("CoolantTemp", 50)],
    ...over,
  };
}

const FRAMES: FrameJson[] = [
  frame({ lineNumber: 1, canId: 0x100, canIdHex: "0x100", timestampMs: 1500 }),
  frame({ lineNumber: 2, canId: 0x1ff, canIdHex: "0x1FF", timestampMs: 2000 }),
  frame({ lineNumber: 3, canId: 0x300, canIdHex: "0x300", msgName: undefined, signals: [], timestampMs: 5000 }),
  frame({ lineNumber: 4, canId: 0x150, canIdHex: "0x150", signals: [sig("Speed", 30)], timestampMs: undefined }),
];

describe("applyCanFilter (spec §7.4 view filter)", () => {
  it("separates invalid physical values from absent signals and ignores stale numeric fields", () => {
    const row = frame({ signals: [sig("A", 0), { ...sig("B", 1), physical: null }] });
    expect(parseCanFilter({ signalKind: "nonfinite", signalValue: "old", signalOp: "<" }))
      .toEqual({ filter: { signalOp: "nonfinite" } });
    expect(parseCanFilter({ signalName: " B ", signalKind: "nonfinite" }))
      .toEqual({ filter: { signalName: "B", signalOp: "nonfinite" } });
    expect(frameMatches(row, { signalOp: "nonfinite" })).toBe(true);
    expect(frameMatches(row, { signalOp: "nonfinite", signalName: "B" })).toBe(true);
    expect(frameMatches(row, { signalOp: "nonfinite", signalName: "A" })).toBe(false);
    expect(frameMatches(row, { signalOp: "nonfinite", signalName: "absent" })).toBe(false);
    expect(frameMatches(frame({ signals: [] }), { signalOp: "nonfinite" })).toBe(false);
  });
  it("no_filter_returns_all: empty filter keeps order & length", () => {
    const out = applyCanFilter(FRAMES, {});
    expect(out).toHaveLength(4);
    expect(out.map((f) => f.lineNumber)).toEqual([1, 2, 3, 4]);
  });

  it("id_range_inclusive: closed interval, reversed range yields empty", () => {
    const fwd = applyCanFilter(FRAMES, { idFrom: 0x100, idTo: 0x1ff });
    expect(fwd.map((f) => f.lineNumber)).toEqual([1, 2, 4]);
    // only a lower bound
    expect(applyCanFilter(FRAMES, { idFrom: 0x200 }).map((f) => f.lineNumber)).toEqual([3]);
    // only an upper bound
    expect(applyCanFilter(FRAMES, { idTo: 0x150 }).map((f) => f.lineNumber)).toEqual([1, 4]);
    // reversed range never matches, does not throw
    expect(applyCanFilter(FRAMES, { idFrom: 0x1ff, idTo: 0x100 })).toEqual([]);
  });

  it("msg_name_matches: exact name only, undefined msgName filtered out", () => {
    const out = applyCanFilter(FRAMES, { msgName: "EngineData" });
    expect(out.map((f) => f.lineNumber)).toEqual([1, 2, 4]);
  });

  it("signal_condition: named signal compared by op, == uses Object.is", () => {
    const gt = applyCanFilter(FRAMES, { signalName: "Speed", signalOp: ">", signalValue: 60 });
    expect(gt.map((f) => f.lineNumber)).toEqual([1, 2]);
    const eq = applyCanFilter(FRAMES, { signalName: "Speed", signalOp: "==", signalValue: 30 });
    expect(eq.map((f) => f.lineNumber)).toEqual([4]);
    // a frame lacking the named signal is dropped
    expect(applyCanFilter(FRAMES, { signalName: "Nope", signalOp: ">", signalValue: 0 })).toEqual([]);
  });

  it("never treats missing or overflowed physical measurements as zero", () => {
    for (const physical of [null, Infinity, -Infinity, NaN]) {
      const row = frame({ signals: [{ ...sig("V", 1), physical }] });
      expect(frameMatches(row, {})).toBe(true);
      for (const op of ["<", ">", "<=", ">=", "=="] as const) {
        expect(frameMatches(row, { signalName: "V", signalOp: op, signalValue: 0 })).toBe(false);
      }
    }
  });

  it("time_window_drops_ts_none: closed interval excludes missing timestamps", () => {
    const out = applyCanFilter(FRAMES, { timeFromMs: 1000, timeToMs: 2000 });
    expect(out.map((f) => f.lineNumber)).toEqual([1, 2]);
  });

  it("combined_predicates_are_and", () => {
    const out = applyCanFilter(FRAMES, { msgName: "EngineData", idFrom: 0x100, idTo: 0x100 });
    expect(out.map((f) => f.lineNumber)).toEqual([1]);
  });

  it("does_not_mutate: input array and frames unchanged", () => {
    const before = structuredClone(FRAMES);
    const f: CanFilter = { idFrom: 0x100, signalName: "Speed", signalOp: ">", signalValue: 0 };
    applyCanFilter(FRAMES, f);
    expect(FRAMES).toEqual(before);
  });
});

describe("exact DBC signal comparisons", () => {
  it("matches the DBC declaration even when a branch is absent and the decoded array shrinks", () => {
    const a = sig("Speed", 3);
    const b = { ...sig("Speed", 8), raw: 4, enumText: "Run", dbcIndex: 2 };
    const left = frame({ signals: [a] });
    const right = frame({ signals: [b] });
    const both = frame({ signals: [a, b] });
    for (const condition of [{ signalValue: 8 }, { signalEnum: "Run" }, { signalRaw: "4" }]) {
      const any: CanFilter = { signalName: "Speed", signalOp: "==", ...condition };
      expect(frameMatches(both, any)).toBe(true);
      expect(frameMatches(both, { ...any, signalPosition: 1 })).toBe(false);
      expect(frameMatches(right, { ...any, signalPosition: 3 })).toBe(true);
      expect(frameMatches(left, { ...any, signalPosition: 3 })).toBe(false);
    }
    const third: CanFilter = { signalName: "Speed", signalPosition: 3, signalOp: "present" };
    expect(frameMatches(left, third)).toBe(false);
    expect(frameMatches(right, third)).toBe(true);
    expect(frameMatches(right, { ...third, signalName: "Other" })).toBe(false);
    expect(frameMatches(left, { ...third, signalOp: "missing" })).toBe(true);
    expect(frameMatches(right, { ...third, signalOp: "missing" })).toBe(false);
    const bad = frame({ signals: [a, { ...b, physical: null }] });
    expect(frameMatches(bad, { ...third, signalOp: "nonfinite" })).toBe(true);
    expect(frameMatches(bad, { ...third, signalOp: "nonfinite", signalPosition: 1 })).toBe(false);
  });

  it("only accepts positive integral definition numbers together with a name", () => {
    const base = { signalKind: "present", signalName: "Speed" };
    expect(parseCanFilter({ ...base, signalPosition: " 03 " }))
      .toEqual({ filter: { signalName: "Speed", signalOp: "present", signalPosition: 3 } });
    expect(parseCanFilter({ ...base, signalPosition: " " }))
      .toEqual({ filter: { signalName: "Speed", signalOp: "present" } });
    for (const value of ["0", "-1", "1.5", "NaN", "2x", "0x01", "9007199254740992"]) {
      expect(parseCanFilter({ ...base, signalPosition: value })).toMatchObject({ field: "signalPosition" });
    }
    expect(parseCanFilter({ signalKind: "nonfinite", signalPosition: "1" })).toMatchObject({ field: "signalName" });
  });

  it("uses unscaled enumeration codes, including both IEEE zeros and 64-bit values, independently of text and bits", () => {
    const matches = (s: SignalValueJson, code: string, op: "==" | "!=" = "==") =>
      frameMatches(frame({ signals: [s] }), { signalName: "State", signalEnumCode: code, signalOp: op });
    const pos = { ...sig("State", 102), raw: 1065353216, floatType: "f32" as const,
      rawFloat: "1.0", enumCode: "1", enumText: "Run" };
    expect(matches(pos, "1")).toBe(true);
    expect(matches(pos, "1065353216")).toBe(false);
    expect(matches({ ...pos, enumCode: "-1", raw: 3212836864, rawFloat: "-1.0" }, "1")).toBe(false);
    expect(matches({ ...pos, enumCode: "0", enumText: "", raw: 2147483648, rawFloat: "-0.0" }, "0")).toBe(true);
    expect(matches({ ...pos, enumCode: "0", enumText: "", raw: 0, rawFloat: "0.0" }, "0")).toBe(true);
    expect(matches({ ...pos, enumCode: undefined }, "1065353216")).toBe(false);
    expect(matches({ ...pos, enumCode: undefined, enumText: undefined, enumMissing: true }, "5", "!=")).toBe(false);
    const max = { ...sig("State", 5), raw: 2 ** 64, rawExact: "18446744073709551615", enumText: "" };
    expect(matches(max, "18446744073709551615")).toBe(true);
    expect(matches(max, "18446744073709551614")).toBe(false);
    expect(parseCanFilter({ signalName: "State", signalKind: "enumCode", signalOp: "==", signalValue: "0xFFFFFFFFFFFFFFFF" }))
      .toEqual({ filter: { signalName: "State", signalEnumCode: "18446744073709551615", signalOp: "==" } });
    expect(parseCanFilter({ signalName: "State", signalKind: "enumCode", signalValue: "0.01" }))
      .toMatchObject({ field: "signalValue" });
  });

  it("requires an unmatched active table for unmapped and supports any signal or one definition", () => {
    const mixed = frame({ signals: [sig("A", 4), { ...sig("Mode", 2), enumMissing: true, dbcIndex: 3 }] });
    const f: CanFilter = { signalOp: "unmapped" };
    expect(parseCanFilter({ signalKind: "unmapped", signalOp: ">", signalValue: "0" })).toEqual({ filter: f });
    expect(frameMatches(mixed, f)).toBe(true);
    expect(frameMatches(mixed, { ...f, signalName: "A" })).toBe(false);
    expect(frameMatches(mixed, { ...f, signalName: "Mode", signalPosition: 4 })).toBe(true);
    expect(frameMatches(mixed, { ...f, signalName: "Mode", signalPosition: 2 })).toBe(false);
    expect(frameMatches(frame({ signals: [] }), f)).toBe(false);
    expect(frameMatches(frame(), f)).toBe(false);
  });

  it("accepts signed decimal and signed hexadecimal within the union of i64 and u64", () => {
    expect(signalInteger(" +00001 ")).toBe("1");
    expect(signalInteger("-0x0")).toBe("0");
    expect(signalInteger("0XFFFFFFFFFFFFFFFF")).toBe("18446744073709551615");
    expect(signalInteger("-0x8000000000000000")).toBe("-9223372036854775808");
    for (const invalid of ["-", "+", "0x", "1.2", "1e2", "1 2", "0x123junk", "0b01", "0x10000000000000000",
      "-9223372036854775809", "18446744073709551616", "9".repeat(500)]) {
      expect(signalInteger(invalid)).toBeUndefined();
      expect(parseCanFilter({ signalName: "S", signalKind: "raw", signalValue: invalid }))
        .toMatchObject({ field: "signalValue" });
    }
    expect(parseCanFilter({ signalName: "S", signalKind: "raw", signalValue: "-0x7F", signalOp: "<=" }))
      .toEqual({ filter: { signalName: "S", signalRaw: "-127", signalOp: "<=" } });
  });

  it("orders raw integers exactly even for adjacent values that share the same physical double", () => {
    const cases = [-(1n << 63n), -(1n << 53n) - 1n, -100n, -11n, -3n, 0n, 1n, 2n, 10n, 1n << 53n,
      (1n << 53n) + 1n, (1n << 64n) - 1n];
    for (const actual of cases) {
      const signal = { name: "Counter", raw: Number(actual), unit: "", physical: null,
        rawExact: Number.isSafeInteger(Number(actual)) ? undefined : String(actual) };
      const row = frame({ signals: [signal] });
      for (const limit of cases) {
        const comparisons = { "==": actual === limit, "!=": actual !== limit, ">": actual > limit,
          "<": actual < limit, ">=": actual >= limit, "<=": actual <= limit };
        for (const op of Object.keys(comparisons) as (keyof typeof comparisons)[]) {
          expect(frameMatches(row, { signalName: signal.name, signalRaw: String(limit), signalOp: op }))
            .toBe(comparisons[op]);
        }
      }
    }
  });

  it("preserves enum spaces, never counts an absent enum as unequal, and checks decoded presence", () => {
    const row = frame({ signals: [{ ...sig("Motor", 0), enumText: " Ready " }, sig("V", 1)] });
    expect(parseCanFilter({ signalName: "Motor", signalKind: "enum", signalValue: " Ready " }))
      .toEqual({ filter: { signalName: "Motor", signalOp: "==", signalEnum: " Ready " } });
    expect(parseCanFilter({ signalName: "Motor", signalKind: "enum", signalOp: ">", signalValue: "Ready" }))
      .toMatchObject({ field: "signalOp" });
    expect(frameMatches(row, { signalName: "Motor", signalEnum: " Ready ", signalOp: "==" })).toBe(true);
    expect(frameMatches(row, { signalName: "Motor", signalEnum: "ready", signalOp: "!=" })).toBe(true);
    expect(frameMatches(row, { signalName: "V", signalEnum: "Ready", signalOp: "!=" })).toBe(false);
    expect(frameMatches(row, { signalName: "Absent", signalEnum: "Ready", signalOp: "!=" })).toBe(false);
    expect(frameMatches(row, { signalName: "V", signalValue: 4, signalOp: "!=" })).toBe(true);
    expect(frameMatches(row, { signalName: "V", signalOp: "present" })).toBe(true);
    expect(frameMatches(row, { signalName: "V", signalOp: "missing" })).toBe(false);
    expect(frameMatches(row, { signalName: "Absent", signalOp: "missing" })).toBe(true);
    expect(parseCanFilter({ signalKind: "present" })).toMatchObject({ field: "signalName" });
    expect(parseCanFilter({ signalKind: "missing", signalName: "Motor", signalValue: "stale" }))
      .toEqual({ filter: { signalName: "Motor", signalOp: "missing" } });
  });
});

describe("CAN filter form", () => {
  it("accepts channel zero, inclusive ID limits, bare hex digits and whitespace", () => {
    expect(parseCanFilter({ idFrom: " 256 ", idTo: "1fffffff", channel: "0", msgName: "  Motor " }))
      .toEqual({ filter: { idFrom: 256, idTo: 0x1fffffff, channel: 0, msgName: "Motor" } });
    expect(parseCanFilter({ idFrom: "0Xabc", channel: "255" }))
      .toEqual({ filter: { idFrom: 0xabc, channel: 255 } });
    expect(parseCanFilter({ idFrom: "", dataHex: " ", signalOp: "<" })).toEqual({ filter: {} });
  });

  it.each([
    ["idFrom", "0x123junk"], ["idFrom", "-1"], ["idTo", "0x20000000"],
    ["channel", "1.5"], ["channel", "256"], ["channel", "-1"], ["channel", "0xa"],
    ["timeFromMs", "NaN"], ["timeToMs", "Infinity"], ["signalValue", "oops"],
    ["dataHex", "0x"], ["dataHex", "3 A"], ["dataHex", "dd XX"], ["dataHex", "ab".repeat(65)],
  ])("does not silently ignore malformed %s input %s", (field, value) => {
    expect(parseCanFilter({ [field]: value })).toMatchObject({ field });
  });

  it("reports inverted bounds and incomplete signal conditions", () => {
    expect(parseCanFilter({ idFrom: "0x11", idTo: "16" })).toMatchObject({ field: "idTo" });
    expect(parseCanFilter({ timeFromMs: "1", timeToMs: "-0.0005" })).toMatchObject({ field: "timeToMs" });
    expect(parseCanFilter({ signalName: "X" })).toMatchObject({ field: "signalValue" });
    expect(parseCanFilter({ signalValue: "0" })).toMatchObject({ field: "signalName" });
    expect(parseCanFilter({ signalName: "X", signalValue: "0", signalOp: ">=" }))
      .toEqual({ filter: { signalName: "X", signalValue: 0, signalOp: ">=" } });
  });

  it("matches complete bytes, including when the first substring starts mid-byte", () => {
    expect(parseCanFilter({ dataHex: " 0xde ad:be.ef-10,11 " })).toEqual({ filter: { dataHex: "DEADBEEF1011" } });
    expect(frameMatches(frame(), { dataHex: "EADB" })).toBe(false);
    expect(frameMatches(frame({ dataHex: "DEADB0EADB" }), { dataHex: "EADB" })).toBe(true);
    expect(frameMatches(frame({ dataHex: "" }), { dataHex: "DEAD" })).toBe(false);
  });

  it("keeps data and time filters while drilling down into one bus, ID, format and frame kind", () => {
    const f = frame({ isExtended: true, channel: 0, isFd: true, timestampMs: 12 });
    const filter = groupFilter({ dataHex: "BEEF", timeToMs: 12 }, f);
    expect(frameMatches(f, filter)).toBe(true);
    for (const patch of [{ channel: 1 }, { isExtended: false }, { isFd: false }, { canId: 1 },
      { isRemote: true }, { errorFrame: true }, { dataHex: "DEAD" }, { timestampMs: 13 }]) {
      expect(frameMatches({ ...f, ...patch }, filter)).toBe(false);
    }
    expect(frameMatches(frame({ isRemote: true }), { frameKind: "remote", extended: false })).toBe(true);
    expect(frameMatches(frame({ errorFrame: true }), { frameKind: "error" })).toBe(true);
  });
});
