import type { Excursions } from "./can-limits";
import { frameAt, compactNumber } from "./can-trace-data";
import { excess, excessText, orderExcursions, type LimitOrder, type LimitQuery } from "./can-limit-order";
import { excursionPageText } from "./can-limit-export";
import "./can-limit-list.css";

const PAGE = 50;
type Destination = "lo" | "peak" | "hi" | "zoom" | "source";

interface ListHost {
  binary: boolean;
  format?: string;
  active(): boolean;
  show(index: number, destination: Destination): void;
  export(order: LimitOrder): void;
}

const template = `
  <header>
    <h2 id="tl-heading">越界段列表</h2>
    <span class="tr-identity"></span>
    <button data-list="close" aria-label="关闭越界段列表" title="关闭（Esc）">×</button>
  </header>
  <div class="tl-filters">
    <select name="side" aria-label="越界方向">
      <option value="all">全部方向</option><option value="below">低于下限</option><option value="above">高于上限</option>
    </select>
    <select name="clock" aria-label="首末跨度状态">
      <option value="all">全部时间状态</option><option value="valid">时长有效</option><option value="issue">时长不可用</option>
    </select>
    <label>排序<select name="sort">
      <option value="ordinal">原段号</option><option value="excess">超限幅度</option><option value="peak">极值</option>
      <option value="elapsed">首末跨度</option><option value="frames">连续帧数</option>
    </select></label>
    <button data-list="direction"></button>
    <span class="tl-totals" role="status"></span>
  </div>
  <div class="tl-scroll">
    <table role="grid" tabindex="0" aria-label="匹配的越界段" aria-describedby="tl-help">
      <thead><tr>
        <th data-key="ordinal">段号</th><th>方向</th>
        <th data-key="frames">连续帧数</th><th data-key="elapsed">首末跨度 (ms)</th>
        <th data-key="peak">极值</th><th data-key="excess" title="下限减去最低值，或最高值减去上限">超限幅度</th>
        <th>起始</th><th>极值</th><th>结束</th>
      </tr></thead>
      <tbody></tbody>
    </table>
    <div class="tl-empty" hidden></div>
  </div>
  <div class="tl-pages">
    <button data-list="prev">上一页</button>
    <input name="page" inputmode="numeric" aria-label="越界列表页码">
    <span class="tl-pages-of"></span>
    <button data-list="next">下一页</button>
    <span class="tl-position"></span>
    <button data-list="copy">复制本页</button>
    <button data-list="save" title="按列表顺序导出全部匹配的段，包含其他页"></button>
  </div>
  <footer>
    <small class="tr-tip" id="tl-help" role="status"></small>
    <button data-list="lo">起点</button>
    <button data-list="peak">极值</button>
    <button data-list="hi">终点</button>
    <button data-list="zoom">放大此段</button>
    <button data-list="source"></button>
  </footer>`;

const help = "↑ ↓ 选择，双击或回车在图中查看极值";
const number = (n: number) => n.toLocaleString();

export class LimitList {
  private root = document.createElement("dialog");
  private grid: HTMLTableElement;
  private page: HTMLInputElement;
  private job?: AbortController;
  private order?: LimitOrder;
  private selected = -1;
  private first = -1;
  private anchor: number;

