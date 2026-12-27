import { EditorState } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorHandle } from "./editor";
import type { ListView } from "./listview";
import type { QueryResult } from "./querypanel";
import { prepareExcerpt } from "./aiscenario";

const io = vi.hoisted(() => ({ sample: vi.fn(), sparse: vi.fn() }));
vi.mock("./ipc", () => ({ issueSample: io.sample, docLinesAt: io.sparse }));

const doc = { docId: 5, path: "/sensitive/test.log", revision: 42, encoding: "GBK", totalLines: null };
const control = () => new AbortController().signal;
function edit() {
  const state = EditorState.create({ doc: "WARN X\nok\nFATAL B\n", selection: { anchor: 0, head: 7 } });
  return { view: { state }, isDirty: () => true, snapshot: () => state } as unknown as EditorHandle;
}

afterEach(() => vi.resetAllMocks());

describe("document samples before review", () => {
  it("uses the exact visible unsaved version, checks local totals and stops before a cancelled read", async () => {
    const editor = edit();
    io.sample.mockResolvedValue({ hitCount: 2, scanned: 3, truncated: false, lines: [
      { line: 1, text: "WARN X" }, { line: 3, text: "FATAL B" },
    ] });
    const ctx = await prepareExcerpt({ ...doc, editor }, "errors", "note", control(), vi.fn());
    expect(io.sample.mock.calls[0][1]).toEqual({ revision: 42, encoding: "GBK", text: editor.view.state.doc.toString() });
    expect(ctx.messages[1].content).toContain("L3 | FATAL B");
    expect(io.sparse).not.toHaveBeenCalled();
    io.sample.mockResolvedValue({ hitCount: 2, scanned: 3, truncated: false, lines: [] });
    await expect(prepareExcerpt(doc, "errors", "", control(), vi.fn())).rejects.toThrow(/完整/);
    const cancel = new AbortController();
    cancel.abort();
    await expect(prepareExcerpt(doc, "errors", "", cancel.signal, vi.fn())).rejects.toThrow();
    expect(io.sample).toHaveBeenCalledTimes(2);
  });

  it("keeps context separate from a selection ending at column one", async () => {
    const ctx = await prepareExcerpt({ ...doc, editor: edit() }, "explain", "", control(), vi.fn());
    expect(ctx.messages[1].content).toContain("选中范围：第 1 行（文件共 4 行）");
    expect(ctx.messages[1].content).toContain("L2 | ok");
  });

  it("never fills in hidden source rows when previewing a read-only selection", async () => {
    const list = { selectedLines: () => ({ from: 1, to: 90 }), sampleSelection: () => [1, 90] } as unknown as ListView;
    io.sparse.mockResolvedValue({ lines: [{ index: 1, text: "start" }, { index: 90, text: "tail", sourceBytes: 50_000 }] });
    const ctx = await prepareExcerpt({ ...doc, list }, "explain", "", control(), vi.fn());
    expect(io.sparse).toHaveBeenCalledWith(5, [1, 90]);
    expect(ctx.messages[1].content).toContain("L2 | start\nL91 | tail");
    expect(ctx.messages[1].content).toContain("仍在索引");
    expect(ctx.label).toContain("已截断");
  });

  it("summarizes only direct matched rows and discloses query conditions", async () => {
    const query = { hits: { matches: { length: 1, at: () => 2 } }, spec: {
      conditions: [{ text: "private", kind: "literal", mode: "exclude" }],
      lineFrom: 3, caseSensitive: false, before: 1, after: 1,
    } } as unknown as QueryResult;
    const ctx = await prepareExcerpt({ ...doc, query, editor: edit() }, "query", "", control(), vi.fn());
    expect(ctx.messages[1].content).toContain("排除「private」");
    expect(ctx.messages[1].content).toContain("L3 | FATAL B");
    expect(ctx.messages[1].content).not.toContain("WARN X");
    expect(io.sparse).not.toHaveBeenCalled();
  });
});
