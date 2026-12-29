import { AlertTracker, alertTsv, isPattern, sameRule, type AlertHost, type AlertScope } from "./alert-model";
import type { AlertHit, AlertRule } from "./ipc";
import type { RecordPoint } from "./recordindex";
import { modes, scopes, type AlertPreset, type AlertSettings } from "./alert-presets";
import { AlertPresetDialog } from "./alert-preset-dialog";
import { AlertBinding } from "./alert-binding";
import { SESSION_DOCS_MAX } from "./session";
import { labels } from "./issuemodel";
import "./alert-view.css";

interface PanelHost extends AlertHost {
  jump(row: AlertHit, point?: RecordPoint): void;
  clearPoint(point: RecordPoint): void;
  remember(id?: string): boolean;
  presetsChanged(): void;
  copy(tsv: string): void;
  export(tsv: string): void;
  focusLog(): void;
}

const ROW_HEIGHT = 26;

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function pointOf(hit: AlertHit): RecordPoint {
  return { column: hit.column, length: hit.length, expected: hit.text.slice(hit.mark[0], hit.mark[1]) };
}

export class AlertPanel {
  readonly root = document.createElement("section");
  readonly tracker: AlertTracker;
  private readonly binding: AlertBinding;
  private sessionWarning = "";
  private edited = false;
  private active = true;
  private expanded = true;
  private selected?: number;
  private presets?: AlertPresetDialog;
  private shown?: AlertHit[];
  private located?: { history: AlertTracker["history"]; line: number; point: RecordPoint; provisional: boolean };
  private readonly mode: HTMLSelectElement;
  private readonly pattern: HTMLInputElement;
  private readonly scope: HTMLSelectElement;
  private readonly list: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly progress: HTMLProgressElement;
  private readonly patternBox: HTMLElement;
  private readonly starts: HTMLButtonElement;
  private readonly remember: HTMLButtonElement;
  private readonly stops: HTMLButtonElement;
  private readonly retry: HTMLButtonElement;
  private readonly word: HTMLButtonElement;
  private readonly sensitive: HTMLButtonElement;

  constructor(id: number, private host: PanelHost) {
    this.root.className = "alert-panel";
    this.root.setAttribute("aria-label", "日志实时提醒");
    this.root.innerHTML = `
      <div class="alert-controls">
        <strong>实时提醒</strong>
        <select class="alert-mode" aria-label="提醒条件"></select>
        <div class="alert-pattern-box" hidden>
          <input type="text" class="alert-pattern" aria-label="提醒内容" spellcheck="false" autocomplete="off">
          <button data-action="case" aria-label="区分大小写" aria-pressed="false" title="区分大小写">Aa</button>
          <button data-action="word" aria-pressed="false" title="全词匹配">全词</button>
        </div>
        <select class="alert-scope" aria-label="开始范围" title="启动时检查的范围，之后持续检查新增行">
        </select>
        <button data-action="presets" title="在本机保存或使用提醒条件">预设…</button>
        <button data-action="start" class="alert-primary">开始提醒</button>
        <button data-action="stop" hidden>停止</button>
        <button data-action="close" aria-label="收起实时提醒" title="收起面板，继续监控 (Esc)">×</button>
      </div>
      <div class="alert-tools">
        <span class="alert-summary" role="status"></span>
        <button data-action="remember" aria-pressed="false" hidden>随会话恢复</button>
        <button data-action="retry" hidden>重试</button>
        <button data-action="latest" title="定位最新一条">最新</button>
        <button data-action="copy" title="复制列表中的预览，附原始行列号">复制预览</button>
        <button data-action="export" title="导出最近 200 条命中预览，UTF-8">导出 TSV</button>
        <button data-action="clear" title="清空累计统计和列表，仅跟踪后续更新">清空</button>
      </div>
      <div class="alert-notice"></div>
      <progress hidden aria-label="扫描日志提醒"></progress>
      <div class="alert-rows" role="listbox" aria-label="命中预览，方向键选择，回车定位，Ctrl+C 复制" tabindex="0" hidden></div>`;
    this.mode = this.root.querySelector(".alert-mode")!;
    this.patternBox = this.root.querySelector(".alert-pattern-box")!;
    this.pattern = this.root.querySelector(".alert-pattern")!;
    this.scope = this.root.querySelector(".alert-scope")!;
    this.list = this.root.querySelector(".alert-rows")!;
    this.notice = this.root.querySelector(".alert-notice")!;
    this.summary = this.root.querySelector(".alert-summary")!;
    this.progress = this.root.querySelector("progress")!;
    this.binding = new AlertBinding(preset => host.remember(preset));
    this.tracker = new AlertTracker(id, { ...host, changed: () => {
      this.binding.refresh(this.tracker);
      this.checkLocation();
      this.refresh();
      this.host.changed();
    } });
    for (const [key, label] of Object.entries(modes)) {
      const option = document.createElement("option");
      option.value = key;
      option.textContent = label;
      this.mode.append(option);
    }
    for (const [value, label] of Object.entries(scopes)) this.scope.append(new Option(label, value));
    this.button("presets", () => this.openPresets());
    this.remember = this.button("remember", () => {
      this.binding.toggle(this.tracker);
      this.refresh();
      this.host.changed();
    });
    this.sensitive = this.button("case", () => this.toggle(this.sensitive));
    this.word = this.button("word", () => this.toggle(this.word));
    this.starts = this.button("start", () => this.start());
    this.stops = this.button("stop", () => this.tracker.stop());
    this.retry = this.button("retry", () => this.tracker.append());
    this.button("clear", () => this.tracker.clear());
    this.button("latest", () => this.choose(0, true));
    this.button("close", () => this.hide());
    this.button("copy", () => host.copy(alertTsv(this.tracker.history.rows)));
    this.button("export", () => host.export(alertTsv(this.tracker.history.rows)));
    this.pattern.addEventListener("input", () => this.edit());
    this.scope.onchange = () => this.edit();
    this.mode.onchange = () => {
      this.edit();
      if (!this.patternBox.hidden) this.pattern.focus();
    };
    this.list.onclick = event => {
      const option = (event.target as Element).closest<HTMLElement>("[data-line]");
      if (option) this.choose(this.tracker.history.rows.findIndex(row => row.line === Number(option.dataset.line)), true);
    };
    this.root.addEventListener("keydown", event => this.key(event));
    this.refresh();
  }

