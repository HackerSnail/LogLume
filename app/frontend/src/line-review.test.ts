import { describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, Text } from "@codemirror/state";
import { LINE_OPS, type LineOp } from "./line-commands";
import { lineScope } from "./line-edit";
import { transformSlices } from "./line-plan";
import { draftText, lineReview, lineSample, PAGE_ROWS } from "./line-review";

function review(text: string, op: LineOp, ranges = [[0, 0]]) {
  const state = EditorState.create({
    doc: text,
    selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
  const scope = lineScope(state);
  const slices = scope.inputs.map(({ doc, from, to }) => ({ from, text: doc.sliceString(from, to) }));
  const results = transformSlices(slices, { preview: op });
  return lineReview(scope, results);
}

describe("line review index", () => {
  it("distinguishes row shifts from actual removals", () => {
    const result = review("a\nb\na\nc\nd\n", "dedupe");
    expect(result.counts).toEqual({ all: 5, different: 3, omitted: 1 });
    const positions = result.page("different", 1);
    expect(positions.map(pair => pair.before.number)).toEqual([3, 4, 5]);
    expect(positions.map(pair => pair.target?.text)).toEqual(["c", "d", undefined]);
    const [removed] = result.page("omitted", 1);
    expect(removed.before.number).toBe(3);
    expect(removed.target?.number).toBe(1);
    expect(removed.target?.text).toBe("a");
  });

  it("skips empty index segments and retains untouched blocks in full view", () => {
    const result = review("a\na\n-\nX\n-\nb\nb\n-\nZ", "dedupe", [[0, 4], [6, 7], [10, 14], [16, 17]]);
    expect(result.after.toString()).toBe("a\n-\nX\n-\nb\n-\nZ");
    expect(result.page("omitted", 1).map(({ before, target }) => [before.number, target?.number]))
      .toEqual([[2, 1], [7, 5]]);
    expect(result.page("all", 1).map(({ target }) => target?.number)).toEqual([1, undefined, 3, 5, undefined, 7]);
    expect(result.page("different", 1).map(p => p.before.number)).toEqual([2, 7]);
  });

  it("tracks removed and merged rows when there are multiple blank or repeated runs", () => {
    const input = "a\n \n\nb\n\t\n \nc\n";
    const drop = review(input, "drop-empty");
    expect(drop.page("omitted", 1).map(r => r.target)).toEqual([null, null, null, null]);
    const merge = review(input, "collapse-empty");
    expect(merge.page("omitted", 1).map(r => r.target?.text)).toEqual([" ", "\t"]);
    const join = review(input, "join");
    expect(join.page("omitted", 1).map(r => r.target?.text)).toEqual(Array(6).fill("a b c"));
    expect(review("only\n", "keep-repeated").after.length).toBe(0);
  });

  it("paginates both dense and sparse indexes without the final placeholder", () => {
    const rows = Array.from({ length: 20 * PAGE_ROWS + 3 }, (_, i) => String(i) + (i % 20 ? "" : "  "));
    const result = review(rows.join("\n") + "\n", "trim-end");
    expect(result.counts).toEqual({ all: rows.length, different: 41, omitted: 0 });
    expect(result.page("all", 21)).toHaveLength(3);
    expect(result.page("different", 2)[0].before.number).toBe(801);
    expect(result.page("different", 3)).toEqual([]);
    expect(result.page("omitted", 1)).toEqual([]);
  });

  it("indexes the actual outputs of all commands without indexing ordinary jobs", () => {
    const rows = ["AB", " AB", "  ", "", "2", "10", "-1", "  ", "  ", "test1", "test11", "test2", "AB"];
    for (const op of LINE_OPS) {
      const text = rows.join("\n");
      const result = review(text, op);
      const output = result.after.toString().split("\n");
      const expected = rows.filter((s, i) => output[i] !== s);
      expect(result.page("different", 1).map(r => r.before.text)).toEqual(expected);
      expect(result.counts.omitted).toBe(rows.length - output.length);
      expect(transformSlices([{ from: 0, text }], op).every(r => r.review === undefined)).toBe(true);
    }
  });

  it("clips both ends cleanly and checks encoded size before creating a draft", () => {
    expect(lineSample("\ta　 ", true)).toBe("→a□·");
    expect(lineSample("\ta　 ", false)).toBe("\ta　 ");
    const long = "a".repeat(239) + "🚙" + "b".repeat(100) + "🚙" + "c".repeat(159);
    expect(lineSample(long, true)).toBe("a".repeat(239) + "…" + "c".repeat(159));
    expect(draftText(Text.of(["a", "你好", ""]))).toBe("a\n你好\n");
    expect(() => draftText(Text.of(["汉".repeat(6 * 1024 * 1024)]))).toThrow("16 MiB");
    const tooLarge = { length: 20 * 1024 * 1024, toString: vi.fn() };
    expect(() => draftText(tooLarge as unknown as Text)).toThrow("16 MiB");
    expect(tooLarge.toString).not.toHaveBeenCalled();
  });
});
