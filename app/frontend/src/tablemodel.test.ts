import { describe, expect, it } from "vitest";
import type { TableInfo } from "./ipc";
import { columnList, columnsFor, contains, GUTTER, Layout, orderBy, padded, rectangle, ROW, separator, tiles } from "./tablemodel";

function table(columns = 4096, matched = 3_000_001): TableInfo {
  return {
    sessionId: 2, delimiter: ",", header: ["机架", "信号名称"], columns, matched, records: matched,
    lines: matched + 1, skipped: 0, multiline: 0, ragged: 0, firstRagged: null, invalidLines: 0, editor: false,
  };
}

describe("table coordinates", () => {
  it("returns narrow, bounded pages at the top, bottom and far right even on large monitors", () => {
    const info = table();
    const grid = new Layout(info);
    for (const [width, height] of [[320, 80], [1270, 550], [3840, 1830], [7680, 3150], [12000, 5150], [25000, 7300]]) {
      for (const left of [0, 130000, grid.width - width]) {
        for (const top of [0, 98.5, 500003.75, ROW * info.matched - height]) {
          const view = grid.view(left, top, width, height);
          const page = padded(view, info);
          expect(contains(page, view)).toBe(true);
          expect(contains({ ...page, sessionId: 1 }, view)).toBe(false);
          expect(page.end).toBeLessThanOrEqual(info.matched);
          expect(page.endColumn).toBeLessThanOrEqual(info.columns);
          let covered = 0;
          for (const part of tiles(page)) {
            expect(contains(page, part)).toBe(true);
            expect(part.endColumn - part.firstColumn).toBeLessThanOrEqual(128);
            expect(part.end - part.start).toBeLessThanOrEqual(256);
            const n = (part.end - part.start) * (part.endColumn - part.firstColumn);
            expect(n).toBeLessThanOrEqual(8192);
            covered += n;
          }
          expect(covered).toBe((page.end - page.start) * (page.endColumn - page.firstColumn));
          if (left === grid.width - width) expect(view.endColumn).toBe(4096);
          if (top === ROW * info.matched - height) expect(view.end).toBe(info.matched);
        }
      }
    }
  });

  it("aligns the leftmost visible data column after a resize and includes partially visible columns", () => {
    const g = new Layout(table(3), new Map([[0, 125], [1, 90], [2, 432]]));
    expect(g.width).toBe(GUTTER + 647);
    expect(g.view(125, 0, GUTTER + 90, ROW)).toMatchObject({ start: 0, end: 1, firstColumn: 1, endColumn: 2 });
    expect(g.view(124, 1, GUTTER + 92, ROW)).toMatchObject({ start: 0, end: 2, firstColumn: 0, endColumn: 3 });
  });

  it("normalizes reversed selections and distinguishes row headers from individual cells", () => {
    const point = { row: 2, column: 1 };
    const rect = rectangle({ row: 5, column: 3 }, point, 9);
    expect(rect).toEqual({ start: 2, end: 6, firstColumn: 1, endColumn: 4 });
    expect(columnsFor(rect, 9)).toEqual([1,2,3]);
    expect(columnsFor(rectangle({ row: 8, column: -1 }, point, 9), 9)).toEqual([]);
  });
});

describe("table options", () => {
  it("keeps the requested column order, checks ranges and rejects repeats", () => {
    expect(columnList("4，1-2, 5", 5)).toEqual([3,0,1,4]);
    expect(columnList(" ", 5)).toEqual([]);
    for (const spec of ["abc", "1,2,", "-1", "0", "3-1", "1.1", "2-4,3", "1-1000000000"]) {
      expect(() => columnList(spec, 5)).toThrow();
    }
  });

  it("accepts one Unicode separator and cycles both sort modes back to file order", () => {
    expect(separator("auto", "")).toBeNull();
    expect(separator("tab", "")).toBe("\t");
    expect(separator("custom", "🚗")).toBe("🚗");
    for (const sep of ["", "  ", "\"", "\n", "\r", "\0"]) expect(() => separator("custom", sep)).toThrow();
    const asc = orderBy(null, 2, false);
    expect(asc).toEqual({ column: 2, descending: false, text: false });
    const desc = orderBy(asc, 2, false);
    expect(desc?.descending).toBe(true);
    expect(orderBy(desc, 2, false)).toBeNull();
    expect(orderBy(desc, 2, true)).toEqual({ column: 2, descending: false, text: true });
    expect(orderBy(desc, 1, false)?.descending).toBe(false);
  });
});
