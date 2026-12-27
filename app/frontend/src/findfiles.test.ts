// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FindFiles } from "./findfiles";
import { containingFolder, hitSpan } from "./findresults";
import type { FifBatch, FifHit, FifStats } from "./ipc";

const io = vi.hoisted(() => ({ run: vi.fn(), browse: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: io.browse }));
vi.mock("./ipc", () => ({ fifRun: io.run, IpcError: class extends Error {} }));

const hit: FifHit = {
  path: "logs 工位/run.log", absolute: "C:\\bench\\logs 工位\\run.log", encoding: "UTF-16 LE",
  column: 4, line: 1, text: "🚗 DTC <b>", length: 3, mark: [3, 6],
};
function part(n = 2): FifBatch {
  return { sequence: 0, files: [{ ...hit, rows: Array.from({ length: n }, (_, i) => ({
    column: hit.column, length: hit.length, mark: hit.mark, line: i + 1, text: hit.text + ` #${i + 1}`,
  })) }] };
}
function summary(hits = 2): FifStats {
  return { files: 2, matchedFiles: 1, hits, skipped: 0, binary: 0, oversized: 0, invalidFiles: 0,
    bytes: 14583, longLines: 0, cancelled: false, errors: 0, truncated: false, issues: [], batches: 1 };
}

