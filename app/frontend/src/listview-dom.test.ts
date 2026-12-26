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
