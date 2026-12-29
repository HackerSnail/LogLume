import { Text } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overviewBuckets, OVERVIEW_MAX_LINES } from "./editortools";
import { overviewDensity, overviewWindow } from "./overview";

afterEach(() => { vi.restoreAllMocks(); });

describe("overview density", () => {
  it("counts whitespace and includes the last row when the quotient rounds down", () => {
    expect(overviewDensity(Text.of(["", "\t ", "　", "工况", "   👍"]), 80)).toEqual([0, 0, 0, 1, 1]);
    const lines = Array<string>(61).fill("");
    lines[60] = "last";
    expect(overviewBuckets(61, 7)[6]).toEqual([53, 61]);
    expect(overviewDensity(Text.of(lines), 7)).toEqual([0, 0, 0, 0, 0, 0, 1 / 9]);
    expect(overviewDensity(Text.empty, 90)).toEqual([0]);
  });

  it("matches a full recount across tree boundaries, insertions and removals", () => {
    let doc = Text.of(Array.from({ length: 32787 }, (_, i) => i % 11 < 4 ? "a" : " "));
    for (let i = 0; i < 19; i++) {
      const first = 1 + (i * 877) % 9000;
      doc = doc.replace(doc.line(first).from, doc.line(first + i * 3).to, Text.of(["  ", "b", "", "中"]));
      const height = 113 + i * 29;
      const rows = doc.toJSON();
      const expected = overviewBuckets(doc.lines, height).map(([a, b]) =>
        rows.slice(a - 1, b).filter(line => line.trim()).length / (b - a + 1));
      expect(overviewDensity(doc, height)).toEqual(expected);
    }
  });

  it("reuses unmodified text on resize and local edits without reading the entire document", () => {
    const doc = Text.of(Array<string>(64_000).fill("x"));
    const reads = vi.spyOn(Text.prototype, "toJSON");
    expect(overviewDensity(doc, 300).every(v => v === 1)).toBe(true);
    const visited = () => reads.mock.results.reduce((n, r) => n + r.value.length, 0);
    expect(visited()).toBe(doc.lines);
    reads.mockClear();
    expect(overviewDensity(doc, 601)).toHaveLength(601);
    expect(visited()).toBe(0);
    const changed = doc.replace(0, 1, Text.empty);
    expect(overviewDensity(changed, 640)[0]).toBe(0.99);
    expect(visited()).toBeLessThan(128);
  });

  it("skips density work when hidden or over the line limit", () => {
    const doc = Text.of(Array<string>(OVERVIEW_MAX_LINES + 1).fill(""));
    const reads = vi.spyOn(Text.prototype, "toJSON");
    expect(overviewDensity(doc, 800)).toEqual([]);
    expect(overviewDensity(Text.of(["test"]), 0)).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });

  it("keeps the viewport inside both ends, even for millions of lines", () => {
    expect(overviewWindow(1, 5, 10, 800)).toEqual({ top: 0, height: 400 });
    expect(overviewWindow(6, 10, 10, 800)).toEqual({ top: 400, height: 400 });
    expect(overviewWindow(1, 20, 3_000_000, 800)).toEqual({ top: 0, height: 4 });
    expect(overviewWindow(2_999_981, 3_000_000, 3_000_000, 800)).toEqual({ top: 796, height: 4 });
    expect(overviewWindow(1, 1, 1, 2)).toEqual({ top: 0, height: 2 });
  });
});
