// @vitest-environment jsdom
import { Text } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkExtract, extractGroups, extractText, planExtract, type ExtractSource } from "./find-extract";
import { chooseExtract } from "./find-extract-view";
import { docSelectionText, type FifTab } from "./ipc";
import type { FoundLines } from "./find-lines";

vi.mock("./ipc", () => ({ docSelectionText: vi.fn(), IpcError: class extends Error {} }));
const io = vi.mocked(docSelectionText);
const tab = (docId: number): FifTab => ({
  docId, name: "<test>.log", path: `/${docId}/<test>.log`, kind: docId === 1 ? "edited" : "monitor",
  position: docId, encoding: docId === 1 ? "GBK" : "UTF-16 LE", revision: 7, version: 4, lines: 7,
});
const prefix = { origin: 9, revision: 7, size: 200, records: 5, head: [8], digest: [7], tail: null };
const range: FoundLines = {
  groups: [{ tab: tab(1), lines: [2, 4] }, { tab: { ...tab(2), prefix }, lines: [3, 5] }],
  count: 4, partial: true, options: { find: "WARN", replacement: "", mode: "literal", caseSensitive: false },
};
const source = (t: FifTab): ExtractSource => t.docId === 1 ? {
  doc: Text.of(["one", "WARN 编辑", "", "WARN 🚗", "end", "skip", ""]), total: 6, current: () => true,
} : { total: 5, current: () => true };
const plans = () => extractGroups(range, source).map(group => planExtract(group, 1, 1));
const signal = () => new AbortController().signal;
const raw = { headings: "none", numbered: false } as const;
const dialogButton = (name: string) => document.querySelector<HTMLButtonElement>(`.ff-mark-dialog [data-choice=${name}]`)!;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  io.mockResolvedValue("2\tmonitor\n3\tWARN 1\n4\ttext\n5\tWARN partial");
});
afterEach(() => {
  document.body.replaceChildren();
  vi.resetAllMocks();
});

describe("extract full lines from search results", () => {
  it("merges context by original line, preserves empty lines and reads only the searched monitor prefix", async () => {
    const selected = plans();
    expect(selected.map(p => p.range)).toEqual([{ ranges: [[0, 4]], count: 5 }, { ranges: [[1, 4]], count: 4 }]);
    const progress = vi.fn();
    const output = await extractText(selected, { headings: "name", numbered: true }, signal(), progress);
    expect(output).toBe("=== <test>.log（标签 1） ===\n1\tone\n2\tWARN 编辑\n3\t\n4\tWARN 🚗\n5\tend\n\n" +
      "=== <test>.log（标签 2） ===\n2\tmonitor\n3\tWARN 1\n4\ttext\n5\tWARN partial");
    expect(progress).toHaveBeenCalledTimes(2);
    expect(io).toHaveBeenCalledWith({ docId: 2, revision: 7, encoding: "UTF-16 LE", ranges: [[1, 4]], prefix }, true);
    io.mockResolvedValue("monitor\nWARN 1\ntext\nWARN partial");
    expect(await extractText(selected, raw, signal(), vi.fn())).toBe("one\nWARN 编辑\n\nWARN 🚗\nend\nmonitor\nWARN 1\ntext\nWARN partial");
  });

  it("counts headings, separators and UTF-8 bytes across all tabs before publishing anything", async () => {
    const groups = plans();
    const layout = { headings: "path", numbered: true } as const;
    const output = await extractText(groups, layout, signal(), vi.fn());
    const length = new TextEncoder().encode(output).length;
    expect(output).toContain("=== /1/<test>.log ===");
    expect(await extractText(groups, layout, signal(), vi.fn(), length)).toBe(output);
    await expect(extractText(groups, layout, signal(), vi.fn(), length - 1)).rejects.toThrow(/16 MiB/);
    await expect(extractText(groups, raw, signal(), vi.fn(), 18)).rejects.toThrow(/16 MiB/);
    expect(() => checkExtract([])).toThrow(/勾选/);
  });

  it("throws on cancellation or an earlier editor changing during a later read", async () => {
    const groups = plans();
    const stop = new AbortController();
    io.mockImplementationOnce(async () => { stop.abort(); return "late"; });
    await expect(extractText(groups, raw, stop.signal, vi.fn())).rejects.toMatchObject({ name: "AbortError" });
    io.mockImplementationOnce(async () => { groups[0].source.current = () => false; return "later"; });
    await expect(extractText(groups, raw, signal(), vi.fn())).rejects.toThrow(/已关闭|改写/);
    await expect(extractText(groups, raw, signal(), vi.fn())).rejects.toThrow(/重新查找/);
    expect(io).toHaveBeenCalledTimes(2);
  });

  it("disables stale tabs, checks limits and confirms just the reviewed ranges", async () => {
    const pending = chooseExtract(range, t => t.docId === 1 ? source(t) : { total: 3, current: () => true });
    const panel = document.querySelector("#ff-extract")!;
    expect(panel.querySelector("test")).toBeNull();
    expect(panel.querySelectorAll(".fm-list :disabled")).toHaveLength(1);
    expect(panel.textContent).toContain("命中 2 行 · 共提取 2 行");
    const input = panel.querySelector<HTMLInputElement>("[name=before]")!;
    for (const value of ["1001", "-1", "1.5", ""]) {
      input.value = value;
      input.dispatchEvent(new Event("input"));
      expect(dialogButton("export").disabled).toBe(true);
    }
    input.value = "1";
    input.dispatchEvent(new Event("input"));
    expect(dialogButton("draft").disabled).toBe(false);
    panel.querySelector<HTMLInputElement>("[name=all]")!.click();
    expect(dialogButton("draft").disabled).toBe(true);
    panel.querySelector<HTMLInputElement>("[name=all]")!.click();
    panel.querySelector<HTMLInputElement>("[name=numbered]")!.click();
    panel.querySelector("select")!.value = "none";
    dialogButton("draft").click();
    const out = await pending;
    expect(out?.action).toBe("draft");
    expect(out?.layout).toEqual(raw);
    expect(out?.groups.map(g => g.range)).toEqual([{ ranges: [[0, 3]], count: 4 }]);
  });
});
