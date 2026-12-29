//! Status bar (spec §8): encoding dropdown, EOL + language selects, dirty
//! indicator, line/col. The encoding switch re-decodes the document in place
//! (see `main.ts` `changeEncoding` → `doc_set_encoding`); this widget only
//! reports the choice — it never mutates the editor itself.

import type { EditorState } from "@codemirror/state";
import { monitorNotice, type MonitorProblem } from "./monitor-poll";
import { ENCODINGS, EOL_OPTIONS } from "./encoding-menu";
import { AVAILABLE_MODES, MODE_LABELS } from "./syntax-catalog";

interface SelectionSize {
  lines: number;
  units: number;
}

/** CodeMirror ranges are ordered and disjoint but can touch the same line.
 * Count LF as one UTF-16 unit. An end exactly on a line break's far side
 * does not include that next line. No selected text is ever copied. */
export function selectionSize({ doc, selection }: EditorState): SelectionSize {
  let last = 0;
  let lines = 0;
  let units = 0;
  for (const { from, to } of selection.ranges) {
    if (from === to) continue;
    units += to - from;
    const first = doc.lineAt(from).number;
    const end = doc.lineAt(to - 1).number;
    lines += end - Math.max(last, first - 1);
    last = end;
  }
  return { lines, units };
}

interface ReadonlyPosition {
  line?: number;
  selected?: number;
  filtered?: number;
  indexed?: number;
}

export interface StatusbarCallbacks {
  onEncoding?: (label: string) => void;
  onEol?: (eol: string) => void;
  onJump?: () => void;
  /** Mode id — a builtin name or `plugin:<id>` from the plugin registry. */
  onMode?: (mode: string) => void;
  /** Tail follow toggle (read-only docs only). */
  onFollow?: (on: boolean) => void;
  onStopMonitor?: () => void;
  onAlerts?: () => void;
}

/** One entry of the syntax dropdown: display text + the id sent back on change. */
export interface SyntaxModeOption {
  id: string;
  label: string;
}

const EOL_CHOICES = EOL_OPTIONS;

export class Statusbar {
  private readonly root: HTMLElement;
  private readonly encSel: HTMLSelectElement;
  private readonly eolSel: HTMLSelectElement;
  private readonly modeSel: HTMLSelectElement;
  private readonly dirtyEl: HTMLElement;
  private readonly posEl: HTMLButtonElement;
  private position = "";

  /** Keep the clipboard position independent of optional selection details. */
  positionText(): string { return this.position; }
  private readonly invalidEl: HTMLElement;
  private readonly watchEl: HTMLElement;
  private readonly followBtn: HTMLButtonElement;
  private readonly stopMonitor: HTMLButtonElement;
  private readonly alerts = document.createElement("button");
  private readonly monitorWait = mkSpan("status-monitor-wait", "");

  constructor(root: HTMLElement, cb: StatusbarCallbacks = {}) {
    this.root = root;
    root.className = "statusbar";

    this.encSel = mkSelect("encoding", ENCODINGS.map((e) => e.label));
    this.encSel.addEventListener("change", () => cb.onEncoding?.(this.encSel.value));

    this.eolSel = mkSelect("eol", [...EOL_CHOICES]);
    this.eolSel.addEventListener("change", () => cb.onEol?.(this.eolSel.value));

    // Display names are user-facing text; the option values stay mode ids so
    // `onMode` keeps handing back the id (spec §8 registry). `setSyntaxModes`
    // rebuilds this when syntax plugins load.
    this.modeSel = mkSelect(
      "mode",
      AVAILABLE_MODES.map((m) => MODE_LABELS[m]),
      AVAILABLE_MODES,
    );
    this.modeSel.addEventListener("change", () => cb.onMode?.(this.modeSel.value));

    this.dirtyEl = mkSpan("dirty-flag", "");
    this.posEl = document.createElement("button");
    this.posEl.type = "button";
    this.posEl.className = "doc-pos";
    this.posEl.title = "跳转到行或列";
    this.posEl.hidden = true;
    this.posEl.addEventListener("click", () => cb.onJump?.());
    // Persistent ⚠ beside the encoding name (spec §5.4): a decoded window that
    // hit unmappable bytes stays flagged while the doc is open, so a wrong
    // encoding is discoverable — not a one-shot toast that scrolls away.
    this.invalidEl = mkSpan("status-invalid", "");
    this.invalidEl.title = "当前编码无法映射部分字符（以 ? 显示），可能是编码选错了";
    this.invalidEl.style.display = "none";

    // External-watch degradation (spec §4.4): hidden while watching works.
    this.watchEl = mkSpan("status-watch", "");
    this.watchEl.style.display = "none";

    // Tail follow (Roadmap): shown for read-only docs by `setFollowAvailable`.
    this.followBtn = document.createElement("button");
    this.followBtn.type = "button";
    this.followBtn.className = "status-follow";
    this.followBtn.textContent = "跟随尾部";
    this.followBtn.title = "自动滚动到最新追加的行";
    this.followBtn.style.display = "none";
    this.followBtn.addEventListener("click", () => {
      const on = !this.followBtn.classList.contains("active");
      this.setFollow(on);
      cb.onFollow?.(on);
    });

    this.stopMonitor = document.createElement("button");
    this.stopMonitor.type = "button";
    this.stopMonitor.className = "status-monitor-stop";
    this.stopMonitor.textContent = "结束监控";
    this.stopMonitor.hidden = true;
    this.stopMonitor.addEventListener("click", () => cb.onStopMonitor?.());
    this.alerts.type = "button";
    this.alerts.className = "status-alerts";
    this.alerts.hidden = true;
    this.alerts.addEventListener("click", () => cb.onAlerts?.());
    this.setAlerts();
    this.monitorWait.setAttribute("role", "status");
    this.monitorWait.hidden = true;

    root.append(
      labeled("编码", this.encSel), this.invalidEl,
      labeled("行尾", this.eolSel),
      labeled("语法", this.modeSel),
      this.followBtn, this.alerts, this.stopMonitor, this.monitorWait, this.watchEl, this.dirtyEl, this.posEl,
    );
  }

