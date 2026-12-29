import { kindLabel } from "./canseries";
import { IpcError, type DbcInfo } from "./ipc";
import { exportTrace, traceText, type TraceFile, type TraceRange } from "./can-trace-export";
import { collectGroup, compactNumber, frameAt, fullSpan, readValues, slideSpan, timeDelta, zoomSpan,
  type Group, type Span, type TraceSeries, type TraceSource } from "./can-trace-data";
import { TraceLane } from "./can-trace-lane";
import type { Excursions } from "./can-limits";
import type { LimitOrder } from "./can-limit-order";
import { LimitPanel } from "./can-limit-view";
import { exportExcursions } from "./can-limit-export";
import { isCounter } from "./can-counter";
import { exportCounter } from "./can-counter-export";
import { CounterView } from "./can-counter-view";
import type { WriteProgress } from "./parser-export";
import "./can-trace.css";

export interface TraceHost extends TraceSource {
  field?: string;
  binary: boolean;
  file?: TraceFile;
  dbc?: DbcInfo;
  current(): boolean;
  reveal(row: number): void;
  closed(): void;
}

const template = `
  <header><h2 id="trace-heading">报文趋势图</h2><span class="tr-identity"></span>
    <button data-do="close" title="关闭（Esc）" aria-label="关闭趋势图">×</button>
  </header>
  <div class="tr-wait" role="status">正在整理同组报文…</div>
  <section hidden>
    <div class="tr-toolbar">
      <label class="tr-choice">主读数<select name="field"></select></label>
      <button data-do="swap" title="交换上下图，保留选帧和参考，清除主读数越界检查" aria-label="交换主读数和对照读数" hidden>⇄</button>
      <label class="tr-choice">对照<select name="compare" aria-label="对照读数"><option value="">无</option></select></label>
      <label>横轴<select name="axis"><option value="time">相对时间 (ms)</option><option value="index">组内帧序号</option></select></label>
      <label><input type="checkbox" name="step">阶梯线</label>
    </div>
    <div class="tr-about"><span class="tr-source"></span><span class="tr-dual-hint" hidden> 纵轴独立，横轴和光标同步。越界只检查主读数。</span></div>
    <fieldset>
      <div class="tr-lane tr-primary"></div>
      <div class="tr-lane tr-secondary" hidden></div>
      <div class="tr-chartbar">
        <span class="tr-window"></span>
        <button data-do="prev" title="向前平移半个区间">上一段</button>
        <button data-do="next" title="向后平移半个区间">下一段</button>
        <button data-do="out" title="以当前帧为中心缩小（−）" aria-label="缩小区间">−</button>
        <button data-do="in" title="以当前帧为中心放大（+）" aria-label="放大区间">+</button>
        <button data-do="reset" title="查看全组（0）">全组</button>
      </div>
      <div class="tr-limits" hidden></div>
      <div class="tr-reading">
        <div class="tr-cursor">
          <button data-do="left" aria-label="上一帧">‹</button>
          <input name="cursor" aria-label="组内帧序号，回车定位读数" inputmode="numeric">
          <span class="tr-of"></span>
          <button data-do="right" aria-label="下一帧">›</button>
          <span class="tr-time"></span>
          <div class="tr-values">
            <strong class="tr-value"></strong>
            <strong class="tr-other-value" hidden></strong>
          </div>
        </div>
        <div class="tr-compare"><button data-do="pin" title="与当前帧对比（空格）">设为参考</button>
          <span class="tr-ref"></span>
        </div>
      </div>
    </fieldset>
  </section>
  <footer>
    <small class="tr-tip" role="status">单击选帧，拖动选区放大，方向键逐帧移动</small>
    <div class="tr-output" hidden>
      <select name="format" aria-label="区间导出格式"><option value="csv">CSV</option><option value="tsv">TSV</option></select>
      <button data-do="export" title="逐帧导出当前可见区间，保留缺值行与参考帧差值">导出区间…</button>
    </div>
    <button data-do="stop" hidden>停止导出</button>
    <button data-do="copy" hidden>复制读数</button>
    <button data-do="reveal" hidden></button>
  </footer>`;

