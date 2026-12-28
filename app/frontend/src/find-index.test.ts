import { describe, expect, it } from "vitest";
import { indexMatches, literalInput, MatchIndex, type MatchSpan } from "./find-index";
import { reviewReplacements, type MatchOptions } from "./replacetools";

function find(text: string, pattern: string, options?: Partial<MatchOptions>) {
  return new MatchIndex(indexMatches([{ from: 0, text }],
    { find: pattern, mode: "literal", caseSensitive: true, ...options }));
}

describe("indexed editor search", () => {
  it("checks random sparse, dense and variable-width lookups against an expanded reference", () => {
    let seed = 661;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let trial = 0; trial < 120; trial++) {
      const text = Array.from({ length: next() % 100 + 1 }, () =>
        ["a", "车", "🚗", "bb", "\n", "b", "b", " ", "---"][next() % 9]).join("");
      const regex = /b+|a|🚗|--/gu;
      const list: MatchSpan[] = Array.from(text.matchAll(regex), m => ({ from: m.index!, to: m.index! + m[0].length }));
      const hits = find(text, regex.source, { mode: "regex" });
      expect(hits.count).toBe(list.length);
      expect(list.map((_, i) => hits.at(i))).toEqual(list);
      expect(list.map(x => hits.exact(x))).toEqual(list.map((_, i) => i));
      const expected: number[] = [], actual: number[] = [];
      for (let pos = 0; pos <= text.length; pos++) {
        expected.push(list.filter(x => x.from < pos).length, list.filter(x => x.to <= pos).length);
        actual.push(hits.lowerBound(pos), hits.lowerBound(pos, true));
      }
      expect(actual).toEqual(expected);
    }
  });

  it("stores a hundred thousand evenly spaced matches in one run and wraps both ways", () => {
    const data = indexMatches([{ from: 12, text: "🚗 ".repeat(100000) }],
      { find: "🚗", mode: "literal", caseSensitive: false });
    expect(data.words.byteLength).toBe(16);
    const hits = new MatchIndex(data);
    expect(hits.at(99999)).toEqual({ from: 300009, to: 300011 });
    expect(hits.step(hits.at(99999), 1)).toEqual({ index: 0, wrapped: true });
    expect(hits.step(hits.at(0), -1)).toEqual({ index: 99999, wrapped: true });
    expect(hits.step({ from: 15, to: 15 }, 1)).toEqual({ index: 1, wrapped: false });
    expect(() => hits.at(100000)).toThrow();
  });

  it("matches across lines, retains scope offsets, skips zero-width hits and respects Unicode boundaries", () => {
    const src = "[a]\\one\t二\r\n🚗";
    const literal = literalInput(src);
    expect(find(src.replace("\r\n", "\n"), literal.text, literal).count).toBe(1);
    expect(find("你好 你 你_ 你", "你", { wholeWord: true }).count).toBe(2);
    const data = indexMatches([{ from: 8, text: "A\nb" }, { from: 21, text: "a" }],
      { mode: "regex", find: "^a|$", caseSensitive: false, multiline: true });
    expect(data.skipped).toBe(3);
    const hits = new MatchIndex(data);
    expect(hits.at(1)).toEqual({ from: 21, to: 22 });
    expect(find("x", "no").step({ from: 0, to: 0 }, 1)).toBeNull();
    expect(() => find("x", "(", { mode: "regex" })).toThrow(/正则/);
  });

  it("fails explicitly on overlapping scopes and bounded storage without dropping results", () => {
    const options: MatchOptions = { mode: "regex", find: "a+", caseSensitive: false };
    expect(() => indexMatches([{ from: 0, text: "aa a" }], options, 4)).toThrow(/索引/);
    expect(() => indexMatches([{ from: 1, text: "a" }, { from: 0, text: "aa" }], options)).toThrow(/选区/);
    expect(find("a aa ".repeat(1200), "a+", options).count).toBe(2400);
  });

  it("replaces only the verified hit with full lookaround, named captures and scope context", () => {
    const slices = [{ from: 100, text: "x=12 x=34" }];
    const options = { mode: "regex" as const, caseSensitive: true, find: "(?<=x=)(?<id>\\d+)", replacement: "[$<id>]-$1-$\x60-$'",
      only: { from: 107, to: 109 } };
    expect(reviewReplacements(slices, options).changes).toEqual([
      { from: 107, to: 109, insert: "[34]-34-x=12 x=-" },
    ]);
    expect(reviewReplacements(slices, { ...options, replacement: "$&" }).unchanged).toBe(1);
    expect(() => reviewReplacements(slices, { ...options, only: { from: 107, to: 108 } })).toThrow(/变化/);
    expect(reviewReplacements(slices, { ...options, only: undefined }).changes).toHaveLength(2);
  });
});
