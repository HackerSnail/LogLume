import { FrameComparison } from "./can-compare";
import { counterBounds, counterLabels, readCounter, scanCounter,
  type CounterFilter, type CounterRange, type CounterReport } from "./can-counter";
import { counterText } from "./can-counter-export";
import { declaredSignal } from "./can-limit-dbc";
import { pager, pageSize, ReportGrid } from "./can-report-grid";
import { compactNumber, fullSpan } from "./can-trace-data";
import { IpcError, type DbcInfo } from "./ipc";
import "./can-counter.css";

interface CounterHost {
  binary: boolean;
  dbc?: DbcInfo;
  active(): boolean;
  range(): CounterRange;
  format(): string | undefined;
  show(at: number, action: "view" | "zoom" | "source"): void;
  export(report: CounterReport, indices: Uint32Array): void;
}

const template = `
  <header>
    <h2 id="tc-heading">计数器连续性</h2>
    <span class="tr-identity"></span>
    <button data-list="close" aria-label="关闭计数器检查" title="关闭（Esc）">×</button>
  </header>
  <div class="tc-settings">
    <div class="tc-byte" hidden>
      <label title="位 0 是字节最低位">起始位<input name="offset" value="0" inputmode="numeric"></label>
      <label>位宽<input name="width" value="8" inputmode="numeric"></label>
      <button data-list="low">低 4 位</button>
      <button data-list="high">高 4 位</button>
      <button data-list="byte">整字节</button>
    </div>
    <div class="tc-dbc" hidden>
      <span role="status"></span><button data-list="use" hidden>按位宽填入</button>
    </div>
    <div class="tc-form">
      <label title="允许的最小计数值">起始值<input name="start" value="0" autocomplete="off"></label>
      <label title="从起始值开始，一圈内的计数值总数">模数<input name="modulus" value="256" inputmode="numeric" autocomplete="off"></label>
      <label title="每帧应增加的数值。填 -1 降序计数">步长<input name="step" value="1" autocomplete="off"></label>
      <label title="填入后遇到超时、缺时间或倒退时从当前帧重新计数">最大间隔<input name="gap" placeholder="不限" inputmode="decimal">ms</label>
      <select name="scope" aria-label="计数检查范围"><option value="group">全组</option><option value="span">当前区间</option></select>
      <button data-list="run">检查</button>
      <button data-list="stop" hidden>停止</button>
    </div>
    <p class="tc-rule"></p>
  </div>
  <div class="tl-filters">
    <select name="events" aria-label="计数结果筛选" disabled></select>
    <span class="tc-summary" role="status"></span>
  </div>
  <div class="tl-scroll">
    <table role="grid" aria-label="计数器检查结果" aria-describedby="tc-help" tabindex="0">
      <thead><tr>
        <th>当前</th><th>状态</th><th>上一值</th><th>期望值</th><th>当前值</th>
        <th title="仅在步长为 1 或 -1 的跳号处计算，最多算一圈">跳过值数</th><th>上一</th><th>间隔 (ms)</th><th>时间说明</th>
      </tr></thead>
      <tbody></tbody>
    </table>
    <div class="tl-empty" role="status"></div>
  </div>
  ${pager("计数检查")}
  <footer>
    <small id="tc-help" class="tr-tip" role="status"></small>
    <button data-list="pair">对照两帧…</button>
    <button data-list="previous">上一帧</button>
    <button data-list="view">当前帧</button>
    <button data-list="zoom">放大附近</button>
    <button data-list="source"></button>
  </footer>`;

const filters: [CounterFilter, string][] = [
  ["issues", "异常与中断"], ["mismatch", "跳号或重复"], ["jump", "跳号"], ["repeat", "重复"],
  ["outside", "超出范围"], ["missing", "缺值"], ["gap", "时间中断"], ["wrap", "正常回绕"],
  ["start", "起始"], ["ok", "正常递进"], ["all", "全部帧"],
];

const help = "↑ ↓ 选择，双击或回车在图中查看当前帧";
const n = (value: number) => value.toLocaleString();
const describe = (error: unknown) => error instanceof IpcError ? error.zh : error instanceof Error ? error.message : String(error);

