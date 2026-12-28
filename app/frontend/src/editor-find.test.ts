// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { EditorFindBar } from "./editor-find";
import { indexMatches } from "./find-index";
import { reviewReplacements, type ReplaceRequest } from "./replacetools";
import type { TextInput } from "./text-job";

const jobs = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./text-job", () => ({ runTextJob: jobs.run }));

// jsdom supplies no layout ranges. Allow CodeMirror's asynchronous
// measurement pass to see an empty rect, as for a detached DOM element.
for (const [name, fn] of [
  ["getClientRects", () => []],
  ["getBoundingClientRect", () => new DOMRect()],
] as const) {
  if (!(name in Range.prototype)) {
    Object.defineProperty(Range.prototype, name, { value: fn, configurable: true });
    afterAll(() => { Reflect.deleteProperty(Range.prototype, name); });
  }
}

const dispose: (() => void)[] = [];
afterEach(() => {
  dispose.splice(0).forEach(cleanup => cleanup());
  document.body.replaceChildren();
  jobs.run.mockReset();
});

function setup(text: string, selected?: EditorSelection) {
  jobs.run.mockImplementation(async (_start, input: TextInput[], options: ReplaceRequest) => {
    const slices = input.map(({ doc, from, to }) => ({ from, text: doc.sliceString(from, to) }));
    return options.only ? reviewReplacements(slices, options) : indexMatches(slices, options);
  });
  const state = EditorState.create({ doc: text, selection: selected, extensions: [history(), EditorState.allowMultipleSelections.of(true)] });
  const view = new EditorView({ state });
  const preview = vi.fn();
  const bar = new EditorFindBar(view, preview);
  document.body.append(bar.root);
  bar.open();
  dispose.push(() => { bar.destroy(); view.destroy(); });
  const get = <T extends HTMLElement = HTMLElement>(name: string) => bar.root.querySelector<T>(name)!;
  const pattern = get<HTMLInputElement>(".lf-pattern");
  const ordinal = get<HTMLInputElement>(".lf-ordinal");
  const type = (text: string) => {
    pattern.value = text;
    pattern.dispatchEvent(new Event("input"));
  };
  const key = (el: HTMLElement, key = "Enter", opts: KeyboardEventInit = {}) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
  const cmd = (name: string) => get<HTMLButtonElement>(`[data-action=${name}]`);
  const mode = (name: string) => get<HTMLButtonElement>(`[data-mode=${name}]`).click();
  const done = () => vi.waitFor(() => expect(get("progress").hidden).toBe(true), { interval: 5 });
  return { bar, view, preview, pattern, ordinal, type, get, key, cmd, mode, done };
}

