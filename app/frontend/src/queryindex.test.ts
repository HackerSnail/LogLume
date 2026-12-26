import { describe, expect, it } from "vitest";
import { QueryHits, RowIndex } from "./queryindex";

describe("compact row runs", () => {
  it("selects billions of adjacent lines with no expanded array", () => {
    const rows = new RowIndex();
    rows.append(0, 1_999_999_999);
    rows.append(2_000_000_000, 3_000_000_000);
    rows.append(4_000_000_001, 4_294_967_294);
    expect(rows.intervals).toBe(2);
    expect(rows.length).toBe(3_294_967_295);
    expect(rows.at(3_000_000_001)).toBe(4_000_000_001);
    expect(rows.lowerBound(3_000_000_012)).toBe(3_000_000_001);
    expect(rows.ranges(2_999_999_999, 3_000_000_003)).toEqual([
      [2_999_999_999, 3_000_000_000], [4_000_000_001, 4_000_000_002],
    ]);
    expect(rows.ranges(0, rows.length, 1)).toBeNull();
  });

  it("agrees with expanded rows across typed blocks and gaps", () => {
    const rows = new RowIndex();
    const plain: number[] = [];
    for (let i = 1; i < 10000; i++) {
      const end = i * 11 + i % 10;
      rows.append(i * 11, end);
      for (let n = i * 11; n <= end; n++) plain.push(n);
    }
    let j = 0;
    for (let line = 0; line <= 110000; line += 17) {
      while (j < plain.length && plain[j] < line) j++;
      expect(rows.lowerBound(line)).toBe(j);
      expect(rows.has(line)).toBe(plain[j] === line);
      if (j < plain.length) expect(rows.at(j)).toBe(plain[j]);
    }
    expect(rows.ranges(0, 0)).toEqual([]);
    expect(() => rows.append(20, 50)).toThrow();
    expect(() => rows.at(rows.length)).toThrow();
  });

  it("distinguishes context and direct hits and rejects corrupted batches", () => {
    const hits = new QueryHits(true);
    hits.add({ rows: [[3, 5], [7, 9]], matches: [[4, 5], [8, 8]], sequence: 0, highlights: [] });
    expect(hits.matches.length).toBe(3);
    expect(hits.matches.at(2)).toBe(8);
    expect(hits.rows.length).toBe(6);
    expect(hits.rows.lowerBound(8)).toBe(4);
    expect(() => hits.check({ kept: 2, selected: 6, scanned: 9, truncated: false, batches: 1, cancelled: false })).toThrow();
    expect(() => hits.add({ rows: [[11, 12]], matches: [[10, 11]], sequence: 1, highlights: [] })).toThrow();
    expect(() => new QueryHits().add({ rows: [[0,2]], matches: null, highlights: [{ line: 3, ranges: [] }], sequence: 0 })).toThrow();
  });
});
