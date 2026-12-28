import type { Text } from "@codemirror/state";
import { fuzzyScore } from "./palette";
import type { CommandSearch } from "./palette-view";
import { symbolReader, type SymbolItem } from "./symbols";

const KIND = { function: "函数", class: "类型", heading: "章节" };
const SEARCH_LIMIT = 300_000;
const CACHE_LIMIT = 100_000;

/** Work directly on immutable lines. A small outline stays hot only while
 * its picker is open. A selective query can reach beyond the display limit. */
export function symbolSearch(
  doc: Text, mode: string | null, jump: (symbol: SymbolItem) => void,
): CommandSearch | undefined {
  if (!symbolReader(mode)) return;
  let cached: SymbolItem[] | undefined;

  return async (query, signal, report) => {
    const term = query.trim().toLowerCase();
    const line = /^#\d+$/.test(term) ? Number(term.slice(1)) : undefined;
    let pendingCache: SymbolItem[] | undefined = cached ? undefined : [];
    const matches: { item: SymbolItem; score: number }[] = [];
    let more = false;
    const accept = (item: SymbolItem) => {
      if (pendingCache) {
        if (pendingCache.length < CACHE_LIMIT) pendingCache.push(item);
        else pendingCache = undefined;
      }
      let score: number | null = 0;
      if (line !== undefined) {
        if (item.line !== line) return;
      } else if (term) {
        score = fuzzyScore(term, item.name);
        if (score === null && (KIND[item.kind].includes(term) || item.kind.startsWith(term) ||
            ("行 " + item.line).includes(term))) score = -100;
        if (score === null) return;
      }
      if (matches.length === SEARCH_LIMIT) { more = true; return; }
      matches.push({ item, score });
    };
    let deadline = performance.now() + 7;
    const pause = async (current: number, total: number) => {
      report(`搜索中 ${Math.floor(current * 100 / total)}%`);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (signal.aborted) throw new DOMException("已停止", "AbortError");
      deadline = performance.now() + 7;
    };
    if (signal.aborted) throw new DOMException("已停止", "AbortError");
    if (cached) {
      for (let i = 0; i < cached.length; i++) {
        accept(cached[i]);
        if (i % 512 === 511 && performance.now() >= deadline) await pause(i + 1, cached.length);
      }
    } else {
      const read = symbolReader(mode)!;
      let n = 0;
      for (const text of doc.iterLines()) {
        const item = read(text, ++n);
        if (item) accept(item);
        if (more) break;
        if (n % 256 === 0 && performance.now() >= deadline) await pause(n, doc.lines);
      }
      if (!more) cached = pendingCache;
    }
    if (term && line === undefined) matches.sort((a, b) => b.score - a.score);
    return {
      length: matches.length,
      note: more ? `已显示前 ${SEARCH_LIMIT} 项，请输入更具体的名称或 #行号` : undefined,
      get(i) {
        const item = matches[i]?.item;
        if (!item) return;
        return {
          id: "sym-" + item.line,
          title: item.name,
          hint: `行 ${item.line} · ${KIND[item.kind]}`,
          run: () => jump(item),
        };
      },
    };
  };
}
