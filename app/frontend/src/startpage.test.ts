// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileChoices, StartPage, type StartOptions } from "./startpage";

const file = (path: string, pinned = false) => ({ path, pinned, recent: true });
const source = [file("C:\\run 1\\故障.log", true), file("C:\\run 2\\故障.log"), file("E:\\temp\\<img src=x>CAN.csv")];
const opened = [
  { docId: 7, path: "C:/run 1/故障.log" },
  { docId: 8, path: "untitled://private/分析文档" },
];
const get = <T extends HTMLElement = HTMLElement>(q: string): T => document.querySelector<T>(q)!;
const all = (q: string) => [...document.querySelectorAll<HTMLElement>(q)];
const tick = () => new Promise<void>(r => setTimeout(r, 0));
const press = (target: HTMLElement, key: string, more: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more }));

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(() => document.body.replaceChildren());

function mount() {
  const opts = {
    run: vi.fn(), refocus: vi.fn(),
    open: vi.fn().mockResolvedValue(true),
    change: vi.fn().mockResolvedValue("已更新"),
    clear: vi.fn().mockResolvedValue("已清除"),
    shortcut: vi.fn(() => "Ctrl+P"),
    icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
  } satisfies StartOptions;
  const page = new StartPage(opts);
  document.body.append(page.root);
  page.update(source, []);
  const input = get<HTMLInputElement>(".start-filter input");
  const fill = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  return { opts, page, input, fill };
}

describe("quick open and start page", () => {
  it("merges Windows paths, filters on all terms, and keeps draft keys out of results", () => {
    const rows = fileChoices(opened, source, "");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ docId: 7, pinned: true, recent: true });
    expect(fileChoices(opened, source, "log run 2")).toEqual([source[1]]);
    expect(fileChoices(opened, source, "RUN 1/故障")).toEqual([rows[0]]);
    expect(fileChoices(opened, source, "private")).toEqual([]);
    expect(fileChoices(opened, source, "分析")).toEqual([rows[1]]);
    expect(fileChoices([], [file("/dir/a\\b"), file("/dir/a/b")], "")).toHaveLength(2);
  });

  it("routes launcher actions, refreshes remapped hints and renders unsafe text literally", () => {
    const { page, opts } = mount();
    get("[data-action=open]").click();
    get("[data-action=csv-view]").click();
    expect(opts.run.mock.calls).toEqual([["open"], ["csv-view"]]);
    expect(get(".start-row img")).toBeNull();
    expect(get(".start-results").textContent).toContain("<img src=x>CAN");
    opts.shortcut.mockReturnValue("Alt+F7");
    page.updateShortcuts();
    expect(get(".start-filter kbd").textContent).toBe("Alt+F7");
    page.update([], []);
    expect(get(".start-empty")).toBeTruthy();
    expect(get("[data-action=clear]").hidden).toBe(true);
  });

  it("offers the last closed disk file on the start page even after a session-only restore", () => {
    const { opts } = mount();
    let path: string | undefined = "C:\\work\\a.log";
    const page = new StartPage({ ...opts, lastClosed: () => path });
    document.body.replaceChildren(page.root);
    page.update([], []);
    expect(get(".start-reopen").textContent).toContain("a.log");
    expect(get("[data-action=clear]").hidden).toBe(false);
    get(".start-reopen").click();
    expect(opts.run).toHaveBeenCalledWith("reopen");
    path = undefined;
    page.update([], []);
    expect(get(".start-reopen").hidden).toBe(true);
    expect(get("[data-action=clear]").hidden).toBe(true);
  });

  it("handles IME, wrapping, late opens and errors without closing the dialog", async () => {
    const { opts, page, input, fill } = mount();
    page.update(source, opened);
    page.quickOpen();
    page.quickOpen();
    expect(all(".quick-files")).toHaveLength(1);
    expect(document.activeElement).toBe(input);
    expect(get(".quick-files").textContent).not.toContain("private");
    fill("故障");
    press(input, "ArrowUp");
    press(input, "Enter", { isComposing: true });
    expect(opts.open).not.toHaveBeenCalled();
    opts.open.mockResolvedValueOnce(false);
    press(input, "Enter");
    press(input, "Enter");
    await tick();
    expect(opts.open).toHaveBeenCalledOnce();
    expect(opts.open).toHaveBeenCalledWith(source[1]);
    expect(get(".start-failed").textContent).toContain("无法打开");
    expect(get(".quick-files[open]")).toBeTruthy();
    press(input, "ArrowDown");
    press(input, "Enter");
    await tick();
    expect(opts.open).toHaveBeenLastCalledWith(expect.objectContaining({ docId: 7 }));
    expect(get(".quick-files")).toBeNull();
    expect(opts.refocus).toHaveBeenCalledOnce();
    page.update(source, []);
    expect(page.root.hidden).toBe(false);
    expect(get(".start-filter input")).toBe(input);
  });

  it("keeps all file actions local to the chosen row and provides keyboard access", async () => {
    const { opts, page, input, fill } = mount();
    page.quickOpen();
    fill("run 2");
    press(input, "F10", { shiftKey: true });
    expect(document.activeElement).toBe(get("[data-action=copy]"));
    for (const id of ["copy", "reveal", "remove", "pin"]) {
      if (id === "reveal" || id === "remove") get("[data-action=more]").click();
      get("[data-action=" + id + "]").click();
      await tick();
      expect(opts.change).toHaveBeenLastCalledWith(id, source[1].path);
    }
    get("[data-action=clear]").click();
    await tick();
    expect(opts.clear).toHaveBeenCalledOnce();
    expect(get(".start-note").textContent).toBe("已清除");
    opts.change.mockRejectedValueOnce({ zh: "没有权限" });
    get("[data-action=pin]").click();
    await tick();
    expect(get(".start-note").textContent).toBe("没有权限");
    expect(opts.open).not.toHaveBeenCalled();
  });

  it("dismisses the row, filter and picker in turn, with no draft filesystem actions", () => {
    const { page, input, fill } = mount();
    page.update(source, opened);
    page.quickOpen();
    fill("尚未");
    expect(all(".start-row button")).toHaveLength(1);
    fill("run");
    get("[data-action=more]").click();
    press(get("[data-action=copy]"), "Escape");
    expect(get(".start-options")).toBeNull();
    expect(input.value).toBe("run");
    press(input, "Escape");
    expect(input.value).toBe("");
    expect(get(".quick-files[open]")).toBeTruthy();
    press(input, "Escape");
    expect(get(".quick-files")).toBeNull();
  });
});