function setup() {
  const host = {
    currentPath: () => "C:\\bench\\current.log", reveal: vi.fn().mockResolvedValue(true),
    copy: vi.fn().mockResolvedValue(undefined), create: vi.fn().mockResolvedValue(true),
  };
  const ui = new FindFiles(host);
  ui.show("DTC");
  const d = document.querySelector("dialog")!;
  const get = <T extends HTMLElement = HTMLElement>(q: string) => d.querySelector<T>(q)!;
  const key = (k: string) => get<HTMLInputElement>(`[data-key=${k}]`);
  const act = (a: string) => get<HTMLButtonElement>(`[data-act=${a}]`);
  const click = (a: string) => act(a).click();
  const input = (k: string, v: string) => {
    key(k).value = v;
    key(k).dispatchEvent(new Event("input", { bubbles: true }));
  };
  const press = (key: string, opts?: KeyboardEventInit) => get(".ff-list")
    .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
  const until = (check: () => void) => vi.waitFor(check, { interval: 5 });
  const done = () => until(() => expect(act("cancel").hidden).toBe(true));
  const run = async () => { click("run"); await done(); };
  return { host, ui, d, get, key, act, click, input, press, until, done, run };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(250);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => window.setTimeout(() => f(1), 1));
  vi.stubGlobal("cancelAnimationFrame", (n: number) => window.clearTimeout(n));
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  io.run.mockImplementation(async (_, send) => { send(part()); return summary(); });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("directory search", () => {
  it("handles drive roots, network shares, relative paths and UTF-16 columns", () => {
    expect(containingFolder("C:\\run.txt")).toBe("C:\\");
    expect(containingFolder("/root.log")).toBe("/");
    expect(containingFolder("\\\\server\\share\\a.LOG")).toBe("\\\\server\\share");
    expect(containingFolder("local.txt")).toBe(".");
    expect(containingFolder("")).toBe("");
    expect(hitSpan(hit.text, hit)).toEqual([3, 6]);
    expect(hitSpan("🚗 local edits", hit)).toBeNull();
    expect(hitSpan("🚗 DTC", { ...hit, length: 88 })).toBeNull();
    expect(hitSpan("🚗 ", { ...hit, mark: [3, 3], length: 0 })).toEqual([3, 3]);
  });

  it("sends the selected scope and keeps floor-to-ceiling navigation virtual", async () => {
    const { d, get, input, key, run, press, host, ui, until } = setup();
    io.run.mockImplementationOnce(async (_, send) => { send(part(13012)); return summary(13012); });
    input("include", "*.log;*.txt");
    input("exclude", "cache");
    input("limit", "50000");
    input("encoding", "GBK");
    input("size", "80");
    key("case").click();
    key("word").click();
    key("recursive").click();
    await run();
    expect(io.run.mock.calls[0][0]).toEqual({
      root: "C:\\bench", pattern: "DTC", mode: "literal", caseSensitive: true, word: true,
      recursive: false, hiddenDirs: false, include: "*.log;*.txt", exclude: "cache",
      maxHits: 50000, maxMib: 80, encoding: "GBK",
    });
    expect(d.querySelectorAll(".ff-hit").length).toBeLessThan(20);
    expect(get(".ff-hit mark").textContent).toBe("DTC");
    expect(get(".ff-hit code").textContent).toContain("<b>");
    expect(d.querySelector(".ff-hit code b")).toBeNull();
    press("End");
    expect(get(".ff-hit[aria-selected=true]").dataset.index).toBe("13011");
    press("Enter");
    await until(() => expect(d.open).toBe(false));
    expect(host.reveal).toHaveBeenCalledWith(expect.objectContaining({ absolute: hit.absolute, line: 13012, column: 4 }));
    await ui.next(1);
    expect(host.reveal.mock.calls[1][0].line).toBe(1);
    ui.show();
    expect(get(".ff-hit[aria-selected=true]").dataset.index).toBe("0");
    expect(io.run).toHaveBeenCalledOnce();
  });

  it("narrows without rescanning, copies the full path or preview, and creates a result draft", async () => {
    const { d, get, input, run, host, click, press, until } = setup();
    await run();
    input("narrow", "missing");
    expect(get(".ff-empty").hidden).toBe(false);
    input("narrow", "#2");
    expect(get(".ff-counter").textContent).toBe("1 / 1");
    click("path");
    expect(host.copy).toHaveBeenCalledWith(hit.absolute);
    press("c", { ctrlKey: true });
    const listing = `${hit.path}:2:4: ${hit.text} #2`;
    expect(host.copy).toHaveBeenLastCalledWith(listing);
    click("all");
    expect(host.copy).toHaveBeenLastCalledWith(listing);
    click("draft");
    await until(() => expect(d.open).toBe(false));
    expect(host.create).toHaveBeenCalledWith(listing, "查找结果.txt");
    expect(io.run).toHaveBeenCalledOnce();
  });

  it("keeps previous results on invalid requests or early stop, ignoring late delivery", async () => {
    const { run, get, input, click, done, d, ui } = setup();
    await run();
    io.run.mockRejectedValueOnce(new Error("bad pattern"));
    input("pattern", "bad");
    await run();
    expect(get(".ff-notice").textContent).toContain("bad pattern");
    expect(d.querySelectorAll(".ff-hit")).toHaveLength(2);
    let finish!: () => void;
    io.run.mockImplementationOnce((_r, send, tick, signal: AbortSignal) => new Promise(resolve => {
      tick({ path: "正在查找.log", files: 9, hits: 0, bytes: 4814 });
      finish = () => {
        expect(signal.aborted).toBe(true);
        send(part(20));
        resolve({ ...summary(0), cancelled: true });
      };
    }));
    click("run");
    expect(get(".ff-scanning").textContent).toBe("正在查找.log");
    click("close");
    finish();
    await done();
    ui.show();
    expect(get(".ff-notice").textContent).toContain("已停止");
    expect(d.querySelectorAll(".ff-hit")).toHaveLength(2);
    click("clear");
    expect(d.querySelectorAll(".ff-hit")).toHaveLength(0);
  });

  it("separates count-only results and incomplete transfers from a successful preview", async () => {
    const { input, get, run, act, d } = setup();
    input("limit", "0");
    io.run.mockResolvedValueOnce({ ...summary(988), batches: 0, binary: 2, oversized: 3, skipped: 5 });
    await run();
    expect(get(".ff-status").textContent).toContain("988");
    expect(get("summary").textContent).toContain("3 个超限");
    expect(act("draft").disabled).toBe(true);
    input("limit", "10000");
    io.run.mockImplementationOnce(async (_, send) => { send(part(1)); return summary(); });
    await run();
    expect(get(".ff-notice").textContent).toContain("不完整");
    expect(d.querySelectorAll(".ff-hit")).toHaveLength(0);
  });
});
