import { describe, expect, it } from "vitest";
import { checkReport, displayed, issueQuery, reportTsv } from "./issuemodel";
import type { IssueGroup, IssueSummary, QuerySpec } from "./ipc";

const rows: IssueGroup[] = [
  { level: "error", count: 2, first: 1, last: 6, examples: [1, 6], sample: "Error A", clipped: false,
    firstTime: "11:02:03", lastTime: "11:09:55", column: 1, length: 5 },
  { level: "warn", count: 3, first: 2, last: 5, examples: [2, 3, 5], sample: "WARN B", clipped: false,
    firstTime: "", lastTime: "", column: 1, length: 4 },
  { level: "fatal", count: 1, first: 4, last: 4, examples: [4], sample: "\t =1+2\r\nfatal", clipped: true,
    firstTime: "", lastTime: "", column: 6, length: 5 },
];
const summary: IssueSummary = {
  scanned: 10, considered: 8, groups: 3, batches: 1, cancelled: false, warnings: 3, errors: 3,
  fatal: 1, ungrouped: 1, firstUngrouped: 8, invalidLines: 0,
};

describe("offline issue groups", () => {
  it("keeps applied query filters, discards context and distinguishes an empty edit from a disk scan", () => {
    const spec: QuerySpec = { before: 3, after: 5, caseSensitive: false, matchAny: true,
      lineFrom: 2, lineTo: 7, conditions: [{ kind: "regex", mode: "exclude", text: "SKIP" }] };
    const input = { encoding: "GBK", revision: 8, text: "" };
    expect(issueQuery(3, input, spec)).toEqual({ ...spec, ...input, docId: 3, before: 0, after: 0 });
    expect(issueQuery(3, { ...input, text: null }).text).toBeUndefined();
    expect(spec.before).toBe(3);
  });
  it("checks group identity, line ordering, severity totals and ungrouped counts", () => {
    checkReport(summary, rows);
    expect(() => checkReport({ ...summary, ungrouped: 0 }, rows)).toThrow();
    expect(() => checkReport({ ...summary, firstUngrouped: 11 }, rows)).toThrow();
    expect(() => checkReport({ ...summary, warnings: 2, errors: 4 }, rows)).toThrow();
    expect(() => checkReport(summary, rows.slice(1))).toThrow();
    for (const patch of [{ column: 0 }, { first: 2, examples: [2, 6] }, { examples: [6, 1] }, { last: 11 }]) {
      expect(() => checkReport(summary, [{ ...rows[0], ...patch }, ...rows.slice(1)])).toThrow();
    }
  });
  it("sorts and narrows by severity, example and both timestamps without reordering the original", () => {
    expect(displayed(rows, "", "", "level")).toEqual([rows[2], rows[0], rows[1]]);
    expect(displayed(rows, "", "", "count")).toEqual([rows[1], rows[0], rows[2]]);
    expect(displayed(rows, "", "", "first")).toEqual(rows);
    expect(displayed(rows, "", "", "last")).toEqual(rows);
    expect(displayed(rows, "error", " ERROR a ", "count")).toEqual([rows[0]]);
    expect(displayed(rows, "fatal", "11:09", "count")).toEqual([]);
    expect(displayed(rows, "", "11:09", "count")).toEqual([rows[0]]);
    expect(rows[2].level).toBe("fatal");
  });
  it("protects clipboard cells from formula evaluation and extra records or columns", () => {
    for (const prefix of ["=", "+", "-", "@"]) {
      const lines = reportTsv([{ ...rows[2], sample: "\t " + prefix + "1+2\r\nFATAL" }]).split("\r\n");
      expect(lines).toHaveLength(2);
      expect(lines[1].split("\t")).toHaveLength(8);
      expect(lines[1].split("\t")[6]).toBe("'  " + prefix + "1+2 FATAL");
    }
  });
});
