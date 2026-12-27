//! Workspace session persistence (Plan 40): the list of open file paths plus
//! the active one, restored on startup. Pure rules; storage I/O in `main.ts`.

import { isDraft } from "./drafts";
import { ENCODING_LABELS } from "./encoding-menu";

/** Windows also accepts a forward slash from command line arguments. */
export function historyKey(path: string): string {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll("/", "\\") : path;
}

export const SESSION_DOCS_MAX = 50;

/** Coordinates refer to the source document, never a filtered row ordinal.
 * A saved location is metadata only. No selection text or unsaved buffer. */
export interface FileLocation {
  path: string;
  line: number;
  column: number;
  encoding?: string;
  syntax?: string;
}

export interface SavedSession {
  /** Open file paths in tab order. */
  paths: string[];
  /** Path of the active tab; null when none or not in `paths`. */
  active: string | null;
  /** Optional for compatibility with the original path-only session. */
  locations?: FileLocation[];
}

export function serializeSession(s: SavedSession): string {
  return JSON.stringify(normalizeSession(s));
}

/** Dedupe (order-preserving), drop empties, cap, and validate `active`. */
export function normalizeSession(raw: SavedSession): SavedSession {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const p of raw.paths ?? []) {
    if (typeof p !== "string" || !p || isDraft(p) || seen.has(historyKey(p))) continue;
    if (paths.length >= SESSION_DOCS_MAX) {
      // Keep the active document even when it lies beyond the restore cap.
      if (p === raw.active) paths[paths.length - 1] = p;
      continue;
    }
    seen.add(historyKey(p));
    paths.push(p);
  }
  const active = raw.active && paths.includes(raw.active) ? raw.active : null;
  const out: SavedSession = { paths, active };
  const locations = new Map<string, FileLocation>();
  for (const loc of raw.locations ?? []) {
    if (!loc || !paths.includes(loc.path) || locations.has(loc.path) ||
        !Number.isSafeInteger(loc.line) || loc.line < 1 || !Number.isSafeInteger(loc.column) || loc.column < 1) continue;
    const safe: FileLocation = { path: loc.path, line: loc.line, column: loc.column };
    if (loc.encoding && ENCODING_LABELS.includes(loc.encoding)) safe.encoding = loc.encoding;
    if (typeof loc.syntax === "string" && loc.syntax.length <= 256 && loc.syntax !== "auto" && loc.syntax) {
      safe.syntax = loc.syntax;
    }
    locations.set(loc.path, safe);
  }
  if (locations.size) out.locations = Array.from(locations.values());
  return out;
}

/** Tolerant parse: corrupt or wrong-shaped input → empty session. */
export function parseSession(json: string | null): SavedSession {
  if (!json) return { paths: [], active: null };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { paths: [], active: null };
  }
  if (!raw || typeof raw !== "object") return { paths: [], active: null };
  const o = raw as { paths?: unknown; active?: unknown; locations?: unknown };
  return normalizeSession({
    paths: Array.isArray(o.paths) ? (o.paths as string[]) : [],
    active: typeof o.active === "string" ? o.active : null,
    locations: Array.isArray(o.locations) ? o.locations : undefined,
  });
}

/** Closed files belong only to this running window. Store the slot at the time
 * of removal so undoing a multi-close in reverse order restores the strip. */
export class ClosedFiles {
  private stack: (FileLocation & { index: number })[] = [];

  get last(): FileLocation | undefined { return this.stack[this.stack.length - 1]; }

  remember(file: FileLocation, index: number): void {
    if (!file.path || isDraft(file.path) || index < 0) return;
    this.forget(file.path);
    this.stack.push({ ...file, index });
    if (this.stack.length > 20) this.stack.shift();
  }

  forget(path: string): void {
    const key = historyKey(path);
    this.stack = this.stack.filter(file => historyKey(file.path) !== key);
  }

  pop(): (FileLocation & { index: number }) | undefined {
    return this.stack.pop();
  }

  clear(): void {
    this.stack.length = 0;
  }
}
