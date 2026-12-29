//! Workspace session persistence (Plan 40): the list of open file paths plus
//! the active one, restored on startup. Pure rules; storage I/O in `main.ts`.

import { isDraft } from "./drafts";
import { alertId } from "./alert-id";
import { ENCODING_LABELS } from "./encoding-menu";

/** Windows also accepts a forward slash from command line arguments. */
export function historyKey(path: string): string {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll("/", "\\") : path;
}

export const SESSION_DOCS_MAX = 50;

/** Coordinates refer to the source document, never a filtered row ordinal.
 * A saved location is metadata only. No selection text or unsaved buffer. */
export type MonitorMode = "follow" | "paused" | "browse";

export interface FileLocation {
  path: string;
  line: number;
  column: number;
  encoding?: string;
  syntax?: string;
  monitor?: MonitorMode;
  alertPreset?: string;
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
  const files = new Set<string>();
  const seen = new Set<string>();
  for (const p of raw.paths ?? []) {
    if (typeof p !== "string" || !p || isDraft(p) || seen.has(historyKey(p))) continue;
    seen.add(historyKey(p));
    files.add(p);
  }
  const active = raw.active && files.has(raw.active) ? raw.active : null;
  const locations = new Map<string, FileLocation>();
  for (const loc of raw.locations ?? []) {
    if (!loc || !files.has(loc.path) || locations.has(loc.path) ||
        !Number.isSafeInteger(loc.line) || loc.line < 1 || !Number.isSafeInteger(loc.column) || loc.column < 1) continue;
    const safe: FileLocation = { path: loc.path, line: loc.line, column: loc.column };
    if (loc.encoding && ENCODING_LABELS.includes(loc.encoding)) safe.encoding = loc.encoding;
    if (typeof loc.syntax === "string" && loc.syntax.length <= 256 && loc.syntax !== "auto" && loc.syntax) {
      safe.syntax = loc.syntax;
    }
    if (loc.monitor === "follow" || loc.monitor === "paused" || loc.monitor === "browse") {
      safe.monitor = loc.monitor;
      if (alertId(loc.alertPreset)) safe.alertPreset = loc.alertPreset;
    }
    locations.set(loc.path, safe);
  }
  // Reserve the active file and explicit alert restores ahead of ordinary
  // tabs. Retain tab order within and across groups, even over the cap.
  const selected = new Set<string>();
  if (active) selected.add(active);
  for (const p of files) {
    if (selected.size >= SESSION_DOCS_MAX) break;
    if (locations.get(p)?.alertPreset) selected.add(p);
  }
  for (const p of files) {
    if (selected.size >= SESSION_DOCS_MAX) break;
    selected.add(p);
  }
  const paths = Array.from(files).filter(p => selected.has(p));
  const out: SavedSession = { paths, active };
  const places = Array.from(locations.values()).filter(loc => selected.has(loc.path));
  if (places.length) out.locations = places;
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

export interface StartupFile {
  path: string;
  restoring: boolean;
  location?: FileLocation;
}

/** Open explicit arguments in order, then the previous active document and
 * the remaining files. The tab strip uses saved positions, not load order. */
export class StartupPlan {
  readonly files: StartupFile[] = [];
  private readonly slots = new Map<string, number>();

  constructor(session: SavedSession, args: string[]) {
    const locations = new Map(session.locations?.map(place => [historyKey(place.path), place]));
    for (const path of session.paths) this.slots.set(historyKey(path), this.slots.size);
    const seen = new Set<string>();
    const append = (path: string, restoring: boolean) => {
      const key = historyKey(path);
      if (restoring && seen.has(key)) return;
      seen.add(key);
      const location = locations.get(key);
      this.files.push({ path, restoring, location: location ? { ...location, path } : undefined });
    };
    for (const path of args) append(path, false);
    const active = session.active ?? session.paths[session.paths.length - 1];
    if (active) append(active, true);
    for (const path of session.paths) append(path, true);
  }

  /** Missing files create no holes. Preserve the relative order of tabs a
   * user has already moved or opened while I/O was in progress. */
  index(path: string, open: { path: string }[]): number | undefined {
    const slot = this.slots.get(historyKey(path));
    if (slot === undefined) return;
    const i = open.findIndex(tab => (this.slots.get(historyKey(tab.path)) ?? Infinity) > slot);
    return i < 0 ? undefined : i;
  }
}
