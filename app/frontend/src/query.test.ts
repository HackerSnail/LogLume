import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { blankForm, BUILTIN_QUERIES, editorRows, hasScope, parsePresets, querySpec } from "./query";
import { RowIndex } from "./queryindex";

describe("query form", () => {
  it("supports simultaneous time, open line bounds, optional timestamp patterns and context", () => {
    const form = blankForm();
    expect(hasScope(form)).toBe(false);
    form.format = "clock";
    form.since = "23:59:00";
    form.until = "00:00:30";
    form.fromLine = " 345 ";
    form.keepUntimed = true;
    form.before = "7";
    form.after = "10000";
    expect(hasScope(form)).toBe(true);
    expect(querySpec(form)).toMatchObject({
      conditions: [], lineFrom: 345, lineTo: undefined, before: 7, after: 10000,
      time: { format: "clock", from: form.since, to: form.until, extractPattern: "", keepWhenNoTs: true },
    });
    form.format = "epoch_ms";
    form.extract = String.raw`(?<ts>\d+)`;
    form.since = "";
    form.until = "5000";
    form.fromLine = "";
    form.toLine = "999";
    expect(querySpec(form)).toMatchObject({
      time: { extractPattern: form.extract, from: undefined, to: "5000", format: "epoch_ms" },
      lineTo: 999, lineFrom: undefined,
    });
  });

  it("does not silently scan everything in a normal query", () => {
    expect(() => querySpec(blankForm())).toThrow("请输入查询条件");
    expect(querySpec(blankForm(), true)).toMatchObject({ conditions: [], time: undefined });
    const form = blankForm();
    form.fromLine = "3";
    form.toLine = "5";
    expect(querySpec(form)).toMatchObject({ lineFrom: 3, lineTo: 5, time: undefined });
  });

  it("rejects reversed, fractional, signed and overflowing line and context values", () => {
    for (const bad of ["0", "1.5", "1e2", "12x", "-1", "4294967296"]) {
      expect(() => querySpec({ ...blankForm(), fromLine: bad })).toThrow("行号须");
    }
    expect(() => querySpec({ ...blankForm(), fromLine: "9", toLine: "2" })).toThrow("不能大于");
    for (const bad of ["-1", "10001", "0.5", "+1"]) {
      expect(() => querySpec({ ...blankForm(), toLine: "10", after: bad })).toThrow("前后文");
    }
  });

  it("keeps literal spaces and both condition modes, omitting empty inputs and view flags", () => {
    const form = blankForm();
    form.conditions.push({ mode: "include", kind: "literal", text: "   " },
      { mode: "exclude", kind: "regex", text: " foo " });
    form.matchAny = true;
    form.caseSensitive = true;
    const spec = querySpec(form);
    expect(spec.conditions).toEqual(form.conditions.slice(1));
    expect(spec).toMatchObject({ caseSensitive: true, matchAny: true });
    expect(spec).not.toHaveProperty("hideNon");
    expect(spec).not.toHaveProperty("highlight");
  });

  it("rejects invalid local presets, strips foreign data and accepts every built-in query", () => {
    const p = BUILTIN_QUERIES[0];
    expect(parsePresets("not-json")).toEqual([]);
    expect(parsePresets("{}")).toEqual([]);
    expect(parsePresets(JSON.stringify([
      null, 3, { name: "bad", form: blankForm() },
      { ...p, form: { ...p.form, conditions: [null] } },
      { ...p, form: { ...p.form, before: "invalid" } },
      { ...p, path: "private", form: { ...p.form, unrelated: [1] } },
      ...BUILTIN_QUERIES,
    ]))).toEqual(BUILTIN_QUERIES);
  });

  it("extracts only specified editor ranges, preserving empty and non-BMP lines with a UTF-8 budget", () => {
    const doc = Text.of(["🚗", "跳过", "", "故障", "last"]);
    const rows = new RowIndex();
    rows.append(0, 0);
    rows.append(2, 3);
    expect(editorRows(doc, rows, 12)).toBe("🚗\n\n故障");
    expect(() => editorRows(doc, rows, 11)).toThrow("16 MiB");
    expect(editorRows(doc, new RowIndex())).toBe("");
  });
});