describe("editable document find bar", () => {
  it("leaves composition alone, navigates by number and restores the original search on repeat", async () => {
    const { view, bar, pattern, type, key, ordinal, done, get } = setup("ABC abc ABC");
    pattern.dispatchEvent(new Event("compositionstart"));
    type("abc");
    key(pattern, "Enter", { isComposing: true });
    key(pattern);
    expect(jobs.run).not.toHaveBeenCalled();
    pattern.dispatchEvent(new Event("compositionend"));
    key(pattern);
    await done();
    expect(ordinal.value).toBe("1");
    expect(get(".lf-total").textContent).toBe("/ 3");
    ordinal.focus();
    ordinal.value = "3";
    key(ordinal);
    expect(view.state.selection.main.from).toBe(8);
    bar.step(1);
    expect(get(".lf-note").textContent).toContain("开头");
    bar.close();
    bar.open(undefined, -1);
    await done();
    expect(ordinal.value).toBe("3");
    expect(view.state.selection.main.from).toBe(8);
  });

  it("transfers the captured ranges into replacement preview even after jumping to one hit", async () => {
    const selection = EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(6, 9)]);
    const { bar, type, cmd, preview, get, done, view } = setup("a a a a a", selection);
    type("a");
    get<HTMLInputElement>(".lf-scope input").click();
    bar.step(1);
    await done();
    expect(get(".lf-total").textContent).toBe("/ 4");
    expect(view.state.selection.ranges).toHaveLength(1);
    cmd("preview").click();
    expect(preview.mock.calls[0][0].scope.map(({ from, to }: TextInput) => [from, to])).toEqual([[0, 3], [6, 9]]);
    cmd("select").click();
    expect(view.state.selection.ranges.map(x => x.from)).toEqual([0, 2, 6, 8]);
  });

  it("replaces one regex match and advances past the new text in a mapped selection, with one undo", async () => {
    const { view, bar, type, mode, cmd, get, done } = setup("x=12 x=34 x=56", EditorSelection.single(0, 9));
    mode("regex");
    type("(?<=x=)(\\d+)");
    get<HTMLInputElement>(".lf-scope input").click();
    bar.step(1);
    await done();
    expect(view.state.selection.main.from).toBe(2);
    cmd("expand").click();
    get<HTMLInputElement>(".ef-replace input").value = "[$1]";
    cmd("one").click();
    await done();
    expect(view.state.doc.toString()).toBe("x=[12] x=34 x=56");
    expect(view.state.selection.main.from).toBe(9);
    expect(bar.seed()?.scope?.[0].to).toBe(11);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("x=12 x=34 x=56");
  });

  it("pastes multiple lines into either field without changing the other field's meaning", async () => {
    const { bar, view, type, pattern, mode, cmd, done, get } = setup("C:\\new\\test C:\\new\\test");
    const replacement = get<HTMLInputElement>(".ef-replace input");
    function paste(field: HTMLInputElement, value: string) {
      const e = new Event("paste", { cancelable: true });
      Object.defineProperty(e, "clipboardData", { value: { getData: () => value } });
      field.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
    }
    type("C:\\new\\test");
    bar.step(1);
    await done();
    cmd("expand").click();
    replacement.value = "D:\\tmp=";
    paste(replacement, "a\r\nb\\test");
    expect(pattern.value).toBe("C:\\\\new\\\\test");
    expect(replacement.value).toBe("D:\\\\tmp=a\\nb\\\\test");
    cmd("one").click();
    await done();
    expect(view.state.doc.toString()).toBe("D:\\tmp=a\nb\\test C:\\new\\test");
    mode("regex");
    pattern.select();
    paste(pattern, "(\\w+)\n(b)");
    expect(bar.seed()?.options).toMatchObject({ mode: "regex", find: "(\\w+)\\n(b)" });
  });

  it("doesn't start an automatic search behind the preview and drops overlapping ranges", async () => {
    const selection = EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(6, 9)]);
    const { bar, view, type, cmd, get } = setup("a a a a a", selection);
    type("a");
    get<HTMLInputElement>(".lf-scope input").click();
    cmd("preview").click();
    await new Promise(resolve => setTimeout(resolve, 260));
    expect(jobs.run).not.toHaveBeenCalled();
    view.dispatch({ changes: { from: 0, to: 9, insert: "a a" } });
    expect(get(".lf-note").textContent).toContain("重叠");
    expect(() => bar.seed()).toThrow("原选区");
    expect(cmd("one").disabled).toBe(true);
  });

  it("aborts on edit and ignores answers from a superseded or hidden worker", async () => {
    const { bar, view, type, cmd, get } = setup("target");
    let resolve!: (data: object) => void;
    jobs.run.mockImplementation(() => new Promise(r => { resolve = r; }));
    type("target");
    bar.step(1);
    const signal = jobs.run.mock.calls[0][3];
    view.dispatch({ changes: { from: 0, to: 6, insert: "new" } });
    expect(signal.aborted).toBe(true);
    resolve({ words: Uint32Array.of(0, 6, 0, 1), skipped: 0 });
    await Promise.resolve();
    expect(get(".lf-count").hidden).toBe(true);
    expect(view.state.selection.main.empty).toBe(true);
    bar.step(1);
    cmd("stop").click();
    expect(jobs.run.mock.calls[1][3].aborted).toBe(true);
    expect(get(".lf-note").textContent).toContain("停止");
    bar.step(1);
    bar.activate(false);
    expect(jobs.run.mock.calls[2][3].aborted).toBe(true);
    expect(bar.root.hidden).toBe(true);
  });

  it("shows invalid and empty regex results without enabling destructive actions", async () => {
    const { bar, type, mode, get, cmd, done } = setup("word\nword");
    mode("regex");
    type("(");
    bar.step(1);
    await done();
    expect(get(".lf-error").textContent).toContain("正则");
    type("^");
    bar.step(1);
    await done();
    expect(get(".lf-note").textContent).toContain("跳过 2");
    expect(cmd("one").disabled).toBe(true);
    expect(cmd("select").disabled).toBe(true);
  });
});
