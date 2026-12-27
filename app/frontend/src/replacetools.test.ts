import { describe, expect, it } from "vitest";
import { buildReplaceRe, escapeRegex, planReplacements, scanMatches, type ReplaceOptions } from "./replacetools";

const options: ReplaceOptions = { find: "val", replacement: "X", mode: "literal", caseSensitive: true };
function plan(text: string, extra: Partial<ReplaceOptions> = {}) {
  const result = planReplacements([{ text, from: 0 }], { ...options, ...extra });
  const parts = [];
  let prev = 0;
  for (const { from, to, insert } of result.changes) {
    parts.push(text.slice(prev, from), insert);
    prev = to;
  }
  return { ...result, result: parts.join("") + text.slice(prev) };
}

describe("reviewed replacement plans", () => {
  it("escapes literal metacharacters and treats dollars verbatim", () => {
    expect(escapeRegex("a.b*c[d]e(f)g{}h$^i|j\\k")).toBe("a\\.b\\*c\\[d\\]e\\(f\\)g\\{\\}h\\$\\^i\\|j\\\\k");
    expect(plan("xa.b(c)y", { find: "a.b(c)", replacement: "$&$1" }).result).toBe("x$&$1y");
    expect(plan("a,b\na,c", { find: "a" })).toMatchObject({ matches: 2, result: "X,b\nX,c" });
  });

  it("rejects an empty pattern and invalid regular expressions", () => {
    expect(buildReplaceRe("", "literal", true)).toHaveProperty("error");
    expect(buildReplaceRe("([", "regex", true)).toHaveProperty("error");
    expect(() => plan("x", { find: "([", mode: "regex" })).toThrow(/正则无效/);
  });

  it("keeps match offsets, counts and insertion text in the same stream", () => {
    expect(plan("row val=1\nrow val=2\nno hit").changes).toEqual([
      { from: 4, to: 7, insert: "X" }, { from: 14, to: 17, insert: "X" },
    ]);
    const reg = { mode: "regex" as const, find: "x*" };
    expect(plan("bab", reg)).toMatchObject({ matches: 0, skipped: 4, changes: [], result: "bab" });
    expect(plan("axx", reg)).toMatchObject({ matches: 1, skipped: 2, result: "aX" });
    expect(plan("🚗x", { ...reg, allowEmpty: true })).toMatchObject({ matches: 3, result: "X🚗XX" });
    expect([...scanMatches("🚗", /^|$/gu)].map(m => m.index)).toEqual([0, 2]);
  });

  it("supports line anchors, optional empty matches and escaping for Windows paths and newlines", () => {
    const re: ReplaceOptions = { ...options, find: "^", mode: "regex", multiline: true, allowEmpty: true };
    expect(plan("A\nB\n", re).result).toBe("XA\nXB\nX");
    expect(plan("C:\\new\\temp", { find: "\\new", replacement: "\\n" }).result).toBe("C:\\n\\temp");
    expect(plan("a\nb\tc", { find: "\\r\\nb\\t", replacement: "\\t\\\\\\n", escapes: true }).result).toBe("a\t\\\nc");
    expect(plan("a\nb", { ...re, find: "(a)\\n(b)", replacement: "$2\\n$1", escapes: true }).result).toBe("b\na");
  });

  it("matches Unicode characters intact, including case-insensitive and whole-word searches", () => {
    expect(plan("🚗", { find: ".", mode: "regex" })).toMatchObject({ matches: 1, result: "X" });
    const words = "CAN can CAN_2 CANBUS 台CAN架";
    expect(plan(words, { find: "can" }).matches).toBe(1);
    expect(plan(words, { find: "can", caseSensitive: false }).matches).toBe(5);
    expect(plan(words, { find: "can", caseSensitive: false, wholeWord: true }).result).toBe("X X CAN_2 CANBUS 台CAN架");
    expect(plan("传感器 左传感器", { find: "传感器", wholeWord: true }).matches).toBe(1);
  });

  it("matches JS substitutions for lookaround, named, missing and optional groups, dollars and context", () => {
    const text = "v1=2 v05=09 # zQ";
    for (const re of [/(?<=v)(\d+)=(0)?(\d)(?!\d)/gu, /v(?<key>\d+)=(?<zero>0)?(?<n>\d)/gu]) {
      for (const replacement of ["[$1][$2][$3][$0][$01][$03][$30][$10][$99][$100][$0001]",
        "$<n>=$<key> $<zero> $<absent>", "$&|$$|$$1|$\x60|$'|$<$&>|$"]) {
        expect(plan(text, { mode: "regex", find: re.source, replacement }).result).toBe(text.replace(re, replacement));
      }
    }
  });

  it("uses absolute offsets and evaluates independent selected ranges without crossing gaps", () => {
    const slices = [{ from: 4, text: "🚗a" }, { from: 20, text: "b🚗" }];
    expect(planReplacements(slices, { ...options, find: "ab" }).changes).toEqual([]);
    expect(planReplacements(slices, { ...options, mode: "regex", find: "a|b", replacement: "<$&>" }).changes)
      .toEqual([{ from: 6, to: 7, insert: "<a>" }, { from: 20, to: 21, insert: "<b>" }]);
    expect(() => planReplacements(slices.reverse(), options)).toThrow(/选区/);
    const adjacent = [{ from: 0, text: "a" }, { from: 1, text: "b" }];
    expect(planReplacements(adjacent, { ...options, mode: "regex", find: "^|$", allowEmpty: true }).matches).toBe(3);
    expect(() => planReplacements(adjacent, { ...options, mode: "regex", find: "^|$", replacement: "$'", allowEmpty: true }))
      .toThrow(/冲突/);
  });

  it("skips unchanged replacements and rejects excess output without returning a partial plan", () => {
    expect(plan("val val", { mode: "regex", replacement: "$&" }))
      .toMatchObject({ matches: 2, unchanged: 2, changes: [], result: "val val" });
    const slices = [{ from: 0, text: "val val val" }];
    expect(() => planReplacements(slices, options, { changes: 1, insert: 20 })).toThrow(/共 3 处匹配/);
    expect(() => planReplacements(slices, options, { changes: 3, insert: 2 })).toThrow(/总计/);
    expect(() => planReplacements(slices, { ...options, mode: "regex", replacement: "$'".repeat(20) },
      { changes: 3, insert: 8 })).toThrow(/总计/);
    expect(planReplacements(slices, options, { changes: 3, insert: 3 }).changes).toHaveLength(3);
  });
});
