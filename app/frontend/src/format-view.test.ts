// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { FormatBar } from "./format-view";
import { jsonPlan, type JsonCommand } from "./json-format";
import type { FormatPlan } from "./format-plan";
import type { TextInput } from "./text-job";

const jobs = vi.hoisted(() => vi.fn());
vi.mock("./text-job", () => ({ runTextJob: jobs }));

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach(cb => cb());
  jobs.mockReset();
});

function setup(text: string, selection?: EditorSelection) {
  jobs.mockImplementation(async (_start, input: TextInput[], opts: { kind: JsonCommand; anchors: number[] }) =>
    jsonPlan(input.map(s => ({ from: s.from, text: s.doc.sliceString(s.from, s.to) })), opts.kind, undefined, opts.anchors));
  const state = EditorState.create({ doc: text, selection, extensions: [history(), EditorState.allowMultipleSelections.of(true)] });
  const view = new EditorView({ state });
  const host = { view, notify: vi.fn(), current: vi.fn(() => true), anchors: () => [1], closed: vi.fn() };
  const panel = new FormatBar(12, host);
  document.body.append(panel.root);
  const button = (name: string) => panel.root.querySelector<HTMLButtonElement>(`[data-action=${name}]`)!;
  cleanup.push(() => { panel.close(); view.destroy(); });
  return { panel, host, view, button };
}

describe("formatting a captured document", () => {
  it("handles every nonempty selection in one undo step and leaves surrounding text untouched", async () => {
    const src = "pre [1, 2] gap [3, 4] end";
    const sel = EditorSelection.create([EditorSelection.range(10, 4), EditorSelection.range(15, 21)]);
    const { view, panel, host } = setup(src, sel);
    await panel.run("json-min");
    expect(view.state.doc.toString()).toBe("pre [1,2] gap [3,4] end");
    expect(view.state.selection.ranges).toHaveLength(2);
    expect(view.state.selection.main.head).toBe(4);
    expect(host.closed).toHaveBeenCalledOnce();
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(src);
  });

  it("does not rewrite the document or create an undo step if one record fails, and cycles all problems", async () => {
    const src = ' { "id": 1 }\n[1,]\n\n{"x":!}';
    const { view, panel, button } = setup(src);
    await panel.run("jsonl-min");
    expect(view.state.doc.toString()).toBe(src);
    expect(undo(view)).toBe(false);
    expect(panel.root.textContent).toContain("第 2 行第 4 列");
    button("prev").click();
    expect(panel.root.textContent).toContain("第 4 行第 6 列");
    expect(view.state.selection.main.head).toBe(src.indexOf("!"));
    button("next").click();
    expect(view.state.selection.main.head).toBe(src.indexOf("]"));
  });

  it.each(["stop", "edit", "change selection", "switch tab"])("ignores late results after %s", async what => {
    const { view, panel, host, button } = setup("[ 1 ]");
    let finish!: (plan: FormatPlan) => void;
    jobs.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const task = panel.run("json-min");
    if (what === "stop") button("close").click();
    else if (what === "edit") view.dispatch({ changes: { from: 0, insert: "x" } });
    else if (what === "change selection") view.dispatch({ selection: { anchor: 2 } });
    else host.current.mockReturnValue(false);
    finish(jsonPlan([{ from: 0, text: "[ 1 ]" }], "json-min"));
    await task;
    expect(view.state.doc.toString()).toBe(what === "edit" ? "x[ 1 ]" : "[ 1 ]");
    expect(host.closed).toHaveBeenCalledOnce();
    expect(jobs.mock.calls[0][3].aborted).toBe(true);
  });

  it("leaves validation and multi-caret-only inputs unchanged", async () => {
    const valid = setup(" { } ");
    await valid.panel.run("json-check");
    expect(valid.view.state.doc.toString()).toBe(" { } ");
    expect(valid.host.notify.mock.calls[0][0]).toContain("校验通过");
    const many = setup(" { } ", EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(3)]));
    await many.panel.run("json-min");
    expect(jobs).toHaveBeenCalledOnce();
    expect(many.host.notify.mock.calls[0][0]).toContain("多个光标");
  });
});
