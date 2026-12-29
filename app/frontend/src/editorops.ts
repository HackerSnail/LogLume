// Line/case transforms for the editor parity commands (Plan 27) — pure and
// DOM-free so every rule is unit-testable. `lineEdit` in line-edit.ts turns
// these into a single undoable dispatch over the selection's line range.

import { compareDecimal, decimal } from "./decimal";
import type { LineOp } from "./line-commands";
export type { LineOp } from "./line-commands";

/** Track the new zero-based row for each source row. A null map means
 * positions did not change. A negative entry means the row was removed. */
export interface RowTransform {
  lines: string[];
  targets: Int32Array | null;
}

export function transformRows(lines: string[], op: LineOp): RowTransform {
  switch (op) {
    case "sort-asc":
    case "sort-desc":
    case "sort-natural-asc":
    case "sort-natural-desc":
    case "sort-number-asc":
    case "sort-number-desc": {
      const order = new Uint32Array(lines.length);
      for (let i = 0; i < order.length; i++) order[i] = i;
      const direction = op.endsWith("-asc") ? 1 : -1;
      if (op.startsWith("sort-number-")) {
        // Sort only the slots containing numbers. Keep headers, blank rows
        // and explanatory text fixed, including in descending order.
        const keys = lines.map(decimal);
        const numeric = order.filter(i => keys[i] !== undefined);
        numeric.sort((a, b) => direction * compareDecimal(keys[a]!, keys[b]!));
        let next = 0;
        for (let i = 0; i < order.length; i++) if (keys[i]) order[i] = numeric[next++];
      } else {
        const compare = new Intl.Collator(undefined, { numeric: op.startsWith("sort-natural-") }).compare;
        order.sort((a, b) => direction * compare(lines[a], lines[b]));
      }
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
    case "dedupe-adjacent":
    case "collapse-empty": {
      const targets = new Int32Array(lines.length);
      const out: string[] = [];
      let wasEmpty = false;
      for (let i = 0; i < lines.length; i++) {
        const blank = op === "collapse-empty" && !/\S/.test(lines[i]);
        const repeated = op === "collapse-empty" ? blank && wasEmpty : i > 0 && lines[i] === lines[i - 1];
        if (!repeated) out.push(lines[i]);
        targets[i] = out.length - 1;
        wasEmpty = blank;
      }
      return { lines: out, targets };
    }
    case "keep-unique":
    case "keep-repeated": {
      const repeated = new Map<string, boolean>();
      for (const line of lines) repeated.set(line, repeated.has(line));
      const targets = new Int32Array(lines.length);
      const out: string[] = [];
      const keepRepeated = op === "keep-repeated";
      lines.forEach((line, i) => {
        if (repeated.get(line) === keepRepeated) {
          targets[i] = out.length;
          out.push(line);
        } else {
          targets[i] = -1;
        }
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
    case "trim-start":
      return { lines: lines.map(line => line.trimStart()), targets: null };
    case "trim-end":
      return { lines: lines.map(line => line.trimEnd()), targets: null };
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
