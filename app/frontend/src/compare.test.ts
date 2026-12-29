// @vitest-environment jsdom
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialKeys, nextBlock, parseSpan, prepareSide, sameSource, type CompareSource } from "./compare-model";
import { compareClose, compareOpen, compareOutput, compareRows, type CompareCell, type CompareInfo, type CompareRow } from "./ipc";
import { appendExcerpt, CompareList } from "./compare-list";
import { CompareDialog } from "./compare-view";

const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc.invoke,
  Channel: class { onmessage?: (payload: unknown) => void },
}));
afterEach(() => { ipc.invoke.mockReset(); document.body.replaceChildren(); });

const source = (id: number, saved = false): CompareSource => ({
  id, key: (saved ? "saved-" : "") + id, revision: 3, path: "file", name: "file", label: String(id),
  encoding: "GBK", saved, large: false,
});

function cell(line: number, text: string): CompareCell {
  return { line, text, newline: true, clippedEnd: false, clippedStart: false, column: 1, mark: null };
}
function row(block: number | null, before = 0): CompareRow {
  return { left: cell(1, "old"), right: cell(1, "new"), block, before, first: true, ignored: false };
}

describe("comparison inputs", () => {
  it("orders neighboring tabs, an explicit peer and the saved version even with document id zero", () => {
    const docs = [source(0), source(1), source(1, true), source(2)];
    expect(initialKeys([], 0)).toEqual(["", ""]);
    expect(initialKeys(docs.slice(0, 1), 0)).toEqual(["0", ""]);
    expect(initialKeys(docs, 2)).toEqual(["1", "2"]);
    expect(initialKeys(docs, 0)).toEqual(["1", "0"]);
    expect(initialKeys(docs, 1)).toEqual(["saved-1", "1"]);
    expect(initialKeys(docs, 1, 0)).toEqual(["0", "1"]);
  });

  it("parses inclusive bounds and rejects malformed, reversed and overflowing ranges", () => {
    expect(parseSpan("")).toEqual({ first: 1, last: null });
    expect(parseSpan(" : 5 ")).toEqual({ first: 1, last: 5 });
    expect(parseSpan("7：")).toEqual({ first: 7, last: null });
    expect(parseSpan(" 7 ")).toEqual({ first: 7, last: 7 });
    for (const input of ["0", "2.5", "-1", "4:1", ":", "2:3:4", "1e3", "4294967296", "0:10"]) {
      expect(() => parseSpan(input)).toThrow();
    }
  });

  it("includes original terminators, keeps an empty draft and never slices disk sources", () => {
    const draft = { ...source(2), doc: Text.of(["a", "🚗", "", "b", ""]) };
    expect(prepareSide(draft, "2:3")).toEqual({
      docId: 2, name: "file", first: 2, last: 3, input: { encoding: "GBK", revision: 3, text: "🚗\n\n" },
    });
    expect(prepareSide(draft, "4:50").input.text).toBe("b\n");
    expect(() => prepareSide(draft, "5:")).toThrow(/超出/);
    expect(prepareSide({ ...draft, doc: Text.empty }, "").input.text).toBe("");
    expect(prepareSide({ ...draft, doc: Text.of(["x", "y"]) }, "2").input.text).toBe("y");
    expect(prepareSide(source(1), "90:").input.text).toBeNull();
    expect(prepareSide({ ...source(1, true), doc: draft.doc }, "2:3")).toEqual({
      docId: 1, name: "file", first: 2, last: 3, currentDisk: true,
      input: { encoding: "GBK", revision: 3, text: null },
    });
    expect(sameSource(draft, { ...draft })).toBe(true);
    expect(sameSource(draft, { ...draft, doc: Text.of(["new"]) })).toBe(false);
    expect(sameSource(source(0), { ...source(0), revision: 4 })).toBe(false);
    expect(sameSource(source(1, true), source(1))).toBe(false);
  });
});