export class TraceView {
  private readonly root = document.createElement("dialog");
  private readonly mainLane: TraceLane;
  private readonly altLane: TraceLane;
  private readonly compareSelect: HTMLSelectElement;
  private readonly scope: HTMLFieldSetElement;
  private readonly select: HTMLSelectElement;
  private readonly axis: HTMLSelectElement;
  private readonly step: HTMLInputElement;
  private readonly input: HTMLInputElement;
  private readonly limits: LimitPanel;
  private counter?: CounterView;
  private resize?: ResizeObserver;
  private pending = 0;
  private job = new AbortController();
  private group!: Group;
  private primary!: TraceSeries;
  private comparison?: TraceSeries;
  private span!: Span;
  private cursor = 0;
  private pin?: number;
  private dragging?: { at: number; x: number; pointerId: number; lane: TraceLane };
  private writing?: AbortController;
  private committing = false;
  private done = false;

  constructor(private readonly host: TraceHost) {
    this.root.className = "can-trace";
    this.root.setAttribute("aria-labelledby", "trace-heading");
    this.root.innerHTML = template;
    const lane = (selector: string, primary: boolean) =>
      new TraceLane(this.get(selector), primary, i => this.line(i), i => this.seek(i));
    this.mainLane = lane(".tr-primary", true);
    this.altLane = lane(".tr-secondary", false);
    this.compareSelect = this.get("[name=compare]");
    this.scope = this.get("fieldset");
    this.select = this.get("[name=field]");
    this.axis = this.get("[name=axis]");
    this.step = this.get("[name=step]");
    this.input = this.get("[name=cursor]");
    this.limits = new LimitPanel(this.get(".tr-limits"), this.button("limits"), {
      binary: host.binary, dbc: host.dbc, canExport: !!host.file, active: () => this.active,
      range: () => ({ group: this.group, ...this.primary, span: this.span }),
      cursor: () => this.cursor, seek: index => this.seek(index),
      zoom: (span, peak) => { this.cursor = peak; this.setSpan(span); },
      mark: overlay => {
        this.mainLane.chart?.limits(overlay);
        // Carry just the selected time range across. Units can be different.
        this.altLane.chart?.limits(overlay?.selected ? { ...overlay, limits: {} } : undefined);
      },
      reveal: () => this.reveal(),
      format: () => this.get<HTMLSelectElement>("[name=format]").value,
      export: (report, order) => void this.exportRange(report, order),
    });
    const f = host.index.rows[host.selected];
    const label = [`CAN${f.channel}`, f.canIdHex, kindLabel(f), f.msgName].filter(Boolean).join(" · ");
    const identity = this.get(".tr-identity");
    identity.title = identity.textContent = label;
    this.select.onchange = () => {
      if (this.select.value === this.compareSelect.value) this.compareSelect.value = this.primary?.field.key ?? "";
      void this.changeField();
    };
    this.compareSelect.onchange = () => void this.changeField();
    this.action("swap", () => {
      if (!this.active || !this.comparison) return;
      this.select.value = this.comparison.field.key;
      this.compareSelect.value = this.primary.field.key;
      void this.changeField();
    });
    this.axis.onchange = this.step.onchange = () => this.repaint();
    this.action("close", () => this.close());
    this.action("left", () => this.seek(this.cursor - 1));
    this.action("right", () => this.seek(this.cursor + 1));
    this.action("prev", () => this.slide(-1));
    this.action("next", () => this.slide(1));
    this.action("in", () => this.zoom(.5));
    this.action("out", () => this.zoom(2));
    this.action("reset", () => this.setSpan(fullSpan(host.count)));
    this.action("reveal", () => this.reveal());
    this.action("copy", () => void this.copy());
    this.action("counter", () => this.checkCounter());
    this.action("export", () => void this.exportRange());
    this.action("stop", () => {
      if (!this.writing || this.committing) return;
      this.writing.abort();
      this.button("stop").disabled = true;
      this.get(".tr-tip").textContent = "正在停止导出…";
    });
    this.action("pin", () => this.togglePin());
    this.input.onchange = () => this.jump();
    this.input.onkeydown = event => {
      if (event.isComposing || event.key !== "Enter") return;
      event.preventDefault();
      this.jump();
      this.mainLane.plot.focus();
    };
    this.pointer(this.mainLane);
    this.pointer(this.altLane);
    this.root.oncancel = e => { e.preventDefault(); if (!this.committing) this.close(); };
    this.root.onclose = () => this.close();
    document.body.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.open = true;
    void this.prepare();
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.counter?.close();
    this.limits.clear();
    if (!this.committing) this.writing?.abort();
    this.job.abort();
    cancelAnimationFrame(this.pending);
    this.resize?.disconnect();
    this.root.close?.();
    this.root.remove();
    this.host.closed();
  }

