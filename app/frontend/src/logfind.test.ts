// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LogFindProgress, LogHit, LogPage, LogResult } from "./ipc";
import { LogFindBar } from "./logfind";
import { RowIndex } from "./queryindex";

const io = vi.hoisted(() => ({ find: vi.fn(), page: vi.fn(), close: vi.fn() }));
vi.mock("./ipc", () => ({
  logFind: io.find, logFindPage: io.page, logFindClose: io.close, IpcError: class extends Error {},
}));

function point(line: number, column = 2, length = 3): LogHit { return { line, column, length }; }

function found(requestId: number, matches = 3): LogResult {
  return { requestId, matches, initial: 0, page: { first: 0, items: [point(2), point(2, 11), point(5)] } };
}

function pending<T>() {
  let done!: (result: T) => void;
  const promise = new Promise<T>(resolve => { done = resolve; });
  return { done, promise };
}

function setup(rows?: RowIndex) {
  io.close.mockResolvedValue(undefined);
  const host = {
    id: 42, doc: () => ({ revision: 19, encoding: "GBK" }),
    startLine: () => 2, subset: () => rows,
    reveal: vi.fn(), clear: vi.fn(), focus: vi.fn(),
  };
  const bar = new LogFindBar(host);
  document.body.append(bar.root);
  bar.open("hit");
  const get = (selector: string) => bar.root.querySelector<HTMLInputElement>(selector)!;
  const input = get(".lf-pattern");
  const ordinal = get(".lf-ordinal");
  const enter = (target = input, shiftKey = false, isComposing = false) => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, shiftKey, isComposing }));
  };
  const click = (name: string) => get(`[data-action=${name}]`).click();
  const type = (s: string) => {
    input.value = s;
    input.dispatchEvent(new Event("input"));
  };
  const done = () => vi.waitFor(() => expect(get("progress").hidden).toBe(true), { interval: 5 });
  return { host, bar, input, ordinal, enter, click, get, type, done, filter: (v?: RowIndex) => {
    rows = v;
    bar.scopeChanged();
  } };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.resetAllMocks();
});

