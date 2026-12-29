import { fifDocument, IpcError, type FifBatch, type FifProgress, type FifRequest, type FifStats, type FifTab, type LineInput } from "./ipc";

export type TabScope = "open" | "unsaved" | "monitors";
export const scopeNames = { open: "已打开文档", unsaved: "仅未保存", monitors: "监控日志" };

export interface TabSearch {
  list(): FifTab[];
  input(tab: FifTab): LineInput | undefined;
  current(tab: FifTab, line?: number): boolean;
}

export function inScope(tabs: FifTab[], scope: TabScope): FifTab[] {
  if (scope === "monitors") return tabs.filter(t => t.kind === "monitor");
  if (scope === "unsaved") return tabs.filter(t => t.kind === "draft" || t.kind === "edited");
  return tabs;
}

export function tabLabel(tab: FifTab): string {
  return tab.kind === "draft" ? `${tab.name}（草稿 · 标签 ${tab.position}）` : tab.path;
}

export function tabBadge(tab: FifTab): string {
  return { draft: "草稿", edited: "未保存", monitor: "监控", file: "已打开" }[tab.kind];
}

const fields = ["files", "matchedFiles", "skipped", "bytes", "hits", "binary", "oversized", "invalidFiles", "longLines", "errors"] as const;

/** Read one tab at a time, including editor input, to bound memory. Only
 * publish its batches after checking the read and its originating tab. */
export async function searchTabs(
  host: TabSearch, scope: TabScope, request: FifRequest, publish: (part: FifBatch) => void,
  progress: (state: FifProgress) => void, signal: AbortSignal,
): Promise<FifStats> {
  const tabs = inScope(host.list(), scope);
  if (!tabs.length) throw new Error("当前范围内没有可查找的文档");
  if (/[/\\]/.test(request.include + request.exclude)) {
    throw new Error("查找已打开文档时请只填文件名条件，例如 *.log;*.txt");
  }
  const totals: FifStats = {
    files: 0, matchedFiles: 0, skipped: 0, bytes: 0, hits: 0, binary: 0, oversized: 0,
    invalidFiles: 0, longLines: 0, errors: 0, issues: [], cancelled: false, truncated: false, batches: 0,
  };
  const skipped = (tab: FifTab, reason: string) => {
    totals.skipped++;
    totals.errors++;
    if (totals.issues.length < 20) totals.issues.push(`${tabLabel(tab)} · ${reason}`);
  };
  for (const [index, tab] of tabs.entries()) {
    if (signal.aborted || totals.truncated) break;
    const absolute = tabLabel(tab);
    const tick = (p?: FifProgress) => {
      if (!signal.aborted) progress({
        requestId: p?.requestId ?? 0, path: `${index + 1} / ${tabs.length} · ${absolute}`,
        files: totals.files + (p?.files ?? 0), bytes: totals.bytes + (p?.bytes ?? 0), hits: totals.hits + (p?.hits ?? 0),
      });
    };
    tick();
    const input = host.input(tab);
    if (!input) {
      skipped(tab, "文档已关闭或内容已变化");
      continue;
    }
    // Once full, ask for just one more match to distinguish an exact
    // count from actual truncation. A zero limit means count-only.
    const remaining = request.maxHits - totals.hits;
    const probe = request.maxHits > 0 && remaining === 0;
    const maxHits = probe ? 1 : Math.max(0, remaining);
    const batches: FifBatch[] = [];
    let stats: FifStats;
    try {
      stats = await fifDocument({ ...request, root: "", encoding: undefined, maxHits },
        { docId: tab.docId, name: tab.name, input, probe }, part => batches.push(part), tick, signal);
    } catch (e) {
      if (signal.aborted) break;
      if (!(e instanceof IpcError) || e.payload.code !== "search_source") throw e;
      skipped(tab, e.payload.message);
      continue;
    }
    if (signal.aborted || stats.cancelled) {
      totals.cancelled = true;
      break;
    }
    if (!host.current(tab) || stats.errors) {
      skipped(tab, stats.issues[0] || "文档已关闭或内容已变化");
      continue;
    }
    const count = batches.reduce((n, b) => n + b.files.reduce((sum, file) => sum + file.rows.length, 0), 0);
    if (count !== (maxHits ? stats.hits : 0) || count > maxHits || stats.batches !== batches.length) {
      throw new Error("查找结果传输不完整，请重新查找");
    }
    if (probe && stats.hits) throw new Error("查找结果超过显示上限，请重新查找");
    const prefix = input.text === null && stats.prefix?.revision === tab.revision ? stats.prefix : undefined;
    const resultTab = { ...tab, prefix };
    for (const batch of batches) {
      const files = batch.files.map(f => ({ ...f, tab: resultTab, path: absolute, absolute, encoding: tab.encoding }));
      publish({ sequence: totals.batches++, files });
    }
    for (const key of fields) totals[key] += stats[key];
    totals.truncated = stats.truncated;
    for (const issue of stats.issues) if (totals.issues.length < 20) totals.issues.push(issue);
  }
  totals.cancelled ||= signal.aborted;
  return totals;
}
