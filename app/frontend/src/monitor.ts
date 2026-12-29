import type { MonitorMode } from "./session";

export interface TailState {
  on: boolean;
  paused: boolean;
  changes?: { first: number; added: number; bytes: number };
}

export function tailState(mode?: MonitorMode): TailState {
  return { on: mode === "follow" || mode === "paused", paused: mode === "paused" };
}

/** Only explicitly monitored tabs opt in to the read-only view across
 * truncation and session restore. Remember a pause as a source position. */
export function monitorMode(enabled?: boolean, state?: TailState): MonitorMode | undefined {
  if (!enabled) return;
  return !state?.on ? "browse" : state.paused ? "paused" : "follow";
}

export function monitorTitle(active: boolean): string {
  return active ? "结束日志监控" : "监控当前日志尾部";
}

interface TailSize { size: number; totalLines: number }

/** The old last row can be a partial line or the empty row after a final LF.
 * The line count delta also works for UTF-16 writes split across code units. */
export function trackAppend(state: TailState | undefined, before: TailSize, after: TailSize): void {
  if (!state?.on || !state.paused || after.size <= before.size) return;
  const changes = state.changes ??= { first: Math.max(1, before.totalLines), added: 0, bytes: 0 };
  changes.bytes += after.size - before.size;
  changes.added += Math.max(0, after.totalLines - before.totalLines);
}

export function resumeTail(state: TailState): void {
  state.paused = false;
  delete state.changes;
}

/** Reuse the buttons so a new write never steals keyboard focus mid-action. */
export class FollowActions {
  readonly root = document.createElement("div");
  private readonly jump = document.createElement("button");
  private readonly resume = document.createElement("button");
  private owner?: number;

  constructor(onJump: (id: number) => void, onResume: (id: number) => void) {
    this.root.className = "follow-actions";
    this.root.setAttribute("role", "group");
    this.root.setAttribute("aria-label", "跟随已暂停");
    this.root.hidden = true;
    this.jump.type = this.resume.type = "button";
    this.jump.className = "follow-jump";
    this.jump.addEventListener("click", () => {
      if (this.owner !== undefined && !this.jump.hidden) onJump(this.owner);
    });
    this.resume.className = "follow-resume";
    this.resume.textContent = "回到底部 ↓";
    this.resume.title = "恢复跟随最新行";
    this.resume.addEventListener("click", () => {
      if (this.owner !== undefined) onResume(this.owner);
    });
    this.root.append(this.jump, this.resume);
  }

  show(id: number, state: TailState): void {
    if (!state.on || !state.paused) return this.hide();
    this.owner = id;
    const changes = state.changes;
    this.jump.hidden = !changes;
    if (changes) {
      const label = changes.added ? `新增 ${changes.added.toLocaleString()} 行` : "末行已更新";
      this.jump.textContent = `${label} · 定位`;
      this.jump.title = `跳到暂停后的首处更新（第 ${changes.first.toLocaleString()} 行），累计追加 ${changes.bytes.toLocaleString()} 字节`;
      this.jump.setAttribute("aria-label", `${label}，${this.jump.title}`);
    }
    this.root.hidden = false;
  }

  hide(id?: number): void {
    if (id !== undefined && id !== this.owner) return;
    this.root.hidden = true;
    this.owner = undefined;
  }
}