  /** Show/hide the tail-follow toggle (read-only docs only). */
  setFollowAvailable(on: boolean, monitoring = false, canEdit = false): void {
    this.stopMonitor.hidden = !on || !monitoring;
    this.alerts.hidden = !on || !monitoring;
    if (this.alerts.hidden) this.setAlerts();
    this.stopMonitor.title = canEdit ? "结束监控，从磁盘重新载入编辑器" : "结束监控，保留大文件只读视图";
    this.followBtn.style.display = on ? "" : "none";
    if (!on) this.setFollow(false);
    if (!on || !monitoring) this.setMonitorProblem();
  }

  /**
   * Rebuild the syntax dropdown (called when syntax plugins load/reload).
   * The current selection survives if its id is still offered.
   */
  setSyntaxModes(modes: readonly SyntaxModeOption[]): void {
    const current = this.modeSel.value;
    this.modeSel.textContent = "";
    for (const m of modes) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.label;
      this.modeSel.append(opt);
    }
    if (modes.some((m) => m.id === current)) this.modeSel.value = current;
    describe(this.modeSel);
  }

  setMode(mode: string, editable: boolean, resolved?: string | null): void {
    this.modeSel.querySelector("[data-unavailable]")?.remove();
    const auto = this.modeSel.querySelector<HTMLOptionElement>('option[value="auto"]');
    if (auto) {
      const label = Array.from(this.modeSel.options).find(o => o.value === (resolved ?? "plain"))?.text;
      auto.text = editable && resolved !== undefined && mode === "auto" && label ? "Auto · " + label : "Auto";
    }
    if (editable && /^plugin:[a-z0-9_-]{1,64}$/i.test(mode) &&
        !Array.from(this.modeSel.options).some(o => o.value === mode)) {
      const missing = document.createElement("option");
      missing.value = mode;
      missing.textContent = "插件不可用 · " + mode.slice(7) + "（纯文本）";
      missing.dataset.unavailable = "true";
      missing.disabled = true;
      this.modeSel.append(missing);
    }
    this.modeSel.value = mode;
    if (!this.modeSel.value) this.modeSel.value = "auto";
    describe(this.modeSel);
    this.modeSel.disabled = !editable;
    this.eolSel.disabled = !editable;
  }

  setAlerts(active = false, count = 0, open = false, failed = false, warning = ""): void {
    const label = failed ? "提醒中断" : count ? `提醒 ${count.toLocaleString()}` : warning ? "提醒设置异常" : active ? "提醒中" : "提醒";
    if (this.alerts.textContent !== label) this.alerts.textContent = label;
    this.alerts.classList.toggle("has-hits", count > 0 || failed || !!warning);
    this.alerts.setAttribute("aria-expanded", String(open));
    this.alerts.title = failed ? "提醒扫描中断，请重试" : warning || (open ? "收起实时提醒" : "设置日志实时提醒，查看命中行");
  }

  /** Keep the last readable rows and the user's scroll mode during rotation. */
  setMonitorProblem(problem?: MonitorProblem): void {
    this.monitorWait.hidden = !problem;
    this.monitorWait.textContent = problem ? monitorNotice(problem) : "";
    this.monitorWait.title = problem
      ? "已保留上次读取的内容。文件恢复可读后将自动更新，跟随或暂停状态保持不变。"
      : "";
  }

  /** Reflect the follow state on the button. */
  setFollow(on: boolean): void {
    this.followBtn.classList.toggle("active", on);
    this.followBtn.setAttribute("aria-pressed", on ? "true" : "false");
  }

  /** Report external-watch health; `degraded` shows a warn chip + tooltip. */
  setWatch(state: "ok" | "degraded", reason?: string): void {
    const bad = state === "degraded";
    this.watchEl.textContent = bad ? "外部监听已降级" : "";
    this.watchEl.title = bad ? (reason ?? "") : "";
    this.watchEl.style.display = bad ? "" : "none";
  }

  setEncoding(label: string): void {
    const i = ENCODINGS.findIndex((e) => e.label === label);
    if (i >= 0) {
      // Drop any transient "raw" option from a previous unknown label.
      if (this.encSel.dataset.raw === "1") {
        this.encSel.querySelector("option[data-raw]")?.remove();
        this.encSel.dataset.raw = "";
      }
      this.encSel.selectedIndex = i;
    } else {
      // Unknown (not one of the 9): show it verbatim rather than lying UTF-8.
      let opt = this.encSel.querySelector("option[data-raw]") as HTMLOptionElement | null;
      if (!opt) {
        opt = document.createElement("option");
        opt.dataset.raw = "1";
        opt.disabled = true;
        this.encSel.append(opt);
      }
      opt.value = label;
      opt.textContent = label;
      this.encSel.value = label;
      this.encSel.dataset.raw = "1";
    }
    describe(this.encSel);
  }

  setEol(eol: string): void {
    const v = eol.toUpperCase();
    const i = EOL_CHOICES.findIndex((e) => e === v);
    this.eolSel.selectedIndex = i >= 0 ? i : 0;
    describe(this.eolSel);
  }

  setDirty(dirty: boolean): void {
    this.dirtyEl.textContent = dirty ? "● 未保存" : "";
    this.dirtyEl.classList.toggle("visible", dirty);
  }

  /** Show/hide the persistent ⚠ beside the encoding for a decoded window. */
  setInvalidCount(count: number): void {
    if (count > 0) {
      this.invalidEl.textContent = `⚠ ${count}`;
      this.invalidEl.style.display = "";
    } else {
      this.invalidEl.textContent = "";
      this.invalidEl.style.display = "none";
    }
  }

  private showPosition(position: string, details: string, hint: string): void {
    this.position = position;
    const text = position + details;
    this.posEl.hidden = false;
    if (this.posEl.textContent !== text) this.posEl.textContent = text;
    this.posEl.title = text + "\n" + hint + "点击跳转到行或列";
  }

  setPos(line: number, col: number, lines: number, cursors = 1, size?: SelectionSize): void {
    const base = `行 ${line}/${lines} · 列 ${col}`;
    const pos = cursors > 1 ? `${base} · ${cursors} 个光标` : base;
    const extra = size?.units ? ` · 已选 ${size.lines} 行 · 长度 ${size.units}` : "";
    this.showPosition(pos, extra, extra ? "长度按 UTF-16 码元计算，换行计 1。 " : "");
  }

  setReadonly(lines: number, { line, selected, filtered, indexed }: ReadonlyPosition = {}): void {
    if (this.dirtyEl.textContent) this.setDirty(false);
    const total = indexed === undefined ? String(lines) : `约 ${lines}`;
    const pos = line === undefined ? `只读 · 共 ${total} 行` : `只读 · 行 ${line}/${total}`;
    let extra = selected ? ` · 已选 ${selected} 行` : "";
    if (filtered !== undefined) extra += ` · 筛后 ${filtered} 行`;
    if (indexed !== undefined) extra += ` · 已索引 ${indexed} 行`;
    this.showPosition(pos, extra, "显示原始行号，方向键移动，按住 Shift 扩选。 ");
  }

  clear(): void {
    this.setDirty(false);
    this.setInvalidCount(0);
    this.setFollowAvailable(false); // no document => no tail-follow toggle
    this.position = "";
    this.posEl.hidden = true;
    this.posEl.textContent = "";
  }

  /** Dim the bar while a blocking op (open/save/switch) is in flight. */
  setBusy(busy: boolean): void {
    this.root.classList.toggle("busy", busy);
  }
}

function mkSelect(
  cls: string,
  options: readonly string[],
  values?: readonly string[],
): HTMLSelectElement {
  const sel = document.createElement("select");
  sel.className = cls;
  options.forEach((o, i) => {
    const opt = document.createElement("option");
    opt.value = values ? values[i] : o;
    opt.textContent = o;
    sel.append(opt);
  });
  return sel;
}

function mkSpan(cls: string, text: string): HTMLElement {
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = text;
  return s;
}

function describe(select: HTMLSelectElement): void {
  select.title = select.getAttribute("aria-label") + " · " + (select.selectedOptions[0]?.text ?? "");
}

function labeled(text: string, select: HTMLSelectElement): HTMLElement {
  const label = document.createElement("label");
  label.className = "status-field";
  label.append(mkSpan("status-label", text), select);
  select.setAttribute("aria-label", text);
  select.addEventListener("change", () => describe(select));
  describe(select);
  return label;
}
