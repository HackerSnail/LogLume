import { describe, expect, it, vi } from "vitest";
import { applyLineOp, transformRows } from "./editorops";
import { parseMacros, serializeMacros, type MacroOp } from "./editortools";
import { LINE_OPS, lineCommands } from "./line-commands";

describe("line sorting and cleanup", () => {
  it("compares embedded counters with natural sorting, preserving equal runs", () => {
    const rows = ["通道12-1", "通道02-7", "通道2-10", "通道2-7", "通道2-1"];
    expect(applyLineOp(rows, "sort-natural-asc")).toEqual([rows[4], rows[1], rows[3], rows[2], rows[0]]);
    expect(applyLineOp(rows, "sort-natural-desc")).toEqual([rows[0], rows[2], rows[1], rows[3], rows[4]]);
    expect(applyLineOp(["设备18446744073709551616", "设备18446744073709551615", "设备7"], "sort-natural-asc"))
      .toEqual(["设备7", "设备18446744073709551615", "设备18446744073709551616"]);
  });

  it("sorts signed decimals exactly, preserving headers, spacing, ties and empty slots", () => {
    const rows = ["时间戳", " 9007199254740993 ", "1.00", "note", "-1.3e2", "", "9007199254740992", "+1", "0x2", ".7"];
    const asc = [0, 4, 9, 3, 2, 5, 7, 6, 8, 1], desc = [0, 1, 6, 3, 2, 5, 7, 9, 8, 4];
    expect(applyLineOp(rows, "sort-number-asc")).toEqual(asc.map(i => rows[i]));
    const sorted = transformRows(rows, "sort-number-desc");
    expect(sorted.lines).toEqual(desc.map(i => rows[i]));
    expect(Array.from(sorted.targets!)).toEqual(rows.map((_, i) => desc.indexOf(i)));
  });

  it("compares fractions beyond double precision and exponents without large expansions", () => {
    const ordered = ["-1e1000000000", "-100.0000000000000001", "-100", "-1e-900", "0", "-0", "+0e7",
      "1e-999999999", "1.00000000000000001", "1.00000000000000002", "1e300", "1e1000000000"];
    const rows = [...ordered.slice(7).reverse(), ...ordered.slice(4, 7), ...ordered.slice(0, 4).reverse()];
    expect(applyLineOp(rows, "sort-number-asc")).toEqual(ordered);
    const other = ["--", "1e1000000001", "NaN", "1_000", "2.2v", "Infinity", ""];
    expect(applyLineOp(other, "sort-number-desc")).toEqual(other);
  });

  it("checks exact occurrence counts including whitespace while preserving order", () => {
    const rows = ["A", "A", "a", "", "b", "A", "b", " ", "a ", ""];
    expect(applyLineOp(rows, "dedupe-adjacent")).toEqual(["A", "a", "", "b", "A", "b", " ", "a ", ""]);
    expect(applyLineOp(rows, "keep-unique")).toEqual(["a", " ", "a "]);
    expect(applyLineOp(rows, "keep-repeated")).toEqual(["A", "A", "", "b", "A", "b", ""]);
    expect(Array.from(transformRows(rows, "keep-repeated").targets!)).toEqual([0, 1, -1, 2, 3, 4, 5, -1, -1, 6]);
  });

  it("retains the original first blank line and maps all merged rows to it", () => {
    const rows = [" \t", "", "　", "  ab  ", "\tc ", "", " ", "ok", " "];
    const plan = transformRows(rows, "collapse-empty");
    expect(plan.lines).toEqual([" \t", "  ab  ", "\tc ", "", "ok", " "]);
    expect(Array.from(plan.targets!)).toEqual([0, 0, 0, 1, 2, 3, 3, 4, 5]);
    expect(applyLineOp(rows, "trim-start")).toEqual(["", "", "", "ab  ", "c ", "", "", "ok", ""]);
    expect(applyLineOp(rows, "trim-end")).toEqual(["", "", "", "  ab", "\tc", "", "", "ok", ""]);
  });

  it("provides distinct palette entries and preserves every named macro across sessions", () => {
    const run = vi.fn();
    const commands = lineCommands(run);
    expect(new Set(commands.map(c => c.id)).size).toBe(LINE_OPS.length);
    expect(commands.map(c => c.id)).toEqual(expect.arrayContaining(["reverse-lines", "join-lines", "sort-asc"]));
    for (const command of commands) command.run();
    expect(run.mock.calls.map(([op]) => op)).toEqual(LINE_OPS);
    const ops: MacroOp[] = LINE_OPS.map(op => ({ kind: "line", op }));
    expect(parseMacros(serializeMacros([{ name: "台架清理", ops }]))).toEqual([{ name: "台架清理", ops }]);
  });
});