  get open(): boolean { return this.expanded; }

  get batchBlock(): string {
    const t = this.tracker;
    if (t.enabled) return "已有提醒";
    if (t.validating || this.binding.id) return "正在恢复";
    if (t.rule) return "保留已停提醒";
    if (this.edited || t.validationError || this.binding.error) return "保留面板设置";
    return "";
  }

  background(active: boolean): void {
    this.expanded = false;
    this.activate(active);
  }

  /** The coordinator validates once and persists all bindings together. */
  startBatch(preset: AlertPreset, remember: boolean): boolean {
    if (this.batchBlock) return false;
    this.binding.prefer(preset.id);
    this.fill(preset);
    this.tracker.startValidated(preset.rule, preset.scope);
    if (!this.tracker.enabled) return false;
    if (remember && this.binding.preset?.id === preset.id) {
      this.binding.id = preset.id;
      this.refresh();
      this.host.changed();
    }
    return true;
  }

  get rememberedPreset(): string | undefined { return this.binding.id; }

  get bindingError(): string {
    return this.binding.error || (this.binding.id ? this.sessionWarning : "");
  }

  /** A later active-tab change can displace or restore a bound log. A
   * failed background write must not be presented as a successful save. */
  sessionStatus(state: "saved" | "waiting" | "full" | "failed"): void {
    const removed = state === "saved" && this.binding.confirmRemoval();
    const warning = state === "failed" ? "会话写入失败，请检查本机存储。后续保存时会重试"
      : state === "full" ? `会话最多恢复 ${SESSION_DOCS_MAX} 份文件，此日志暂未保存。可将标签移到前面或减少恢复项`
      : state === "waiting" ? "启动后将保存本次选择" : "";
    if (this.sessionWarning === warning && !removed) return;
    this.sessionWarning = warning;
    this.refresh();
    this.host.changed();
  }

  /** Restore silently, even for the active tab. Neither focus nor scrolling
   * belongs to a monitor which the user has not opened this session. */
  restore(id: string, active: boolean): void {
    this.background(active);
    const preset = this.binding.restore(id);
    if (preset) {
      this.fill(preset);
      void this.tracker.start(preset.rule, preset.scope);
    } else this.host.changed();
  }

