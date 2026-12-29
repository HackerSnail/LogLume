import { describe, expect, it } from "vitest";
import { busId, entryFilter, entryText, extended, formula, frameDefinition, localEntries, messageId, reason,
  signalBits, type DbcSignal, type Entry } from "./dbc-model";
import type { DbcInfo } from "./ipc";

const standard = { id: 291, line: 2, transmitter: "ECU", dlc: 8, name: "Bench", signalCount: 1 };
const ext = { ...standard, id: 2147483939, transmitter: "HIL", line: 6 };
const info: DbcInfo = {
  dbcId: 1, nodeCount: 2, version: "1", messages: [standard, ext],
  errors: [{ line: 4, kind: "bad SG_", context: "SG_ Invalid : 0|x@1+" }],
};
const sig: DbcSignal = {
  message: 1, position: 1, name: "Counter", line: 8, littleEndian: false, kind: "u", mux: "m1",
  startBit: 7, length: 64, requiredBytes: 8, factor: .5, offset: -3.5, minimum: "0",
  maximum: "18446744073709551615", unit: "+cmd\n\tbad", matched: null, enumCount: 2, receivers: ["ECU"],
};

describe("DBC browser metadata", () => {
  it("distinguishes bus IDs from DBC flag bits and keeps the selected format", () => {
    expect(busId(ext)).toBe(291);
    expect(messageId(ext)).toBe("0x123 · 扩展");
    expect(extended({ ...standard, id: 2048 })).toBe(true);
    expect(extended(standard)).toBe(false);
    expect(localEntries(info, "messages", "0x123 bench")).toHaveLength(2);
    expect(localEntries(info, "messages", "扩展 HIL")).toEqual([{ type: "messages", index: 1, msg: ext }]);
    expect(localEntries(info, "messages", "2147483939")).toHaveLength(1);
    expect(entryFilter({ type: "messages", index: 0, msg: standard })).toEqual({ idFrom: 291, idTo: 291, extended: false });
  });

  it("finds the decoder's declaration by format, with first-match and unmarked low-ID fallback", () => {
    const f = { canId: 291, msgName: "Bench", errorFrame: false };
    const data = { ...info, messages: [ext, standard, { ...standard, name: "Other" }] };
    expect(frameDefinition(data, f, 0)).toEqual({ message: 1, position: 0, actualExtended: false });
    expect(frameDefinition(data, { ...f, isExtended: true })?.message).toBe(0);
    expect(frameDefinition(data, { ...f, msgName: "Other" })).toBeUndefined();
    expect(frameDefinition(data, { ...f, msgName: undefined })).toBeUndefined();
    expect(frameDefinition(data, { ...f, errorFrame: true })).toBeUndefined();
    expect(frameDefinition(data, f, 1)).toBeUndefined();
    expect(frameDefinition({ ...info, messages: [ext] }, f)).toMatchObject({ message: 0, actualExtended: false });
    expect(frameDefinition({ ...info, messages: [standard] }, { ...f, isExtended: true })).toBeUndefined();
    expect(frameDefinition({ ...info, messages: [{ ...standard, id: 8192 }] }, { ...f, canId: 8192 })?.message).toBe(0);
  });

  it("preserves exact enum limits in filters and escapes spreadsheet entry text", () => {
    const row: Entry = { type: "signals", msg: ext, signal: sig };
    expect(entryFilter(row).signalOp).toBe("present");
    expect(entryFilter(row, { raw: "18446744073709551615", label: "Top" })).toEqual({
      idFrom: 291, idTo: 291, extended: true, signalName: "Counter", signalPosition: 2, signalOp: "==", signalRaw: "18446744073709551615",
    });
    expect(entryText(row)).toContain("18446744073709551615\t'+cmd bad\tECU");
    expect(formula(sig)).toBe("原始值 × 0.5 − 3.5");
  });

  it("uses the enum code instead of raw IEEE bits when selecting a floating-point label", () => {
    for (const kind of ["f32", "f64"] as const) {
      const filter = entryFilter({ type: "signals", msg: ext, signal: { ...sig, kind } }, { raw: "-1", label: "Run" });
      expect(filter.signalEnumCode).toBe("-1");
      expect(filter.signalRaw).toBeUndefined();
      expect(filter.signalPosition).toBe(2);
    }
  });

  it("searches the reason, source text and one-based line in import diagnostics", () => {
    expect(reason(info.errors[0])).toBe("信号声明格式错误");
    expect(localEntries(info, "warnings", "信号 4 INVALID")).toHaveLength(1);
    expect(localEntries(info, "warnings", "bad bo_")).toEqual([]);
  });

  it("explains ambiguous enum targets, exclusions and conflicts without losing the raw reason", () => {
    const warn = (kind: string) => ({ kind, context: "VAL_ 291 Mode", line: 7 });
    const data = { ...info, errors: [
      warn("invalid BO_ id (reserved bits 29 or 30 set)"), warn("ambiguous VAL_ signal"),
      warn("VAL_ references an unknown signal"), warn("conflicting VAL_ labels (first conflicting raw value: -1)"),
    ] };
    expect(localEntries(data, "warnings", "保留位")).toHaveLength(1);
    expect(localEntries(data, "warnings", "枚举 同名")).toHaveLength(1);
    expect(localEntries(data, "warnings", "unknown 找不到")).toHaveLength(1);
    const conflicts = localEntries(data, "warnings", "冲突");
    expect(conflicts).toHaveLength(1);
    expect(entryText(conflicts[0])).toContain("first conflicting raw value: -1");
  });

  it("walks Intel and Motorola across byte boundaries in raw significance order", () => {
    expect(signalBits({ startBit: 6, length: 5, littleEndian: true })).toEqual([6, 7, 8, 9, 10]);
    expect(signalBits({ startBit: 2, length: 5, littleEndian: false })).toEqual([14, 15, 0, 1, 2]);
    expect(signalBits(sig).slice(0, 8)).toEqual([56, 57, 58, 59, 60, 61, 62, 63]);
    expect(signalBits(sig)[63]).toBe(7);
    expect(new Set(signalBits({ startBit: 511, length: 64, littleEndian: false })).size).toBe(64);
  });
});
