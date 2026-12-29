import { describe, expect, it } from "vitest";
import { combinedAlerts, describeMonitor, monitorRows, summaryTsv, type MonitorEntry } from "./monitor-report";
import type { AlertHit } from "./ipc";

function hit(line: number, text = "电机 ERROR"): AlertHit {
  return { line, column: 4, level: "error", text, length: 5, mark: [3, 8] };
}
function row(id: number, fields: Partial<MonitorEntry> = {}) {
  return describeMonitor({
    id, path: `C:\\工位${id}\\Trace${id}.log`, active: id === 1, mode: "follow",
    encoding: "GBK", lines: 2150, modified: 1650000000000 + id, size: 100, ...fields,
  });
}
function alerts(...rows: AlertHit[]): MonitorEntry["alerts"] {
  return { rows, rule: { mode: "literal", pattern: "机密", word: true, caseSensitive: true },
    matched: rows.length, invalid: false, skipped: 0, scanning: false };
}

describe("monitor summary", () => {
  it("searches across paths, rules, states, encoding and the latest preview, in natural tab order", () => {
    const items = [row(10, { alerts: alerts(hit(3), hit(1, "older")) }), row(2),
      row(1, { path: "/var/test/Trace2.log", alerts: alerts(hit(4, "other")) })];
    expect(items[0].folder).toBe("C:\\工位10\\");
    expect(items[2].name).toBe("Trace2.log");
    expect(monitorRows(items, "   gbK 跟随中  机密 error 工位 全词 TRace10 ", "all", "tabs")).toEqual([items[0]]);
    expect(monitorRows(items, "older", "all", "tabs")).toEqual([]);
    expect(monitorRows(items, "", "all", "name").map(x => x.id)).toEqual([2, 1, 10]);
    expect(monitorRows(items, "", "all", "modified").map(x => x.id)).toEqual([10, 2, 1]);
    expect(monitorRows(items, "", "hits", "hits").map(x => x.id)).toEqual([10, 1]);
    expect(items.map(x => x.id)).toEqual([10, 2, 1]);
  });

  it("distinguishes pause, partial writes, missing paths, decoding errors and pending startup", () => {
    const changes = { first: 32, bytes: 3, added: 0 };
    const rows = [row(1, { mode: "paused", changes }), row(2, { mode: "paused", problem: "missing" }),
      row(3, { error: "条件有误" }), row(4, { alerts: { ...alerts()!, skipped: 4, invalid: true } }),
      row(5, { indexing: true, restoring: true }), row(6, { incomplete: true })];
    const ids = (filter: Parameters<typeof monitorRows>[2]) => monitorRows(rows, "", filter, "tabs").map(x => x.id);
    expect(ids("problems")).toEqual([2, 3, 4, 6]);
    expect(ids("paused")).toEqual([1, 2]);
    expect(ids("changes")).toEqual([1]);
    expect(ids("unarmed")).toEqual([1, 2, 3, 6]);
    expect(rows[0].delta).toBe("末行已更新");
    expect(rows[3].problemText).toContain("4 条超长");
    expect(rows[4].state).toBe("正在索引");
    changes.added = 8;
    expect(rows[0].changes?.added).toBe(0);
    expect(rows[0].changeOrigin).toBe(changes);
  });

  it("separates waiting scans from active work when filtering", () => {
    const rows = [row(1, { alerts: { ...alerts()!, scanning: true, waiting: true } }),
      row(2, { alerts: { ...alerts()!, scanning: true } }), row(3)];
    expect(monitorRows(rows, "排队中", "all", "tabs")).toEqual([rows[0]]);
    expect(monitorRows(rows, "扫描中", "all", "tabs")).toEqual([rows[1]]);
  });

  it("keeps rule values, backend diagnostics and source text out of the copied summary", () => {
    const r = row(1, { path: "@report\tdata.log", error: "bad regex 机密", alerts: alerts(hit(1)) });
    const table = summaryTsv([r]).split("\r\n");
    expect(table).toHaveLength(2);
    expect(table[1].split("\t")).toHaveLength(table[0].split("\t").length);
    expect(table[1]).toContain("'@report data.log");
    expect(table[1]).toContain("提醒异常");
    expect(table[1]).not.toMatch(/机密|电机|ERROR/);
  });

  it("preserves full paths and per-log newest first, escaping separators and spreadsheet formulas", () => {
    const rows = [row(1, { path: "=report.log", alerts: alerts(hit(9, " \t-2+1\nabc"), hit(2)) }),
      row(4), row(3, { alerts: alerts(hit(7, "+3")) })];
    const table = combinedAlerts(rows).split("\r\n").map(line => line.split("\t"));
    expect(table).toHaveLength(4);
    expect(table[1]).toEqual(["'=report.log", "GBK", "9", "4", "错误", "'  -2+1 abc"]);
    expect(table[2][2]).toBe("2");
    expect(table[3]).toEqual([rows[2].path, "GBK", "7", "4", "错误", "'+3"]);
  });

  it("limits encoded bytes including repeated paths before export", () => {
    const one = row(1, { path: "长".repeat(30000), alerts: alerts(...Array(200).fill(hit(1))) });
    expect(() => combinedAlerts([one])).toThrow(/16 MiB/);
  });
});
