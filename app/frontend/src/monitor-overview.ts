import { ALERT_LIMIT, alertError } from "./alert-model";
import { combinedAlerts, describeMonitor, monitorRows, summaryTsv, type MonitorEntry, type MonitorFilter,
  type MonitorOrder, type MonitorRow } from "./monitor-report";
import { formatSavedAt, humanSize } from "./recovery";
import { MonitorBatch, type BatchRun, type PrepareAlerts } from "./monitor-batch";
import "./monitor-overview.css";

export type MonitorAction = "open" | "latest" | "change" | "follow" | "alerts";
interface OverviewHost {
  read(): MonitorEntry[];
  add(): void;
  batch: BatchRun;
  prepare: PrepareAlerts;
  go(row: MonitorRow, action: MonitorAction): void;
  copy(tsv: string): Promise<void>;
  export(tsv: string): Promise<string | undefined>;
}

function set(node: Element, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function coord(row: MonitorRow): string {
  return row.latest ? `第 ${row.latest.line.toLocaleString()} 行 · ${row.latest.text}` : "";
}

/** Work from the in-memory tab state only. Freeze captures the visible data,
 * including the preview arrays which the alert tracker replaces on append. */
export class MonitorOverview {
  readonly root = document.createElement("dialog");
  private readonly list: HTMLElement;
  private readonly query: HTMLInputElement;
  private readonly filter: HTMLSelectElement;
  private readonly order: HTMLSelectElement;
  private readonly feedback: HTMLElement;
  private readonly items = new Map<number, HTMLElement>();
  private all: MonitorRow[] = [];
  private shown: MonitorRow[] = [];
  private selected?: number;
  private pickAgain = false;
  private frozen = false;
  private busy = false;
  private batch?: MonitorBatch;
  private closed = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private host: OverviewHost) {
    const root = this.root;
    root.className = "monitor-overview";
    root.setAttribute("aria-label", "日志监控总览");
    root.innerHTML = `
      <header>
        <strong>日志监控总览</strong>
        <button data-mo="freeze" aria-pressed="false" title="只固定当前总览，后台监控和提醒继续运行">固定画面</button>
        <button data-mo="batch">批量操作…</button>
        <button data-mo="add">添加日志…</button>
        <button data-mo="close" aria-label="关闭总览" title="关闭 (Esc)">×</button>
      </header>
      <div class="mo-search">
        <input type="search" autocomplete="off" spellcheck="false" aria-label="搜索监控日志"
          placeholder="搜索路径、提醒条件、最近命中或状态">
        <select class="mo-filter" aria-label="筛选监控日志">
          <option value="all">全部日志</option><option value="hits">有命中</option>
          <option value="problems">有异常</option><option value="paused">已暂停</option>
          <option value="changes">暂停后有更新</option><option value="unarmed">未开提醒</option>
        </select>
        <select class="mo-order" aria-label="日志排序">
          <option value="tabs">标签顺序</option><option value="hits">命中最多</option>
          <option value="modified">最近修改</option><option value="name">文件名</option>
        </select>
        <button data-mo="reset">重置</button>
      </div>
      <div class="mo-stats"></div>
      <div class="mo-head"><span>日志 / 所在目录</span><span>跟随 / 更新</span>
        <span>提醒 / 最近命中</span><span>命中行数</span></div>
      <div class="mo-list" role="listbox" aria-label="正在监控的日志" tabindex="0"></div>
      <div class="mo-empty"></div>
      <div class="mo-detail">
        <strong></strong><span></span><code></code><div></div>
      </div>
      <div class="mo-actions">
        <button data-mo="open" title="切换到选中日志 (Enter)">打开日志</button>
        <button data-mo="latest" title="暂停跟随，定位画面中的最近命中">定位最近命中</button>
        <button data-mo="change">首处更新</button>
        <button data-mo="follow">恢复跟随</button>
        <button data-mo="alerts">设置提醒…</button>
      </div>
      <footer>
        <small>仅包含筛选结果。总览含完整路径，预览另含每份日志最近 ${ALERT_LIMIT} 条命中原文片段。</small>
        <button data-mo="copy">复制总览</button>
        <button data-mo="export">导出命中 TSV…</button>
      </footer>
      <div class="mo-feedback" role="status"></div>`;
    this.query = root.querySelector("input")!;
    this.filter = root.querySelector(".mo-filter")!;
    this.order = root.querySelector(".mo-order")!;
    this.list = root.querySelector(".mo-list")!;
    this.feedback = root.querySelector(".mo-feedback")!;
    root.oncancel = event => { event.preventDefault(); this.close(); };
    root.onclose = () => this.close();
    this.button("close").onclick = () => this.close();
    this.button("add").onclick = () => { this.close(); this.host.add(); };
    this.button("freeze").onclick = () => {
      this.frozen = !this.frozen;
      this.button("freeze").setAttribute("aria-pressed", String(this.frozen));
      set(this.button("freeze"), this.frozen ? "继续刷新" : "固定画面");
      this.refresh();
    };
    this.button("batch").onclick = () => {
      if (this.batch || this.frozen) return;
      this.batch = new MonitorBatch(this.shown, this.host.batch, this.host.prepare, message => {
        this.batch = undefined;
        if (this.closed) return;
        this.refresh();
        if (message) this.message(message);
      });
      this.batch.open();
    };
    this.button("reset").onclick = () => {
      this.query.value = "";
      this.filter.value = "all";
      this.order.value = "tabs";
      this.render(true);
      this.query.focus();
    };
    this.query.oninput = this.filter.onchange = this.order.onchange = () => this.render(true);
    for (const action of ["open", "latest", "change", "follow", "alerts"] as const) {
      this.button(action).onclick = () => this.go(action);
    }
    this.button("copy").onclick = () => void this.output(false);
    this.button("export").onclick = () => void this.output(true);
    this.list.onclick = event => {
      const el = (event.target as Element).closest<HTMLElement>("[role=option]");
      if (!el) return;
      this.select(Number(el.dataset.id));
      this.list.focus({ preventScroll: true });
    };
    this.list.ondblclick = event => {
      const el = (event.target as Element).closest<HTMLElement>("[role=option]");
      if (el && Number(el.dataset.id) === this.selected) this.go("open");
    };
    this.list.onkeydown = this.query.onkeydown = event => this.key(event);
  }

  private button(name: string): HTMLButtonElement {
    return this.root.querySelector(`[data-mo="${name}"]`)!;
  }

  open(): void {
    if (this.closed || this.timer !== undefined) return;
    document.body.append(this.root);
    this.refresh();
    if (this.root.showModal) this.root.showModal();
    else this.root.setAttribute("open", "");
    this.query.focus();
    this.reveal();
    window.addEventListener("resize", this.resized);
    this.timer = setInterval(() => {
      if (!this.batch && !this.frozen && !this.root.matches(":active")) this.refresh();
    }, 800);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.batch?.close();
    window.removeEventListener("resize", this.resized);
    if (this.root.open) this.root.close?.();
    this.root.remove();
  }

  private refresh(): void {
    if (!this.frozen) this.all = this.host.read().map(describeMonitor);
    this.render(false);
  }

  private render(input: boolean): void {
    if (input) this.message("");
    const rows = this.shown = monitorRows(this.all, this.query.value, this.filter.value as MonitorFilter,
      this.order.value as MonitorOrder);
    const stale = this.selected !== undefined && !rows.some(r => r.id === this.selected);
    if (input) this.pickAgain = false;
    if (stale && !input) {
      // Never silently redirect the action buttons to a different file.
      this.pickAgain = true;
      this.message("所选日志已离开当前列表，请重新选择");
    }
    if (stale || this.selected === undefined) {
      this.selected = this.pickAgain ? undefined : rows.find(r => r.active)?.id ?? rows[0]?.id;
    }
    const count = rows.reduce((n, row) => n + row.hits, 0);
    const total = rows.reduce((n, row) => n + (row.alerts?.rows.length ?? 0), 0);
    const state = this.frozen ? "画面已固定，后台继续监控" : "实时";
    set(this.root.querySelector(".mo-stats")!, [state, `显示 ${rows.length} / ${this.all.length} 份`,
      `命中 ${count.toLocaleString()} 行`, `暂停后有更新 ${rows.filter(r => r.changes).length} 份`,
      `异常 ${rows.filter(r => r.problemText).length} 份`].join("　"));
    this.button("export").disabled = this.busy || !total;
    this.button("export").title = `导出当前画面的 ${total.toLocaleString()} 条预览，含完整日志路径`;
    this.button("copy").disabled = this.busy || !rows.length;
    this.button("batch").disabled = this.busy || !rows.length || this.frozen;
    this.button("batch").title = this.frozen ? "请先继续刷新" : "批量暂停、恢复跟随或启用提醒预设";
    const empty = this.root.querySelector<HTMLElement>(".mo-empty")!;
    this.list.hidden = !rows.length;
    empty.hidden = !!rows.length;
    set(empty, this.all.length ? "没有符合条件的日志，请检查搜索词或重置筛选。" : "还没有监控日志。点击「添加日志」可一次选择多份文件。");

    const keep = new Set(rows.map(row => row.id));
    const top = this.list.scrollTop;
    const prev = this.items.get(this.selected ?? -1);
    const offset = prev?.offsetTop;
    const visible = offset !== undefined && offset >= top && offset < top + this.list.clientHeight;
    for (const [id, el] of this.items) {
      if (!keep.has(id)) { el.remove(); this.items.delete(id); }
    }
    rows.forEach((row, i) => {
      let el = this.items.get(row.id);
      if (!el) {
        el = document.createElement("div");
        el.setAttribute("role", "option");
        el.dataset.id = String(row.id);
        el.id = "mo-log-" + row.id;
        el.innerHTML = `<div><b></b><span dir="rtl"><bdi></bdi></span></div><div><b></b><span></span></div>
          <div><b></b><code></code></div><div><b></b><span></span></div>`;
        this.items.set(row.id, el);
      }
      const current = this.list.children.item(i);
      if (current !== el) this.list.insertBefore(el, current);
      const [file, status, rule, count] = Array.from(el.children);
      const note = row.problemText || row.delta || humanSize(row.size);
      const time = row.modified ? formatSavedAt(row.modified) : "";
      set(file.children[0], row.name);
      set(file.children[1].children[0], row.folder);
      set(status.children[0], row.state);
      set(status.children[1], note);
      set(rule.children[0], row.condition);
      set(rule.children[1], coord(row) || (row.alerts ? "暂无命中" : row.encoding));
      set(count.children[0], row.alerts ? row.hits.toLocaleString() : "—");
      set(count.children[1], row.alerts?.waiting ? "排队中" : row.alerts?.scanning ? "扫描中" : time.slice(11));
      el.classList.toggle("mo-warning", !!row.problemText);
      el.classList.toggle("mo-delta", !!row.changes);
      el.classList.toggle("mo-hits", !!row.hits);
      el.classList.toggle("mo-active", row.active);
      if (el.title !== row.path) el.title = row.path;
    });
    if (visible && prev && offset !== undefined) this.list.scrollTop = top + prev.offsetTop - offset;
    this.select(this.selected);
    if (input) this.reveal();
  }

  private select(id?: number): void {
    this.selected = id;
    if (id !== undefined && this.pickAgain) {
      this.pickAgain = false;
      this.message("");
    }
    const row = this.shown.find(r => r.id === id);
    for (const [key, el] of this.items) {
      const chosen = String(key === id);
      if (el.getAttribute("aria-selected") !== chosen) el.setAttribute("aria-selected", chosen);
    }
    if (row) {
      const next = "mo-log-" + row.id;
      if (this.list.getAttribute("aria-activedescendant") !== next) this.list.setAttribute("aria-activedescendant", next);
    } else this.list.removeAttribute("aria-activedescendant");
    const detail = this.root.querySelector<HTMLElement>(".mo-detail")!;
    detail.hidden = !row;
    this.button("open").disabled = this.button("alerts").disabled = !row;
    this.button("latest").disabled = !row?.latest;
    this.button("change").disabled = !row?.changes;
    this.button("follow").disabled = !row || row.mode === "follow";
    set(this.button("follow"), row?.mode === "browse" ? "开启跟随" : "恢复跟随");
    if (!row) return;
    const { changes } = row;
    const info = [row.encoding, humanSize(row.size), `已索引 ${row.lines.toLocaleString()} 行`,
      row.modified && "修改于 " + formatSavedAt(row.modified),
      changes && `暂停后 +${humanSize(changes.bytes)}，从第 ${changes.first.toLocaleString()} 行开始`,
    ].filter(Boolean).join(" · ");
    set(detail.children[0], row.path);
    set(detail.children[1], info);
    set(detail.children[2], [row.condition, coord(row)].filter(Boolean).join("　"));
    set(detail.children[3], row.problemText);
  }

  private readonly resized = () => this.reveal();

  private reveal(): void {
    if (this.selected !== undefined) this.items.get(this.selected)?.scrollIntoView?.({ block: "nearest" });
  }

  private key(e: KeyboardEvent): void {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !this.shown.length) return;
    const search = e.target === this.query;
    const index = this.shown.findIndex(r => r.id === this.selected);
    let next = index;
    switch (e.key) {
      case "Enter": e.preventDefault(); this.go("open"); return;
      case "ArrowDown": next += Number(!search); break;
      case "ArrowUp": next -= 1; break;
      case "Home": if (search) return; next = 0; break;
      case "End": if (search) return; next = this.shown.length - 1; break;
      default: return;
    }
    e.preventDefault();
    this.list.focus({ preventScroll: true });
    this.select(this.shown[Math.max(0, Math.min(next, this.shown.length - 1))].id);
    this.reveal();
  }

  private go(action: MonitorAction): void {
    const row = this.shown.find(r => r.id === this.selected);
    if (!row || this.closed) return;
    const entry = this.host.read().find(e => e.id === row.id && e.path === row.path);
    if (!entry || (action === "latest" && (!row.latest || !entry.alerts?.rows.includes(row.latest))) ||
        (action === "change" && (!row.changeOrigin || row.changeOrigin !== entry.changes)) ||
        (action === "follow" && entry.mode !== row.mode)) {
      this.message(this.frozen ? "该记录已变化，请继续刷新后重新选择" : "该记录已变化，请重新选择", true);
      this.refresh();
      return;
    }
    this.close();
    this.host.go(row, action);
  }

  private message(text: string, error = false): void {
    set(this.feedback, text);
    this.feedback.classList.toggle("mo-warning", error);
  }

  private async output(save: boolean): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = true;
    this.button("batch").disabled = this.button("copy").disabled = this.button("export").disabled = true;
    this.message("");
    const rows = this.shown;
    try {
      if (save) {
        const name = await this.host.export(combinedAlerts(rows));
        if (name) this.message(`已导出至 ${name}`);
      } else {
        await this.host.copy(summaryTsv(rows));
        this.message(`已复制 ${rows.length} 份日志的总览`);
      }
    } catch (error) {
      this.message(alertError(error), true);
    } finally {
      this.busy = false;
      if (!this.closed) this.render(false);
    }
  }
}
