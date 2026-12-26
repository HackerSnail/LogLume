// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordName, saveRecords, showRecord } from "./recordview";
import type { RecordPage, RecordSelection } from "./ipc";

const mocks = vi.hoisted(() => ({ page: vi.fn(), save: vi.fn(), output: vi.fn() }));
vi.mock("./ipc", () => ({
  docLinePage: mocks.page, docSelectionExport: mocks.output, IpcError: class extends Error {},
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
