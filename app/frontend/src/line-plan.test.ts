import { EditorSelection, EditorState, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { largeLineEdit, lineEdit, lineScope, workerLineEdit } from "./line-edit";
import { transformSlices } from "./line-plan";
import type { LineOp } from "./editorops";

function selected(doc: string, ranges: number[][]) {
  return EditorState.create({ doc, extensions: [EditorState.allowMultipleSelections.of(true)],
    selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b)), ranges.length - 1) });
}

function background(state: EditorState, op: LineOp) {
  const scope = lineScope(state);
  const slices = scope.inputs.map(({ doc, from, to }) => ({ from, text: doc.sliceString(from, to) }));
  const results = transformSlices(slices, op);
  return workerLineEdit(scope, results);
}

describe("line worker plans", () => {
  it("uses affected rows and characters, including a single very long line", () => {
    const state = EditorState.create({ doc: Text.of(Array<string>(20000).fill("b")) });
    expect(largeLineEdit(lineScope(state), "sort-asc")).toBe(true);
    expect(largeLineEdit(lineScope(state), "trim")).toBe(false);
    const short = state.update({ selection: { anchor: 1, head: 3 } }).state;
    expect(largeLineEdit(lineScope(short), "sort-asc")).toBe(false);
    const long = selected("A".repeat(1024 * 1024), [[0, 1]]);
    expect(largeLineEdit(lineScope(long), "lower")).toBe(true);
    expect(largeLineEdit(lineScope(EditorState.create({ doc: "\n".repeat(60000) })), "drop-empty")).toBe(true);
  });

  it("skips untouched blocks and returns only row indices for permutations and filters", () => {
    const slices = [{ from: 0, text: "a\nb" }, { from: 10, text: "c\nb\nc" }];
    for (const op of ["sort-asc", "dedupe", "reverse", "drop-empty"] as const) {
      const result = transformSlices([...slices, { from: 20, text: "c\n \n" }], op);
      expect(result.length).toBeGreaterThan(0);
      for (const entry of result) {
        expect(entry.text).toBeUndefined();
        expect(entry.targets).toBeInstanceOf(Int32Array);
      }
    }
    expect(transformSlices(slices, "dedupe")).toEqual([
      { index: 1, size: 2, targets: new Int32Array([0, 1, 0]) },
    ]);
    expect(transformSlices(slices, "lower")).toEqual([]);
  });

  it("distinguishes an empty output row from a removed block", () => {
    expect(lineEdit(EditorState.create(), "drop-empty")).toBeNull();
    expect(background(EditorState.create(), "drop-empty")).toBeNull();
    const input = selected("before\n \n \nafter\n", [[7, 11]]);
    const run = (op: LineOp) => input.update(background(input, op)!).newDoc.toString();
    expect(run("join")).toBe("before\n\nafter\n");
    expect(run("drop-empty")).toBe("before\nafter\n");
    expect(run("trim")).toBe("before\n\n\nafter\n");
  });

  it("matches synchronous row order, cursor direction and bookmark maps for disjoint blocks", () => {
    const rows = ["abc", "x", "z", "  ", " ", "", "🚚", "ß", "A", "　", "\t台架", "ß"];
    let seed = 1847;
    const roll = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
    for (let i = 0; i < 75; i++) {
      const doc = Text.of(Array.from({ length: 45 }, () => rows[roll(rows.length)]));
      const state = selected(doc.toString(), [
        [doc.line(5).from, 0], [doc.line(10).from, doc.line(16).to],
        [doc.line(25).from, doc.line(25).from], [doc.line(32).from, doc.length],
      ]);
      for (const op of ["sort-asc", "sort-desc", "reverse", "dedupe", "drop-empty", "trim", "join", "lower", "upper"] as const) {
        const plan = background(state, op);
        const sync = lineEdit(state, op);
        expect(plan?.changes.toJSON()).toEqual(sync?.changes.toJSON());
        expect(plan?.selection.toJSON()).toEqual(sync?.selection.toJSON());
        expect(plan?.moves).toEqual(sync?.moves);
      }
    }
  });
});
