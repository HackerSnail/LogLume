import type { MonitorRow } from "./monitor-report";
import "./monitor-batch.css";

export type BatchAction = "pause" | "resume";
export type BatchRun = (rows: MonitorRow[], action: BatchAction) => string;

function eligible(row: MonitorRow, action: BatchAction): boolean {
  return !row.indexing && !row.incomplete && row.mode === (action === "pause" ? "follow" : "paused");
}

/** Freeze the candidate set while the user reviews paths. Never add a log
 * just because an incoming record now matches the overview's filter. */
export class MonitorBatch {
  readonly root = document.createElement("dialog");
  private readonly mode: HTMLSelectElement;
  private readonly list: HTMLElement;
  private readonly all: HTMLInputElement;
  private readonly ok: HTMLButtonElement;
  private readonly choices = new Map<MonitorRow, HTMLInputElement>();
  private closed = false;

  constructor(private rows: MonitorRow[], private run: BatchRun, private done: (message?: string) => void) {
    const root = this.root;
    root.className = "monitor-batch";
    root.setAttribute("aria-label", "批量操作监控日志");
    root.innerHTML = `
      <header><strong>批量操作监控日志</strong>
        <select aria-label="批量操作">
          <option value="pause">暂停跟随</option>
          <option value="resume">恢复跟随</option>
        </select>
      </header>
      <p></p>
      <label class="mb-toggle"><input type="checkbox">全选可操作日志 <span></span></label>
      <div class="mb-logs" role="group" aria-label="当前筛选的日志"></div>
      <footer>
        <small>仅对勾选的日志生效，手动浏览和未完成索引的日志将跳过。</small>
        <button data-mb="cancel">取消</button><button data-mb="apply"></button>
      </footer>`;
    this.mode = root.querySelector("select")!;
    this.list = root.querySelector(".mb-logs")!;
    this.all = root.querySelector("input")!;
    this.ok = root.querySelector('[data-mb="apply"]')!;
    this.mode.onchange = () => this.populate();
    this.all.onchange = () => {
      for (const input of this.choices.values()) if (!input.disabled) input.checked = this.all.checked;
      this.count();
    };
    this.list.onchange = () => this.count();
    root.querySelector<HTMLButtonElement>('[data-mb="cancel"]')!.onclick = () => this.close();
    this.ok.onclick = () => {
      const checked = this.checked();
      if (!this.closed && checked.length) this.close(this.run(checked, this.action));
    };
    root.oncancel = event => { event.preventDefault(); this.close(); };
    root.onclose = () => this.close();
  }

  private get action(): BatchAction { return this.mode.value as BatchAction; }

  open(): void {
    if (!this.rows.some(row => eligible(row, "pause"))) this.mode.value = "resume";
    this.populate();
    document.body.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.setAttribute("open", "");
    this.mode.focus();
  }

  close(message?: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.root.open) this.root.close?.();
    this.root.remove();
    this.done(message);
  }

  private populate(): void {
    this.root.querySelector("p")!.textContent = this.action === "pause"
      ? "暂停自动滚动，继续读取更新和统计提醒。切换到后台日志时，定位到暂停时的末尾。"
      : "回到最新行并清除暂停期间的更新提示。提醒计数保持不变。";
    this.choices.clear();
    const fragment = document.createDocumentFragment();
    for (const row of this.rows) {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.disabled = !eligible(row, this.action);
      input.checked = !input.disabled;
      const path = document.createElement("span");
      path.textContent = row.path;
      const state = document.createElement("small");
      state.textContent = [row.incomplete ? "索引中断" : row.state, row.delta].filter(Boolean).join(" · ");
      label.append(input, path, state);
      label.classList.toggle("mb-unavailable", input.disabled);
      this.choices.set(row, input);
      fragment.append(label);
    }
    this.list.replaceChildren(fragment);
    this.count();
  }

  private checked(): MonitorRow[] {
    return this.rows.filter(row => this.choices.get(row)?.checked && eligible(row, this.action));
  }

  private count(): void {
    const count = this.checked().length;
    const available = this.rows.filter(row => eligible(row, this.action)).length;
    this.all.checked = count > 0 && count === available;
    this.all.indeterminate = count > 0 && count < available;
    this.all.disabled = !available;
    this.root.querySelector(".mb-toggle span")!.textContent = `已选 ${count} / ${this.rows.length} 份`;
    this.ok.disabled = !count;
    const action = this.action === "pause" ? "暂停" : "恢复";
    this.ok.textContent = count ? `${action} ${count} 份` : "请勾选日志";
  }
}
