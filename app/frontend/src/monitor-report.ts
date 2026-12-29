import type { AlertHit, AlertRule } from "./ipc";
import { alertCell, alertFields } from "./alert-model";
import { modes } from "./alert-presets";
import { monitorNotice, type MonitorProblem } from "./monitor-poll";
import type { TailState } from "./monitor";
import type { MonitorMode } from "./session";
import { formatSavedAt } from "./recovery";

export interface MonitorEntry {
  id: number;
  path: string;
  active: boolean;
  mode: MonitorMode;
  changes?: TailState["changes"];
  problem?: MonitorProblem;
  encoding: string;
  lines: number;
  size: number;
  modified: number;
  indexing?: boolean;
  incomplete?: boolean;
  alerts?: {
    rule: AlertRule;
    matched: number;
    rows: AlertHit[];
    skipped: number;
    invalid: boolean;
    scanning: boolean;
    waiting?: boolean;
  };
  error?: string;
  restoring?: boolean;
  batchBlock?: string;
}

export type MonitorFilter = "all" | "hits" | "problems" | "paused" | "changes" | "unarmed";
export type MonitorOrder = "tabs" | "hits" | "modified" | "name";
const following: Record<MonitorMode, string> = { follow: "跟随中", paused: "已暂停", browse: "手动浏览" };

export function describeMonitor(item: MonitorEntry) {
  const split = Math.max(item.path.lastIndexOf("\\"), item.path.lastIndexOf("/"));
  const name = item.path.slice(split + 1);
  const folder = item.path.slice(0, split + 1);
  const alerts = item.alerts && { ...item.alerts };
  // Tail counters are updated in place. Keep the displayed values stable for
  // "freeze" and retain identity to reject a change from another rotation.
  const changes = item.changes && { ...item.changes };
  const latest = alerts?.rows[0];
  const hits = alerts?.matched ?? 0;
  const rule = alerts?.rule;
  const condition = rule ? [modes[rule.mode], rule.caseSensitive && "区分大小写", rule.word && "全词", rule.pattern]
    .filter(Boolean).join(" ") : item.restoring ? "正在校验提醒" : "未开提醒";
  const problem = [
    item.problem && monitorNotice(item.problem),
    item.incomplete && "索引未完成",
    item.error,
    alerts?.invalid && "部分字符解码异常",
    alerts?.skipped && `已跳过 ${alerts.skipped.toLocaleString()} 条超长记录`,
  ].filter(Boolean).join(" · ");
  const state = item.indexing ? "正在索引" : following[item.mode];
  const delta = changes ? (changes.added ? `新增 ${changes.added.toLocaleString()} 行` : "末行已更新") : "";
  return { ...item, alerts, changes, changeOrigin: item.changes, name, folder, state, delta, problemText: problem, latest, hits, condition };
}

export type MonitorRow = ReturnType<typeof describeMonitor>;

export function monitorRows(entries: MonitorRow[], query: string, filter: MonitorFilter, order: MonitorOrder): MonitorRow[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const shown = entries.filter(row => {
    if (terms.length) {
      const text = [row.path, row.encoding, row.condition, row.latest?.text, row.state, row.delta, row.problemText,
        row.alerts?.waiting ? "排队中" : row.alerts?.scanning ? "扫描中" : ""]
        .join(" ").toLowerCase();
      if (!terms.every(term => text.includes(term))) return false;
    }
    switch (filter) {
      case "hits": return row.hits > 0;
      case "problems": return !!row.problemText;
      case "paused": return row.mode === "paused";
      case "changes": return !!row.changes;
      case "unarmed": return !row.alerts && !row.restoring;
      default: return true;
    }
  });
  if (order === "hits") shown.sort((a, b) => b.hits - a.hits);
  if (order === "modified") shown.sort((a, b) => b.modified - a.modified);
  if (order === "name") shown.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
  return shown;
}

export function summaryTsv(rows: MonitorRow[]): string {
  const result = ["日志路径\t跟随状态\t编码\t已索引行数\t文件字节数\t修改时间\t暂停后新增行\t暂停后新增字节\t提醒类型\t命中行数\t最新命中行\t异常类型"];
  for (const row of rows) {
    // A backend error can include the actual regex. Keep the summary free
    // of patterns and log content, including when validation failed.
    const issue = row.error ? describeMonitor({ ...row, error: "提醒异常" }).problemText : row.problemText;
    result.push([alertCell(row.path), row.state, alertCell(row.encoding), row.lines, row.size,
      row.modified ? formatSavedAt(row.modified) : "", row.changes?.added ?? "", row.changes?.bytes ?? "",
      row.alerts ? modes[row.alerts.rule.mode] : "", row.hits, row.latest?.line ?? "", alertCell(issue)].join("\t"));
  }
  return result.join("\r\n");
}

/** Export the visible log set in its display order, each log newest first.
 * Account for the BOM and separators before assembling a large IPC string. */
export function combinedAlerts(rows: MonitorRow[]): string {
  const header = "日志路径\t编码\t行号\t列号\t级别\t命中预览";
  const parts = [header];
  const encoder = new TextEncoder();
  let remaining = 16 * 1024 * 1024 - 3 - encoder.encode(header).length;
  for (const row of rows) {
    const prefix = alertCell(row.path) + "\t" + alertCell(row.encoding) + "\t";
    for (const hit of row.alerts?.rows ?? []) {
      const line = prefix + alertFields(hit);
      remaining -= encoder.encode(line).length + 2;
      if (remaining < 0) throw new Error("命中预览超过 16 MiB，请先筛选日志再导出");
      parts.push(line);
    }
  }
  return parts.join("\r\n");
}
