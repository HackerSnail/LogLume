//! Document tabs (spec §8: tabbed editing, dirty dot, recent files). Owns the
//! tab strip DOM and the id→view map; each document renders through a `TabView`
//! (either the CodeMirror `EditorHandle` or the read-only `ListView`). The app
//! layer drives open/close/switch and holds the rich, kind-specific handles.

import { documentTitle, isDraft } from "./drafts";
import { wireTabDrag } from "./tabdrag";

/** The minimal surface the tab strip needs from any document view. */
export interface TabView {
  readonly docId: number;
  /** Root element the strip shows/hides as the active tab changes. */
  readonly root: HTMLElement;
  isDirty(): boolean;
  focus(): void;
  destroy(): void;
}

export interface TabInfo {
  docId: number;
  path: string;
}

export interface TabPlacement {
  /** Final tab slot, independent of the order in which files are loaded. */
  index?: number;
  /** Keep the active document and its tools live while mounting another tab. */
  background?: boolean;
  /** An interactive control can own focus before the first document exists. */
  focus?: boolean;
}

export interface TabsCallbacks {
  beforeSwitch?: (current: number) => void;
  onActivate?: (docId: number) => void;
  onClose?: (docId: number) => void;
  onNew?: () => void;
  onOrderChange?: () => void;
  onDirtyChanged?: (docId: number, dirty: boolean) => void;
}

/** Presentation of the yellow "externally changed" dot (headless-testable). */
export function externalDot(on: boolean): { text: string; warn: boolean; title: string } {
  return {
    text: on ? "●" : "",
    warn: on,
    title: on ? "文件已被外部修改" : "",
  };
}

interface TabEntry {
  info: TabInfo;
  view: TabView;
  el: HTMLElement;
  dot: HTMLElement;
  ext: HTMLElement;
  dir: HTMLElement;
}

/** A horizontal tab strip over a shared content host element. */
export class TabStrip {
  private readonly host: HTMLElement;
  private readonly strip: HTMLElement;
  private readonly entries = new Map<number, TabEntry>();
  private readonly order: number[] = [];
  private activeId: number | null = null;
  private readonly cb: TabsCallbacks;

  constructor(host: HTMLElement, cb: TabsCallbacks = {}) {
    this.host = host;
    this.cb = cb;
    this.strip = document.createElement("div");
    this.strip.className = "tabbar";
    this.strip.setAttribute("role", "tablist");
    this.strip.setAttribute("aria-label", "打开的文档");
    wireTabDrag(this.strip, (id, to) => {
      this.moveTo(id, to);
      this.activate(id);
    });
    if (cb.onNew) {
      const add = document.createElement("button");
      add.className = "tab-new";
      add.title = "新建文档";
      add.setAttribute("aria-label", "新建文档");
      add.textContent = "+";
      add.addEventListener("click", cb.onNew);
      this.strip.append(add);
      this.strip.addEventListener("dblclick", (e) => {
        if (e.target === this.strip) cb.onNew?.();
      });
    }
    host.prepend(this.strip);
  }

  /** Register a document. A background tab remains hidden unless it is the first. */
  add(info: TabInfo, view: TabView, placement: TabPlacement = {}): void {
    const existing = this.entries.get(info.docId);
    if (existing) {
      // A watched file crossed the editor / read-only threshold. Keep the
      // tab order, path and focus while replacing just its document surface.
      const active = this.activeId === info.docId;
      const previous = existing.view;
      existing.view = view;
      view.root.hidden = !active;
      this.host.append(view.root);
      previous.destroy();
      this.refreshDirty(info.docId);
      if (active) this.activate(info.docId);
      return;
    }
    const el = document.createElement("div");
    el.className = "tab";
    el.setAttribute("role", "tab");
    el.addEventListener("keydown", e => {
      if (e.target !== el || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
      switch (e.key) {
        case "ArrowLeft": this.cycle(-1); break;
        case "ArrowRight": this.cycle(1); break;
        case "Home": this.activate(this.order[0]); break;
        case "End": this.activate(this.order[this.order.length - 1]); break;
        case "Enter": case " ": this.activate(info.docId); break;
        case "Delete": this.requestClose(info.docId); break;
        default: return;
      }
      e.preventDefault();
      if (e.key !== "Enter" && e.key !== " " && e.key !== "Delete") this.active()?.el.focus();
    });
    el.dataset.docId = String(info.docId);
    el.title = documentTitle(info.path);
    const dot = document.createElement("span");
    dot.className = "dirty-dot";
    // Yellow marker for "changed on disk" (spec §4.4), independent of dirty.
    const ext = document.createElement("span");
    ext.className = "ext-dot";
    const label = document.createElement("span");
    label.className = "tab-label";
    label.textContent = basename(info.path);
    const dir = document.createElement("span");
    dir.className = "tab-dir";
    // Explicit close affordance (middle-click still works); the app's onClose
    // owns the save-if-dirty decision, so this only forwards the intent.
    const close = document.createElement("button");
    close.className = "tab-x";
    close.type = "button";
    close.title = "关闭";
    close.setAttribute("aria-label", "关闭");
    close.textContent = "×";
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      this.requestClose(info.docId);
    });
    close.tabIndex = -1;
    el.append(dot, ext, label, dir, close);
    el.addEventListener("click", () => this.activate(info.docId));
    el.addEventListener("auxclick", (e) => {
      if ((e as MouseEvent).button === 1) this.requestClose(info.docId);
    });

