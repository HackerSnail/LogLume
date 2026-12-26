import { describe, expect, it } from "vitest";
import { formatCells, inferColumn, OcrGrid } from "./ocrgrid";
import type { OcrOutcome } from "./ipc";

const sample = (): OcrOutcome => ({
  engine: "windows", language: "zh-Hans", image_width: 600, image_height: 220, preview: "",
  table: {
    rows: [
      ["台架", "", ""],
      ["ID", "数据", "周期"],
      ["0x01", "01 0C", "10"],
      ["0x02", "OB E4", "100"],
      ["0x03", "00 2F", "1O"],
      ["0x04", "00 00", "5"],
    ],
    word_indices: [[], [], [[0, 1], [2], []]],
    column_count: 3, tsv: "", text: "",
  },
  words: [
    { x: 10, y: 15, w: 20, h: 14, text: "0x", conf: null },
    { x: 30, y: 15, w: 20, h: 14, text: "01", conf: null },
    { x: 90, y: 15, w: 80, h: 14, text: "01 0C", conf: null },
  ],
});

describe("OCR column review", () => {
  it("infers a data type with titles, mixed values and no engine confidence", () => {
    const g = new OcrGrid(sample());
    expect(g.meanConfidence).toBeNull();
    expect(g.checks.map((c) => c.kind)).toEqual(["hex", "bytes", "integer"]);
    expect(g.issues()).toEqual([[3, 1], [4, 2]]);
    expect(g.issue(3, 1)?.reason).toContain("0/O");
    expect(g.output("tsv")).toContain("OB E4");
    expect(g.output("tsv")).toContain("1O");
    expect(g.output("tsv")).toMatch(/^台架\t\t\nID/);
  });

  it("distinguishes numeric, timestamp, boolean and plain text columns", () => {
    expect(inferColumn(["电压", "1.0", "2", "-8e-2"]).kind).toBe("decimal");
    expect(inferColumn(["2026-11-27 01:21:00", "13:14:11.12", "10:09"]).kind).toBe("time");
    expect(inferColumn(["ok", "TRUE", "false", "ON"]).kind).toBe("boolean");
    expect(inferColumn(["FACE", "BAD", "CAB", "fade"]).kind).toBe("text");
    expect(inferColumn(["10", "11"]).kind).toBe("text");
  });

  it("corrects a cell without losing the original and filters by selected columns only", () => {
    const g = new OcrGrid(sample());
    g.firstRow = 2;
    g.columns[2] = false;
    g.filter = "issues";
    expect(g.output("tsv")).toBe("0x02\tOB E4");
    g.edit(3, 1, "0B E4");
    expect(g.original(3, 1)).toBe("OB E4");
    expect(g.edits.size).toBe(1);
    expect(g.outputRows()).toEqual([]);
    g.filter = "checked";
    g.included[4] = false;
    expect(g.outputRows()).toEqual([2, 3, 5]);
    expect(g.output("tsv")).toBe("0x01\t01 0C\n0x02\t0B E4\n0x04\t00 00");
    g.edit(3, 1, g.original(3, 1));
    expect(g.edits.size).toBe(0);
    expect(g.outputRows()).toEqual([2, 5]);
    g.columns.fill(false);
    expect(g.output("tsv")).toBe("");
  });

  it("uses the weakest word per cell and a character-weighted image mean", () => {
    const s = sample();
    s.words[0].conf = 0.3;
    s.words[1].conf = 0.9;
    s.words[2].conf = 1;
    const g = new OcrGrid(s);
    expect(g.confidence[2][0]).toBe(0.3);
    expect(g.meanConfidence).toBeCloseTo(7.4 / 9);
    expect(g.issue(2, 0)?.kind).toBe("low");
    g.threshold = 0.2;
    expect(g.issue(2, 0)).toBeNull();
    g.threshold = 0.6;
    g.edit(2, 0, "0x05");
    expect(g.issue(2, 0)).toBeNull();
    g.edit(2, 0, "0xOL");
    expect(g.issue(2, 0)?.kind).toBe("format");
  });
});

describe("OCR output formats", () => {
  it("keeps blank cells and handles CSV separators, quotes and embedded line breaks", () => {
    const rows = [["a,b", 'x"y', ""], ["a\nb", "\t", "0"]];
    expect(formatCells(rows, "csv")).toBe('"a,b","x""y",\n"a\nb",\t,0');
    expect(formatCells(rows, "tsv")).toBe('a,b\tx"y\t\na b\t \t0');
    expect(formatCells(rows, "plain")).toBe('a,b x"y\na b 0');
  });
  it("aligns full-width labels in plain-text tables", () => {
    expect(formatCells([["设备", "1"], ["ID", "2"]], "aligned")).toBe("设备  1\nID    2");
  });
});
