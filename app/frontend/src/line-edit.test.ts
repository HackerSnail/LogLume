import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { inverseRows, lineEdit, mapRowPosition } from "./line-edit";
import type { LineOp } from "./editorops";

function state(doc: string, ranges = [[0, 0]]) {
  return EditorState.create({
    doc, selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
}

describe("line operations", () => {
  it("matches a reference transform for random repeated, empty and Unicode lines", () => {
    let seed = 397;
    const roll = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
    const samples = ["β", " a", "台架", "", " ", "A", "\t", "b", "😀", "🚙 B", "ß"];
    for (let i = 0; i < 300; i++) {
      const rows = Array.from({ length: 2 + roll(37) }, () => samples[roll(samples.length)]);
      const text = rows.join("\n");
      const trailing = text.endsWith("\n");
      if (trailing) rows.pop();
      const input = state(text);
      const variants: [LineOp, string[]][] = [
        ["sort-asc", [...rows].sort((a, b) => a.localeCompare(b))],
        ["sort-desc", [...rows].sort((a, b) => b.localeCompare(a))],
        ["reverse", [...rows].reverse()], ["dedupe", [...new Set(rows)]],
        ["drop-empty", rows.filter(r => !!r.trim())], ["trim", rows.map(r => r.trim())],
        ["join", [rows.map(r => r.trim()).filter(Boolean).join(" ")]],
        ["lower", rows.map(r => r.toLowerCase())], ["upper", rows.map(r => r.toUpperCase())],
      ];
      for (const [op, expected] of variants) {
        const plan = lineEdit(input, op);
        const result = plan ? input.update(plan).newDoc : input.doc;
        expect(result.toString()).toBe(expected.join("\n") + (expected.length && trailing ? "\n" : ""));
        if (!plan || !(op.startsWith("sort") || op === "reverse")) continue;
        const inverse = inverseRows(plan.moves);
        for (let n = 1; n <= input.doc.lines; n++) {
          const old = input.doc.line(n);
          const target = mapRowPosition(input.doc, result, plan.moves, old.from)!;
          const back = mapRowPosition(result, input.doc, inverse, target);
          if (result.lineAt(target).text !== old.text || back !== old.from) throw Error(op + " moved the wrong row");
        }
      }
    }
  });

  it("coalesces two selections on one line and never transforms that line twice", () => {
    const st = state("abc def\nz\nb\nc", [[0, 2], [4, 7], [10, 13]]);
    const plan = lineEdit(st, "upper")!;
    expect(st.update(plan).newDoc.toString()).toBe("ABC DEF\nz\nB\nC");
    expect(plan.selection.ranges.map(r => [r.from, r.to])).toEqual([[0, 7], [10, 13]]);
  });

  it("drops blank rows without leaving a stray separator, including the whole document", () => {
    for (const [text, start, end, expected] of [
      ["\n", 0, 0, ""], ["\n  \n", 0, 0, ""], ["abc\n\n", 4, 5, "abc\n"],
      ["\n\nlast", 0, 2, "last"], ["ok\n \n ", 3, 6, "ok"],
    ] as const) {
      const st = state(text, [[start, end]]);
      const plan = lineEdit(st, "drop-empty")!;
      expect(st.update(plan).newDoc.toString()).toBe(expected);
    }
  });
});