    const entry: TabEntry = { info, view, el, dot, ext, dir };
    this.entries.set(info.docId, entry);
    const at = Number.isInteger(placement.index)
      ? Math.min(this.order.length, Math.max(0, placement.index!)) : this.order.length;
    const before = this.entries.get(this.order[at])?.el ?? this.strip.querySelector(".tab-new");
    this.order.splice(at, 0, info.docId);
    this.refreshNames();
    this.strip.insertBefore(el, before);
    // The view lives in the host, hidden until activated.
    view.root.hidden = true;
    this.host.append(view.root);
    if (placement.background && this.activeId !== null) {
      el.tabIndex = -1;
      el.setAttribute("aria-selected", "false");
      if (placement.focus !== false && before && at < this.order.indexOf(this.activeId)) {
        this.active()?.el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
      this.cb.onOrderChange?.();
    } else {
      this.activate(info.docId, placement.focus);
    }
  }

  activate(docId: number, focus = true): void {
    const target = this.entries.get(docId);
    if (!target) return;
    if (this.activeId !== null && this.activeId !== docId) this.cb.beforeSwitch?.(this.activeId);
    for (const [id, entry] of this.entries) {
      const on = id === docId;
      entry.el.classList.toggle("active", on);
      entry.el.tabIndex = on ? 0 : -1;
      entry.el.setAttribute("aria-selected", String(on));
      entry.view.root.hidden = !on;
    }
    this.activeId = docId;
    target.el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (focus) target.view.focus();
    this.cb.onActivate?.(docId);
  }

  /** Shift a tab in the existing strip without reparenting the document.
   * The destination is the final zero-based index, including after a drag. */
  moveTo(docId: number, index: number): void {
    const from = this.order.indexOf(docId);
    if (from < 0 || !Number.isInteger(index)) return;
    const to = Math.min(this.order.length - 1, Math.max(0, index));
    if (from === to) return;
    this.order.splice(from, 1);
    this.order.splice(to, 0, docId);
    const tab = this.entries.get(docId)!.el;
    const after = this.entries.get(this.order[to + 1])?.el ?? this.strip.querySelector(".tab-new");
    this.strip.insertBefore(tab, after);
    if (docId === this.activeId) tab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    this.cb.onOrderChange?.();
  }

  shiftActive(delta: -1 | 1): void {
    if (this.activeId === null) return;
    this.moveTo(this.activeId, this.order.indexOf(this.activeId) + delta);
  }

  cycle(delta: -1 | 1): void {
    if (!this.order.length || this.activeId === null) return;
    const current = this.order.indexOf(this.activeId);
    this.activate(this.order[(current + delta + this.order.length) % this.order.length]);
  }

  context(docId: number): string {
    return this.entries.get(docId)?.dir.textContent ?? "";
  }

