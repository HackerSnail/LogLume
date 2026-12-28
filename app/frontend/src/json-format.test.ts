import { describe, expect, it } from "vitest";
import { jsonPlan, jsonText } from "./json-format";
import type { FormatPlan } from "./format-plan";

function apply(text: string, plan: FormatPlan): string {
  const pieces: string[] = [];
  let i = 0;
  for (const { from, to, insert } of plan.changes) {
    if (from < i || to < from || to > text.length) throw new Error("invalid change");
    pieces.push(text.slice(i, from), insert);
    i = to;
  }
  pieces.push(text.slice(i));
  return pieces.join("");
}

describe("lossless JSON layout", () => {
  it("preserves number spelling, key order, duplicate keys, escapes, Unicode and a final newline", () => {
    const text = String.raw`{"10":9007199254740993,"1":-0,"10":1.2300E+555,"__proto__":{"x":"\u4E2D\\n\/\t"},"二":" 🚗  } { [ , \" \\ x ","a":[],"b":{}}`;
    const result = jsonText(text + "\n", "json");
    if (!result.ok) throw new Error(result.error);
    expect(result.text).toContain('  "10": 9007199254740993,\n  "1": -0,\n  "10": 1.2300E+555,');
    expect(result.text).toContain('  "a": [],\n  "b": {}\n}\n');
    expect(jsonText(result.text, "json-min")).toEqual({ ok: true, text: text + "\n" });
    expect(jsonPlan([{ from: 0, text: result.text }], "json").changes).toEqual([]);
    expect(jsonText("\uFEFF  [true,null] ", "json-min")).toEqual({ ok: true, text: "\uFEFF[true,null]" });
  });

  it("matches strict JSON acceptance across deterministic mutations and valid reference output", () => {
    let seed = 4093;
    const next = (limit: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % limit;
    const chars = '[]{}qzt"\n\r\f\\,:0-+\tNx_ 1fc.🚙';
    let accepted = 0, invalid = 0;
    for (let i = 0; i < 4200; i++) {
      const data = [false, true, null, [null], next(99), -112.4e-6, {}, { a: [i, "a\n\b\\车\"4🚗"] }];
      const text = JSON.stringify(data[next(data.length)], null, next(5));
      const start = next(text.length + 1);
      const mutation = i % 4 === 0 ? text : text.slice(0, start) + chars[next(chars.length)] + text.slice(start + next(3));
      let ok = true;
      try { JSON.parse(mutation); } catch { ok = false; }
      const result = jsonText(mutation, "json");
      if (result.ok !== ok) throw new Error(JSON.stringify({ mutation, result }));
      if (result.ok) {
        accepted++;
        if (JSON.stringify(JSON.parse(result.text)) !== JSON.stringify(JSON.parse(mutation))) throw new Error(mutation);
      } else invalid++;
    }
    expect(accepted).toBeGreaterThan(1000);
    expect(invalid).toBeGreaterThan(1000);
  });

  it("reports original UTF-16 offsets for invalid values, escapes, keys, commas and trailing data", () => {
    for (const [text, at] of [
      ["", 0], ["[1,]", 3], ['{"a":1,}', 7], ["01", 1], ["-.", 1], ["1.", 2], ["1e+", 3],
      ['"\\x"', 2], ['"\\u1Z"', 4], ['"abc', 4], ['"x\n"', 2], ['{a:1}', 1],
      ["{}[]", 2], ["nulL", 3], ['{"🚗" 0}', 6], ["\u00A0[]", 0], ["[}", 1],
    ] as const) {
      const plan = jsonPlan([{ from: 90, text }], "json");
      expect(plan.changes).toHaveLength(0);
      expect(plan.issues[0]?.at, text).toBe(90 + at);
    }
  });

  it("keeps all changes atomic across selections and JSON Lines, including blank rows and final terminator", () => {
    const text = ' { "a":1 } \n  \n\t{ "a" : -0 } \n';
    const plan = jsonPlan([{ from: 0, text }], "jsonl-min");
    expect(plan.records).toBe(2);
    expect(apply(text, plan)).toBe('{"a":1}\n  \n{"a":-0}\n');
    expect(jsonPlan([{ from: 0, text }], "jsonl-check").changes).toEqual([]);
    const fail = jsonPlan([{ from: 3, text }, { from: 90, text: "[1,]\ntrue\n1e\n" }], "jsonl-min");
    expect(fail.invalid).toBe(2);
    expect(fail.issues.map(i => i.at)).toEqual([93, 102]);
    expect(fail.changes).toEqual([]);
    expect(jsonPlan([{ from: 2, text: "[]" }, { from: 9, text: "null" }], "json-check").invalid).toBe(0);
    expect(() => jsonPlan([{ from: 2, text: "[]" }, { from: 3, text: "1" }], "json")).toThrow(/选区/);
  });

  it("bounds diagnostics and growth, and handles deep input without recursing", () => {
    const bad = jsonPlan([{ from: 0, text: "[\n".repeat(1234) }], "jsonl-check");
    expect(bad.issues).toHaveLength(1000);
    expect(bad.invalid).toBe(1234);
    const nested = "[".repeat(15000) + "0" + "]".repeat(15000);
    expect(jsonPlan([{ from: 0, text: nested }], "json-check").invalid).toBe(0);
    expect(() => jsonPlan([{ from: 0, text: nested }], "json", 128)).toThrow(/增长/);
    const deep = '{"a":['.repeat(128) + 'null' + ']}'.repeat(128);
    expect(jsonText(deep, "json-min")).toEqual({ ok: true, text: deep });
    expect(jsonText(deep.slice(0, -2) + "}}", "json-check").ok).toBe(false);
  });

  it("coalesces dense changes without dropping strings or joining separate ranges", () => {
    const n = 25000;
    const part = '{"id":9007199254740993,"k":"a  b\\t"}';
    const formatted = '{ "id" : 9007199254740993, "k" : "a  b\\t" }';
    const text = (formatted + "\n").repeat(n);
    const src = text + "skip me\n" + text;
    const expected = (part + "\n").repeat(n);
    const anchors = [text.length + 8 + 12000 * (formatted.length + 1), 15000 * (formatted.length + 1) + 10];
    const plan = jsonPlan([{ from: 0, text }, { from: text.length + 8, text }], "jsonl-min", undefined, anchors);
    for (const anchor of anchors) expect(plan.changes.some(c => c.from < anchor && c.to > anchor)).toBe(false);
    expect(plan.changes.length).toBeLessThan(9000);
    expect(apply(src, plan)).toBe(expected + "skip me\n" + expected);
  });
});
