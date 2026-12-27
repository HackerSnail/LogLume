import { describe, expect, it } from "vitest";
import { RecordIndex } from "./recordindex";

describe("compact record index", () => {
  const first = { page: 0, column: 1, count: 3, first: 2, last: 9 };
  const last = { page: 1000, column: 50001, count: 1, first: 8, last: 8 };

  it("wraps sparse page runs and recomputes the current page offsets on demand", () => {
    const index = new RecordIndex("🚗A", [first, last]);
    expect(index.total).toBe(4);
    expect(index.at(-1)).toEqual({ ordinal: 3, bucket: last, index: 0 });
    expect(index.at(5)).toEqual({ ordinal: 1, bucket: first, index: 1 });
    const text = "..🚗A.🚗A🚗";
    expect([0, 1, 2].map(i => index.offset(first, i, text))).toEqual([2, 6, 9]);
    expect(() => index.offset(first, 1, "..🚗A.🚙A🚗")).toThrow(/变化/);
    expect(() => index.offset(first, 2, "..🚗A.🚗A🚙")).toThrow(/变化/);
    expect(() => index.offset(first, 3, text)).toThrow(RangeError);
  });

  it("bounds invalid and empty indices", () => {
    expect(() => new RecordIndex("abc", []).at(0)).toThrow(RangeError);
    expect(() => new RecordIndex("", [])).toThrow();
    for (const invalid of [[last, first], [first, first], [{ ...first, count: 1 }],
      [{ ...first, count: 4 }], [{ ...first, count: 0 }], [{ ...first, page: NaN }]]) {
      expect(() => new RecordIndex("abc", invalid)).toThrow(/无效/);
    }
  });
});
