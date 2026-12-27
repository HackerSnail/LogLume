// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorHandle } from "./editor";
import type { TableInfo, TableRequest, TableSelection, TableWindow } from "./ipc";
import { TableWorkspace } from "./tableview";

const io = vi.hoisted(() => ({
  open: vi.fn(), rows: vi.fn(), output: vi.fn(), close: vi.fn(), save: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: io.save }));
vi.mock("./ipc", () => ({
  tableOpen: io.open, tableRows: io.rows, tableOutput: io.output, tableClose: io.close,
  IpcError: class extends Error {},
}));

function summary(sessionId: number): TableInfo {
  return {
    sessionId, delimiter: ",", header: ["id", "note", "counter"], columns: 81,
    records: 1_200_001, matched: 1_200_001, lines: 1_200_003,
    skipped: 0, multiline: 1, ragged: 1, firstRagged: 5, invalidLines: 0, editor: false,
  };
}

function rows(w: TableWindow) {
  return Array.from({ length: w.end - w.start }, (_, n) => ({
    line: w.start + n + 2, width: 81, clipped: [],
    cells: Array.from({ length: w.endColumn - w.firstColumn }, (_, i) => `${w.sessionId}-${w.start + n}-${w.firstColumn + i}`),
  }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ok => { resolve = ok; });
  return { promise, resolve };
}

const until = (fn: () => void) => vi.waitFor(fn, { interval: 5 });
function setup(editor?: EditorHandle) {
  const panel = document.createElement("div");
  document.body.append(panel);
  const docs = [
    { revision: 8, encoding: "UTF-16LE", path: "/a.csv", editor },
    { revision: 9, encoding: "GBK", path: "/b.csv" },
  ];
  const host = { panel, doc: (id: number) => docs[id], show: vi.fn(), reveal: vi.fn(),
    create: vi.fn().mockResolvedValue(true), copy: vi.fn().mockResolvedValue(undefined), toast: vi.fn() };
  const workspace = new TableWorkspace(host);
  workspace.open(0);
  const el = <T extends HTMLElement = HTMLElement>(selector: string) => panel.querySelector<T>(selector)!;
  const key = (k: string) => el<HTMLInputElement>(`[data-key="${k}"]`);
  const act = (k: string) => el<HTMLButtonElement>(`[data-act="${k}"]`);
  const click = (k: string) => act(k).click();
  const done = () => until(() => expect(el("progress").hidden).toBe(true));
  const ready = () => until(() => expect(el(".tbl-cell")).toBeTruthy());
  const gridKey = (key: string, options: KeyboardEventInit = {}) => el(".tbl-grid")
    .dispatchEvent(new KeyboardEvent("keydown", { key, ...options, bubbles: true, cancelable: true }));
  const input = (field: HTMLInputElement | HTMLSelectElement, text: string) => {
    field.value = text;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  return { host, panel, docs, workspace, el, act, click, key, done, ready, gridKey, input };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => window.setTimeout(() => f(1), 1));
  vi.stubGlobal("cancelAnimationFrame", (n: number) => window.clearTimeout(n));
  let next = 0;
  io.open.mockImplementation(async (r: TableRequest) => ({ ...summary(next++), editor: r.text !== undefined }));
  io.rows.mockImplementation(async (w: TableWindow) => rows(w));
  io.output.mockImplementation(async (s: TableSelection, file: string | null) =>
    ({ written: s.end - s.start, text: file ? null : "full\r\nvalue" }));
  io.close.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

describe("the tab-owned table", () => {
  it("requests only a viewport, jumps to the last cell and copies raw values or a rectangular TSV range", async () => {
    const { ready, el, panel, gridKey, click, done, host, workspace } = setup();
    await ready();
    expect(io.open.mock.calls[0][0]).toEqual({
      docId: 0, revision: 8, encoding: "UTF-16LE", delimiter: null, header: true, conditions: [], skipLines: 0, order: null,
    });
    expect(panel.querySelectorAll(".tbl-row").length).toBeLessThan(60);
    expect(panel.querySelectorAll(".tbl-th").length).toBeLessThan(10);
    gridKey("End", { ctrlKey: true });
    await until(() => expect(el(".tbl-cell.is-current")?.textContent).toBe("0-1200000-80"));
    gridKey("Enter");
    expect(host.reveal).toHaveBeenCalledWith(0, 1_200_002);
    gridKey("c", { ctrlKey: true });
    await done();
    expect(io.output.mock.calls[0][0]).toEqual({
      sessionId: 0, start: 1_200_000, end: 1_200_001, columns: [80], header: false, lineNumbers: false, format: "cell",
    });
    expect(host.copy).toHaveBeenCalledWith("full\r\nvalue");
    gridKey("ArrowUp", { shiftKey: true });
    gridKey("ArrowLeft", { shiftKey: true });
    click("copy");
    await done();
    expect(io.output.mock.calls[1][0]).toMatchObject({ start: 1_199_999, end: 1_200_001, columns: [79,80], format: "tsv" });
    gridKey("a", { ctrlKey: true });
    click("copy");
    await done();
    expect(io.output.mock.calls[2][0]).toMatchObject({ start: 0, end: 1_200_001, columns: [], format: "tsv" });
    workspace.drop(0);
    expect(io.close).toHaveBeenCalledWith(0);
  });

  it("restores the last row and column after the WebView resets a detached element", async () => {
    const { el, ready, gridKey, workspace } = setup();
    await ready();
    gridKey("End", { ctrlKey: true });
    await until(() => expect(el(".tbl-cell.is-current")?.textContent).toBe("0-1200000-80"));
    const grid = el(".tbl-grid");
    const { scrollTop, scrollLeft } = grid;
    expect(scrollTop).toBeGreaterThan(7_000_000);
    expect(scrollLeft).toBeGreaterThan(10_000);
    workspace.activate(1);
    grid.scrollTop = grid.scrollLeft = 0;
    workspace.activate(0);
    expect(grid.scrollTop).toBeCloseTo(scrollTop);
    expect(grid.scrollLeft).toBe(scrollLeft);
    expect(io.open).toHaveBeenCalledOnce();
    workspace.drop(0);
  });

  it("combines conditions and sorting and forwards the same columns for export and editable drafts", async () => {
    const { ready, host, el, key, click, act, input, done, workspace } = setup();
    await ready();
    click("filter");
    input(el<HTMLInputElement>(".tbl-column"), "3");
    input(el<HTMLSelectElement>(".tbl-condition select"), "ge");
    input(el<HTMLInputElement>(".tbl-value"), "9007199254740993");
    expect(act("export").disabled).toBe(true);
    click("apply");
    await done();
    expect(io.open.mock.calls[1][0].conditions).toEqual([{ column: 2, op: "ge", value: "9007199254740993", caseSensitive: false }]);
    await ready();
    el('[data-sort="2"]').click();
    await done();
    expect(io.open.mock.calls[2][0].order).toEqual({ column: 2, descending: false, text: false });
    click("output");
    input(key("columns"), "3,1");
    key("numbers").click();
    input(key("format"), "csv");
    io.save.mockResolvedValue("out.csv");
    click("export");
    await done();
    click("draft");
    await done();
    expect(io.output.mock.calls[0][0]).toEqual(io.output.mock.calls[1][0]);
    expect(io.output.mock.calls[0][0]).toMatchObject({ sessionId: 2, header: true, lineNumbers: true, columns: [2,0], format: "csv" });
    expect(io.output.mock.calls[0][1]).toBe("out.csv");
    expect(host.create).toHaveBeenCalledWith("full\r\nvalue", "a-提取.csv");
    input(key("columns"), "3,3");
    click("export");
    expect(io.save).toHaveBeenCalledOnce();
    expect(el(".tbl-notice").textContent).toContain("重复");
    workspace.drop(0);
  });

  it("keeps each tab's filters and releases cancelled or invalidated jobs even after a late reply", async () => {
    const { ready, el, key, click, input, done, workspace } = setup();
    await ready();
    const delayed = deferred<TableInfo>();
    io.open.mockReturnValueOnce(delayed.promise);
    input(key("skip"), "4");
    click("run");
    click("stop");
    expect(io.open.mock.calls[1][2].aborted).toBe(true);
    delayed.resolve(summary(11));
    await done();
    expect(io.close).toHaveBeenCalledWith(11);
    expect(el(".tbl-cell").textContent).toBe("0-0-0");
    const late = deferred<TableInfo>();
    io.open.mockReturnValueOnce(late.promise);
    click("run");
    workspace.open(1);
    await ready();
    expect(el(".tbl-cell").textContent).toBe("1-0-0");
    expect(key("skip").value).toBe("0");
    workspace.invalidate(0);
    late.resolve(summary(77));
    await until(() => expect(io.close).toHaveBeenCalledWith(77));
    expect(el(".tbl-cell").textContent).toBe("1-0-0");
    workspace.activate(0);
    expect(key("skip").value).toBe("4");
    expect(el(".tbl-cell")).toBeNull();
    expect(el(".tbl-notice").textContent).toContain("文档已变化");
    workspace.drop(0);
    workspace.drop(1);
  });

  it("ignores old pages after reload and sends current unsaved text only for editor snapshots", async () => {
    const old = deferred<ReturnType<typeof rows>>();
    io.rows.mockReturnValueOnce(old.promise);
    const editor = { isDirty: () => true, snapshot: () => ({ doc: "id,val\n1,new" }) } as unknown as EditorHandle;
    const { el, click, ready, workspace } = setup(editor);
    await until(() => expect(io.rows).toHaveBeenCalledOnce());
    expect(io.open.mock.calls[0][0].text).toBe("id,val\n1,new");
    click("run");
    await ready();
    old.resolve(rows(io.rows.mock.calls[0][0]));
    await Promise.resolve();
    expect(el(".tbl-cell").textContent).toBe("1-0-0");
    const dialog = deferred<string>();
    io.save.mockReturnValueOnce(dialog.promise);
    click("output");
    click("export");
    workspace.invalidate(0);
    dialog.resolve("old.tsv");
    await Promise.resolve();
    expect(io.output).not.toHaveBeenCalled();
    expect(el(".tbl-cell")).toBeNull();
    workspace.drop(0);
  });
});