  constructor(
    parent: HTMLElement, private report: Excursions, current: number,
    private query: LimitQuery, private host: ListHost,
  ) {
    this.anchor = current;
    const root = this.root;
    root.className = "can-limit-list";
    root.setAttribute("aria-labelledby", "tl-heading");
    root.innerHTML = template;
    this.grid = this.get("table");
    this.page = this.get("[name=page]");
    const { lower, upper } = report.limits;
    const { field, span } = report.range;
    const identity = this.get(".tr-identity");
    identity.title = identity.textContent = [
      (field.label + " " + field.unit).trim(), lower !== undefined ? "下限 " + lower : "",
      upper !== undefined ? "上限 " + upper : "", `组内第 ${number(span.lo + 1)}–${number(span.hi + 1)} 帧`,
    ].filter(Boolean).join(" · ");
    for (const th of Array.from(this.grid.tHead!.rows[0].cells).slice(-3)) {
      th.textContent += host.binary ? "帧号" : "行号";
    }
    this.button("save").hidden = !host.format;
    this.button("save").textContent = `导出匹配 ${host.format?.toUpperCase() ?? ""}…`;
    this.button("source").textContent = host.binary ? "选中极值帧" : "定位极值行";
    this.button("close").onclick = () => this.close();
    root.oncancel = e => { e.preventDefault(); this.close(); };
    root.onclose = () => this.close();
    for (const name of ["side", "clock", "sort"] as const) {
      const box = this.get<HTMLSelectElement>(`[name=${name}]`);
      box.value = query[name];
      box.onchange = () => {
        Object.assign(query, { [name]: box.value });
        if (name === "sort") query.desc = query.sort !== "ordinal";
        void this.refresh();
      };
    }
    for (const th of this.grid.querySelectorAll<HTMLElement>("th[data-key]")) {
      const key = th.dataset.key as LimitQuery["sort"];
      const button = document.createElement("button");
      button.textContent = th.textContent;
      button.onclick = () => {
        query.desc = query.sort === key ? !query.desc : key !== "ordinal";
        query.sort = key;
        this.get<HTMLSelectElement>("[name=sort]").value = key;
        void this.refresh();
      };
      th.replaceChildren(button);
    }
    this.button("direction").onclick = () => { query.desc = !query.desc; void this.refresh(); };
    this.button("prev").onclick = () => this.select(this.first - PAGE);
    this.button("next").onclick = () => this.select(this.first + PAGE);
    this.page.onchange = () => this.jump();
    this.page.onkeydown = e => {
      if (e.isComposing || e.key !== "Enter") return;
      e.preventDefault();
      if (this.jump()) this.grid.focus({ preventScroll: true });
    };
    this.button("copy").onclick = () => void this.copy();
    this.button("save").onclick = () => {
      if (!this.order?.count || !this.host.active()) return;
      const order = this.order;
      this.close();
      host.export(order);
    };
    for (const action of ["lo", "peak", "hi", "zoom", "source"] as const) {
      this.button(action).onclick = () => this.show(action);
    }
    this.grid.onkeydown = e => this.key(e);
    parent.append(root);
    if (root.showModal) root.showModal();
    else root.open = true;
    this.grid.focus({ preventScroll: true });
    void this.refresh(true);
  }