  presetsChanged(): void {
    this.binding.refresh(this.tracker, true);
    this.refresh();
    this.host.changed();
  }

  private button(name: string, run?: () => void): HTMLButtonElement {
    const el = this.root.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
    if (run) {
      el.type = "button";
      el.onclick = run;
    }
    return el;
  }

  private toggle(button: HTMLButtonElement): void {
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    this.edit();
  }

  private rule(): AlertRule {
    const mode = this.mode.value as AlertRule["mode"];
    return {
      mode, pattern: isPattern(mode) ? this.pattern.value : "",
      caseSensitive: isPattern(mode) && this.sensitive.getAttribute("aria-pressed") === "true",
      word: isPattern(mode) && this.word.getAttribute("aria-pressed") === "true",
    };
  }

  private openPresets(): void {
    if (this.presets || !this.active || this.root.hidden || document.querySelector("dialog[open]")) return;
    this.presets = new AlertPresetDialog(
      { rule: this.rule(), scope: this.scope.value as AlertScope }, this.tracker.enabled, {
        validate: rule => this.host.validate(rule),
        saved: () => this.host.presetsChanged(),
        load: (preset, start) => {
          this.binding.prefer(preset.id);
          this.fill(preset);
          if (start) void this.tracker.start(preset.rule, preset.scope);
          else (this.patternBox.hidden ? this.mode : this.pattern).focus();
        },
        closed: () => { this.presets = undefined; },
      },
    );
    this.presets.open();
  }

  private fill({ rule, scope }: AlertSettings): void {
    this.mode.value = rule.mode;
    this.pattern.value = rule.pattern;
    this.scope.value = scope;
    this.sensitive.setAttribute("aria-pressed", String(rule.caseSensitive));
    this.word.setAttribute("aria-pressed", String(rule.word));
    this.edit();
  }

  private edit(): void {
    this.edited = true;
    this.tracker.validationError = "";
    if (this.binding.error || this.binding.note) {
      this.binding.dismiss();
      this.host.changed();
    }
    this.refresh();
  }

  private start(): void {
    if (!this.starts.disabled) void this.tracker.start(this.rule(), this.scope.value as AlertScope);
  }

  activate(active: boolean): void {
    if (!active) this.presets?.close();
    this.active = active;
    this.root.hidden = !this.expanded || !active;
    if (!this.root.hidden) this.refresh();
  }

  show(seed?: string): void {
    this.expanded = true;
    if (seed) {
      this.edited = true;
      this.mode.value = "literal";
      this.pattern.value = seed;
      this.tracker.validationError = "";
    }
    this.activate(true);
    this.host.changed();
    if (!this.patternBox.hidden) {
      this.pattern.focus();
      this.pattern.select();
    } else if (this.tracker.history.rows.length) this.list.focus();
    else this.mode.focus();
  }

  hide(): void {
    this.presets?.close();
    this.expanded = false;
    this.root.hidden = true;
    this.host.changed();
    if (this.active) this.host.focusLog();
  }

  private clearLocation(): void {
    if (this.located) this.host.clearPoint(this.located.point);
    this.located = undefined;
  }

  /** A final line can lose an anchored match even though the highlighted
   * prefix is unchanged. Reconcile it even when this panel is hidden. */
  private checkLocation(): void {
    const target = this.located;
    if (!target) return;
    const { history, staleTail } = this.tracker;
    if (target.history !== history || target.line === staleTail) return this.clearLocation();
    if (!target.provisional) return;
    const hit = history.rows.find(row => row.line === target.line);
    const p = target.point;
    if (!hit || hit.column !== p.column || hit.length !== p.length || pointOf(hit).expected !== p.expected) {
      this.clearLocation();
    } else target.provisional = hit.line === history.first;
  }

  destroy(): void {
    this.presets?.close();
    this.clearLocation();
    this.tracker.destroy();
    this.root.remove();
  }

