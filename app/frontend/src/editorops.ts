// Line/case transforms for the editor parity commands (Plan 27) — pure and
// DOM-free so every rule is unit-testable. `lineEdit` in line-edit.ts turns
// these into a single undoable dispatch over the selection's line range.

export type LineOp =
  | "sort-asc"
  | "sort-desc"
  | "dedupe"
  | "reverse"
  | "upper"
  | "lower"
  | "trim"
  | "drop-empty"
  | "join";

/** Track the new zero-based row for each source row. A null map means
 * positions did not change. A negative entry means the row was removed. */
export interface RowTransform {
  lines: string[];
  targets: Int32Array | null;
}

export function transformRows(lines: string[], op: LineOp): RowTransform {
  switch (op) {
    case "sort-asc":
    case "sort-desc": {
      const order = new Uint32Array(lines.length);
      for (let i = 0; i < order.length; i++) order[i] = i;
      const direction = op === "sort-asc" ? 1 : -1;
      const compare = new Intl.Collator().compare;
      order.sort((a, b) => direction * compare(lines[a], lines[b]));
      const targets = new Int32Array(order.length);
      const sorted = new Array<string>(order.length);
      for (let i = 0; i < order.length; i++) {
        targets[order[i]] = i;
        sorted[i] = lines[order[i]];
      }
      return { lines: sorted, targets };
    }
    case "dedupe": {
      const first = new Map<string, number>();
      const targets = new Int32Array(lines.length);
      const out: string[] = [];
      lines.forEach((line, i) => {
        let n = first.get(line);
        if (n === undefined) {
          n = out.length;
          first.set(line, n);
          out.push(line);
        }
        targets[i] = n;
      });
      return { lines: out, targets };
    }
    case "reverse": {
      const targets = new Int32Array(lines.length);
      for (let i = 0; i < lines.length; i++) targets[i] = lines.length - 1 - i;
      return { lines: [...lines].reverse(), targets };
    }
    case "upper":
      return { lines: lines.map(l => l.toUpperCase()), targets: null };
    case "lower":
      return { lines: lines.map(l => l.toLowerCase()), targets: null };
    case "trim":
      return { lines: lines.map(l => l.trim()), targets: null };
    case "drop-empty": {
      const targets = new Int32Array(lines.length);
      const out: string[] = [];
      lines.forEach((line, i) => {
        targets[i] = line.trim() ? out.length : -1;
        if (targets[i] >= 0) out.push(line);
      });
      return { lines: out, targets };
    }
    case "join":
      return { lines: [lines.map(l => l.trim()).filter(Boolean).join(" ")], targets: new Int32Array(lines.length) };
  }
}

export function applyLineOp(lines: string[], op: LineOp): string[] {
  return transformRows(lines, op).lines;
}

/** Editor font size bounds (Plan 27 zoom); N++-like ±1px steps. */
export const FONT_MIN = 9;
export const FONT_MAX = 28;
export const FONT_BASE = 14;

export function clampFontSize(px: number): number {
  if (!Number.isFinite(px)) return FONT_BASE;
  return Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(px)));
}

// ---- bookmarks (Plan 28) ------------------------------------------------------
// Anchors are sorted character offsets into the document, kept in a StateField
// so they follow edits via change mapping. All functions are pure.

/** Toggle the bookmark on the line containing `pos` (cursor line anchor). */
export function bookmarkToggle(bms: readonly number[], pos: number): number[] {
  const i = bms.indexOf(pos);
  if (i >= 0) return bms.filter((_, k) => k !== i);
  return [...bms, pos].sort((a, b) => a - b);
}

/**
 * Nearest bookmark strictly after `pos`, wrapping to the first one.
 * `null` when there are no bookmarks at all.
 */
export function bookmarkNext(bms: readonly number[], pos: number): number | null {
  if (bms.length === 0) return null;
  return bms.find((b) => b > pos) ?? bms[0]!;
}

/** Nearest bookmark strictly before `pos`, wrapping to the last one. */
export function bookmarkPrev(bms: readonly number[], pos: number): number | null {
  if (bms.length === 0) return null;
  for (let i = bms.length - 1; i >= 0; i--) {
    if (bms[i]! < pos) return bms[i]!;
  }
  return bms[bms.length - 1]!;
}