  private get<T extends Element = HTMLElement>(s: string): T {
    return this.root.querySelector<T>(s)!;
  }
  private button(name: string) { return this.get<HTMLButtonElement>(`[data-do="${name}"]`); }
  private action(name: string, fn: () => void) { this.button(name).onclick = fn; }
  private get active() { return !this.done && !this.writing && !!this.mainLane.chart && this.host.current(); }

  private feedback(text: string): void {
    const status = this.get(".tr-wait");
    status.textContent = text;
    status.hidden = !text;
  }

  private async prepare(): Promise<void> {
    try {
      const group = await collectGroup(this.host, this.job.signal);
      if (this.done || !this.host.current()) return this.close();
      this.group = group;
      this.cursor = group.cursor;
      this.span = fullSpan(this.host.count);
      const signals = document.createElement("optgroup"), bytes = document.createElement("optgroup");
      signals.label = "DBC 物理值";
      bytes.label = "原始字节（从 0 开始）";
      this.select.append(signals, bytes);
      for (const c of group.channels) {
        const list = c.signal !== undefined ? signals : c.byte !== undefined ? bytes : this.select;
        list.append(new Option(c.label + (c.unit ? " (" + c.unit + ")" : ""), c.key));
      }
      if (!signals.childElementCount) signals.remove();
      if (!bytes.childElementCount) bytes.remove();
      this.select.value = group.channels.find(c => c.key === this.host.field)?.key ??
        (signals.childElementCount || bytes.childElementCount ? group.channels[0].key : "dlc");
      for (const child of this.select.children) this.compareSelect.append(child.cloneNode(true));
      this.compareSelect.value = "";
      if (group.timeIssue) {
        this.axis.value = "index";
        this.axis.options[0].disabled = true;
      }
      this.get(".tr-of").textContent = "/ " + this.host.count.toLocaleString();
      this.get(".tr-source").textContent = (group.timeIssue ? group.timeIssue + "，使用帧序号。" : "") +
        "仅含打开时通过筛选的同组帧。缺值处断开，区间统计忽略缺值。";
      this.get("section").hidden = false;
      if (typeof ResizeObserver === "function") {
        this.resize = new ResizeObserver(() => this.repaint());
        this.resize.observe(this.mainLane.plot);
        this.resize.observe(this.altLane.plot);
      }
      await this.changeField();
      if (!this.done && !this.scope.disabled) this.mainLane.plot.focus({ preventScroll: true });
    } catch (e) {
      if (!this.done) this.feedback(String(e));
    }
  }

