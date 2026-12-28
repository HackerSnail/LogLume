//! Fuzzy search shared by commands, symbols and jump history.

export interface Command {
  id: string;
  /** Primary label; this is what the query is fuzzy-matched against. */
  title: string;
  /** Right-aligned secondary text (shortcut or category). */
  hint?: string;
  /** Extra context for the selected option, such as a full path. */
  detail?: string;
  run: () => void;
}

/**
 * Case-insensitive subsequence score. Returns `null` when `query` is not a
 * subsequence of `text` (no match), else a number where higher = better.
 * Bonuses for prefix and consecutive runs, and tightens on fewer skipped
 * chars, so "sav" ranks "保存 / Save" above a scattered match.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (q === "") return 0;
  let ti = 0;
  let score = 0;
  let prev = -2;
  for (let qi = 0; qi < q.length; qi++) {
    const found = t.indexOf(q[qi], ti);
    if (found === -1) return null;
    score += found === prev + 1 ? 3 : 1; // run bonus
    if (found === 0) score += 4; // start-of-text bonus
    prev = found;
    ti = found + 1;
  }
  return score - (ti - q.length) * 0.1 - t.length * 0.01;
}

/** Prefer a matching title over a secondary hint, with exact shortcut
 * matches first. Empty input preserves the supplied order. */
export function filterCommands(query: string, commands: readonly Command[]): Command[] {
  const q = query.trim().toLowerCase().replaceAll("\\", "/");
  if (!q) return [...commands];
  const scored: { item: Command; rank: number; score: number }[] = [];
  for (const item of commands) {
    const title = fuzzyScore(q, item.title.replaceAll("\\", "/"));
    const hint = item.hint?.toLowerCase().replaceAll("\\", "/");
    if (q === hint || q === item.title.toLowerCase()) scored.push({ item, rank: 2, score: 0 });
    else if (title !== null) scored.push({ item, rank: 1, score: title });
    else if (hint) {
      const score = fuzzyScore(q, hint);
      if (score !== null) scored.push({ item, rank: 0, score });
    }
  }
  scored.sort((a, b) => b.rank - a.rank || b.score - a.score);
  return scored.map(x => x.item);
}
