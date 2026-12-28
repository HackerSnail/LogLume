// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, redo, undo } from "@codemirror/commands";
import { applyMerge, planMerge, target } from "./compare-edit";
import type { CompareBlock, ComparePart } from "./ipc";
import type { Side } from "./compare-model";

const part = (line: number, text: string): ComparePart => ({
  line, text, count: !text ? 0 : text.split("\n").length - Number(text.endsWith("\n")),
});
const block = (left: number, before: string, right: number, after: string): CompareBlock =>
  ({ left: part(left, before), right: part(right, after) });
function result(doc: string, side: Side, blocks: CompareBlock[]): string {
  const state = EditorState.create({ doc });
  const changes = planMerge(state.doc, side, blocks);
  return state.update({ changes }).newDoc.toString();
}

describe("merge reviewed comparison blocks", () => {
  it("applies exact edits in either direction and preserves omitted changes and ignored spacing", () => {
    const blocks = [block(1, "", 1, "start\n"), block(3, "a\n", 4, "b\nc\n"), block(5, "drop\n", 7, "")];
    const a = " EC U \n🚗\na\ncommon\ndrop\n";
    const b = "start\nec u\n🚗\nb\nc\ncommon\n";
    expect(result(a, "left", blocks)).toBe("start\n EC U \n🚗\nb\nc\ncommon\n");
    expect(result(b, "right", blocks)).toBe("ec u\n🚗\na\ncommon\ndrop\n");
    expect(result(a, "left", [blocks[0], blocks[2]])).toBe("start\n EC U \n🚗\na\ncommon\n");
  });

  it("preserves blank lines and distinguishes an empty file, EOF and a missing final terminator", () => {
    expect(result("", "left", [block(1, "", 1, "头\n\n")])).toBe("头\n\n");
    expect(result("a\n", "left", [block(2, "", 2, "last")])).toBe("a\nlast");
    expect(result("a", "left", [block(2, "", 1, "last")])).toBe("a\nlast");
    expect(result("a\n", "left", [block(1, "a\n", 1, "a")])).toBe("a");
    expect(result("x", "right", [block(1, "", 1, "x")])).toBe("");
    expect(result("a\nb\n", "right", [block(1, "中", 1, "a\n")])).toBe("中\nb\n");
    expect(result("a\nb\n", "right", [block(1, "中", 2, "")])).toBe("a\n中\nb\n");
    expect(() => result("a\nb\n", "right", [block(1, "a", 1, "a\n")])).toThrow(/相邻/);
  });

  it("groups adjacent edits sharing one insertion point without reversing them", () => {
    const edits = [block(1, "", 1, "old\n"), block(1, "end\n", 2, "end")];
    expect(result("end\n", "left", edits)).toBe("old\nend");
    expect(result("old\nend", "right", edits)).toBe("end\n");
    expect(result("old\nend", "right", [edits[0]])).toBe("end");
    expect(result("old\nend", "right", [edits[1]])).toBe("old\nend\n");
  });

  it("uses an unabridged change even when the on-screen excerpt would be short", () => {
    const prefix = "车🚗".repeat(30_000);
    const edits = [block(1, prefix + "old", 1, prefix + "new")];
    expect(result(prefix + "old", "left", edits)).toBe(prefix + "new");
  });

  it("rejects stale text, malformed locations and overlaps before applying any part", () => {
    const doc = Text.of(["ok", "x"]);
    const good = block(1, "ok\n", 1, "edit\n");
    for (const bad of [block(2, "y", 2, ""), block(4, "", 1, "oops"), block(0, "", 1, "bad"), good]) {
      expect(() => planMerge(doc, "left", [good, bad])).toThrow(/变化/);
    }
    expect(() => planMerge(doc, "left", [])).toThrow(/请选择/);
    expect(() => planMerge(doc, "left", new Array(10_001).fill(good))).toThrow(/请选择/);
  });

  it("keeps multiple disjoint edits one undo step isolated from adjacent typing", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "a\nb\nc", extensions: [history()] }) });
    try {
      view.dispatch({ changes: { from: 2, insert: "prior" }, userEvent: "input.type" });
      const before = target(view)!;
      const edits = [block(1, "a\n", 1, "A\n"), block(3, "c", 3, "C")];
      applyMerge(before, "left", edits);
      expect(view.state.doc.toString()).toBe("A\npriorb\nC");
      expect(() => applyMerge(before, "left", edits)).toThrow(/变化/);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\npriorb\nc");
      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("A\npriorb\nC");
    } finally { view.destroy(); }
  });

  it("never treats a read-only or noneditable view as a destination", () => {
    expect(target()).toBeUndefined();
    for (const extension of [EditorState.readOnly.of(true), EditorView.editable.of(false)]) {
      const view = new EditorView({ state: EditorState.create({ extensions: [extension] }) });
      try {
        expect(target(view)).toBeUndefined();
        expect(() => applyMerge({ view, doc: view.state.doc }, "left", [block(1, "", 1, "new")])).toThrow(/只读/);
        expect(view.state.doc.toString()).toBe("");
      } finally { view.destroy(); }
    }
  });
});