  private refresh(): void {
    if (this.root.hidden) return;
    const t = this.tracker;
    const { rows, matched, skipped, invalid } = t.history;
    const draft = this.rule();
    const unchanged = t.enabled && t.rule && t.scope === this.scope.value && sameRule(t.rule, draft);
    this.patternBox.hidden = !isPattern(draft.mode);
    this.pattern.placeholder = draft.mode === "regex" ? "单行正则，如 ERROR|超时" : "输入关键词";
    this.starts.disabled = t.validating || !!unchanged;
    setText(this.starts, t.validating ? "检查中…" : !t.enabled ? "开始提醒" : unchanged ? "提醒中" : "应用并重置");
    this.starts.title = t.enabled && !unchanged ? "应用新条件并重新统计" : "按所选范围开始统计，之后持续检查更新";
    this.stops.hidden = !t.enabled && !t.validating;
    this.button("presets").disabled = t.validating;
    const saved = this.binding.preset;
    this.remember.hidden = !saved;
    if (saved) {
      this.remember.disabled = t.validating;
      const bound = !!this.binding.id;
      this.remember.setAttribute("aria-pressed", String(bound));
      this.remember.title = bound ? `取消恢复“${saved.name}”，本次提醒继续`
        : `重开此标签或恢复会话时，自动启用“${saved.name}”并重新统计`;
      if (bound && this.sessionWarning) this.remember.title = this.sessionWarning + "。点击取消恢复";
      setText(this.remember, !bound ? "随会话恢复" : this.sessionWarning ? "恢复未保存" : "✓ 随会话恢复");
    }
    this.retry.hidden = !t.error || !t.enabled;
    for (const action of ["copy", "export", "latest"]) this.button(action).disabled = !rows.length;
    const waiting = t.scanning && t.progress?.waiting;
    const largeScan = t.scanning && !waiting && (t.progress?.total ?? 0) >= 1024 * 1024;
    this.button("clear").disabled = !(matched || skipped || invalid || largeScan);
    const preview = matched > rows.length ? ` · 显示最近 ${rows.length} 条` : "";
    const label = t.enabled ? (waiting ? "排队中" : largeScan ? "扫描中" : "监控中") : t.rule ? "已停止" : "未开启";
    setText(this.summary, !t.rule ? "首次开启请选择范围" : `${label} · 命中 ${matched.toLocaleString()} 行${preview}`);
    const rule = t.rule;
    this.summary.title = rule ? `${modes[rule.mode]} ${rule.pattern} · 每行取首处匹配，按行号倒序显示` : "";
    this.progress.hidden = !largeScan;
    if (!this.progress.hidden && t.progress) {
      this.progress.max = t.progress.total;
      this.progress.value = t.progress.bytes;
    }
    const warning = [
      t.validationError, t.error, this.bindingError,
      skipped ? `跳过 ${skipped.toLocaleString()} 条超过 8 MiB 的记录` : "",
      invalid ? "部分字符解码异常" : "",
    ].filter(Boolean);
    this.notice.classList.toggle("alert-error", !!warning.length);
    if (t.enabled && !unchanged && rule) warning.push(`仍按原条件提醒（${modes[rule.mode]}${rule.pattern ? " " + rule.pattern : ""}）`);
    if (this.binding.note) warning.push(this.binding.note);
    if (t.staleTail) warning.push("停止后末行已更新，旧预览仅定位到行");
    if (t.note) warning.push(t.note);
    setText(this.notice, warning.join(" · "));
    if (this.shown !== rows) this.render(rows);
  }

  private option(row: AlertHit): HTMLElement {
    const item = document.createElement("div");
    item.setAttribute("role", "option");
    item.dataset.line = String(row.line);
    item.dataset.level = row.level ?? "pattern";
    item.id = `alert-${this.tracker.docId}-${row.line}`;
    const line = document.createElement("span");
    line.textContent = `${row.line}:${row.column}`;
    const level = document.createElement("b");
    level.textContent = row.level ? labels[row.level] : "匹配";
    const code = document.createElement("code");
    const mark = document.createElement("mark");
    const [from, to] = row.mark;
    mark.textContent = row.text.slice(from, to);
    // Keep the match visible in narrow panels, even when a 500-byte
    // backend preview ends at the far end of a very long line.
    const before = row.text.slice(0, from);
    const lead = Array.from(before);
    code.append(lead.length > 14 ? "…" + lead.slice(-14).join("") : before, mark, row.text.slice(to));
    item.append(line, level, code);
    item.title = `第 ${row.line} 行，第 ${row.column} 列\n${row.text}`;
    return item;
  }