  close() {
    this.job?.abort();
    this.order = undefined;
    if (!this.root.isConnected) return;
    this.root.close?.();
    this.root.remove();
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private button(name: string): HTMLButtonElement { return this.get(`[data-list=${name}]`); }
  private tell(message: string) { this.get(".tr-tip").textContent = message; }
  private index(position: number) { return this.order?.indices?.[position] ?? position; }

  private async refresh(follow = false) {
    this.job?.abort();
    const controller = this.job = new AbortController();
    const { query, report, grid } = this;
    this.order = undefined;
    this.first = this.selected = -1;
    this.button("direction").textContent = query.desc ? "↓ 降序" : "↑ 升序";
    for (const th of grid.querySelectorAll<HTMLElement>("th[data-key]")) {
      if (th.dataset.key === query.sort) th.setAttribute("aria-sort", query.desc ? "descending" : "ascending");
      else th.removeAttribute("aria-sort");
    }
    grid.setAttribute("aria-busy", "true");
    grid.removeAttribute("aria-activedescendant");
    grid.tBodies[0].replaceChildren();
    const totals = this.get(".tl-totals"), empty = this.get(".tl-empty");
    totals.textContent = "正在整理越界段…";
    empty.hidden = true;
    this.controls(0);
    this.tell(help);
    try {
      const order = await orderExcursions(report, query, controller.signal);
      if (controller.signal.aborted) return;
      if (!this.host.active()) return this.close();
      this.order = order;
      totals.textContent = `匹配 ${number(order.count)} / ${number(report.count)} 段 · ${number(order.frames)} 帧`;
      if (order.count) {
        const pos = follow ? order.indices?.indexOf(this.anchor) ?? this.anchor : 0;
        this.select(Math.max(0, pos));
      } else {
        empty.hidden = false;
        empty.textContent = "没有匹配的越界段，请调整方向或时间状态";
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      totals.textContent = "无法整理列表";
      empty.hidden = false;
      empty.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      if (!controller.signal.aborted) grid.setAttribute("aria-busy", "false");
    }
  }

  private controls(count: number) {
    for (const name of ["lo", "peak", "hi", "zoom", "source", "copy", "save"]) this.button(name).disabled = !count;
    this.button("prev").disabled = this.first <= 0;
    this.button("next").disabled = !count || this.first + PAGE >= count;
    this.page.disabled = !count;
    this.page.value = String(count ? 1 + this.first / PAGE : 0);
    this.get(".tl-pages-of").textContent = "/ " + number(Math.ceil(count / PAGE)) + " 页";
    this.get(".tl-position").textContent = count ? `第 ${number(this.selected + 1)} 项 · 原第 ${number(this.anchor + 1)} 段` : "";
  }

  private row(position: number) {
    const index = this.index(position), run = this.report.at(index);
    const { group, values } = this.report.range;
    const { lo, hi, peak, below, elapsed, issue } = run;
    const value = values[peak], delta = excess(this.report, run);
    const row = document.createElement("tr");
    row.id = "tl-row-" + position;
    row.className = below ? "tl-below" : "tl-above";
    row.setAttribute("aria-selected", "false");
    const cell = (s: string, title?: string) => {
      const td = row.insertCell();
      td.textContent = s;
      if (title) td.title = title;
    };
    cell(String(index + 1));
    cell(below ? "低于下限" : "高于上限");
    cell(String(hi - lo + 1));
    if (elapsed === undefined) cell(issue ?? "不可用");
    else cell(compactNumber(elapsed, 12), String(elapsed));
    cell(compactNumber(value, 12), String(value));
    cell(Number.isFinite(delta) ? compactNumber(delta, 12) : excessText(delta), excessText(delta));
    for (const at of [lo, peak, hi]) cell(String(frameAt(group, at).lineNumber), `组内第 ${at + 1} 帧`);
    row.onclick = () => { this.grid.focus({ preventScroll: true }); this.select(position); };
    row.ondblclick = () => { this.select(position); this.show("peak"); };
    return row;
  }

  private select(position: number) {
    if (!this.order?.count) return;
    const { count } = this.order;
    const i = this.selected = Math.max(0, Math.min(count - 1, position));
    this.anchor = this.index(i);
    const first = Math.floor(i / PAGE) * PAGE;
    const body = this.grid.tBodies[0];
    if (first !== this.first) {
      this.first = first;
      body.replaceChildren(...Array.from({ length: Math.min(PAGE, count - first) }, (_, j) => this.row(first + j)));
    }
    body.querySelector("[aria-selected=true]")?.setAttribute("aria-selected", "false");
    const row = body.rows[i - first];
    row.setAttribute("aria-selected", "true");
    this.grid.setAttribute("aria-activedescendant", row.id);
    const scroller = this.get(".tl-scroll");
    const top = row.offsetTop - this.grid.tHead!.offsetHeight;
    const bottom = row.offsetTop + row.offsetHeight - scroller.clientHeight;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (bottom > scroller.scrollTop) scroller.scrollTop = bottom;
    this.controls(count);
    this.tell(help);
  }

  private jump() {
    if (!this.order?.count) return false;
    const n = Number(this.page.value), pages = Math.ceil(this.order.count / PAGE);
    if (Number.isInteger(n) && n >= 1 && n <= pages) {
      this.select((n - 1) * PAGE);
      return true;
    }
    this.page.value = String(this.first / PAGE + 1);
    this.tell(`请输入 1 至 ${pages} 的页码`);
    return false;
  }

  private show(destination: Destination) {
    if (!this.order?.count || !this.host.active()) return;
    this.close();
    this.host.show(this.anchor, destination);
  }

  private key(e: KeyboardEvent) {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || !this.order?.count) return;
    const positions: Record<string, number> = {
      ArrowUp: this.selected - 1, ArrowDown: this.selected + 1, Home: 0, End: this.order.count - 1,
      PageUp: this.selected - PAGE, PageDown: this.selected + PAGE,
    };
    if (e.key === "Enter") this.show("peak");
    else if (typeof positions[e.key] === "number") this.select(positions[e.key]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  private async copy() {
    if (!this.order?.count || !this.host.active()) return;
    const order = this.order, first = this.first;
    const page = Array.from({ length: Math.min(PAGE, order.count - first) }, (_, j) => this.index(first + j));
    const current = () => order === this.order && first === this.first && this.root.isConnected;
    try {
      await navigator.clipboard.writeText(excursionPageText(this.report, page, this.host.binary));
      if (current()) this.tell(`已复制本页 ${page.length} 段及检查条件`);
    } catch {
      if (current()) this.tell("剪贴板不可用");
    }
  }
}