  /** Group equal filenames, then reveal only the shortest unique trailing
   * directory sequence. Anonymous document keys never enter the DOM. */
  private refreshNames(): void {
    const groups = new Map<string, TabEntry[]>();
    for (const entry of this.entries.values()) {
      const name = basename(entry.info.path);
      const group = groups.get(name) ?? [];
      group.push(entry);
      groups.set(name, group);
    }
    for (const group of groups.values()) {
      if (group.length === 1) {
        group[0].dir.textContent = "";
        continue;
      }
      const dirs = group.map(({ info }) => {
        if (isDraft(info.path)) return ["未保存"];
        const parts = info.path.split(/[\\/]/).slice(0, -1).filter(Boolean);
        return parts.length ? parts : [info.path.startsWith("/") ? "/" : "."];
      });
      const undecided = new Set(dirs.keys());
      for (let depth = 1; undecided.size; depth++) {
        const labels = dirs.map(parts => parts.slice(-depth).join("/"));
        const counts = new Map<string, number>();
        for (const text of labels) counts.set(text, (counts.get(text) ?? 0) + 1);
        for (const i of undecided) {
          const label = labels[i];
          if (counts.get(label) === 1) group[i].dir.textContent = label;
          else if (depth > dirs[i].length) group[i].dir.textContent = label + " · " + (i + 1);
          else continue;
          undecided.delete(i);
        }
      }
    }
  }

  active(): TabEntry | null {
    return this.activeId != null ? this.entries.get(this.activeId) ?? null : null;
  }

  /** Open docs in tab order — drives the shell's sidebar list. */
  list(): TabInfo[] {
    const out: TabInfo[] = [];
    for (const id of this.order) {
      const info = this.entries.get(id)?.info;
      if (info) out.push(info);
    }
    return out;
  }

  /** Rebind the same tab, including session order, tooltip and label. */
  rename(docId: number, path: string): void {
    const entry = this.entries.get(docId);
    if (!entry) return;
    entry.info.path = path;
    entry.el.title = documentTitle(path);
    const label = entry.el.querySelector(".tab-label");
    if (label) label.textContent = basename(path);
    this.refreshNames();
    if (this.activeId === docId) entry.el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  /** Reflect the view's dirty flag onto the tab dot. */
  refreshDirty(docId: number): void {
    const e = this.entries.get(docId);
    if (!e) return;
    const dirty = e.view.isDirty();
    e.dot.textContent = dirty ? "●" : ""; // no CSS dependency (I1)
    e.dot.classList.toggle("visible", dirty);
    this.cb.onDirtyChanged?.(docId, dirty);
  }

  /** A bounded-width tally, independent of dirty and external-change flags. */
  setAlerts(docId: number, count: number, failed = false, warning = ""): void {
    const entry = this.entries.get(docId);
    if (!entry) return;
    let badge = entry.el.querySelector<HTMLElement>(".tab-alerts");
    if (!count && !failed && !warning) {
      badge?.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "tab-alerts";
      entry.dir.after(badge);
    }
    const value = failed || (warning && !count) ? "!" : count > 99 ? "99+" : String(count);
    if (badge.textContent !== value) badge.textContent = value;
    badge.title = failed ? "提醒扫描中断，请打开提醒面板重试" : warning || `实时提醒命中 ${count.toLocaleString()} 行`;
    badge.setAttribute("aria-label", badge.title);
  }

  /** Mark a tab as externally modified (yellow dot; independent of dirty). */
  setExternalFlag(docId: number, on: boolean, reason?: string): void {
    const e = this.entries.get(docId);
    if (!e) return;
    const dot = externalDot(on);
    e.ext.textContent = dot.text;
    e.ext.classList.toggle("warn", dot.warn);
    e.ext.title = on && reason ? reason : dot.title;
  }

  get(docId: number): TabView | undefined {
    return this.entries.get(docId)?.view;
  }

  /** Ask the app to close (app decides on save-if-dirty). */
  requestClose(docId: number): void {
    this.cb.onClose?.(docId);
  }

  /** Actually remove + destroy the tab (call after the save decision). */
  remove(docId: number): void {
    const e = this.entries.get(docId);
    if (!e) return;
    e.view.destroy();
    e.el.remove();
    this.entries.delete(docId);
    const oi = this.order.indexOf(docId);
    if (oi >= 0) this.order.splice(oi, 1);
    this.refreshNames();
    if (this.activeId === docId) {
      const next = this.order[oi] ?? this.order[oi - 1] ?? null;
      this.activeId = next;
      if (next != null) this.activate(next);
      else this.cb.onActivate?.(-1); // no tab left — app clears the status bar
    }
  }
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}
