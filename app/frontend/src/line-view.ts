import type { LineTask } from "./line-edit";
import type { LineResult } from "./line-plan";
import { LINE_ACTIONS, type LineOp } from "./line-commands";
import { runTextJob } from "./text-job";
import "./format-view.css";

interface Host {
  active(): boolean;
  focus(): void;
  notify(message: string): void;
  closed(): void;
}

export class LineBar {
  readonly root = document.createElement("section");
  private readonly controller = new AbortController();
  private readonly status = document.createElement("div");
  private reveal?: ReturnType<typeof setTimeout>;

  constructor(readonly id: number, private task: LineTask, private host: Host) {
    this.root.className = "format-bar line-job";
    this.root.hidden = true;
    this.status.setAttribute("role", "status");
    const stop = document.createElement("button");
    stop.textContent = "停止 (Esc)";
    stop.title = "停止行操作 (Esc)";
    stop.onclick = () => this.cancel();
    this.root.append(this.status, stop);
  }

  private escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing || !this.host.active()) return;
    if (event.target instanceof Element && event.target.closest("input,textarea,select,.cm-search")) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  };

  private cancel() {
    this.close();
    this.host.focus();
    this.host.notify("行操作已停止，原文未改动");
  }

  close(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    clearTimeout(this.reveal);
    window.removeEventListener("keydown", this.escape, true);
    this.root.remove();
    this.host.closed();
  }

  selectionChanged() {
    if (!this.task.current()) {
      this.close();
      this.host.notify("选区已变化，行操作已停止");
    }
  }

  async run(): Promise<void> {
    const { op, inputs, rows } = this.task;
    const { signal } = this.controller;
    let applying = false;
    const scope = `${LINE_ACTIONS[op][0]} · ${rows.toLocaleString()} 行`;
    this.status.textContent = `${scope} · 正在准备…`;
    this.reveal = setTimeout(() => { this.root.hidden = false; }, 120);
    window.addEventListener("keydown", this.escape, true);
    try {
      const { default: LineWorker } = await import("./line.worker?worker&inline");
      if (signal.aborted) return;
      const results = await runTextJob<LineOp, LineResult[]>(() => new LineWorker(), inputs, op, signal,
        (sent, total) => {
          const step = sent < total ? `准备中 ${Math.floor(sent / total * 100)}%` : "处理中…";
          this.status.textContent = `${scope} · ${step}`;
        });
      if (signal.aborted) return;
      const current = this.host.active() && this.task.current();
      const restoreFocus = this.root.contains(document.activeElement);
      this.close();
      if (!current) {
        this.host.notify("文档或选区已变化，未执行行操作");
        return;
      }
      applying = true;
      const applied = this.task.apply(results);
      if (restoreFocus) this.host.focus();
      this.host.notify(applied ? `${scope} · 可一步撤销` : `${scope} · 无需更改`);
    } catch (error) {
      if (applying || !signal.aborted) {
        this.host.notify(error instanceof Error ? error.message : String(error));
      }
      this.close();
    }
  }
}
