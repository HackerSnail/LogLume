// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { openEditable } from "./editor";
import { LinePreview } from "./line-preview";
import type { DocInfo } from "./ipc";
import type { TextInput } from "./text-job";
import { transformSlices, type LineRequest, type LineResult } from "./line-plan";

const jobs = vi.hoisted(() => vi.fn());
vi.mock("./text-job", () => ({ runTextJob: jobs }));
vi.mock("./line.worker?worker&inline", () => ({ default: class {} }));

beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach(done => done());
  jobs.mockReset();
  document.body.replaceChildren();
});

async function setup(text: string, ranges?: number[][]) {
  jobs.mockImplementation(async (_start, inputs: TextInput[], options: LineRequest) =>
    transformSlices(inputs.map(({ from, to, doc }) => ({ from, text: doc.sliceString(from, to) })), options));
  const editor = await openEditable({ parent: document.body, info: { docId: 93, eol: "LF" } as DocInfo, ext: "txt" },
    { text, invalidCount: 0 });
  if (ranges) editor.view.dispatch({ selection: EditorSelection.create(ranges.map(([a, b]) => EditorSelection.range(a, b))) });
  const host = { editor, name: "data.log", active: vi.fn(() => true), closed: vi.fn(), notify: vi.fn(),
    create: vi.fn().mockResolvedValue(true) };
  const preview = new LinePreview(host);
  cleanups.push(() => { preview.close(); editor.destroy(); });
  const button = (action: string) => preview.root.querySelector<HTMLButtonElement>('[data-act="' + action + '"]')!;
  const choose = (name: string, op: string) => {
    const sel = preview.root.querySelector<HTMLSelectElement>('[name="' + name + '"]')!;
    sel.value = op;
    sel.dispatchEvent(new Event("change"));
  };
  const done = () => vi.waitFor(() => expect(button("stop").hidden).toBe(true), { interval: 5 });
  return { host, editor, preview, button, choose, done };
}

describe("line preview dialog", () => {
  it("applies exactly the reviewed plan once and restores both selection groups and marks", async () => {
    const text = "a\na\nsep\nb\nb\nc\n";
    const { editor, host, preview, button, choose, done } = await setup(text, [[0, 4], [12, 8]]);
    editor.loadBookmarkLines([2, 5, 6]);
    const previous = editor.view.state.selection;
    await done();
    choose("mode", "omitted");
    const numbers = [...preview.root.querySelectorAll(".line-number")].map(n => n.textContent);
    expect(numbers).toEqual(["2", "1", "5", "3"]);
    expect(editor.getText()).toBe(text);
    button("apply").click();
    expect(editor.getText()).toBe("a\nsep\nb\nc\n");
    expect(editor.bookmarkLines()).toEqual([1, 3, 4]);
    expect(jobs).toHaveBeenCalledOnce();
    expect(host.closed).toHaveBeenCalledOnce();
    expect(undo(editor.view)).toBe(true);
    expect(editor.getText()).toBe(text);
    expect(editor.bookmarkLines()).toEqual([2, 5, 6]);
    expect(editor.view.state.selection.eq(previous)).toBe(true);
  });

  it("previews a changed command, creates the entire document as a copy and leaves the original alone", async () => {
    const { editor, host, button, choose, done } = await setup("first\nb\na\nlast", [[6, 9]]);
    await done();
    expect(button("apply").disabled).toBe(true);
    choose("op", "sort-asc");
    await done();
    button("draft").click();
    await vi.waitFor(() => expect(host.closed).toHaveBeenCalledOnce());
    expect(host.create).toHaveBeenCalledWith("first\na\nb\nlast", "data-行操作.log");
    expect(editor.isDirty()).toBe(false);
  });

  it("rejects stale applies and records only applied commands", async () => {
    const { editor, button, done } = await setup("a\na");
    await done();
    editor.view.dispatch({ changes: { from: 0, insert: "keep" } });
    button("apply").click();
    expect(editor.getText()).toBe("keepa\na");
    const other = await setup("a\na");
    other.editor.startRecording();
    await other.done();
    other.button("apply").click();
    expect(other.editor.stopRecording()).toBe(1);
    expect(other.editor.macroOps()).toEqual([{ kind: "line", op: "dedupe" }]);
  });

  it("does not begin a large scan on open, keeps focus on stop and ignores a cancelled result", async () => {
    const { editor, preview, button } = await setup("a\n".repeat(30_000));
    expect(jobs).not.toHaveBeenCalled();
    let finish!: (result: LineResult[]) => void;
    jobs.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    button("preview").focus();
    button("preview").click();
    expect(document.activeElement).toBe(button("stop"));
    button("stop").click();
    expect(document.activeElement).toBe(button("preview"));
    finish([]);
    await Promise.resolve();
    expect(jobs.mock.calls[0][3].aborted).toBe(true);
    expect(button("apply").disabled).toBe(true);
    expect(preview.root.textContent).toContain("已停止");
    expect(editor.isDirty()).toBe(false);
  });

  it("keeps errors visible, allows retry and returns to the source without applying", async () => {
    const { editor, preview, button, done } = await setup("a\na\nb");
    await done();
    jobs.mockRejectedValueOnce(new Error("后台计算失败"));
    button("preview").click();
    await done();
    expect(button("apply").disabled).toBe(true);
    expect(preview.root.textContent).toContain("后台计算失败");
    button("preview").click();
    await done();
    preview.root.querySelector<HTMLButtonElement>("button.line-number")!.click();
    expect(editor.view.state.selection.main.head).toBe(2);
    expect(editor.getText()).toBe("a\na\nb");
    expect(preview.root.isConnected).toBe(false);
  });
});
