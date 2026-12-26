// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ListView } from "./listview";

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
    expect(view.root.querySelector(".list-flash .list-text")?.textContent).toBe("L2500000");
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
    expect(view.root.querySelector(".list-flash .list-text")?.textContent).toBe("L1503000");
    view.scrollToHit(24);
    await Promise.resolve();
    expect(view.topLine()).toBe(72_000);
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
