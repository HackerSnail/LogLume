// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ListView } from "./listview";
import { QueryHits } from "./queryindex";

function list(lines: string[]) {
  const loadWindow = vi.fn(async (first: number, count: number) => ({
    first, lines: lines.slice(first, first + count), invalidCount: 0,
  }));
  const loadLines = vi.fn(async (indices: number[]) => ({
    lines: indices.map((index) => ({ index, text: lines[index] })), invalidCount: 0,
  }));
  const view = new ListView({
    docId: 1, totalLines: () => lines.length, indexedLines: () => lines.length, loadWindow, loadLines,
  });
  const text = () => Array.from(view.root.querySelectorAll(".list-text"), (el) => el.textContent);
  return { view, loadWindow, loadLines, text };
}

describe("read-only document updates", () => {
  it("reports an explicit End even when the first added row was already beside the tail", () => {
    const onScrollTop = vi.fn();
    const view = new ListView({
      docId: 9, totalLines: () => 100, indexedLines: () => 100, onScrollTop,
      loadWindow: async (first, count) => ({ first, lines: Array(count).fill("row"), invalidCount: 0 }),
    });
    Object.defineProperty(view.root, "clientHeight", { value: 200 });
    view.refresh();
    view.revealLine(96, 2);
    view.selectLine(96);
    expect(view.scrollTop()).toBe(view.maxScrollTop());
    onScrollTop.mockClear();
    view.root.dispatchEvent(new KeyboardEvent("keydown", { key: "End", ctrlKey: true, cancelable: true }));
    expect(onScrollTop).toHaveBeenCalledWith(view.maxScrollTop(), view.maxScrollTop());
    expect(view.selectedLines()).toEqual({ from: 99, to: 99 });
    view.destroy();
  });

  it("marks only clipped rows, keeping the badge outside the line and its highlight offsets", async () => {
    const view = new ListView({
      docId: 5, totalLines: () => 3, indexedLines: () => 3,
      loadWindow: async () => ({
        first: 0, lines: ["OK", "abc", "tail"], invalidCount: 0, clipped: [[1, 5_000_000_000]],
      }),
      loadLines: async () => ({
        lines: [{ index: 1, text: "abc", sourceBytes: 5_000_000_000 }], invalidCount: 0,
      }),
    });
    await Promise.resolve();
    const check = () => {
      const badge = view.root.querySelector(".list-clipped") as HTMLElement;
      expect(badge.title).toContain((5_000_000_000).toLocaleString());
      expect(badge.parentElement?.dataset.line).toBe("1");
      expect(view.root.querySelectorAll(".list-clipped")).toHaveLength(1);
      expect(badge.nextElementSibling?.textContent).toBe("abc");
    };
    check();
    view.invalidate(false);
    view.setView([{ line: 1, ranges: [] }], true, true);
    await Promise.resolve();
    check();
    view.destroy();
  });

  it("jumps to the exact original row in a multi-million-line list and in a sparse result", async () => {
    let total = 3_000_001;
    const loadWindow = vi.fn(async (first: number, count: number) => ({
      first, lines: Array.from({ length: count }, (_, i) => "L" + (first + i)), invalidCount: 0,
    }));
    const view = new ListView({
      docId: 2, totalLines: () => total, indexedLines: () => total, loadWindow,
      loadLines: async (indices) => ({
        lines: indices.map((index) => ({ index, text: "L" + index })), invalidCount: 0,
      }),
    });
    Object.defineProperty(view.root, "clientHeight", { value: 200 });
    view.refresh();
    view.revealLine(2_500_000);
    await Promise.resolve();
    expect(view.topLine()).toBe(2_500_000);
    // The initial read and jump share a single in-flight slot.
    await vi.waitFor(() => expect(view.root.querySelector(".list-flash .list-text")?.textContent).toBe("L2500000"));
    total++;
    view.refreshTail(total - 1);
    expect(view.topLine()).toBe(2_500_000);
    view.scrollToBottom();
    await Promise.resolve();
    expect(view.topLine()).toBe(total - 10);
    expect(view.root.querySelector(".list-row:last-child .list-text")?.textContent).toBe("L3000001");
    expect(loadWindow.mock.calls.every(([, count]) => count < 900)).toBe(true);
    const hits = Array.from({ length: 1000 }, (_, i) => ({ line: i * 3000, ranges: [] }));
    view.setView(hits, true, true);
    view.revealLine(1_500_001);
    await Promise.resolve();
    expect(view.topLine()).toBe(1_503_000);
    await vi.waitFor(() => expect(view.root.querySelector(".list-flash .list-text")?.textContent).toBe("L1503000"));
    view.scrollToHit(24);
    await Promise.resolve();
    expect(view.topLine()).toBe(72_000);
    view.scrollToHit(24, 3);
    expect(view.topLine()).toBe(63_000);
    view.setView(new QueryHits(), true, true);
    expect(view.hasVisibleLines()).toBe(false);
    view.setView(null, false, false);
    expect(view.topLine()).toBe(63_000);
    view.destroy();
  });

  it("keeps a small live DOM and reuses the same rows on consecutive scroll steps", async () => {
    const { view, loadWindow } = list(Array.from({ length: 5000 }, (_, i) => String(i)));
    Object.defineProperty(view.root, "clientHeight", { value: 400 });
    view.refresh();
    await Promise.resolve();
    const first = view.root.querySelector(".list-row");
    const down = () => view.root.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }));
    for (let i = 0; i < 27; i++) down();
    expect(view.topLine()).toBe(8);
    expect(view.root.querySelector(".list-row")).toBe(first);
    for (let i = 0; i < 100; i++) down();
    expect(view.root.querySelector(".list-head .list-text")?.textContent).toBe("127");
    expect(view.root.querySelectorAll(".list-row").length).toBeLessThan(70);
    expect(loadWindow).toHaveBeenCalledOnce();
    view.destroy();
  });

  it("coalesces distant scrolls, immediately paints source numbers and drops an obsolete failure", async () => {
    let fail!: (error: Error) => void;
    const stale = new Promise<never>((_, reject) => { fail = reject; });
    const loadWindow = vi.fn((first: number, count: number) => first === 0 ? stale : Promise.resolve({
      first, lines: Array.from({ length: count }, (_, i) => "L" + (first + i)), invalidCount: 0,
    }));
    const view = new ListView({
      docId: 4, totalLines: () => 1_000_000, indexedLines: () => 1_000_000, loadWindow,
    });
    Object.defineProperty(view.root, "clientHeight", { value: 200 });
    view.refresh();
    for (let n = 1000; n <= 4000; n += 1000) view.scrollToLine(n);
    expect(loadWindow).toHaveBeenCalledOnce();
    const active = () => view.root.querySelector("[data-line='4000']")!;
    expect(active().querySelector(".list-loading")).not.toBeNull();
    expect(active().querySelector(".list-gutter")?.textContent).toBe("4001");
    expect(view.root.querySelector("[aria-busy=true]")).not.toBeNull();
    fail(new Error("old read"));
    await stale.catch(() => {});
    await vi.waitFor(() => expect(active().querySelector(".list-text")?.textContent).toBe("L4000"));
    expect(view.root.querySelector("[aria-busy=true]")).toBeNull();
    expect(view.root.querySelector(".list-retry:not([hidden])")).toBeNull();
    expect(loadWindow).toHaveBeenCalledTimes(2);
    view.destroy();
  });

  it("expires a jump flash without replacing a native selection or triggering an unwanted retry", async () => {
    vi.useFakeTimers();
    const { view } = list(["abc", "def"]);
    try {
      await Promise.resolve();
      view.revealLine(1);
      const row = view.root.querySelector(".list-flash");
      expect(row?.querySelector(".list-text")?.textContent).toBe("def");
      vi.advanceTimersByTime(750);
      expect(view.root.querySelector(".list-flash")).toBeNull();
      expect(view.root.querySelector("[data-line='1']")).toBe(row);
    } finally {
      view.destroy();
      vi.useRealTimers();
    }
  });

  it("offers a focused retry for missing records without silently treating them as empty", async () => {
    const loadWindow = vi.fn().mockResolvedValueOnce({ first: 0, lines: ["wrong"], invalidCount: 0 })
      .mockResolvedValueOnce({ first: 0, lines: ["first", "second"], invalidCount: 0 });
    const view = new ListView({ docId: 8, totalLines: () => 2, indexedLines: () => 2, loadWindow });
    document.body.append(view.root);
    await vi.waitFor(() => expect(view.root.querySelector(".list-retry:not([hidden])")?.textContent).toContain("行数"));
    expect(view.root.querySelector(".list-text")?.textContent).toContain("读取失败");
    view.root.querySelector<HTMLButtonElement>(".list-retry button")!.click();
    expect(document.activeElement).toBe(view.root);
    await vi.waitFor(() => expect(view.root.querySelector(".list-text")?.textContent).toBe("first"));
    expect(view.root.querySelector(".list-retry:not([hidden])")).toBeNull();
    view.destroy();
  });

  it("retries failed sparse reads on the same original lines and never mixes hidden rows in", async () => {
    const loadLines = vi.fn().mockRejectedValueOnce(Object.assign(new Error("os error"), { zh: "本地读取错误" }))
      .mockResolvedValueOnce({ lines: [{ index: 7, text: "yes" }, { index: 90, text: "ok" }], invalidCount: 0 });
    const view = new ListView({
      docId: 9, totalLines: () => 100, indexedLines: () => 100,
      loadWindow: async () => ({ first: 0, lines: Array(100).fill("no"), invalidCount: 0 }), loadLines,
    });
    view.setView([7, 90].map(line => ({ line, ranges: [] })), true, true);
    view.selectLine(90);
    await vi.waitFor(() => expect(view.root.querySelector(".list-retry:not([hidden])")?.textContent).toContain("本地读取错误"));
    view.root.querySelector<HTMLButtonElement>(".list-retry button")!.click();
    await vi.waitFor(() => expect(view.root.querySelector(".list-head .list-text")?.textContent).toBe("ok"));
    expect(loadLines.mock.calls).toEqual([[[7, 90]], [[7, 90]]]);
    expect(view.root.querySelectorAll(".list-row")).toHaveLength(2);
    view.destroy();
  });

  it("does not replace a cached window when a slower distant read returns", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const invalid = vi.fn();
    const view = new ListView({
      docId: 3, totalLines: () => 8_000_000, indexedLines: () => 8_000_000,
      loadWindow: async (first, count) => {
        if (first > 0) await pending;
        return { first, lines: Array(count).fill("line " + first), invalidCount: first };
      },
      onInvalidCount: invalid,
    });
    await Promise.resolve();
    view.scrollToLine(7_500_000);
    view.scrollToLine(0);
    release();
    await pending;
    await Promise.resolve();
    expect(invalid).toHaveBeenCalledTimes(1);
    expect(view.root.querySelector(".list-text")?.textContent).toBe("line 0");
    view.destroy();
  });

  it("refetches an unfinished line and the old trailing empty row on append", async () => {
    const lines = ["first", "old"];
    const { view, text } = list(lines);
    await Promise.resolve();
    expect(text()).toEqual(["first", "old"]);
    lines[1] = "older";
    view.refreshTail(2);
    await Promise.resolve();
    expect(text()).toEqual(["first", "older"]);
    lines.push("");
    view.refreshTail(2);
    await Promise.resolve();
    lines[2] = "new";
    lines.push("next");
    view.refreshTail(3);
    await Promise.resolve();
    expect(text()).toEqual(lines);
    view.destroy();
  });

  it("keeps a filtered view isolated from an earlier pending contiguous load", async () => {
    const { view, text, loadLines } = list(["one", "two"]);
    view.setView([{ line: 1, ranges: [] }], true, false);
    await Promise.resolve();
    expect(loadLines).toHaveBeenCalledWith([1]);
    expect(text()).toEqual(["two"]);
    view.invalidate(false);
    view.setView(null, false, false);
    await Promise.resolve();
    expect(text()).toEqual(["one", "two"]);
    view.destroy();
  });

  it("does not fetch an entirely unchanged window when the far end grows", async () => {
    const lines = Array.from({ length: 10000 }, (_, i) => String(i));
    const { view, loadWindow } = list(lines);
    await Promise.resolve();
    lines.push("one more");
    view.refreshTail(10000);
    await Promise.resolve();
    expect(loadWindow).toHaveBeenCalledTimes(1);
    view.destroy();
  });
});

