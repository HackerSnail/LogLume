// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordName, saveRecords, showRecord } from "./recordview";
import type { RecordPage, RecordSelection } from "./ipc";

const mocks = vi.hoisted(() => ({ locate: vi.fn(), page: vi.fn(), save: vi.fn(), output: vi.fn() }));
vi.mock("./ipc", () => ({
  docLineLocate: mocks.locate, docLinePage: mocks.page, docSelectionExport: mocks.output, IpcError: class extends Error {},
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
const get = <T extends HTMLElement = HTMLElement>(q: string): T => document.querySelector<T>(q)!;
const one: RecordSelection = { docId: 7, revision: 9, encoding: "GBK", ranges: [[5, 5]] };
const part = (page: number, text = "<img>测量测量"): RecordPage => ({
  text, page, pages: 5, start: 65536 * page, end: 65536 * (page + 1),
  length: 5 * 65536, fileOffset: 7 + 65536 * page, invalidCount: 0,
});
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  document.body.replaceChildren();
  vi.resetAllMocks();
});

describe("full record viewer", () => {
  it("suggests the original extension with inclusive one-based line numbers", () => {
    expect(recordName("test.asc", one)).toBe("test-L6.asc");
    expect(recordName("dump", { ...one, ranges: [[3, 6], [10, 11]] })).toBe("dump-L4-L12.log");
    expect(recordName(".env", one)).toBe(".env-L6.log");
  });

  it("keeps log text inert, finds page-local text and ignores late navigation responses", async () => {
    let release!: (part: RecordPage) => void;
    mocks.page.mockResolvedValueOnce(part(0))
      .mockImplementationOnce(() => new Promise((r) => { release = r; }))
      .mockResolvedValueOnce(part(4, "tail"));
    showRecord(one, "<log>");
    await settle();
    expect(get("pre").textContent).toBe(part(0).text);
    expect(get("pre img")).toBeNull();
    const search = get<HTMLInputElement>("input[type=search]");
    search.value = "测量";
    search.dispatchEvent(new Event("input"));
    expect(get("mark").textContent).toBe("测量");
    expect(get(".record-count").textContent).toBe("1 / 2");
    get(".record-next-match").click();
    expect(get(".record-count").textContent).toBe("2 / 2");
    get("[data-step=next]").click();
    get("[data-step=last]").click();
    await settle();
    release(part(1, "stale"));
    await settle();
    expect(get("pre").textContent).toBe("tail");
    expect(get(".record-count").textContent).toBe("未找到");
    expect(mocks.page.mock.calls).toEqual([[one, 0], [one, 1], [one, 4]]);
    expect(get<HTMLInputElement>("input[type=number]").value).toBe("5");
    get(".record-close").click();
    expect(get("dialog")).toBeNull();
  });

  it("disables copying when the requested page failed and offers retry", async () => {
    mocks.page.mockRejectedValueOnce(new Error("记录已变更")).mockResolvedValueOnce(part(0));
    showRecord(one, "a");
    await settle();
    expect(get(".record-notice").textContent).toBe("记录已变更");
    expect(get<HTMLButtonElement>(".record-copy").disabled).toBe(true);
    get(".record-retry").click();
    await settle();
    expect(get(".record-notice").hidden).toBe(true);
    expect(get<HTMLButtonElement>(".record-copy").disabled).toBe(false);
  });

  it("does not start on dialog cancel and waits for confirmation after abort", async () => {
    mocks.save.mockResolvedValueOnce(null).mockResolvedValueOnce("output.log");
    expect(await saveRecords(one, "input.log")).toBeNull();
    expect(mocks.output).not.toHaveBeenCalled();
    let done!: (ok: boolean) => void;
    mocks.output.mockImplementation(() => new Promise((r) => { done = r; }));
    const pending = saveRecords(one, "input.log");
    await settle();
    get(".record-export button").click();
    expect(mocks.output.mock.calls[0][3].aborted).toBe(true);
    expect(get(".record-export[open]")).not.toBeNull();
    done(false);
    expect(await pending).toContain("已取消");
    expect(get("dialog")).toBeNull();
  });
});

describe("search and navigation across record pages", () => {
  const start = async () => {
    mocks.page.mockImplementation(async (_sel, page) => part(page, page === 0 ? "xxA" : "BCABCABC"));
    showRecord(one, "data.log");
    await settle();
    get<HTMLInputElement>(".record-whole input").click();
    const search = get<HTMLInputElement>(".record-tools input[type=search]");
    search.value = "ABC";
    search.dispatchEvent(new Event("input"));
    return search;
  };
  const press = async (element: HTMLElement, key: string, options: KeyboardEventInit = {}) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
    await settle();
  };

  it("counts a seam hit once, cycles both ways and reuses the active page", async () => {
    mocks.locate.mockResolvedValueOnce([
      { page: 0, column: 1, first: 2, last: 2, count: 1 },
      { page: 1, column: 4, first: 2, last: 5, count: 2 },
    ]);
    const input = await start();
    await press(input, "Enter");
    expect(get("mark").textContent).toBe("A");
    expect(get(".record-notice").textContent).toContain("下一页");
    await press(input, "Enter", { shiftKey: true });
    expect(get("mark").textContent).toBe("ABC");
    expect(get(".record-count").textContent).toBe("3 / 3 · 列 9");
    await press(input, "Enter", { shiftKey: true });
    expect(get(".record-count").textContent).toBe("2 / 3 · 列 6");
    expect(mocks.page).toHaveBeenCalledTimes(2);
    expect(mocks.locate).toHaveBeenCalledOnce();
    await press(input, "Escape");
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("goes straight to the requested column, checks the source and allows a second jump", async () => {
    mocks.locate.mockResolvedValueOnce([{ page: 4, column: 8001, first: 3, last: 3, count: 1 }]);
    mocks.page.mockResolvedValueOnce(part(4, "🚗 end")).mockResolvedValueOnce(part(0, "one"));
    showRecord(one, "data.log", { column: 8004, length: 3, expected: "end" });
    await settle();
    expect(mocks.page.mock.calls).toEqual([[one, 4]]);
    expect(get("mark").textContent).toBe("end");
    const dialog = get("dialog");
    await press(dialog, "g", { ctrlKey: true });
    const column = get<HTMLInputElement>(".record-column input");
    expect(document.activeElement).toBe(column);
    column.value = "2";
    mocks.locate.mockResolvedValueOnce([{ page: 0, column: 1, first: 1, last: 1, count: 1 }]);
    get(".record-column button").click();
    await settle();
    expect(mocks.locate.mock.calls[1][1]).toEqual({ column: 2 });
    expect(get(".record-count").textContent).toBe("第 2 列");
    expect(get("mark").previousSibling?.textContent).toBe("o");
    get(".record-close").click();
    mocks.locate.mockResolvedValueOnce([{ page: 4, column: 8001, first: 3, last: 3, count: 1 }]);
    mocks.page.mockResolvedValueOnce(part(4, "🚗 new"));
    showRecord(one, "data.log", { column: 8004, length: 3, expected: "old" });
    await settle();
    expect(document.querySelector("mark")).toBeNull();
    expect(get(".record-notice").textContent).toContain("不同");
  });

  it("retains the visible page when a whole-line scan supersedes a slow page load", async () => {
    const input = await start();
    let release!: (response: RecordPage) => void;
    mocks.page.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const status = get(".record-bytes").textContent;
    get("[data-step=next]").click();
    mocks.locate.mockResolvedValueOnce([]);
    await press(input, "Enter");
    release(part(1));
    await settle();
    expect(get(".record-bytes").textContent).toBe(status);
    expect(get("pre").textContent).toBe("xxA");
    expect(get(".record-count").textContent).toBe("整行未找到");
    await press(input, "Enter");
    expect(mocks.locate).toHaveBeenCalledOnce();
  });

  it("restores the initial page on an early unsuccessful whole-line search", async () => {
    let release!: (response: RecordPage) => void;
    mocks.page.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce(part(0, "first"));
    const input = await start();
    mocks.locate.mockResolvedValueOnce([]);
    await press(input, "Enter");
    release(part(0, "stale"));
    await settle();
    expect(get("pre").textContent).toBe("first");
    expect(get(".record-count").textContent).toBe("整行未找到");
  });

  it("stops pending work on search changes or close and discards late locations", async () => {
    let release!: () => void;
    mocks.locate.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve([{ page: 0, column: 1, first: 2, last: 2, count: 1 }]);
    }));
    const input = await start();
    await press(input, "Enter");
    const firstSignal = mocks.locate.mock.calls[0][3];
    expect(firstSignal.aborted).toBe(false);
    expect(get(".record-locating").hidden).toBe(false);
    input.value = "XYZ";
    input.dispatchEvent(new Event("input"));
    expect(firstSignal.aborted).toBe(true);
    mocks.locate.mockResolvedValueOnce([]);
    await press(input, "Enter");
    release();
    await settle();
    expect(get(".record-count").textContent).toBe("整行未找到");
    expect(document.querySelector("mark")).toBeNull();
    input.value = "new";
    input.dispatchEvent(new Event("input"));
    mocks.locate.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(null); }));
    await press(input, "Enter");
    get(".record-close").click();
    expect(mocks.locate.mock.calls[2][3].aborted).toBe(true);
    release();
    await settle();
    expect(document.querySelector("dialog")).toBeNull();
  });
});