  private async changeField(): Promise<void> {
    const key = this.select.value;
    if (this.compareSelect.value === key) this.compareSelect.value = "";
    const other = this.compareSelect.value;
    for (const option of this.compareSelect.options) option.disabled = option.value === key;
    if (key !== this.primary?.field.key) {
      this.limits.clear();
      this.counter?.close();
      this.counter = undefined;
    }
    this.job.abort();
    const job = this.job = new AbortController();
    this.dragging = undefined;
    this.mainLane.clear();
    this.altLane.clear();
    this.button("swap").hidden = this.get(".tr-dual-hint").hidden = !other;
    this.root.classList.toggle("tr-dual", !!other);
    this.get(".tr-tip").textContent = "单击选帧，拖动选区放大，方向键逐帧移动";
    this.scope.disabled = this.scope.hidden = true;
    this.get(".tr-output").hidden = this.button("reveal").hidden = this.button("copy").hidden = true;
    this.root.setAttribute("aria-busy", "true");
    const read = async (name: string): Promise<TraceSeries> => {
      // Reuse at most the two current arrays. Swapping plots requires no
      // payload scan and changing one selector leaves the other data intact.
      if (this.primary?.field.key === name) return this.primary;
      if (this.comparison?.field.key === name) return this.comparison;
      const field = this.group.channels.find(c => c.key === name)!;
      this.feedback("正在读取 " + field.label + "…");
      return { field, values: await readValues(this.group, field, job.signal) };
    };
    try {
      const main = await read(key);
      if (job.signal.aborted) return;
      const compare = other ? await read(other) : undefined;
      if (job.signal.aborted) return;
      if (!this.host.current()) return this.close();
      this.primary = main;
      this.button("counter").hidden = !isCounter(main.field);
      this.comparison = compare;
      this.scope.hidden = this.scope.disabled = false;
      this.get(".tr-output").hidden = !this.host.file;
      this.button("copy").hidden = this.button("reveal").hidden = false;
      this.feedback("");
      this.draw();
    } catch (e) {
      if (!job.signal.aborted) this.feedback(String(e));
    } finally {
      if (!job.signal.aborted) this.root.setAttribute("aria-busy", "false");
    }
  }

