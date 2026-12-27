import { describe, expect, it } from "vitest";
import { columnOffset, parseJump } from "./jump";

describe("go to line", () => {
  it("accepts absolute, relative, percentage and end positions", () => {
    for (const [text, line] of [
      [" 9 ", 9], ["+21", 51], ["-29", 1], ["0%", 1], ["12.5%", 14], ["50％", 51],
      ["100%", 101], ["End", 101], ["末行", 101],
    ] as const) expect(parseJump(text, 30, 101, false)).toEqual({ line, column: 1 });
    expect(parseJump("50%", 1, 3_000_001, true)?.line).toBe(1_500_001);
    expect(parseJump("100%", 1, 1, false)?.line).toBe(1);
  });

  it("does not silently use part of an invalid input or leave the document", () => {
    for (const text of ["", "11x", "3.5", "0", "1:0", "9999", "101%", "+72", "-30", "4:2:3", "3e1", "1:9007199254740992"]) {
      expect(parseJump(text, 30, 101, true)).toBeNull();
    }
    expect(parseJump("40:2", 1, 80, false)).toBeNull();
    expect(parseJump("40:85196813", 1, 80)).toEqual({ line: 40, column: 85196813 });
    expect(parseJump("end", 1, 0, true)).toBeNull();
  });

  it("uses editor columns without splitting emoji or jumping beyond line end", () => {
    expect(parseJump("40：2", 1, 80, true)).toEqual({ line: 40, column: 2 });
    expect(columnOffset("起😀点", 2)).toBe(1);
    expect(columnOffset("起😀点", 3)).toBe(1);
    expect(columnOffset("起😀点", 4)).toBe(3);
    expect(columnOffset("起😀点", 55)).toBe(4);
    expect(columnOffset("", 1)).toBe(0);
  });
});
