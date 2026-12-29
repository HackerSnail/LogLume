import type { FifHit, FifRequest, FifTab } from "./ipc";
import type { ReplaceTarget } from "./replace-batch";
import type { ReplaceOptions } from "./replacetools";

export interface FoundLines {
  groups: { tab: FifTab; lines: number[] }[];
  count: number;
  partial: boolean;
  options: ReplaceOptions;
}

/** Keep only source identities and line numbers. Preview text may be
 * clipped or have a different width from the original document. */
export function foundLines(hits: readonly FifHit[], request: FifRequest, partial: boolean): FoundLines {
  const groups = new Map<number, { tab: FifTab; lines: Set<number> }>();
  for (const { tab, line } of hits) {
    if (!tab || !Number.isSafeInteger(line) || line < 1) throw new Error("结果没有有效的原文位置，请重新查找");
    let group = groups.get(tab.docId);
    if (!group) groups.set(tab.docId, group = { tab, lines: new Set() });
    if (group.tab.version !== tab.version || group.tab.revision !== tab.revision) {
      throw new Error("结果包含不同版本的文档，请重新查找");
    }
    group.lines.add(line);
  }
  const list = Array.from(groups.values(), ({ tab, lines }) => ({ tab, lines: Array.from(lines).sort((a, b) => a - b) }));
  return {
    groups: list, count: list.reduce((n, g) => n + g.lines.length, 0), partial,
    options: { find: request.pattern, replacement: "", mode: request.mode, caseSensitive: request.caseSensitive, wholeWord: request.word },
  };
}

export function editableLines(
  found: FoundLines, targets: ReplaceTarget[], current: (tab: FifTab) => boolean,
): ReplaceTarget[] {
  const byId = new Map(targets.map(target => [target.id, target]));
  const result: ReplaceTarget[] = [];
  for (const { tab, lines } of found.groups) {
    const target = byId.get(tab.docId);
    if (tab.kind === "monitor" || !target || !lines.length || !current(tab) ||
        lines[lines.length - 1] > target.view.state.doc.lines) continue;
    result.push({ ...target, lines, current: () => current(tab) && target.current() });
  }
  return result;
}