  private repaint(): void {
    if (this.pending || !this.active) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      if (this.active) this.draw();
    });
  }

  private draw(): void {
    const { lo, hi } = this.span;
    const time = this.axis.value === "time", step = this.step.checked;
    const { axis } = this.mainLane.draw(this.group, this.primary, this.span, time, step, !!this.comparison);
    if (this.comparison) this.altLane.draw(this.group, this.comparison, this.span, time, step, true);
    this.limits.paint();
    const unit = axis.timed ? "相对时间 (ms)" : "组内帧序号";
    this.get(".tr-window").textContent = `${unit} · 第 ${(lo + 1).toLocaleString()}–${(hi + 1).toLocaleString()} 帧`;
    this.button("prev").disabled = lo === 0;
    this.button("next").disabled = hi === this.host.count - 1;
    this.button("in").disabled = hi - lo < 2;
    this.button("out").disabled = this.button("reset").disabled = hi - lo + 1 === this.host.count;
    this.readout();
  }

  private line(i: number): string {
    return `第 ${frameAt(this.group, i).lineNumber.toLocaleString()} ${this.host.binary ? "帧" : "行"}`;
  }

  private readout(): void {
    const i = this.cursor;
    const current = frameAt(this.group, i);
    this.input.value = String(i + 1);
    this.button("left").disabled = i === 0;
    this.button("right").disabled = i === this.host.count - 1;
    const reading = this.mainLane.read(this.group, this.primary, i, this.pin);
    const value = this.get(".tr-value"), other = this.get(".tr-other-value");
    value.title = value.textContent = this.comparison ? `${this.primary.field.label}  ${reading}` : reading;
    other.hidden = !this.comparison;
    other.title = other.textContent = this.comparison
      ? `${this.comparison.field.label}  ${this.altLane.read(this.group, this.comparison, i, this.pin)}` : "";
    const ts = current.timestampMs;
    this.get(".tr-time").textContent = ts === undefined ? "缺时间戳" : `${ts} ms`;
    this.button("reveal").textContent = (this.host.binary ? "选中" : "定位") + this.line(i);
    const pin = this.button("pin");
    pin.setAttribute("aria-pressed", String(this.pin !== undefined));
    pin.textContent = this.pin === undefined ? "设为参考" : "清除参考";
    const ref = this.get(".tr-ref");
    if (this.pin === undefined) {
      ref.textContent = "设置参考帧后可测量时间差和读数变化";
    } else {
      const before = frameAt(this.group, this.pin).timestampMs;
      const ms = timeDelta(ts, before);
      const delta = ({ field, values }: TraceSeries) => {
        const label = this.comparison ? field.label : "值";
        return `Δ${label} ${compactNumber(values[i] - values[this.pin!], 10)} ${field.unit}`.trimEnd();
      };
      ref.textContent = `参考组内第 ${this.pin + 1} 帧 · Δt ${compactNumber(ms, 10)} ms · ${delta(this.primary)}` +
        (this.comparison ? " · " + delta(this.comparison) : "");
    }
  }

  private togglePin(): void {
    if (!this.active) return;
    this.pin = this.pin === undefined ? this.cursor : undefined;
    this.readout();
  }

  private seek(next: number): void {
    if (!this.active) return;
    this.cursor = Math.min(this.host.count - 1, Math.max(0, next));
    const { lo, hi } = this.span;
    if (this.cursor < lo || this.cursor > hi) {
      this.setSpan(slideSpan(this.span, this.host.count, this.cursor - Math.floor((lo + hi) / 2)));
    } else this.readout();
  }

  private jump(): void {
    const n = Number(this.input.value.trim());
    if (Number.isSafeInteger(n) && n >= 1 && n <= this.host.count) this.seek(n - 1);
    else {
      this.input.value = String(this.cursor + 1);
      this.get(".tr-tip").textContent = `请输入 1 至 ${this.host.count} 的组内帧序号`;
    }
  }

  private slide(direction: number): void {
    const n = this.span.hi - this.span.lo + 1;
    this.setSpan(slideSpan(this.span, this.host.count, direction * Math.ceil(n / 2)));
  }

  private setSpan(span: Span): void {
    if (!this.active) return;
    this.span = span;
    this.cursor = Math.min(span.hi, Math.max(span.lo, this.cursor));
    this.draw();
  }

  private zoom(factor: number, anchor = this.cursor): void {
    this.setSpan(zoomSpan(this.span, this.host.count, anchor, factor));
  }

  private reveal(): void {
    if (!this.active) return;
    const row = this.group.rows[this.cursor];
    this.close();
    this.host.reveal(row);
  }

  private range(): TraceRange {
    return { group: this.group, ...this.primary, compare: this.comparison, span: this.span, pin: this.pin };
  }

  private checkCounter() {
    if (!this.active || !isCounter(this.primary.field)) return;
    const { file, binary, dbc } = this.host;
    this.counter ??= new CounterView(this.root, {
      binary, dbc, active: () => this.active, range: () => this.range(),
      format: () => file ? this.get<HTMLSelectElement>("[name=format]").value : undefined,
      show: (index, action) => {
        if (!this.active) return;
        if (action === "zoom") {
          this.cursor = index;
          this.setSpan({ lo: Math.max(0, index - 8), hi: Math.min(this.host.count - 1, index + 8) });
        } else this.seek(index);
        if (action === "source") this.reveal();
        else this.mainLane.plot.focus({ preventScroll: true });
      },
      export: (report, indices) => {
        if (file) void this.write(indices.length, "帧", "计数检查结果", (format, signal, progress) =>
          exportCounter(file, report, indices, format, signal, progress));
      },
    });
    this.counter.open();
  }

  private async exportRange(report?: Excursions, order?: LimitOrder): Promise<void> {
    const file = this.host.file;
    if (!file || !this.active) return;
    const range = this.range();
    const count = order?.count ?? report?.count ?? range.span.hi - range.span.lo + 1;
    return this.write(count, report ? "段" : "帧", report ? "符合条件的越界段" : "当前区间",
      (format, signal, progress) => report
        ? exportExcursions(file, report, format, signal, progress, order)
        : exportTrace(file, range, format, signal, progress));
  }

  private async write(
    total: number, unit: string, label: string,
    writer: (format: "csv" | "tsv", signal: AbortSignal, progress: WriteProgress) => Promise<number | null>,
  ): Promise<void> {
    if (!this.active) return;
    const count = total.toLocaleString();
    const format = this.get<HTMLSelectElement>("[name=format]").value === "tsv" ? "tsv" : "csv";
    const job = this.writing = new AbortController();
    const section = this.get("section");
    const tip = this.get(".tr-tip"), stop = this.button("stop");
    const controls = this.get(".tr-output");
    section.inert = true;
    controls.hidden = this.button("copy").hidden = this.button("reveal").hidden = true;
    stop.disabled = stop.hidden = false;
    stop.focus({ preventScroll: true });
    tip.textContent = `选择保存位置，导出${label}（${count} ${unit}）…`;
    try {
      const progress = (n: number, committing: boolean) => {
        if (!this.host.current()) { job.abort(); return; }
        this.committing = committing;
        this.button("close").disabled = committing;
        stop.hidden = committing;
        tip.textContent = committing ? "正在保存导出文件…" : `正在导出 ${n.toLocaleString()} / ${count} ${unit}`;
      };
      const written = await writer(format, job.signal, progress);
      tip.textContent = written === null ? "已取消导出" : `已导出 ${written.toLocaleString()} ${unit} ${format.toUpperCase()}`;
    } catch (e) {
      tip.textContent = job.signal.aborted ? "已停止导出，未保存文件" :
        e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
    } finally {
      this.writing = undefined;
      this.committing = false;
      if (!this.done) {
        section.inert = false;
        stop.hidden = true;
        this.button("close").disabled = false;
        controls.hidden = this.button("copy").hidden = this.button("reveal").hidden = false;
        this.button("export").focus({ preventScroll: true });
        this.repaint();
      }
    }
  }

  private async copy(): Promise<void> {
    if (!this.active) return;
    const pair = this.pin !== undefined && this.pin !== this.cursor;
    const text = traceText(this.range(), this.cursor, this.host.binary);
    try {
      await navigator.clipboard.writeText(text);
      this.get(".tr-tip").textContent = pair ? "已复制参考帧和当前读数" : "已复制当前读数";
    } catch { this.get(".tr-tip").textContent = "剪贴板不可用"; }
  }

  private key(e: KeyboardEvent): void {
    if (!this.active || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const step = e.shiftKey ? 10 : 1;
    switch (e.key) {
      case "ArrowUp": case "ArrowRight": this.seek(this.cursor + step); break;
      case "ArrowDown": case "ArrowLeft": this.seek(this.cursor - step); break;
      case "Home": this.seek(this.span.lo); break;
      case "End": this.seek(this.span.hi); break;
      case "PageUp": this.slide(-1); break;
      case "PageDown": this.slide(1); break;
      case "+": case "=": this.zoom(.5); break;
      case "-": this.zoom(2); break;
      case "0": this.setSpan(fullSpan(this.host.count)); break;
      case " ": if (!e.repeat) this.togglePin(); break;
      case "Enter": this.reveal(); break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private brush(a: number, b: number) {
    this.mainLane.chart?.brush(a, b);
    this.altLane.chart?.brush(a, b);
  }

  private pointer(lane: TraceLane): void {
    const plot = lane.plot;
    plot.onkeydown = e => this.key(e);
    plot.onpointerdown = e => {
      if (!this.active || !lane.chart || this.dragging || e.button !== 0 || !e.isPrimary) return;
      this.dragging = { lane, pointerId: e.pointerId, at: lane.chart.indexAt(e.clientX), x: e.clientX };
      plot.setPointerCapture(e.pointerId);
      plot.focus({ preventScroll: true });
    };
    plot.onpointermove = e => {
      if (!this.active || !lane.chart || this.dragging?.lane !== lane || this.dragging.pointerId !== e.pointerId) return;
      const at = lane.chart.indexAt(e.clientX);
      this.brush(this.dragging.at, at);
      this.seek(at);
    };
    plot.onpointerup = e => {
      const start = this.dragging;
      if (!this.active || !lane.chart || start?.lane !== lane || start.pointerId !== e.pointerId) return;
      this.dragging = undefined;
      this.brush(0, 0);
      const at = lane.chart.indexAt(e.clientX);
      if (Math.abs(e.clientX - start.x) >= 5 && start.at !== at) {
        this.cursor = start.at;
        this.setSpan({ lo: Math.min(start.at, at), hi: Math.max(start.at, at) });
      } else this.seek(at);
    };
    plot.onlostpointercapture = e => {
      if (this.dragging?.lane !== lane || this.dragging.pointerId !== e.pointerId) return;
      this.dragging = undefined;
      this.brush(0, 0);
    };
    plot.ondblclick = () => this.reveal();
    plot.addEventListener("wheel", e => {
      if (!this.active || !lane.chart || this.dragging || !e.deltaY || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      this.zoom(e.deltaY < 0 ? .65 : 1 / .65, lane.chart.indexAt(e.clientX));
    }, { passive: false });
  }
}