export class CounterView {
  private root = document.createElement("dialog");
  private pages: ReportGrid;
  private filter: HTMLSelectElement;
  private scope: HTMLSelectElement;
  private report?: CounterReport;
  private matches?: Uint32Array;
  private job?: AbortController;
  private pair?: FrameComparison;
  private byte: boolean;
  private initialized = false;
  private changed = false;
  private version = 0;

  constructor(private parent: HTMLElement, private host: CounterHost) {
    const { field } = host.range();
    const root = this.root;
    root.className = "can-report can-counter";
    root.setAttribute("aria-labelledby", "tc-heading");
    root.innerHTML = template;
    const identity = this.get(".tr-identity");
    identity.title = identity.textContent = field.label + (field.signal === undefined ? "" : " · DBC 整数原始值");
    this.byte = field.byte !== undefined;
    this.get(".tc-byte").hidden = !this.byte;
    this.get(".tc-dbc").hidden = this.byte || !host.dbc;
    if (!this.byte) {
      this.input("modulus").value = "";
      this.input("modulus").placeholder = host.dbc ? "读取中" : "必填";
    }
    this.pages = new ReportGrid(root, {
      id: "tc", row: pos => this.row(pos), open: () => this.show("view"),
      changed: pos => this.select(pos), tell: msg => this.tell(msg),
    });
    this.scope = this.get("[name=scope]");
    this.filter = this.get("[name=events]");
    this.filter.append(...filters.map(([key, label]) => new Option(label, key)));
    this.filter.onchange = () => void this.filterRows();
    this.scope.onchange = () => this.reset();
    for (const input of root.querySelectorAll<HTMLInputElement>(".tc-settings input")) {
      input.oninput = () => {
        if (input.name === "start" || input.name === "modulus") this.changed = true;
        this.reset();
      };
      input.onkeydown = e => {
        if (e.isComposing || e.key !== "Enter") return;
        e.preventDefault();
        void this.run();
      };
    }
    for (const [key, offset, width] of [["low", 0, 4], ["high", 4, 4], ["byte", 0, 8]] as const) {
      this.button(key).onclick = () => {
        this.input("offset").value = String(offset);
        this.input("width").value = String(width);
        this.fill(0n, 1n << BigInt(width));
      };
    }
    for (const i of [0, 6]) this.pages.table.tHead!.rows[0].cells[i].textContent += host.binary ? "帧号" : "行号";
    this.button("source").textContent = host.binary ? "选中原帧" : "定位原文";
    this.button("close").onclick = () => this.close();
    this.button("run").onclick = () => void this.run();
    this.button("stop").onclick = () => { this.reset("已停止计数检查"); this.button("run").focus(); };
    this.button("copy").onclick = () => void this.copy();
    this.button("save").onclick = () => {
      if (!host.active() || !this.report || !this.matches?.length) return;
      this.close();
      host.export(this.report, this.matches);
    };
    this.button("pair").onclick = () => this.compare();
    for (const action of ["previous", "view", "zoom", "source"] as const) {
      this.button(action).onclick = () => this.show(action);
    }
    root.oncancel = e => { e.preventDefault(); this.close(); };
    root.onclose = () => { if (!root.open) this.close(); };
    root.onkeydown = e => e.stopPropagation();
    this.reset();
  }

  open() {
    if (this.root.open || !this.host.active()) return;
    const format = this.host.format();
    this.button("save").hidden = !format;
    this.button("save").textContent = `导出匹配 ${format?.toUpperCase() ?? ""}…`;
    this.parent.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.open = true;
    if (!this.initialized) void this.prepare();
    (this.matches?.length ? this.pages.table : this.button("run")).focus({ preventScroll: true });
  }

  close() {
    this.version++;
    this.pair?.close();
    if (this.job) this.reset("已停止计数检查");
    if (!this.root.isConnected) return;
    if (this.root.close) this.root.close();
    else this.root.open = false;
    this.root.remove();
  }

