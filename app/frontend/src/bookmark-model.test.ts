import { describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { RowIndex } from "./queryindex";
import { addQueryMarks, editorPreview, editorText, expandMarks, filterMarks, preview, SAMPLE_LENGTH } from "./bookmark-model";

describe("bookmark samples and original line ranges", () => {
  it("clips before a surrogate pair and retains backend truncation", () => {
    const prefix = "中".repeat(SAMPLE_LENGTH - 1);
    expect(editorPreview(Text.of(["x", prefix + "🚗end"]), 2)).toEqual({ line: 2, sample: prefix, clipped: true });
    expect(preview(1, "CAN", true)).toMatchObject({ clipped: true });
    expect(preview(2, "🚗")).toMatchObject({ sample: "🚗", clipped: false });
  });

  it("filters previews and pending rows, using # for exact line numbers", () => {
    const rows = [preview(1, "Error 3"), { line: 3 }, preview(31, "ERROR")];
    const visible = new RowIndex();
    visible.append(2, 30);
    expect(filterMarks(rows, "eRroR ", visible)).toEqual([rows[2]]);
    expect(filterMarks(rows, " #03 ")).toEqual([rows[1]]);
    expect(filterMarks(rows, "3")).toEqual(rows);
    expect(filterMarks(rows, "#1", visible)).toEqual([]);
  });

  it("unions unsorted contexts, clips both ends and skips hidden lines and marks", () => {
    expect(expandMarks([8, 1, 4, 1], 2, 2, 9)).toEqual({ ranges: [[0, 8]], count: 9 });
    const visible = new RowIndex();
    visible.append(0, 1);
    visible.append(3, 5);
    visible.append(7, 8);
    expect(expandMarks([1, 4, 7], 2, 2, 9, visible)).toEqual({ ranges: [[0, 1], [3, 5]], count: 5 });
    for (const bad of [-1, NaN, 0.5, 1001]) expect(() => expandMarks([1], 0, bad, 2)).toThrow(/1000/);
    expect(() => expandMarks([10], 1, 0, 9)).toThrow(/范围/);
  });

  it("caps fragmented selections after intersection, including separate context runs", () => {
    const visible = new RowIndex();
    for (let n = 0; n <= 202000; n += 2) visible.append(n, n);
    const marks = Array.from({ length: 101 }, (_, i) => i * 2004 + 1001);
    expect(() => expandMarks(marks, 1000, 1000, 202001, visible)).toThrow(/10 万/);
  });

  it("only expands direct matches if their union fits the per-file limit", () => {
    const matches = new RowIndex();
    matches.append(1, 1999);
    expect(addQueryMarks([1, 2], matches)).toHaveLength(2000);
    const at = vi.spyOn(matches, "at");
    matches.append(2000, 2999999);
    expect(() => addQueryMarks([1, 2], matches)).toThrow(/超过 2000/);
    expect(at.mock.calls.length).toBeLessThanOrEqual(2); // At most one lookup per existing mark.
    expect(addQueryMarks([3, 2], new RowIndex())).toEqual([2, 3]);
  });
});

describe("editor bookmark extraction", () => {
  it("uses the captured text, preserving empty rows, Unicode separators and original numbering", () => {
    const original = Text.of(["旧", "变更\u2028🚗", "", "隐藏", "最后"]);
    const doc = original.replace(0, 1, Text.of(["新"]));
    const selected = expandMarks([1, 2, 3, 5], 0, 0, 5);
    expect(editorText(doc, selected, true)).toEqual("1\t新\n2\t变更\u2028🚗\n3\t\n5\t最后");
    expect(editorText(doc, selected, false, "\r\n")).toBe("新\r\n变更\u2028🚗\r\n\r\n最后");
    expect(editorText(doc, expandMarks([3], 0, 0, 5), false)).toBe("");
  });

  it("counts UTF-8 bytes, row numbers and inter-range separators", () => {
    const doc = Text.of(["中", "skip", "🚗"]);
    const selected = expandMarks([1, 3], 0, 0, 3);
    expect(editorText(doc, selected, false, "\n", 8)).toBe("中\n🚗");
    expect(() => editorText(doc, selected, false, "\r\n", 8)).toThrow(/16 MiB/);
    expect(() => editorText(doc, selected, true, "\n", 11)).toThrow(/16 MiB/);
    expect(editorText(doc, selected, true, "\n", 12)).toBe("1\t中\n3\t🚗");
  });

  it("continues numbering and CRLF across a block of empty lines", () => {
    const doc = Text.of(Array(4100).fill(""));
    const text = editorText(doc, { ranges: [[0, 4099]], count: 4100 }, true, "\r\n");
    expect(text.split("\r\n")).toEqual(Array.from({ length: 4100 }, (_, i) => `${i + 1}\t`));
  });
});
