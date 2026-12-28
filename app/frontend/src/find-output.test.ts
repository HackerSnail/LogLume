import { Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { indexMatches, MatchIndex } from "./find-index";
import { hitBookmarks, HitChecks, hitLines, hitOutput, type HitRanges } from "./find-output";

function setup(text: string, find: string) {
  const doc = Text.of(text.split("\n"));
  const hits = new MatchIndex(indexMatches([{ from: 0, text }], { mode: "regex", caseSensitive: true, find }));
  const checks = new HitChecks(hits.count);
  const ranges = checks.targets;
  return { doc, hits, checks, ranges, signal: new AbortController().signal };
}

describe("search result selection", () => {
  it("coalesces, splits and extends checked and unchecked intervals without changing an earlier snapshot", () => {
    const checks = new HitChecks(100_000_000);
    checks.toggle(10);
    checks.toggle(99_999_998,true);
    const snapshot = checks.targets;
    expect(snapshot).toEqual([[10,99_999_999]]);
    checks.toggle(22);
    checks.toggle(14,true);
    expect(checks.ranges).toEqual([[10,14],[23,99_999_999]]);
    expect(checks.count).toBe(99_999_980);
    checks.toggle(14);
    checks.toggle(22,true);
    expect(checks.ranges).toEqual(snapshot);
    checks.all(true);
    expect(checks.ranges).toEqual([[0,100_000_000]]);
    checks.all(false);
    expect(checks.count).toBe(0);
    expect(checks.targets).toEqual([[0,100_000_000]]);
  });

  it("agrees with an expanded bitset after random check, range, clear and select-all operations", () => {
    let seed = 8402;
    const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const checks = new HitChecks(97);
    const reference = new Uint8Array(checks.total);
    let anchor = -1, selected = 0;
    for (let n = 0; n < 5000; n++) {
      const i = rand() % checks.total;
      if (rand() % 41 === 0) {
        const on = rand() % 2;
        reference.fill(on);
        anchor = -1;
        checks.all(!!on);
      } else {
        const extend = rand() % 5 === 0;
        if (!extend || anchor === -1) { anchor = i; selected = 1 - reference[i]; }
        reference.fill(selected, Math.min(anchor,i), Math.max(anchor,i) + 1);
        checks.toggle(i,extend);
      }
      const actual = Uint8Array.from(reference, (_,index) => Number(checks.has(index)));
      if (actual.some((v,i) => reference[i] !== v)) throw new Error("mismatch at operation " + n);
      expect(checks.count).toBe(reference.reduce((a,b) => a + b,0));
    }
  });
});

describe("full search result text", () => {
  it("retains exact matches and original lines without duplicate or extra trailing lines", async () => {
    const { doc,hits,checks,signal } = setup("aX X\nY\n\nX\nend", "X\\nY|X\\n|X");
    expect(hits.count).toBe(3);
    expect(await hitOutput(doc,hits,checks.targets,"matches",signal)).toEqual({ text:"X\nX\nY\nX\n", count:3 });
    expect(await hitOutput(doc,hits,checks.targets,"lines",signal)).toEqual({ text:"aX X\nY\nX", count:3 });
    checks.toggle(1);
    expect(await hitOutput(doc,hits,checks.targets,"lines",signal)).toEqual({ text:"aX X\nY", count:2 });
    expect(hitBookmarks(doc,hits,checks.targets,[1,5])).toEqual([1,2,5]);
    const blank = setup("a\n\nb\n", "\\n");
    expect(await hitOutput(blank.doc,blank.hits,blank.ranges,"lines",signal)).toEqual({ text:"a\n\nb", count:3 });
  });

  it("uses original 1-based UTF-16 columns and protects the spreadsheet only in TSV mode", async () => {
    const { doc,hits,ranges,signal } = setup("🚗=1+2\n -2.5\n@cmd\tX\nprint", "=1\\+2|-2\\.5|@cmd\\tX\\nprint");
    expect((await hitOutput(doc,hits,ranges,"tsv",signal)).text).toBe(
      "行号\t列号\t匹配文本\r\n1\t3\t'=1+2\r\n2\t2\t-2.5\r\n3\t1\t'@cmd X print");
    expect((await hitOutput(doc,hits,ranges,"matches",signal)).text).toBe("=1+2\n-2.5\n@cmd\tX\nprint");
  });

  it("jumps over dense rows and agrees with a line-by-line reference on sparse subsets", () => {
    const doc = Text.of(["a".repeat(500_000),"b"]);
    const hits = new MatchIndex({ words: Uint32Array.of(0,1,1,500_000), skipped: 0 });
    const spy = vi.spyOn(hits,"at");
    expect(hitBookmarks(doc,hits,[[0,hits.count]],[])).toEqual([1]);
    expect(spy).toHaveBeenCalledOnce();
    let seed = 321;
    const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let n = 0; n < 100; n++) {
      const text = Array.from({ length: 200 }, () => ["a","b","车","\n","x","😀"][rand()%6]).join("");
      const { doc,hits,checks } = setup(text, "a+|x\\n(?:😀|[ab])?|车|b\\n?|\\n+");
      const expected = new Set<number>();
      for (let i = 0; i < hits.count; i++) if (rand()%3) {
        checks.toggle(i);
        const { from,to } = hits.at(i);
        for (let j = from; j < to; j++) expected.add(doc.lineAt(j).number);
      }
      const actual = Array.from(hitLines(doc,hits,checks.ranges)).flatMap(
        ({ first,last }) => Array.from({ length: last-first+1 }, (_,i) => i + first));
      expect(actual).toEqual([...expected]);
    }
  });

  it("rejects overflowing UTF-8, cancelled jobs and excessive bookmarks atomically", async () => {
    const { doc,hits,ranges,signal } = setup("车\n车","车");
    expect((await hitOutput(doc,hits,ranges,"matches",signal,undefined,7)).text).toBe("车\n车");
    await expect(hitOutput(doc,hits,ranges,"matches",signal,undefined,6)).rejects.toThrow("16 MiB");
    const huge = setup("x\n".repeat(2001),"x");
    const all: HitRanges = [[0,huge.hits.count]];
    const existing = [1,7,8];
    expect(() => hitBookmarks(huge.doc,huge.hits,all,existing)).toThrow("2000");
    expect(existing).toEqual([1,7,8]);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(hitOutput(huge.doc,huge.hits,all,"lines",ctrl.signal)).rejects.toMatchObject({ name:"AbortError" });
  });
});