  private render(rows: AlertHit[]): void {
    const old = this.shown ?? [];
    const offset = this.list.scrollTop;
    const focused = document.activeElement === this.list;
    const oldIndex = old.findIndex(r => r.line === this.selected);
    const firstVisible = old[Math.floor(offset / ROW_HEIGHT)]?.line;
    this.shown = rows;
    if (!rows.length) {
      this.list.replaceChildren();
      this.list.removeAttribute("aria-activedescendant");
      this.list.hidden = true;
      this.selected = undefined;
      if (focused) (this.patternBox.hidden ? this.mode : this.pattern).focus();
      return;
    }
    this.list.hidden = false;
    const found = rows.findIndex(r => r.line === this.selected);
    const follow = oldIndex === 0 && !offset && !focused;
    const active = found < 0 || follow ? 0 : found;
    this.selected = rows[active].line;
    const width = rows.reduce((n, hit) => Math.max(n, String(hit.line).length + String(hit.column).length + 1), 5);
    this.list.style.setProperty("--alert-coordinates", width + "ch");

    // Completed hits keep object identity and order. Only add new hits and
    // replace the provisional row, leaving the rest of the list attached.
    const keep = new Set(rows);
    const existing = new Map<AlertHit, Element>();
    const items = Array.from(this.list.children);
    old.forEach((hit, i) => {
      if (keep.has(hit)) existing.set(hit, items[i]);
      else items[i].remove();
    });
    let next = this.list.firstElementChild;
    const added = document.createDocumentFragment();
    rows.forEach((row, index) => {
      let item = existing.get(row);
      if (item) {
        if (added.firstChild) this.list.insertBefore(added, next);
        next = item.nextElementSibling;
      } else {
        item = this.option(row);
        added.append(item);
      }
      const selected = String(index === active);
      if (item.getAttribute("aria-selected") !== selected) item.setAttribute("aria-selected", selected);
      if (index === active && this.list.getAttribute("aria-activedescendant") !== item.id) {
        this.list.setAttribute("aria-activedescendant", item.id);
      }
    });
    if (added.firstChild) this.list.append(added);

    const anchor = rows.findIndex(r => r.line === firstVisible);
    if (anchor >= 0 && (offset > 0 || focused)) this.list.scrollTop = anchor * ROW_HEIGHT + offset % ROW_HEIGHT;
    else if (offset > 0 && anchor < 0) this.list.scrollTop = 0;
  }

  private choose(index: number, reveal: boolean): void {
    const rows = this.tracker.history.rows;
    const hit = rows[index];
    if (!hit) return;
    const option = this.list.children[index] as HTMLElement;
    this.list.querySelector('[aria-selected="true"]')?.setAttribute("aria-selected", "false");
    option.setAttribute("aria-selected", "true");
    this.list.setAttribute("aria-activedescendant", option.id);
    this.selected = hit.line;
    this.list.focus({ preventScroll: true });
    option.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (reveal) this.locate(hit);
  }

  /** An overview action may target a collapsed panel or an expired preview. */
  locate(hit: AlertHit): void {
    const { history, staleTail } = this.tracker;
    if (!history.rows.includes(hit)) return;
    if (hit.line === staleTail) {
      this.clearLocation();
      this.host.jump(hit);
    } else {
      const point = pointOf(hit);
      this.located = { history, line: hit.line, point, provisional: hit.line === history.first };
      this.host.jump(hit, point);
    }
  }

  private key(e: KeyboardEvent): void {
    if (e.isComposing || e.defaultPrevented || e.altKey) return;
    if (e.key === "Escape") this.hide();
    else if (e.key === "Enter" && e.target === this.pattern) this.start();
    else if (e.target === this.list) {
      const rows = this.tracker.history.rows;
      const index = rows.findIndex(r => r.line === this.selected);
      if (index < 0) return;
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() !== "c") return;
        this.host.copy(alertTsv([rows[index]]));
      } else {
        const page = Math.max(1, Math.floor(this.list.clientHeight / ROW_HEIGHT) - 1);
        switch (e.key) {
          case "Enter": this.choose(index, true); break;
          case "Home": this.choose(0, false); break;
          case "End": this.choose(rows.length - 1, false); break;
          case "ArrowDown": this.choose(Math.min(index+1, rows.length - 1), false); break;
          case "ArrowUp": this.choose(Math.max(0, index-1), false); break;
          case "PageDown": this.choose(Math.min(index+page, rows.length - 1), false); break;
          case "PageUp": this.choose(Math.max(0, index-page), false); break;
          default: return;
        }
      }
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
}