describe("difference navigation", () => {
  it("keeps focus in the dialog and stale results disabled until a fresh run", async () => {
    const proto = HTMLDialogElement.prototype;
    const original = [proto.showModal, proto.close];
    proto.showModal = function () { this.open = true; };
    proto.close = function () { this.open = false; };
    let revision = 1;
    let sessionId = 0;
    ipc.invoke.mockImplementation(async cmd => {
      if (cmd === "compare_open") return { sessionId: ++sessionId, leftLines: 1, rightLines: 1, blocks: 1,
        rows: 1, changedRows: 1, inserted: 0, deleted: 0, modified: 1, unchanged: 0, ignored: 0, coarse: false };
      if (cmd === "compare_rows") return { start: 0, anchor: 0, rows: [row(0)] };
    });
    const dialog = new CompareDialog({ active: 2, sources: () => [source(1), { ...source(2), revision }],
      open: vi.fn(), reveal: vi.fn(), editor: vi.fn(), merged: vi.fn(), closed: vi.fn() });
    try {
      const button = (name: string) => document.querySelector<HTMLButtonElement>('[data-act="' + name + '"]')!;
      await vi.waitFor(() => expect(button("copy").disabled).toBe(false));
      revision++;
      dialog.invalidate(2);
      document.querySelector<HTMLInputElement>("input[name=ignoreCase]")!.click();
      expect(button("copy").disabled).toBe(true);
      expect(document.querySelector(".cmp-status")?.textContent).toContain("原文已变化");
      expect(sessionId).toBe(1);
      button("run").focus();
      button("run").click();
      expect(document.activeElement).toBe(document.querySelector(".cmp-list"));
      await vi.waitFor(() => expect(button("copy").disabled).toBe(false));
      expect(sessionId).toBe(2);
    } finally {
      dialog.close();
      [proto.showModal, proto.close] = original as [typeof proto.showModal, typeof proto.close];
    }
  });

  it.each(["watch", "confirm", "ok"])("rechecks disk while reviewing a merge (%s)", async scenario => {
    const proto = HTMLDialogElement.prototype;
    const original = [proto.showModal, proto.close];
    proto.showModal = function () { this.open = true; };
    proto.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
    const view = new EditorView({ state: EditorState.create({ doc: "new\n" }) });
    const merged = vi.fn();
    const verify = vi.fn();
    const part = (text: string) => ({ text, line: 1, count: 1 });
    ipc.invoke.mockImplementation(async cmd => {
      if (cmd === "compare_open") return { sessionId: 7, leftLines: 1, rightLines: 1, blocks: 1,
        rows: 1, changedRows: 1, inserted: 0, deleted: 0, modified: 1, unchanged: 0, ignored: 0, coarse: false };
      if (cmd === "compare_rows") return { start: 0, anchor: 0, rows: [row(0)] };
      if (cmd === "compare_blocks") return [{ left: part("old\n"), right: part("new\n") }];
      if (cmd === "compare_verify") return verify();
    });
    const dialog = new CompareDialog({ active: 0, sources: () => [
      { ...source(0), doc: view.state.doc }, source(0, true),
    ], editor: () => view, open: vi.fn(), reveal: vi.fn(), merged, closed: vi.fn() });
    try {
      const button = (name: string) => document.querySelector<HTMLButtonElement>('[data-act="' + name + '"]')!;
      const accept = () => document.querySelector<HTMLButtonElement>(".cmp-merge [data-choice=right]");
      await vi.waitFor(() => expect(button("merge").disabled).toBe(false));
      expect(button("left").disabled).toBe(true);
      dialog.diskChanged(0); // delayed notification about the version in the preview
      await vi.waitFor(() => expect(verify).toHaveBeenCalledOnce());
      button("merge").click();
      await vi.waitFor(() => expect(accept()).not.toBeNull());
      expect(document.querySelector(".cmp-merge [data-choice=left]")).toBeNull();
      if (scenario !== "ok") verify.mockRejectedValueOnce({ code: "invalid_argument", message: "磁盘已变化" });
      if (scenario === "watch") dialog.diskChanged(0);
      else accept()!.click();
      await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2));
      if (scenario === "ok") {
        await vi.waitFor(() => expect(merged).toHaveBeenCalledWith(0, 1));
        expect(view.state.doc.toString()).toBe("old\n");
      } else {
        await vi.waitFor(() => expect(document.querySelector(".cmp-status")?.textContent).toContain("磁盘已变化"));
        expect(accept()).toBeNull();
        expect(button("copy").disabled).toBe(true);
        expect(merged).not.toHaveBeenCalled();
        expect(view.state.doc.toString()).toBe("new\n");
      }
    } finally {
      dialog.close();
      view.destroy();
      [proto.showModal, proto.close] = original as [typeof proto.showModal, typeof proto.close];
    }
  });

  it("steps in either direction from changed and unchanged rows and wraps", () => {
    expect(nextBlock(row(2), 3, 1)).toBe(0);
    expect(nextBlock(row(0), 3, -1)).toBe(2);
    expect(nextBlock(row(null, 2), 4, 1)).toBe(2);
    expect(nextBlock(row(null, 2), 4, -1)).toBe(1);
    expect(nextBlock(row(null, 0), 4, -1)).toBe(3);
    expect(nextBlock(undefined, 0, 1)).toBeNull();
  });

  it("renders UTF-16 marks without interpreting log content as markup or splitting a surrogate", () => {
    const code = document.createElement("code");
    appendExcerpt(code, { ...cell(1, "😃🚗<img src=x>"), mark: [2, 4], clippedEnd: true, newline: false }, 1);
    expect(code.querySelector("mark")?.textContent).toBe("🚗");
    expect(code.textContent).toContain("😃🚗<img src=x>…");
    expect(code.querySelector("img")).toBeNull();
    expect(code.textContent).toContain("无末尾换行");
  });

  it("ignores delayed pages from an older comparison and a closed list", async () => {
    const pending: ((value: object) => void)[] = [];
    ipc.invoke.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    const root = document.createElement("div");
    document.body.append(root);
    const events = { changed: vi.fn(), failed: vi.fn(), reveal: vi.fn(), checked: () => false, check: vi.fn() };
    const grid = new CompareList(root, events);
    const info = { sessionId: 1, blocks: 1, rows: 1, changedRows: 1 } as CompareInfo;
    grid.reset(info);
    grid.reset({ ...info, sessionId: 2 }, true, 0);
    const result = (name: string) => ({ start: 0, anchor: 0, rows: [{ ...row(0), left: cell(1, name) }] });
    pending[1](result("current"));
    await vi.waitFor(() => expect(root.textContent).toContain("current"));
    pending[0](result("stale"));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(root.textContent).not.toContain("stale");
    grid.go(0);
    grid.destroy();
    pending[2](result("closed"));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(root.textContent).not.toContain("closed");
    expect(events.failed).not.toHaveBeenCalled();
  });

  it("routes comparison cancellation before the first progress id and sends only paging and output parameters afterwards", async () => {
    const controller = new AbortController();
    const progress = vi.fn();
    ipc.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "compare_open") {
        controller.abort();
        args.onProgress.onmessage({ requestId: 0, stage: "left", lines: 0 });
        args.onProgress.onmessage({ requestId: 0, stage: "align", lines: 0 });
      }
    });
    const request = { left: prepareSide(source(1), ""), right: prepareSide(source(2), "3:"), ignoreCase: true, ignoreSpace: false };
    await compareOpen(request, progress, controller.signal);
    const page = { sessionId: 9, start: 0, count: 50, compact: true, block: 12 };
    await compareRows(page);
    await compareOutput(9, "d.diff", 4, progress);
    await compareClose(9);
    expect(progress).not.toHaveBeenCalled();
    expect(ipc.invoke.mock.calls).toEqual([
      ["compare_open", { request, onProgress: expect.anything() }],
      ["search_cancel", { requestId: 0 }],
      ["compare_rows", { page }],
      ["compare_output", { sessionId: 9, targetPath: "d.diff", context: 4, onProgress: expect.anything() }],
      ["compare_close", { sessionId: 9 }],
    ]);
  });
});