describe("whole-row selection", () => {
  it("navigates among direct matches while keeping labelled context and original row numbers", async () => {
    const { view } = list(["skip", "a", "b", "c", "skip", "d", "e", "f"]);
    Object.defineProperty(view.root, "clientHeight", { value: 20 });
    const hits = new QueryHits(true);
    hits.add({ rows: [[1,3],[5,7]], matches: [[2,2],[6,6]], sequence: 0, highlights: [] });
    view.setView(hits, true, true);
    await Promise.resolve();
    expect(view.root.querySelectorAll(".list-context")).toHaveLength(4);
    expect(view.root.querySelectorAll(".list-query-match")).toHaveLength(2);
    view.scrollToHit(1);
    expect(view.selectedLines()).toEqual({ from: 6, to: 6 });
    expect(view.topLine()).toBe(6);
    view.setView(hits, false, true);
    await Promise.resolve();
    expect(view.topLine()).toBe(6);
    view.scrollToHit(0);
    expect(view.topLine()).toBe(2);
    view.destroy();
  });

  function key(view: ListView, key: string, extras: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key, cancelable: true, ...extras });
    view.root.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it("moves the head by visible rows and pages, extends in both directions and clamps to both ends", async () => {
    const { view } = list(Array.from({ length: 200 }, (_, i) => String(i)));
    Object.defineProperty(view.root, "clientHeight", { value: 100 });
    const hits = QueryHits.from([0, 1, 4, 12, 13, 20, 49, 87, 90, 109].map(line => ({ line, ranges: [] })));
    view.setView(hits, true, true);
    await Promise.resolve();
    const intervals = vi.spyOn(hits.rows, "ranges");
    const active = () => view.root.querySelector<HTMLElement>(".list-head")?.dataset.line;
    expect(key(view, "Home")).toBe(true);
    expect(active()).toBe("0");
    expect(key(view, "ArrowDown")).toBe(true);
    expect(view.findStartLine()).toBe(2);
    expect(key(view, "PageDown", { shiftKey: true })).toBe(true);
    expect(view.topLine()).toBe(13);
    expect(view.selectionCount()).toBe(5);
    expect(view.findStartLine()).toBe(21);
    expect(active()).toBe("20");
    key(view, "Home", { metaKey: true, shiftKey: true });
    expect(view.selectionCount()).toBe(2);
    expect(view.topLine()).toBe(0);
    key(view, "ArrowUp");
    expect(view.selectionCount()).toBe(1);
    key(view, "End", { ctrlKey: true, shiftKey: true });
    expect(view.findStartLine()).toBe(110);
    expect(view.selectionCount()).toBe(10);
    key(view, "PageUp");
    expect(view.selectionCount()).toBe(1);
    expect(active()).toBe("20");
    expect(key(view, "Escape")).toBe(true);
    expect(view.selectionCount()).toBe(0);
    expect(active()).toBeUndefined();
    expect(intervals).not.toHaveBeenCalled();
    expect(key(view, "ArrowDown", { altKey: true })).toBe(false);
    expect(key(view, "ArrowDown", { isComposing: true })).toBe(false);
    expect(view.selectionCount()).toBe(0);
    view.destroy();
  });

  it("resumes at the viewport after scrolling away, including partially visible bottom rows", () => {
    const { view } = list(Array.from({ length: 200 }, (_, i) => String(i)));
    Object.defineProperty(view.root, "clientHeight", { value: 100 });
    view.refresh();
    view.selectLine(5);
    expect(view.findStartLine()).toBe(1);
    view.setScrollTop(7);
    expect(view.findStartLine()).toBe(6);
    view.setScrollTop(1800);
    key(view, "ArrowDown");
    expect(view.selectedLines()).toEqual({ from: 91, to: 91 });
    key(view, "PageDown");
    expect(view.selectedLines()).toEqual({ from: 95, to: 95 });
    expect(view.topLine()).toBe(94);
    view.destroy();
  });

  it("keeps huge keyboard jumps exact and reconciles the final index without stale copy targets", () => {
    let total = 3_500_000_000;
    const changed = vi.fn();
    const view = new ListView({
      docId: 5, totalLines: () => total, indexedLines: () => 0, loadWindow: vi.fn(),
      onPositionChange: changed,
    });
    Object.defineProperty(view.root, "clientHeight", { value: 203 });
    view.refresh();
    key(view, "End");
    expect(view.findStartLine()).toBe(total);
    key(view, "ArrowUp", { shiftKey: true });
    expect(view.selectionCount()).toBe(2);
    expect(view.findStartLine()).toBe(total - 1);
    total -= 100;
    view.refresh();
    expect(view.selectionCount()).toBe(0);
    key(view, "a", { ctrlKey: true });
    expect(view.selectionCount()).toBe(total);
    total -= 150;
    view.refresh();
    expect(view.selectedLines()).toEqual({ from: 0, to: total - 1 });
    changed.mockClear();
    view.setView([], true, true);
    expect(changed).toHaveBeenCalled();
    expect(view.selectionCount()).toBe(0);
    view.destroy();
  });

  it("represents Ctrl+A as one interval and bounds the context without expanding it", async () => {
    const view = new ListView({
      docId: 5, totalLines: () => 3_500_000_000, indexedLines: () => 0,
      loadWindow: vi.fn(),
    });
    expect(key(view, "a", { ctrlKey: true })).toBe(true);
    expect(view.selectionRanges()).toEqual({ ranges: [[0, 3_499_999_999]], count: 3_500_000_000 });
    expect(view.sampleSelection(2, 4)).toEqual([0, 1, 2, 3]);
    key(view, "Escape");
    expect(view.selectionRanges()).toBeNull();
    view.destroy();
  });

  it("uses visible lines for reverse Shift+click, arrow extension, copy and context", async () => {
    const { view } = list(["0", "1", "hidden", "3", "4", "hidden", "6", "7"]);
    const hits = [0, 1, 3, 4, 6, 7].map((line) => ({ line, ranges: [] }));
    view.setView(hits, true, true);
    await Promise.resolve();
    view.selectLine(6);
    view.root.querySelector("[data-line='3'] .list-text")!
      .dispatchEvent(new MouseEvent("mousedown", { shiftKey: true, bubbles: true }));
    expect(view.selectionRanges()).toEqual({ ranges: [[3, 4], [6, 6]], count: 3 });
    expect(view.selectionRanges(1)).toEqual({ ranges: null, count: 3 });
    expect(view.sampleSelection(1, 200)).toEqual([1, 3, 4, 6, 7]);
    key(view, "ArrowUp", { shiftKey: true });
    expect(view.selectionRanges()).toEqual({ ranges: [[1, 1], [3, 4], [6, 6]], count: 4 });
    key(view, "a", { metaKey: true });
    expect(view.selectionRanges()).toEqual({ ranges: [[0, 1], [3, 4], [6, 7]], count: 6 });
    view.setView(hits, true, false);
    expect(view.selectionRanges()?.count).toBe(6);
    view.setView(null, false, false);
    expect(view.selectionRanges()).toBeNull();
    view.destroy();
  });

  it("keeps native text selection alive and opens the clicked badge or the active line", async () => {
    const copy = vi.fn();
    const inspect = vi.fn();
    const view = new ListView({
      docId: 7, totalLines: () => 2, indexedLines: () => 2, onInspectLine: inspect, onCopySelection: copy,
      loadWindow: async () => ({ first: 0, lines: ["plain", "prefix"], clipped: [[1, 500000]], invalidCount: 0 }),
    });
    document.body.append(view.root);
    await Promise.resolve();
    const original = view.root.querySelector(".list-text")!;
    original.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(original.isConnected).toBe(true);
    const range = document.createRange();
    range.selectNodeContents(original);
    window.getSelection()!.addRange(range);
    expect(key(view, "c", { ctrlKey: true })).toBe(false);
    expect(copy).not.toHaveBeenCalled();
    window.getSelection()!.removeAllRanges();
    expect(key(view, "c", { ctrlKey: true })).toBe(true);
    expect(key(view, "C", { metaKey: true, shiftKey: true })).toBe(true);
    expect(copy.mock.calls).toEqual([[false], [true]]);
    const badge = view.root.querySelector<HTMLButtonElement>("button.list-clipped")!;
    badge.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    badge.click();
    key(view, "Enter");
    view.root.querySelector(".list-gutter")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(inspect.mock.calls).toEqual([[1], [0], [0]]);
    view.destroy();
  });
});

