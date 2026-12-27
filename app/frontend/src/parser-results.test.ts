import { describe, expect, it } from "vitest";
import { ParserIndex, type ParserFilter, type ParserSort, parserTsv, clipboardLine } from "./parser-results";

const rows = ["-1e-4", "1.0000000000000000001", "1.0", "2", "10", "1e1", "-0", "0", "-2.00", "a", " ", "b",
  "9007199254740993", "9007199254740992"].map((n,i) => ({ line: i + 2, cells: [n, i % 2 ? "EVEN" : "Odd"] }));
const run = (filter: ParserFilter | null, sort: ParserSort | null = null) => {
  const index = new ParserIndex({ filter, sort }, rows.length);
  index.push(rows.slice(0,3));
  index.push(rows.slice(3));
  return Array.from(index.finish());
};
const numeric = { column: 0, descending: false, text: false };
const eq: ParserFilter = { column: 1, op: "equal", value: "odd", sensitive: false };

describe("parser result order", () => {
  it("keeps exact decimal, exponent and large timestamp order with empty cells last", () => {
    expect(run(null,numeric)).toEqual([8,0,6,7,2,1,3,4,5,13,12,9,11,10]);
    expect(run(null,{ ...numeric, descending: true })).toEqual([12,13,4,5,3,1,2,6,7,0,8,11,9,10]);
    expect(run(null,{ ...numeric, text: true }).indexOf(4)).toBeLessThan(run(null,{ ...numeric, text: true }).indexOf(3));
    expect(run({ ...eq, column: 0, op: "gt", value: "9007199254740992" })).toEqual([12]);
    expect(run({ ...eq, column: 0, op: "le", value: "-.00010" })).toEqual([0,8]);
    expect(run({ ...eq, column: 0, op: "ge", value: "1.00000000000000000001" })).toEqual([1,3,4,5,12,13]);
    expect(() => run({ ...eq, op: "lt", value: "NaN" })).toThrow("十进制");
  });

  it("matches all columns independently, with exclusions, equality, case and line filters", () => {
    expect(run(eq)).toEqual([0,2,4,6,8,10,12]);
    expect(run({ ...eq, sensitive: true })).toEqual([]);
    expect(run({ ...eq, column: -2, op: "omit" })).toEqual([1,3,5,7,9,11,13]);
    expect(run({ ...eq, column: -2, op: "regex", value: "^\\s+$|^a$" })).toEqual([9,10]);
    expect(run({ ...eq, column: -1, op: "ge", value: "14" })).toEqual([12,13]);
    expect(run({ ...eq, column: 0, op: "empty" })).toEqual([10]);
    expect(() => run({ ...eq, op: "regex", value: "[" })).toThrow("正则");
    const partial = new ParserIndex({ filter: null, sort: null }, 2);
    partial.push([rows[0]]);
    expect(() => partial.finish()).toThrow("变化");
  });

  it("keeps equal source lines distinct and uses arrival order for tied values", () => {
    const index = new ParserIndex({ filter: null, sort: numeric }, 3);
    index.push([{ line: 1, cells: ["-1e-999999"] }, { line: 1, cells: ["-1e200000"] }, { line: 1, cells: ["-1.00e200000"] }]);
    expect(Array.from(index.finish())).toEqual([1,2,0]);
  });

  it("copies visible checked records in display order and prevents extra cells and formulas", async () => {
    const marked = new Uint8Array(rows.length);
    marked[4] = marked[3] = 1;
    const input = { rows, marked, markedCount: 2, order: new Uint32Array([4,0,3]), columns: [{ key:"n", label:"数值" }] };
    expect(await parserTsv(input, new AbortController().signal)).toBe("行号\t数值\r\n6\t10\r\n5\t2");
    expect(clipboardLine(["=1+3"," +A1","-1.5","-5e3","2026\n年\t5月","@x"])).toBe("'=1+3\t' +A1\t-1.5\t-5e3\t2026 年 5月\t'@x");
    const controller = new AbortController();
    controller.abort();
    await expect(parserTsv(input, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
