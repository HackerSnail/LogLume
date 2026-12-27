import {
  IpcError, logFind, logFindClose, logFindPage,
  type LogFindRequest, type LogHit, type LogResult,
} from "./ipc";
import type { RowIndex } from "./queryindex";
import { isIMEEvent } from "./shell";
import "./logfind.css";

interface Host {
  id: number;
  doc(): { revision: number; encoding: string } | undefined;
  startLine(): number;
  subset(): RowIndex | undefined;
  reveal(point: LogHit): void;
  clear(point: LogHit): void;
  focus(): void;
}

function message(err: unknown): string {
  return err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err);
}

/** Only the active page of positions lives in the WebView. Each tab owns its
 * search form and controller, even while a different tab is on screen. */
export class LogFindBar {
  readonly root = document.createElement("section");
  private readonly input: HTMLInputElement;
  private readonly ordinal: HTMLInputElement;
  private readonly subset: HTMLInputElement;
  private readonly note: HTMLElement;
  private readonly progress: HTMLProgressElement;
  private opened = false;
  private job?: AbortController;
  private result?: LogResult;
  private current = 0;
  private nearby?: { initial: number; selected: number; items: LogHit[] };
  private navigation = 0;
  private shown?: LogHit;
  private pending?: LogHit;

  constructor(private host: Host) {
    this.root.className = "log-find";
    this.root.hidden = true;
    this.root.setAttribute("role", "search");
    this.root.setAttribute("aria-label", "在当前日志中查找");
    this.root.innerHTML = `
      <div class="lf-row">
        <div class="lf-entry">
          <input type="text" class="lf-pattern" aria-label="查找内容" spellcheck="false" placeholder="查找内容，按 Enter 开始">
          <button data-mode="case" title="区分大小写" aria-label="区分大小写" aria-pressed="false">Aa</button>
          <button data-mode="word" title="全字匹配" aria-label="全字匹配" aria-pressed="false">整词</button>
          <button data-mode="regex" title="正则表达式，按行匹配" aria-label="正则表达式" aria-pressed="false">.*</button>
        </div>
        <label class="lf-scope" hidden><input type="checkbox" checked>只搜可见行</label>
        <div class="lf-nav">
          <span class="lf-count" hidden>
            <input type="text" class="lf-ordinal" inputmode="numeric" aria-label="命中序号" title="输入序号，按 Enter 跳转">
            <span class="lf-total"></span>
          </span>
          <button data-action="prev" title="上一处（Shift+Enter 或 Shift+F3）" aria-label="上一处">↑</button>
          <button data-action="next" title="下一处（Enter 或 F3）" aria-label="下一处">↓</button>
          <button data-action="stop" hidden>停止</button>
        </div>
        <button data-action="close" title="关闭查找（Esc）" aria-label="关闭查找">×</button>
      </div>
      <div class="lf-note" role="status"></div>
      <progress hidden max="1" aria-label="查找进度"></progress>`;
    this.input = this.get(".lf-pattern");
    this.ordinal = this.get(".lf-ordinal");
    this.note = this.get(".lf-note");
    this.subset = this.get(".lf-scope input");
    this.progress = this.get("progress");
    this.input.addEventListener("input", () => this.reset());
    this.subset.addEventListener("change", () => this.reset());
    this.ordinal.addEventListener("focus", () => this.ordinal.select());
    this.ordinal.addEventListener("blur", () => { this.ordinal.value = String(this.current + 1); });
    this.root.addEventListener("click", e => {
      const b = (e.target as Element).closest("button");
      if (!b) return;
      if (b.dataset.mode) {
        b.setAttribute("aria-pressed", String(!this.enabled(b.dataset.mode)));
        this.reset();
        this.input.focus();
      } else if (b.dataset.action === "close") this.close();
      else if (b.dataset.action === "stop") {
        this.reset("已停止查找");
        this.input.focus();
      } else this.step(b.dataset.action === "prev" ? -1 : 1);
    });
    this.root.addEventListener("keydown", e => {
      if (isIMEEvent(e) || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "Escape") this.close();
      else if (e.key === "Enter" && e.target === this.input) this.step(e.shiftKey ? -1 : 1);
      else if (e.key === "Enter" && e.target === this.ordinal) this.jump();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.scopeChanged();
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  private enabled(mode: string): boolean {
    return this.get(`[data-mode=${mode}]`).getAttribute("aria-pressed") === "true";
  }

  owns(point: LogHit): boolean {
    return this.shown === point;
  }

  open(initial?: string): void {
    this.opened = true;
    this.activate(true);
    if (initial && initial !== this.input.value) {
      this.input.value = initial;
      this.reset();
    }
    this.input.focus();
    this.input.select();
  }

  activate(active: boolean): void {
    this.root.hidden = !active || !this.opened;
    if (!this.root.hidden && this.pending) this.display(this.pending);
  }

  close(): void {
    this.opened = false;
    this.root.hidden = true;
    this.reset();
    this.host.focus();
  }

  destroy(): void {
    this.reset();
    this.root.remove();
  }

  scopeChanged(): void {
    const filtered = !!this.host.subset();
    this.get(".lf-scope").hidden = !filtered;
    // An explicit file-wide search may reveal its own first hidden hit.
    // Do not invalidate that search when the view returns to the full file.
    if (filtered || this.subset.checked) {
      this.subset.checked = true;
      this.invalidate("可见行已变化，按 Enter 重新查找");
    }
  }

  invalidate(reason = "文档已变化，按 Enter 重新查找"): void {
    if (this.result || this.job || this.shown || this.pending || this.note.textContent) this.reset(reason);
  }

  private release(id: number): void {
    void logFindClose(this.host.id, id).catch(() => {});
  }

  private reset(text = "", error = false): void {
    this.navigation++;
    this.job?.abort();
    this.job = undefined;
    if (this.result) this.release(this.result.requestId);
    this.result = undefined;
    this.nearby = undefined;
    this.pending = undefined;
    if (this.shown) this.host.clear(this.shown);
    this.shown = undefined;
    this.get(".lf-count").hidden = true;
    this.busy(false);
    this.status(text, error);
  }

  private status(text: string, error = false): void {
    this.note.textContent = text;
    this.note.classList.toggle("lf-error", error);
  }

  private busy(active: boolean): void {
    this.progress.hidden = !active;
    this.get("[data-action=stop]").hidden = !active;
    for (const key of ["prev", "next"]) {
      const i = (this.nearby?.selected ?? 0) + (key === "prev" ? -1 : 1);
      this.get<HTMLButtonElement>(`[data-action=${key}]`).disabled = active && !this.nearby?.items[i];
    }
  }

  private display(point: LogHit, force = false): void {
    if (this.root.hidden) {
      this.pending = point;
      return;
    }
    this.pending = undefined;
    if (!force && this.shown?.line === point.line && this.shown.column === point.column && this.shown.length === point.length) return;
    this.shown = point;
    this.host.reveal(point);
  }

  step(direction: 1 | -1): void {
    if (this.job) {
      const near = this.nearby;
      if (near?.items[near.selected + direction]) {
        near.selected += direction;
        this.display(near.items[near.selected], true);
        this.busy(true);
      }
      return;
    }
    if (!this.input.value) {
      this.status("请输入查找内容");
      this.input.focus();
      return;
    }
    if (!this.result?.matches) void this.run(direction < 0);
    else {
      const count = this.result.matches;
      void this.go((this.current + direction + count) % count, true);
    }
  }

  private jump(): void {
    const text = this.ordinal.value.trim();
    const n = Number(text);
    if (!this.result || !/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < 1 || n > this.result.matches) {
      this.status(`请输入 1 到 ${this.result?.matches.toLocaleString()} 之间的序号`, true);
      this.ordinal.select();
      return;
    }
    void this.go(n - 1, true);
    this.input.focus();
  }

  private async run(backwards: boolean): Promise<void> {
    const doc = this.host.doc();
    if (!doc) return;
    this.reset();
    const subset = this.subset.checked ? this.host.subset() : undefined;
    const rows = subset ? subset.ranges() : null;
    if (subset && rows === null) {
      this.status("可见行超过 10 万个区间，请缩小行查询范围或取消“只搜可见行”", true);
      return;
    }
    const request: LogFindRequest = {
      docId: this.host.id, revision: doc.revision, encoding: doc.encoding,
      pattern: this.input.value, regex: this.enabled("regex"), caseSensitive: this.enabled("case"),
      word: this.enabled("word"), rows, startLine: this.host.startLine(), backwards,
    };
    const job = this.job = new AbortController();
    this.busy(true);
    this.progress.removeAttribute("value");
    this.status("正在查找…");
    let previewed = false;
    try {
      const result = await logFind(request, p => {
        if (job !== this.job) return;
        const ratio = p.total ? p.bytes / p.total : 0;
        this.progress.value = ratio;
        const tally = p.matches ? ` · 已统计 ${p.matches.toLocaleString()} 处` : "";
        this.status(`查找中 ${Math.floor(100 * ratio)}%${tally}`);
        if (!previewed && p.nearby && p.nearby.items[p.nearby.initial]) {
          previewed = true;
          const { initial, items } = p.nearby;
          this.nearby = { initial, selected: initial, items };
          this.busy(true);
          this.display(items[initial]);
        } else if (!previewed && !backwards && p.first && p.first.column <= 4096 && p.first.length <= 4096) {
          previewed = true;
          this.display(p.first);
        }
      }, job.signal);
      if (job !== this.job) {
        if (result) this.release(result.requestId);
        return;
      }
      if (!result) { this.reset("已停止查找"); return; }
      if (!result.matches) { this.reset("未找到匹配内容"); return; }
      this.result = result;
      if (!Number.isSafeInteger(result.matches) || result.initial === null || !result.page) {
        throw new Error("查找结果不完整，请重新查找");
      }
      // Keep the match selected during the preview, even when its final
      // ordinal falls outside the first page returned by the scanner.
      const offset = this.nearby ? this.nearby.selected - this.nearby.initial : 0;
      this.nearby = undefined;
      this.busy(false);
      this.job = undefined;
      await this.go(result.initial + offset, false);
    } catch (err) {
      if (job === this.job) this.reset(message(err), true);
    }
  }

  private async go(n: number, force: boolean): Promise<void> {
    const result = this.result;
    if (!result) return;
    const token = ++this.navigation;
    try {
      if (!Number.isSafeInteger(n) || n < 0 || n >= result.matches) throw new Error("无效的命中序号");
      this.current = n;
      this.ordinal.value = String(n + 1);
      this.ordinal.style.width = `${Math.max(4, this.ordinal.value.length + 2)}ch`;
      this.get(".lf-count").hidden = false;
      this.get(".lf-total").textContent = `/ ${result.matches.toLocaleString()}`;
      let page = result.page;
      if (!page?.items[n - page.first]) {
        this.status("正在定位…");
        page = await logFindPage(this.host.id, result.requestId, n);
        if (token !== this.navigation) return;
        result.page = page;
      }
      const hit = page.items[n - page.first];
      if (!hit || !Number.isSafeInteger(hit.line) || !Number.isSafeInteger(hit.column) ||
          !Number.isSafeInteger(hit.length) || hit.line < 1 || hit.column < 1 || hit.length < 0) {
        throw new Error("查找位置无效，请重新查找");
      }
      this.status(`第 ${hit.line.toLocaleString()} 行 · 第 ${hit.column.toLocaleString()} 列`);
      this.display(hit, force);
    } catch (err) {
      if (token === this.navigation) this.reset(message(err), true);
    }
  }
}