describe("read-only column navigation", () => {
  it("keeps query highlights around the target, never splits surrogate pairs and clears stale markers", async () => {
    const { view, text } = list(["🚗 TEST C", "<b>no</b>"]);
    await Promise.resolve();
    view.setView([{ line: 0, ranges: [{ cu16Start: 0, cu16Len: 9 }] }], false, true);
    view.revealLine(0, 0, { column: 4, length: 4, expected: "TEST" });
    expect(view.root.querySelector(".list-point")?.textContent).toBe("TEST");
    expect(Array.from(view.root.querySelectorAll(".line-hl"), r => r.textContent)).toEqual(["🚗 ", " C"]);
    expect(text()).toEqual(["🚗 TEST C", "<b>no</b>"]);
    view.revealLine(0, 0, { column: 2, length: 0 });
    expect(view.root.querySelector(".list-point")?.getAttribute("title")).toBe("第 1 列");
    view.revealLine(1, 0, { column: 4, length: 2, expected: "ok" });
    expect(view.root.querySelector(".list-point")).toBeNull();
    expect(view.root.querySelector("b")).toBeNull();
    view.destroy();
  });
});

describe("source bookmarks in read-only logs", () => {
  it("paints on async load and toggles by marker without clobbering selection or viewing a line", async () => {
    const change = vi.fn();
    const inspect = vi.fn();
    const view = new ListView({
      docId: 1, totalLines: () => 3, indexedLines: () => 3,
      loadWindow: async () => ({ first: 0, lines: ["a", "b", "c"], invalidCount: 0 }),
      onBookmarksChanged: change, onInspectLine: inspect,
    });
    view.loadBookmarkLines([2, 2, -1]);
    await Promise.resolve();
    const marker = view.root.querySelector<HTMLButtonElement>("[data-line='1'] button.list-bookmark")!;
    expect(marker.getAttribute("aria-pressed")).toBe("true");
    expect(marker.closest(".list-gutter")?.textContent).toBe("2");
    view.selectLine(0);
    marker.click();
    marker.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
    marker.dispatchEvent(new MouseEvent("dblclick", { detail: 2, bubbles: true }));
    expect(inspect).not.toHaveBeenCalled();
    expect(change.mock.calls).toEqual([[[]]]);
    expect(view.selectionRanges()?.ranges).toEqual([[0, 0]]);
    expect(marker.getAttribute("aria-pressed")).toBe("false");
    expect(view.root.querySelector(".list-bookmarked")).toBeNull();
    view.destroy();
  });

  it("cycles only within a sparse query and restores all marks when the filter is removed", async () => {
    const { view } = list(Array.from({ length: 40 }, (_, i) => String(i + 1)));
    Object.defineProperty(view.root, "clientHeight", { value: 240 });
    view.loadBookmarkLines([40, 3, 10, 15]);
    view.setView([2, 14, 30, 39].map(line => ({ line, ranges: [] })), true, true);
    await Promise.resolve();
    const selected = () => view.selectedLines()?.from;
    expect(view.root.querySelectorAll(".list-bookmarked")).toHaveLength(3);
    view.selectLine(4);
    expect(selected()).toBe(14);
    view.nextBookmark();
    expect(selected()).toBe(39);
    view.nextBookmark();
    expect(selected()).toBe(2);
    view.prevBookmark();
    expect(selected()).toBe(39);
    view.toggleBookmark();
    expect(view.bookmarkLines()).toEqual([3, 10, 15]);
    view.setView([], true, true);
    expect(view.nextBookmark()).toBe(false);
    view.toggleBookmark();
    view.setView(null, false, true);
    expect(view.bookmarkLines()).toEqual([3, 10, 15]);
    view.selectLine(2);
    view.nextBookmark();
    expect(selected()).toBe(9);
    view.clearBookmarks();
    expect(view.prevBookmark()).toBe(false);
    view.destroy();
  });

  it("keeps saved marks beyond the partial index but refuses to mark placeholder rows", () => {
    const jump = vi.fn();
    const hint = vi.fn();
    const view = new ListView({
      docId: 16, totalLines: () => 3_000_000, indexedLines: () => 1,
      loadWindow: async () => ({ first: 0, lines: ["a"], invalidCount: 0 }),
      onBookmarkJump: jump, onBookmarkHint: hint,
    });
    view.loadBookmarkLines([1, 3_200_000]);
    view.toggleBookmark(2);
    expect(hint).toHaveBeenCalledOnce();
    expect(view.bookmarkLines()).toEqual([1, 3_200_000]);
    expect(view.nextBookmark()).toBe(true);
    expect(jump).toHaveBeenCalledWith(3_200_000);
    view.destroy();
  });
});
