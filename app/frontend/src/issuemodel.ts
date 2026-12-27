import type { IssueGroup, IssueLevel, IssueSummary, LineInput, QueryRequest, QuerySpec } from "./ipc";

export const labels: Record<IssueLevel, string> = { fatal: "致命", error: "错误", warn: "告警" };
const weight = { fatal: 3, error: 2, warn: 1 };
const positive = (x: number) => Number.isSafeInteger(x) && x > 0;
const natural = (x: number) => Number.isSafeInteger(x) && x >= 0;

export function issueQuery(docId: number, input: LineInput, spec?: QuerySpec): QueryRequest {
  const { revision, encoding, text } = input;
  return {
    conditions: [], matchAny: false, caseSensitive: false, ...spec,
    before: 0, after: 0, docId, revision, encoding, text: text ?? undefined,
  };
}

/** Do not let a partial channel transfer look like a complete report, or
 * navigate using an unverified source line. The first occurrence identifies
 * exactly one group even if the display excerpts are identical. */
export function checkReport(s: IssueSummary, rows: IssueGroup[]): void {
  const bad = () => new Error("错误汇总数据不完整，请重新汇总");
  if (s.groups > 20_000 || s.groups !== rows.length ||
      ![s.scanned, s.considered, s.warnings, s.errors, s.fatal, s.ungrouped, s.invalidLines].every(natural) ||
      s.considered > s.scanned || s.invalidLines > s.scanned ||
      s.warnings + s.errors + s.fatal > s.considered ||
      (s.ungrouped ? !s.firstUngrouped || !positive(s.firstUngrouped) || s.firstUngrouped > s.scanned :
        s.firstUngrouped !== null)) throw bad();
  const untracked = { fatal: s.fatal, error: s.errors, warn: s.warnings };
  const first = new Set<number>();
  for (const g of rows) {
    if (!positive(g.count) || !positive(g.column) || !positive(g.length) ||
        !positive(g.first) || !positive(g.last) || g.last > s.scanned || g.last - g.first + 1 < g.count ||
        first.has(g.first) || !natural(untracked[g.level]) || untracked[g.level] < g.count ||
        typeof g.sample !== "string" || typeof g.firstTime !== "string" || typeof g.lastTime !== "string" ||
        !Array.isArray(g.examples) || g.examples.length !== Math.min(8, g.count) ||
        g.examples[0] !== g.first || g.examples[g.examples.length - 1] !== g.last ||
        g.examples.some((x, i) => !positive(x) || (i > 0 && x <= g.examples[i - 1]))) throw bad();
    first.add(g.first);
    untracked[g.level] -= g.count;
  }
  if (untracked.fatal + untracked.error + untracked.warn !== s.ungrouped) throw bad();
}

export type Order = "count" | "level" | "first" | "last";
const orders: Record<Order, (a: IssueGroup, b: IssueGroup) => number> = {
  count: (a,b) => b.count - a.count || weight[b.level] - weight[a.level] || a.first - b.first,
  level: (a,b) => weight[b.level] - weight[a.level] || b.count - a.count || a.first - b.first,
  first: (a,b) => a.first - b.first,
  last: (a,b) => b.last - a.last,
};

export function displayed(groups: IssueGroup[], level: string, needle: string, order: Order): IssueGroup[] {
  const term = needle.trim().toLowerCase();
  return groups.filter(g => (!level || level === g.level) &&
    (!term || [g.sample, g.firstTime, g.lastTime].some(t => t.toLowerCase().includes(term))))
    .sort(orders[order]);
}

// A clipboard paste must not add extra columns or evaluate formulas.
function cell(text: string): string {
  const safe = text.replace(/[\r\n\t]+/g, " ");
  return /^[=+\-@]/.test(safe.trimStart()) ? "'" + safe : safe;
}

export function reportTsv(groups: IssueGroup[]): string {
  const header = "级别\t次数\t首次行号\t末次行号\t首次时间\t末次时间\t首行示例\t是否截短";
  return [header, ...groups.map(g => [
    labels[g.level], g.count, g.first, g.last, cell(g.firstTime), cell(g.lastTime),
    cell(g.sample), g.clipped ? "是" : "否",
  ].join("\t"))].join("\r\n");
}
