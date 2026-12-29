import type { Text } from "@codemirror/state";
import { editorText, expandMarks, type BookmarkRange } from "./bookmark-model";
import { docSelectionText, IpcError, type FifTab } from "./ipc";
import type { FoundLines } from "./find-lines";
import { tabLabel } from "./findtabs";

export interface ExtractSource {
  doc?: Text;
  total: number;
  current(): boolean;
}

export type LookupSource = (tab: FifTab) => ExtractSource | undefined;
export interface ExtractGroup {
  tab: FifTab;
  lines: number[];
  title: string;
  source?: ExtractSource;
}
export interface ExtractPlan extends ExtractGroup {
  source: ExtractSource;
  range: BookmarkRange;
}
export interface Layout {
  numbered: boolean;
  headings: "name" | "path" | "none";
}

const LIMIT = 16 * 1024 * 1024;
const tooLarge = () => new Error("合并文本超过 UTF-8 16 MiB，请用“另存文本”分块导出或缩小筛选范围");

export function extractGroups(range: FoundLines, lookup: LookupSource): ExtractGroup[] {
  return range.groups.map(({ tab, lines }) => {
    const source = lookup(tab);
    const ready = source && source.current() && lines.length && lines[lines.length - 1] <= source.total;
    return { tab, lines, title: tabLabel(tab), source: ready ? source : undefined };
  });
}

export function planExtract(group: ExtractGroup, before: number, after: number): ExtractPlan {
  const { source, lines } = group;
  if (!source || !source.current()) throw changed(group.title);
  const range = expandMarks(lines, before, after, source.total);
  return { ...group, source, range };
}

const changed = (title: string) => new Error(`${title} 已关闭、改写或重载，请重新查找`);
export function checkExtract(groups: { title: string; source: Pick<ExtractSource, "current"> }[]): void {
  if (!groups.length) throw new Error("请先勾选有效文档");
  for (const { source, title } of groups) if (!source.current()) throw changed(title);
}

export function reportTitle(tab: FifTab, style: Layout["headings"]): string {
  if (style === "none") return "";
  const label = style === "path" ? tabLabel(tab) : `${tab.name}（标签 ${tab.position}）`;
  return label.replace(/[\r\n\t\u2028\u2029]/g, " ");
}

/** A single bounded result across every document. Never cut a record to
 * fit the limit or read the new tail of a growing monitor. */
export async function extractText(
  groups: ExtractPlan[], layout: Layout, signal: AbortSignal,
  progress: (index: number, name: string) => void, limit = LIMIT,
): Promise<string> {
  const check = () => {
    if (signal.aborted) throw new DOMException("已停止", "AbortError");
  };
  check();
  checkExtract(groups);
  if (groups.reduce((n, g) => n + g.range.count, 0) - 1 > limit) throw tooLarge();
  const blocks: string[] = [];
  const encoder = new TextEncoder();
  for (const [i, { tab, title, source, range }] of groups.entries()) {
    progress(i, tab.name);
    // Give cancellation and paint a turn even for several in-memory tabs.
    await new Promise(resolve => setTimeout(resolve, 0));
    check();
    if (!source.current()) throw changed(title);
    const name = reportTitle(tab, layout.headings);
    const header = (i ? name ? "\n\n" : "\n" : "") + (name ? "=== " + name + " ===\n" : "");
    limit -= encoder.encode(header).length;
    if (limit < 0) throw tooLarge();
    let body: string;
    try {
      body = source.doc ? editorText(source.doc, range, layout.numbered, "\n", limit) :
        await docSelectionText({ docId: tab.docId, revision: tab.revision, encoding: tab.encoding,
          prefix: tab.prefix, ranges: range.ranges }, layout.numbered);
    } catch (e) {
      check();
      const reason = e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
      if (reason.includes("16 MiB")) throw tooLarge();
      throw new Error(title + " · " + reason);
    }
    check();
    if (!source.current()) throw changed(title);
    limit -= encoder.encode(body).length;
    if (limit < 0) throw tooLarge();
    blocks.push(header, body);
  }
  checkExtract(groups);
  return blocks.join("");
}
