// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryWorkspace } from "./querypanel";
import type { ListView } from "./listview";
import type { QueryBatch, QueryRequest } from "./ipc";
import { BUILTIN_QUERIES } from "./query";

const io = vi.hoisted(() => ({
  run: vi.fn(), write: vi.fn(), extract: vi.fn(), save: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: io.save }));
vi.mock("./ipc", () => ({
  filterRun: io.run, exportLines: io.write, docSelectionText: io.extract, IpcError: class extends Error {},
}));

function list() { return { setView: vi.fn(), scrollToHit: vi.fn(), focus: vi.fn() }; }
const stats = { kept: 2, scanned: 15, selected: 2, batches: 1, cancelled: false, truncated: false };

function setup() {
  const panel = document.createElement("div");
  document.body.append(panel);
  const lists = [list(), list()];
  const source = [{ revision: 4, path: "/first.log" }, { revision: 8, path: "/second.log" }];
  const host = {
    panel, toast: vi.fn(), copy: vi.fn(), create: vi.fn(), confirm: vi.fn().mockResolvedValue(true),
    doc: (id: number) => lists[id] ? {
      ...source[id], encoding: "GBK", list: lists[id] as unknown as ListView,
    } : null,
  };
  const workspace = new QueryWorkspace(host);
  workspace.open(0);
  const value = (selector: string) => panel.querySelector<HTMLInputElement>(selector)!;
  const key = (name: string) => value(`[data-key='${name}']`);
  const set = (el: HTMLInputElement, text: string) => {
    el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const input = () => value(".query-cond input");
  const button = (action: string) => panel.querySelector<HTMLButtonElement>(`[data-action='${action}']`)!;
  const click = (action: string) => button(action).click();
  const run = async (text: string) => {
    set(input(), text);
    click("run");
    await settled();
  };
  const settled = () => vi.waitFor(() => expect(value("progress").hidden).toBe(true), { interval: 5 });
  return { workspace, panel, lists, host, key, set, input, button, click, run, settled, source };
}

beforeEach(() => {
  localStorage.clear();
  io.run.mockImplementation(async (req: QueryRequest, send: (batch: QueryBatch) => void) => {
    const matches: [number, number][] = [[3, 3], [9, 9]];
    const context = !!(req.before || req.after);
    send({
      sequence: 0, highlights: [], rows: context ? [[2, 3], [8, 9]] : matches,
      matches: context ? matches : null,
    });
    return { ...stats, selected: context ? 4 : 2 };
  });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.resetAllMocks();
});

describe("per-document line queries", () => {
  it("preserves a filtered subset until a source jump would land on the wrong original row", async () => {
    const { workspace, lists, key, run } = setup();
    await run("fault");
    expect(key("hide").checked).toBe(true);
    workspace.showSourceLine(0, 4);
    expect(key("hide").checked).toBe(true);
    workspace.showSourceLine(0, 5);
    expect(key("hide").checked).toBe(false);
    expect(lists[0].setView).toHaveBeenLastCalledWith(workspace.result(0)!.hits, false, true);
    expect(io.run).toHaveBeenCalledOnce();
  });
  it("cycles only direct hits, reuses the index for display changes, and copies exact context ranges", async () => {
    const { workspace, panel, lists, key, set, run, click, host, input, button } = setup();
    set(key("before"), "1");
    await run("fault");
    expect(panel.textContent).toContain("1 / 2 命中 · 共 4 行");
    expect(lists[0].scrollToHit).toHaveBeenLastCalledWith(0, 1);
    expect(workspace.cycle(0, -1)).toBe(true);
    expect(lists[0].scrollToHit).toHaveBeenLastCalledWith(1, 1);
    key("hide").click();
    key("highlight").click();
    expect(io.run).toHaveBeenCalledOnce();
    expect(lists[0].setView).toHaveBeenLastCalledWith(workspace.result(0)!.hits, false, false);
    io.extract.mockResolvedValue("one\ntwo\nthree\nfour");
    click("copy");
    await Promise.resolve();
    expect(io.extract).toHaveBeenCalledWith({
      docId: 0, revision: 4, encoding: "GBK", ranges: [[2, 3], [8, 9]],
    }, false);
    expect(host.copy).toHaveBeenCalledWith("one\ntwo\nthree\nfour");
    click("extract");
    await Promise.resolve();
    expect(host.create).toHaveBeenCalledWith("one\ntwo\nthree\nfour", "first-筛选.log");
    set(input(), "new");
    expect(panel.textContent).toContain("条件已变更");
    expect(button("copy").disabled).toBe(true);
    expect(button("export").textContent).toContain("新条件");
    click("clear");
    expect(lists[0].setView).toHaveBeenLastCalledWith(null, false, false);
    expect(input().value).toBe("new");
    expect(workspace.cycle(0, 1)).toBe(false);
  });

  it("keeps forms, navigation, collapsed state and async completions attached to the originating tab", async () => {
    const { workspace, panel, run, input, click, key, set, lists } = setup();
    await run("driver");
    click("next");
    click("close");
    expect(panel.style.display).toBe("flex");
    workspace.activate(1);
    expect(panel.style.display).toBe("none");
    workspace.open(1, "bus");
    set(key("after"), "1");
    click("run");
    workspace.activate(0);
    await Promise.resolve();
    expect(workspace.result(1)?.stats.selected).toBe(4);
    expect(input().value).toBe("driver");
    expect(panel.textContent).toContain("2 / 2 命中");
    expect(lists[0].focus).toHaveBeenCalledOnce();
    expect(lists[1].focus).not.toHaveBeenCalled();
    expect(panel.querySelector<HTMLElement>(".q-controls")!.hidden).toBe(true);
    workspace.activate(1);
    expect(input().value).toBe("bus");
    workspace.drop(1);
    expect(panel.style.display).toBe("none");
    expect(workspace.result(1)).toBeUndefined();
    workspace.activate(0);
    expect(workspace.result(0)?.cursor).toBe(1);
  });

  it("keeps a successful result on failure or Stop, but discards an obsolete view on edit or close", async () => {
    const { workspace, lists, run, click, panel, settled } = setup();
    await run("old");
    const prior = workspace.result(0);
    io.run.mockRejectedValueOnce(new Error("bad regex"));
    await run("(");
    expect(panel.textContent).toContain("bad regex");
    expect(workspace.result(0)).toBe(prior);
    io.run.mockImplementationOnce(async (_q, _b, _p, signal) => {
      await Promise.resolve();
      expect(signal.aborted).toBe(true);
      return { ...stats, cancelled: true };
    });
    click("run");
    click("stop");
    await settled();
    expect(panel.textContent).toContain("保留上次结果");
    expect(workspace.result(0)).toBe(prior);
    click("run");
    workspace.invalidate(0);
    await Promise.resolve();
    expect(workspace.result(0)).toBeUndefined();
    expect(lists[0].setView).toHaveBeenLastCalledWith(null, false, false);
    click("run");
    workspace.drop(0);
    await Promise.resolve();
    expect(workspace.result(0)).toBeUndefined();
    expect(panel.childElementCount).toBe(0);
  });

  it("saves and reselects only named conditions, confirms deletion and leaves built-ins intact", async () => {
    const { workspace, click, input, set, key, button, host } = setup();
    set(key("preset"), "0");
    expect(input().value).toBe(BUILTIN_QUERIES[0].form.conditions[0].text);
    expect(button("delete-preset").hidden).toBe(true);
    set(input(), "local fault");
    expect(localStorage.length).toBe(0);
    click("save-preset");
    set(key("name"), "台架 A");
    click("store");
    expect(key("preset").value).toBe(String(BUILTIN_QUERIES.length));
    expect(localStorage.getItem(localStorage.key(0)!)).not.toContain("/first.log");
    workspace.open(1);
    set(key("preset"), String(BUILTIN_QUERIES.length));
    expect(input().value).toBe("local fault");
    workspace.activate(0);
    expect(button("delete-preset").hidden).toBe(false);
    host.confirm.mockResolvedValueOnce(false);
    click("delete-preset");
    await Promise.resolve();
    expect(button("delete-preset").hidden).toBe(false);
    click("delete-preset");
    await Promise.resolve();
    expect(button("delete-preset").hidden).toBe(true);
    expect(localStorage.getItem(localStorage.key(0)!)).toBe("[]");
  });

  it("requires confirmation for a full export and checks the document again after the save dialog", async () => {
    const { workspace, click, host, source, input, set, panel } = setup();
    host.confirm.mockResolvedValueOnce(false);
    click("export");
    await Promise.resolve();
    expect(io.save).not.toHaveBeenCalled();
    io.save.mockResolvedValue("/out.log");
    io.write.mockResolvedValue({ written: 1, scanned: 2, cancelled: false, errored: false });
    set(input(), "changed");
    click("export");
    source[0].revision++;
    workspace.invalidate(0);
    await Promise.resolve();
    expect(io.write).not.toHaveBeenCalled();
    click("export");
    await vi.waitFor(() => expect(panel.textContent).toContain("导出完成"), { interval: 5 });
    expect(io.write.mock.calls[0][0]).toMatchObject({
      docId: 0, revision: 5, conditions: [{ mode: "include", kind: "literal", text: "changed" }],
    });
    expect(io.write.mock.calls[0][0]).not.toHaveProperty("text");
  });
});
