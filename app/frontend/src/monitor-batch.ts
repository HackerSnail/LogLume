import type { MonitorRow } from "./monitor-report";
import { alertExamples, AlertPresets, describeSettings, type AlertPreset } from "./alert-presets";
import { alertError } from "./alert-model";
import "./monitor-batch.css";

export type BatchAction = "pause" | "resume";
export type BatchRun = (rows: MonitorRow[], action: BatchAction) => string;

export type PrepareAlerts = (rows: MonitorRow[], preset: AlertPreset) => Promise<(remember: boolean) => string>;
type Action = BatchAction | "alerts";

function reason(row: MonitorRow, action: Action): string {
  if (row.indexing || row.incomplete) return row.incomplete ? "索引中断" : "正在索引";
  if (action === "alerts") {
    if (row.alerts) return "已有提醒";
    if (row.restoring) return "正在恢复";
    if (row.problem) return "暂不可读";
    return row.batchBlock || (row.error ? "保留面板设置" : "");
  }
  return row.mode === (action === "pause" ? "follow" : "paused") ? "" : row.state;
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
  private busy = false;
  private book?: AlertPresets;
  private readonly preset: HTMLSelectElement;
  private readonly settings: HTMLElement;
  private readonly remember: HTMLInputElement;
  private readonly error: HTMLElement;

  constructor(private rows: MonitorRow[], private run: BatchRun, private prepare: PrepareAlerts,
    private done: (message?: string) => void) {
    const root = this.root;
    root.className = "monitor-batch";
    root.setAttribute("aria-label", "批量操作监控日志");
    root.innerHTML = `
      <header><strong>批量操作监控日志</strong>
        <select aria-label="批量操作">
          <option value="pause">暂停跟随</option>
          <option value="resume">恢复跟随</option>
          <option value="alerts">启用提醒预设</option>
        </select>
      </header>
      <p></p>
      <section class="mb-settings" hidden>
        <select aria-label="用于批量提醒的预设"></select>
        <label><input type="checkbox">随会话恢复</label>
        <small></small><code dir="auto"></code>
        <div class="mb-error" role="status"></div>
      </section>
      <label class="mb-toggle"><input type="checkbox">全选可操作日志 <span></span></label>
      <div class="mb-logs" role="group" aria-label="当前筛选的日志"></div>
      <footer>
        <small>仅对勾选的日志生效，手动浏览和未完成索引的日志将跳过。</small>
        <button data-mb="cancel">取消</button><button data-mb="apply"></button>
      </footer>`;
    this.mode = root.querySelector("select")!;
    this.list = root.querySelector(".mb-logs")!;
    this.all = root.querySelector(".mb-toggle input")!;
    this.settings = root.querySelector(".mb-settings")!;
    this.preset = this.settings.querySelector("select")!;
    this.remember = this.settings.querySelector("input")!;
    this.error = this.settings.querySelector(".mb-error")!;
    this.preset.onchange = () => this.preview();
    this.ok = root.querySelector('[data-mb="apply"]')!;
    this.mode.onchange = () => this.populate();
    this.all.onchange = () => {
      for (const input of this.choices.values()) if (!input.disabled) input.checked = this.all.checked;
      this.count();
    };
    this.list.onchange = () => this.count();
    root.querySelector<HTMLButtonElement>('[data-mb="cancel"]')!.onclick = () => this.close();
    this.ok.onclick = () => void this.apply();
    root.oncancel = event => { event.preventDefault(); this.close(); };
    root.onclose = () => this.close();
  }

  private get action(): Action { return this.mode.value as Action; }

  private get selected(): AlertPreset | undefined {
    return this.book?.get(this.preset.value) ?? alertExamples.find(p => p.id === this.preset.value);
  }

  private load(): void {
    this.preset.add(new Option("选择提醒预设…", ""));
    try {
      this.book = new AlertPresets(localStorage);
      for (const item of this.book.user) this.preset.add(new Option(item.name, item.id));
    } catch (error) {
      this.error.textContent = alertError(error) + "，仅可使用内置示例";
    }
    for (const item of alertExamples) this.preset.add(new Option("内置 · " + item.name, item.id));
  }

  private preview(): void {
    const item = this.selected;
    this.error.textContent = "";
    this.settings.querySelector("small")!.textContent = item ? describeSettings(item) : "";
    this.settings.querySelector("code")!.textContent = item?.rule.pattern || "";
    this.count();
  }

  private async apply(): Promise<void> {
    const checked = this.checked();
    if (this.closed || this.busy || !checked.length) return;
    if (this.action !== "alerts") return this.close(this.run(checked, this.action));
    const preset = this.selected;
    if (!preset) return;
    const remember = this.remember.checked;
    const current = () => {
      if (!alertExamples.includes(preset)) this.book?.assertCurrent();
    };
    this.busy = true;
    this.error.textContent = "正在检查预设…";
    const controls = Array.from(this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
      "input:enabled, select:enabled, [data-mb=apply]"));
    for (const control of controls) control.disabled = true;
    try {
      current();
      const start = await this.prepare(checked, preset);
      if (this.closed) return;
      current();
      this.close(start(remember));
    } catch (error) {
      this.error.textContent = alertError(error);
    } finally {
      this.busy = false;
      if (!this.closed) {
        for (const control of controls) control.disabled = false;
        this.count();
      }
    }
  }

  open(): void {
    if (!this.rows.some(row => !reason(row, "pause"))) {
      this.mode.value = this.rows.some(row => !reason(row, "resume")) ? "resume" : "alerts";
    }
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
    const alerts = this.action === "alerts";
    this.settings.hidden = !alerts;
    if (alerts && !this.preset.length) this.load();
    this.root.querySelector("footer small")!.textContent = alerts
      ? "仅启动勾选的日志。已有提醒、已停提醒和未应用的面板设置都会保留。"
      : "仅对勾选的日志生效，手动浏览和未完成索引的日志将跳过。";
    this.root.querySelector("p")!.textContent = alerts
      ? "每份日志按所选范围独立统计。默认仅本次启用，勾选恢复后会在本机记录预设编号。"
      : this.action === "pause"
      ? "暂停自动滚动，继续读取更新和统计提醒。切换到后台日志时，定位到暂停时的末尾。"
      : "回到最新行并清除暂停期间的更新提示。提醒计数保持不变。";
    this.choices.clear();
    const fragment = document.createDocumentFragment();
    for (const row of this.rows) {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      const blocked = reason(row, this.action);
      input.disabled = !!blocked;
      input.checked = !input.disabled;
      const path = document.createElement("span");
      path.textContent = row.path;
      const state = document.createElement("small");
      state.textContent = alerts && blocked ? blocked : [blocked || row.state, row.delta].filter(Boolean).join(" · ");
      label.append(input, path, state);
      label.classList.toggle("mb-unavailable", input.disabled);
      this.choices.set(row, input);
      fragment.append(label);
    }
    this.list.replaceChildren(fragment);
    this.count();
  }

  private checked(): MonitorRow[] {
    return this.rows.filter(row => this.choices.get(row)?.checked && !reason(row, this.action));
  }

  private count(): void {
    const count = this.checked().length;
    const available = this.rows.filter(row => !reason(row, this.action)).length;
    this.all.checked = count > 0 && count === available;
    this.all.indeterminate = count > 0 && count < available;
    this.all.disabled = !available;
    this.root.querySelector(".mb-toggle span")!.textContent = `已选 ${count} / ${this.rows.length} 份`;
    this.ok.disabled = !count || (this.action === "alerts" && !this.selected);
    const action = this.action === "alerts" ? "启用" : this.action === "pause" ? "暂停" : "恢复";
    this.ok.textContent = count ? `${action} ${count} 份` : "请勾选日志";
  }
}
