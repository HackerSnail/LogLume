// @vitest-environment jsdom
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { EditorFindBar } from "./editor-find";
import { indexMatches } from "./find-index";
import { captureValues, type CaptureRequest } from "./find-capture";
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
  jobs.run.mockImplementation(async (_start, input: TextInput[], options: ReplaceRequest | CaptureRequest) => {
    const slices = input.map(({ doc, from, to }) => ({ from, text: doc.sliceString(from, to) }));
    if ("template" in options) return captureValues(slices, options);
    return options.only ? reviewReplacements(slices, options) : indexMatches(slices, options);
  });
  const state = EditorState.create({ doc: text, selection: selected, extensions: [history(), EditorState.allowMultipleSelections.of(true)] });
  const view = new EditorView({ state });
  const preview = vi.fn();
  const actions = { create: vi.fn().mockResolvedValue(true), bookmarks: () => [2], apply: vi.fn() };
  const bar = new EditorFindBar(view, preview, actions);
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
  return { bar, view, preview, pattern, ordinal, type, get, key, cmd, mode, done, actions };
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

  it("navigates virtual rows and extracts only the checked full matches in original order", async () => {
    const { actions, bar, view, pattern, type, done, key, get, cmd } = setup("A a\n<a>\nb a");
    type("a");
    key(pattern);
    await done();
    key(pattern, "Enter", { altKey: true });
    const list = get(".ef-rows");
    expect(document.activeElement).toBe(list);
    expect(list.querySelectorAll("mark")).toHaveLength(4);
    expect(list.querySelector("a")).toBeNull();
    key(list, "End");
    expect(view.state.selection.main.from).toBe(10);
    key(list," ");
    key(list,"Home");
    key(list," ");
    get("[data-hit=draft]").click();
    await vi.waitFor(() => expect(actions.create).toHaveBeenCalledWith("A\na","匹配文本.txt"));
    get("[data-hit=marks]").click();
    expect(actions.apply).toHaveBeenCalledWith([1,2,3]);
    expect(view.state.doc.toString()).toBe("A a\n<a>\nb a");
    get<HTMLSelectElement>(".ef-tools select").value = "lines";
    get("[data-hit=draft]").click();
    await vi.waitFor(() => expect(actions.create).toHaveBeenCalledWith("A a\nb a","命中行.txt"));
    bar.escape();
    expect(list.querySelectorAll("[aria-selected=true]")).toHaveLength(0);
    bar.escape();
    expect(cmd("results").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(pattern);
  });

  it("does not materialize all hits and invalidates checks after an edit or a new query", async () => {
    const { bar, type, get, done, view, key, cmd } = setup("a".repeat(25000));
    type("a");
    cmd("results").click();
    await done();
    const list = get(".ef-rows");
    expect(list.children[0].querySelectorAll("[data-index]").length).toBeLessThan(30);
    key(list,"End");
    expect(view.state.selection.main.from).toBe(24999);
    expect(list.querySelector(".current")?.getAttribute("aria-posinset")).toBe("25000");
    key(list,"a",{ ctrlKey:true });
    expect(get(".ef-target").textContent).toContain("勾选");
    bar.activate(false);
    bar.activate(true);
    expect(get(".ef-target").textContent).toContain("勾选");
    view.dispatch({ changes: { from: 0, to: 25000, insert: "abc" } });
    expect(get<HTMLButtonElement>("[data-hit=copy]").disabled).toBe(true);
    expect(list.childElementCount).toBe(1);
    expect(list.querySelectorAll("[data-index]")).toHaveLength(0);
    bar.step(1);
    await done();
    expect(get(".ef-target").textContent).toContain("全部 1");
    type("def");
    expect(get<HTMLButtonElement>("[data-hit=marks]").disabled).toBe(true);
  });

  it("keeps the checkbox position, ordinal and selected source range in sync", async () => {
    const { bar, view, type, get, done, cmd, ordinal } = setup("a a a a a");
    type("a");
    bar.step(1);
    await done();
    cmd("results").click();
    get("[data-index='1'] .ef-box").click();
    get("[data-index='3'] .ef-box").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(get(".ef-rows").querySelectorAll("[aria-selected=true]")).toHaveLength(3);
    expect(ordinal.value).toBe("4");
    expect(view.state.selection.main.from).toBe(6);
    expect(get(".ef-rows .current").dataset.index).toBe("3");
    bar.step(1);
    expect(get(".ef-rows .current").dataset.index).toBe("4");
  });

  it("allows cancellation before any clipboard or draft side effect", async () => {
    const { actions, bar, type, get, done, cmd } = setup("hi hi");
    type("hi");
    bar.step(1);
    await done();
    cmd("results").click();
    get("[data-hit=draft]").click();
    bar.escape();
    await Promise.resolve();
    expect(actions.create).not.toHaveBeenCalled();
    expect(get(".ef-info").textContent).toContain("停止");
    get("[data-hit=draft]").click();
    bar.activate(false);
    await Promise.resolve();
    expect(actions.create).not.toHaveBeenCalled();
    bar.activate(true);
    get("[data-hit=draft]").click();
    type("new");
    await Promise.resolve();
    expect(actions.create).not.toHaveBeenCalled();
  });

  it("previews the checked groups, deduplicates expanded values and keeps text and scope intact", async () => {
    const { actions, bar, view, mode, type, done, get, cmd, key } = setup("V=12 V=34 V=12 V=56",
      EditorSelection.create([EditorSelection.range(0,4), EditorSelection.range(10,19)]));
    mode("regex");
    type("(?<=V=)(?<rpm>\\d+)");
    get<HTMLInputElement>(".lf-scope input").click();
    bar.step(1);
    await done();
    cmd("results").click();
    const format = get<HTMLSelectElement>(".ef-tools select");
    expect(format.querySelector<HTMLOptionElement>("[value=template]")?.hidden).toBe(false);
    format.value = "template";
    format.dispatchEvent(new Event("change"));
    const input = get<HTMLInputElement>(".ef-template input");
    expect(document.activeElement).toBe(input);
    input.value = "$<rpm>\\t$&";
    key(input);
    await vi.waitFor(() => expect(get(".ef-info").textContent).toContain("试取 3 处"));
    expect(get(".ef-info").textContent).toContain("12⇥12");
    get<HTMLInputElement>(".ef-unique input").click();
    get("[data-hit=draft]").click();
    await vi.waitFor(() => expect(actions.create).toHaveBeenCalledWith("12\t12\n56\t56","捕获组.txt"));
    expect(get(".ef-info").textContent).toContain("已去除 1");
    expect(view.state.doc.toString()).toBe("V=12 V=34 V=12 V=56");
    get("[data-index='2'] .ef-box").click();
    input.value = "$1";
    key(input);
    await vi.waitFor(() => expect(get(".ef-info").textContent).toContain("试取 1 处"));
    expect(get(".ef-info").textContent).toContain("56");
    mode("regex");
    expect(format.value).toBe("matches");
    expect(get(".ef-template").hidden).toBe(true);
  });

  it("doesn't publish stale, stopped or invalid capture templates", async () => {
    const { actions, bar, mode, type, done, get, cmd } = setup("AA 007");
    mode("regex");
    type("AA (\\d+)");
    bar.step(1);
    await done();
    cmd("results").click();
    const format = get<HTMLSelectElement>(".ef-tools select");
    format.value = "template";
    format.dispatchEvent(new Event("change"));
    const input = get<HTMLInputElement>(".ef-template input");
    input.value = "$<wrong>";
    get("[data-hit=draft]").click();
    await vi.waitFor(() => expect(get(".ef-info").textContent).toContain("没有名为"));
    let resolve!: (v: object) => void;
    jobs.run.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    input.value = "$1";
    get("[data-hit=draft]").click();
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    expect(input.readOnly).toBe(true);
    const signal = jobs.run.mock.lastCall![3];
    get("[data-hit=stop]").click();
    expect(signal.aborted).toBe(true);
    expect(input.readOnly).toBe(false);
    resolve({ kind:"text", text:"007", count:1 });
    await Promise.resolve();
    expect(actions.create).not.toHaveBeenCalled();
    expect(get(".ef-info").textContent).toContain("已停止");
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