  private get<T extends HTMLElement = HTMLElement>(s: string): T { return this.root.querySelector<T>(s)!; }
  private button(key: string): HTMLButtonElement { return this.get(`[data-list=${key}]`); }
  private input(key: string): HTMLInputElement { return this.get(`[name=${key}]`); }
  private tell(message: string) { this.get(".tr-tip").textContent = message; }

  private async prepare() {
    if (this.byte || !this.host.dbc) return;
    this.input("modulus").placeholder = "读取中";
    const version = ++this.version;
    const note = this.get(".tc-dbc span");
    note.textContent = "正在读取 DBC 位宽…";
    try {
      const signal = await declaredSignal(this.host.dbc, this.host.range());
      if (version !== this.version || !this.host.active()) return;
      const { start, modulus } = counterBounds(signal);
      note.textContent = `DBC 第 ${signal.line} 行 · ${signal.length} 位${signal.kind === "i" ? "有" : "无"}符号 · ${start} ～ ${start + modulus - 1n}`;
      const use = this.button("use");
      use.hidden = false;
      use.onclick = () => this.fill(start, modulus);
      if (!this.changed && !this.report && !this.job) this.fill(start, modulus);
      this.initialized = true;
    } catch (e) {
      if (version === this.version) note.textContent = `无法读取位宽（${describe(e)}），请核对计数范围`;
    } finally {
      if (version === this.version) this.input("modulus").placeholder = "必填";
    }
  }

  private fill(start: bigint, modulus: bigint) {
    this.input("start").value = String(start);
    this.input("modulus").value = String(modulus);
    this.reset();
  }

  private settings() {
    const read = (key: string) => this.input(key).value;
    return readCounter({
      start: read("start"), modulus: read("modulus"), step: read("step"), maxGapMs: read("gap"),
      ...(this.byte ? { offset: read("offset"), width: read("width") } : {}),
    });
  }

  private busy(on: boolean) {
    const run = this.button("run"), stop = this.button("stop");
    const focus = document.activeElement === (on ? run : stop);
    run.hidden = on;
    stop.hidden = !on;
    if (focus) (on ? stop : run).focus();
    this.pages.table.setAttribute("aria-busy", String(on));
  }

  private reset(message = "请核对计数范围和步长，再点「检查」") {
    this.job?.abort();
    this.job = undefined;
    this.report = this.matches = undefined;
    this.pages.reset(0);
    this.busy(false);
    this.filter.disabled = true;
    this.filter.value = "issues";
    for (const [i, [, label]] of filters.entries()) this.filter.options[i].textContent = label;
    this.get(".tc-summary").textContent = "";
    for (const key of ["start", "modulus", "step"]) {
      const input = this.input(key);
      input.style.width = Math.max(10, Math.min(24, input.value.length + 3)) + "ch";
    }
    const rule = this.get(".tc-rule");
    try {
      const { start, modulus } = this.settings();
      rule.textContent = `计数范围 ${start} ～ ${start + modulus - 1n}。只比较已筛选的同组帧，缺值和超出范围会断开。跳号可能来自复位或筛选。`;
      rule.classList.remove("tl-warn");
    } catch (e) {
      const waiting = !this.byte && !this.changed && !this.input("modulus").value;
      rule.textContent = waiting ? "请根据原始值的位宽和实际协议确认起始值、模数与步长。" : describe(e);
      rule.classList.toggle("tl-warn", !waiting);
    }
    this.empty(message);
  }

  private empty(message: string) {
    const label = this.get(".tl-empty");
    label.textContent = message;
    label.hidden = !message;
  }

  private async run() {
    if (!this.host.active() || this.job) return;
    this.reset("正在检查计数器…");
    const job = this.job = new AbortController();
    this.busy(true);
    try {
      const settings = this.settings();
      const { group, field, span } = this.host.range();
      const range = { group, field, span: this.scope.value === "group" ? fullSpan(group.rows.length) : span };
      const report = await scanCounter(range, settings, job.signal);
      if (job.signal.aborted) return;
      if (!this.host.active()) return this.close();
      this.report = report;
      const t = report.totals;
      this.get(".tc-summary").textContent = [
        `组内 ${n(range.span.lo + 1)}–${n(range.span.hi + 1)} 帧`,
        `比较 ${n(report.compared)} 次`, `回绕 ${n(t.wrap)}`, `跳号 ${n(t.jump)}`, `重复 ${n(t.repeat)}`,
        `缺值 ${n(t.missing)}`, `超范围 ${n(t.outside)}`, `时间中断 ${n(t.gap)}`,
      ].join(" · ");
      for (const [i, [key, label]] of filters.entries()) {
        this.filter.options[i].textContent = `${label} (${n(report.count(key))})`;
      }
      this.filter.disabled = false;
      this.job = undefined;
      await this.filterRows();
    } catch (e) {
      if (!job.signal.aborted) this.reset(describe(e));
    }
  }