describe("read-only Find", () => {
  it("respects input composition, source coordinates, modes, wrapping and exact ordinals", async () => {
    io.find.mockResolvedValue(found(14));
    const { host, bar, enter, click, get, input, ordinal, done } = setup();
    expect(input.selectionEnd).toBe(3);
    for (const mode of ["case", "word", "regex"]) get(`[data-mode=${mode}]`).click();
    enter(input, false, true);
    expect(io.find).not.toHaveBeenCalled();
    enter();
    await done();
    expect(io.find.mock.calls[0][0]).toEqual({
      docId: 42, revision: 19, encoding: "GBK", startLine: 2, pattern: "hit",
      regex: true, caseSensitive: true, word: true, rows: null, backwards: false,
    });
    expect(host.reveal).toHaveBeenCalledWith(point(2));
    click("next");
    expect(host.reveal).toHaveBeenLastCalledWith(point(2, 11));
    enter(input, true);
    click("prev");
    expect(ordinal.value).toBe("3");
    expect(host.reveal).toHaveBeenLastCalledWith(point(5));
    ordinal.value = "4";
    enter(ordinal);
    expect(get(".lf-note").textContent).toContain("1 到 3");
    ordinal.value = "2";
    enter(ordinal);
    expect(host.reveal).toHaveBeenLastCalledWith(point(2, 11));
    expect(document.activeElement).toBe(input);
    expect(io.page).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(host.clear).toHaveBeenCalledWith(point(2, 11));
    expect(host.focus).toHaveBeenCalled();
    expect(io.close).toHaveBeenCalledWith(42, 14);
    expect(bar.root.hidden).toBe(true);
  });

  it("navigates a bounded preview while counting, and reconciles its final ordinal across pages", async () => {
    const wait = pending<LogResult>();
    io.find.mockReturnValue(wait.promise);
    io.page.mockResolvedValue({ first: 2000, items: [point(23), point(25)] });
    const { host, enter, bar, ordinal, done } = setup();
    enter();
    const tick = io.find.mock.calls[0][1] as (p: LogFindProgress) => void;
    const progress = { requestId: 18, bytes: 0, total: 1024, matches: 0, first: null };
    tick({ ...progress, nearby: { initial: 1, items: [point(2), point(22), point(23)] } });
    expect(host.reveal).toHaveBeenLastCalledWith(point(22));
    bar.step(1);
    bar.step(1);
    tick({ ...progress, nearby: null, matches: 30, first: point(22) });
    expect(host.reveal).toHaveBeenLastCalledWith(point(23));
    wait.done({ requestId: 18, matches: 2002, initial: 1999, page: { first: 1999, items: [point(22)] } });
    await done();
    expect(io.page).toHaveBeenCalledWith(42, 18, 2000);
    expect(ordinal.value).toBe("2001");
    expect(host.reveal).toHaveBeenCalledTimes(2);
    bar.step(1);
    expect(host.reveal).toHaveBeenLastCalledWith(point(25));
  });

  it("stops early and releases superseded results without altering another tab", async () => {
    const wait = pending<LogResult>();
    io.find.mockReturnValueOnce(wait.promise).mockResolvedValue(found(35));
    const { host, bar, enter, click, done } = setup();
    enter();
    const signal = io.find.mock.calls[0][2] as AbortSignal;
    click("stop");
    expect(signal.aborted).toBe(true);
    enter();
    bar.activate(false);
    await done();
    expect(host.reveal).not.toHaveBeenCalled();
    wait.done(found(15));
    await vi.waitFor(() => expect(io.close).toHaveBeenCalledWith(42, 15));
    bar.activate(true);
    expect(host.reveal).toHaveBeenCalledTimes(1);
    bar.destroy();
    expect(io.close).toHaveBeenLastCalledWith(42, 35);
    expect(bar.root.isConnected).toBe(false);
  });

  it("ignores out-of-order page replies and invalidates pending navigation on input", async () => {
    const first = pending<LogPage>();
    const last = pending<LogPage>();
    io.page.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    io.find.mockResolvedValue(found(3, 500));
    const { host, bar, enter, ordinal, type, done } = setup();
    enter();
    await done();
    ordinal.value = "128";
    enter(ordinal);
    bar.step(1);
    last.done({ first: 128, items: [point(129)] });
    await vi.waitFor(() => expect(host.reveal).toHaveBeenLastCalledWith(point(129)));
    first.done({ first: 127, items: [point(128)] });
    await first.promise;
    expect(host.reveal).toHaveBeenLastCalledWith(point(129));
    const stale = pending<LogPage>();
    io.page.mockReturnValue(stale.promise);
    bar.step(1);
    type("other");
    stale.done({ first: 129, items: [point(130)] });
    await stale.promise;
    expect(host.reveal).toHaveBeenCalledTimes(2);
    expect(io.close).toHaveBeenCalledWith(42, 3);
    expect(host.clear).toHaveBeenCalledWith(point(129));
  });

  it("defaults to visible runs, invalidates a changed subset, and permits explicit full-file reveals", async () => {
    const rows = new RowIndex();
    rows.append(1, 3);
    rows.append(8, 9);
    io.find.mockResolvedValue(found(8));
    const { host, filter, get, enter, done } = setup(rows);
    enter();
    await done();
    expect(io.find.mock.calls[0][0].rows).toEqual([[1, 3], [8, 9]]);
    filter(new RowIndex());
    expect(host.clear).toHaveBeenCalledWith(point(2));
    expect(io.close).toHaveBeenCalledWith(42, 8);
    get(".lf-scope input").click();
    host.reveal.mockImplementation(() => filter(undefined));
    io.find.mockResolvedValue(found(9));
    enter();
    await done();
    expect(io.find.mock.calls[1][0].rows).toBeNull();
    expect(get(".lf-count").hidden).toBe(false);
    expect(get(".lf-scope").hidden).toBe(true);
    expect(io.close).toHaveBeenCalledTimes(1);
  });

  it("does not silently widen a fragmented filter or publish invalid or missing results", async () => {
    const rows = new RowIndex();
    vi.spyOn(rows, "ranges").mockReturnValue(null);
    const { host, enter, done, get, filter } = setup(rows);
    enter();
    expect(get(".lf-note").textContent).toContain("10 万");
    expect(io.find).not.toHaveBeenCalled();
    filter(undefined);
    io.find.mockResolvedValueOnce({ ...found(2), matches: 0, initial: null, page: null })
      .mockResolvedValueOnce({ ...found(3), page: null })
      .mockResolvedValueOnce({ ...found(4), page: { first: 0, items: [point(-1)] } })
      .mockRejectedValueOnce(new Error("无效的表达式"));
    for (const text of ["未找到", "不完整", "位置无效", "无效的表达式"]) {
      enter();
      await done();
      expect(get(".lf-note").textContent).toContain(text);
      expect(get(".lf-count").hidden).toBe(true);
    }
    expect(host.reveal).not.toHaveBeenCalled();
  });
});
