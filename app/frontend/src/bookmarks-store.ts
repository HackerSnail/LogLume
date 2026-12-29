//! Cross-session bookmark persistence (Plan 38): per-file-path line numbers.
//! Pure store rules; storage I/O lives in `main.ts`. Line numbers — not char
//! offsets — survive between sessions because disk edits invalidate offsets.

export const BOOKMARKS_PER_DOC_MAX = 2000;
export const BOOKMARK_LIMIT_MESSAGE = `每个文档最多保留 ${BOOKMARKS_PER_DOC_MAX} 条书签，请先移除部分书签`;

/** Accept existing v1 entries, including ones beyond a partial file index. */
export function cleanBookmarks(lines: readonly unknown[], total = Number.MAX_SAFE_INTEGER): number[] {
  const clean = new Set<number>();
  for (const line of lines) {
    if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 || line > total) continue;
    clean.add(line);
    if (clean.size >= BOOKMARKS_PER_DOC_MAX) break;
  }
  return [...clean].sort((a, b) => a - b);
}

/** Add a reviewed batch atomically. Truncation would lose existing marks. */
export function mergeBookmarks(existing: number[], added: number[]): number[] {
  const lines = new Set([...existing, ...added]);
  if (lines.size > BOOKMARKS_PER_DOC_MAX) {
    throw new Error(`合计 ${lines.size.toLocaleString()} 条，超过 ${BOOKMARKS_PER_DOC_MAX} 条上限。请减少勾选或移除部分书签`);
  }
  return cleanBookmarks([...lines]);
}

/** path → 1-based line numbers, ascending, deduped. */
export type BookmarkStore = Record<string, number[]>;

export function serializeBookmarkStore(store: BookmarkStore): string {
  return JSON.stringify(store);
}

/** Tolerant parse: bad entries dropped per document, caps enforced. */
export function parseBookmarkStore(json: string | null): BookmarkStore {
  if (!json) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: BookmarkStore = Object.create(null) as BookmarkStore;
  for (const [path, lines] of Object.entries(raw as Record<string, unknown>)) {
    if (path === "" || !Array.isArray(lines)) continue;
    const clean = cleanBookmarks(lines);
    if (clean.length > 0) out[path] = clean;
  }
  return out;
}