  private async filterRows() {
    const { report } = this;
    if (!report || !this.host.active()) return;
    this.job?.abort();
    const job = this.job = new AbortController();
    this.matches = undefined;
    this.pages.reset(0);
    this.empty("正在筛选…");
    this.busy(true);
    try {
      const filter = this.filter.value as CounterFilter;
      const indices = await report.select(filter, job.signal);
      if (job.signal.aborted) return;
      if (!this.host.active()) return this.close();
      this.matches = indices;
      this.pages.reset(indices.length);
      this.empty(indices.length ? "" : filter !== "issues" ? "没有匹配的帧" : report.compared
        ? "已比较的相邻帧均符合步长。切换到「全部帧」查看正常序列。"
        : "没有可比较的相邻帧，请扩大检查范围");
    } catch (e) {
      if (!job.signal.aborted) this.empty(describe(e));
    } finally {
      if (job === this.job) {
        this.job = undefined;
        this.busy(false);
      }
    }
  }

  private row(position: number) {
    const index = this.matches![position];
    const { kind, frame, before, previous, value, expected, skipped, ms, clock } = this.report!.at(index);
    const row = document.createElement("tr");
    row.dataset.kind = kind;
    for (const item of [frame.lineNumber, counterLabels[kind], previous, expected, value, skipped, before?.lineNumber,
      compactNumber(ms, 12), clock]) {
      row.insertCell().textContent = item === undefined ? "—" : String(item);
    }
    row.cells[0].title = `组内第 ${index + 1} 帧`;
    if (Number.isFinite(ms)) row.cells[7].title = String(ms);
    return row;
  }

  private select(position: number) {
    const index = this.matches?.[position];
    const valid = index !== undefined && !!this.report;
    for (const name of ["view", "zoom", "source", "save", "copy"]) this.button(name).disabled = !valid;
    this.button("previous").disabled = this.button("pair").disabled = !valid || index === this.report?.range.span.lo;
    this.get(".tl-position").textContent = valid ? `第 ${n(position + 1)} 项 · 组内第 ${n(index + 1)} 帧` : "";
    this.tell(help);
  }

  private show(action: "view" | "zoom" | "source" | "previous") {
    const index = this.matches?.[this.pages.selected];
    if (!this.host.active() || !this.report || index === undefined) return;
    if (action === "previous" && index === this.report.range.span.lo) return;
    this.close();
    if (action === "previous") this.host.show(index - 1, "view");
    else this.host.show(index, action);
  }

  private compare() {
    const index = this.matches?.[this.pages.selected];
    if (!this.host.active() || !this.report || index === undefined) return;
    const { before, frame } = this.report.at(index);
    if (!before) return;
    this.pair?.close();
    this.pair = new FrameComparison({
      a: before, b: frame, binary: this.host.binary,
      current: () => this.root.open && this.host.active(),
      closed: () => { this.pair = undefined; },
    });
  }

  private async copy() {
    const { matches, report, version } = this;
    if (!report || !matches?.length || !this.host.active()) return;
    const first = this.pages.first;
    const rows = matches.subarray(first, first + pageSize);
    const current = () => this.version === version && this.matches === matches && this.pages.first === first;
    try {
      await navigator.clipboard.writeText(counterText(report, rows, this.host.binary));
      if (current()) this.tell(`已复制本页 ${rows.length} 帧与计数条件`);
    } catch {
      if (current()) this.tell("剪贴板不可用");
    }
  }
}
