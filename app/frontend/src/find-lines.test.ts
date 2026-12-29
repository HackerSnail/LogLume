import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { editableLines, foundLines } from "./find-lines";
import type { FifHit, FifRequest, FifTab } from "./ipc";
import type { ReplaceTarget } from "./replace-batch";

const request: FifRequest = { root: "", pattern: "warn", mode: "literal", caseSensitive: false, word: true,
  include: "", exclude: "", recursive: false, hiddenDirs: false, maxHits: 1000 };
const tab = (docId: number, kind: FifTab["kind"] = "file"): FifTab => ({
  docId, kind, path: docId + "/log", name: "log", position: docId, revision: 9, version: 5, lines: 3, encoding: "GBK",
});
const hit = (t: FifTab, line: number): FifHit => ({ tab: t, path: t.path, absolute: t.path, encoding: t.encoding,
  line, column: 20000, length: 4, mark: [1, 5], text: "…warn…" });
function target(id: number): ReplaceTarget {
  const view = { state: EditorState.create({ doc: "first\nsecond\nlast" }) } as EditorView;
  return { id, view, name: "log", title: id + "/log", dirty: false, current: () => true, activate: () => {} };
}

describe("find result line scope", () => {
  it("retains sorted unique source lines per tab without retaining preview text", () => {
    const a = tab(1), b = tab(2, "draft");
    const result = foundLines([hit(a, 3), hit(b, 3), hit(a, 1), hit(a, 1)], request, true);
    expect(result.groups).toEqual([{ tab: a, lines: [1, 3] }, { tab: b, lines: [3] }]);
    expect(result.count).toBe(3);
    expect(result.partial).toBe(true);
    expect(result.options).toEqual({ find: "warn", caseSensitive: false, wholeWord: true, mode: "literal", replacement: "" });
    expect(JSON.stringify(result)).not.toContain("…warn…");
  });

  it("skips monitor, missing, stale and out-of-range sources and rechecks the original identity", () => {
    const range = foundLines([hit(tab(1), 1), hit(tab(2, "monitor"), 2), hit(tab(3), 1), hit(tab(4), 2),
      hit(tab(5), 3), hit(tab(5), 4)], request, false);
    let version = 5;
    const sources = editableLines(range, [target(1), target(2), target(4), target(5)], t => t.docId !== 4 && t.version === version);
    expect(sources.map(t => [t.id, t.lines])).toEqual([[1, [1]]]);
    expect(sources[0].current()).toBe(true);
    version++;
    expect(sources[0].current()).toBe(false);
  });

  it("rejects mixed versions and invalid rows without expanding to a document or directory", () => {
    const a = tab(1);
    expect(() => foundLines([hit(a, 1), hit({ ...a, revision: 10 }, 2)], request, false)).toThrow(/不同版本/);
    expect(() => foundLines([hit(a, 0)], request, false)).toThrow(/原文位置/);
    expect(() => foundLines([{ ...hit(a, 1), tab: undefined }], request, false)).toThrow(/原文位置/);
  });
});
