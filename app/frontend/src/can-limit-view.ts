import { compactNumber, frameAt, fullSpan, type Span } from "./can-trace-data";
import type { TraceRange } from "./can-trace-export";
import { readLimits, scanLimits, type Excursions, type LimitsOverlay } from "./can-limits";
import { LimitList } from "./can-limit-list";
import { defaultLimits, type LimitOrder } from "./can-limit-order";
import { excursionText } from "./can-limit-export";
import { declaredRange } from "./can-limit-dbc";
import { IpcError, type DbcInfo } from "./ipc";

interface Host {
  binary: boolean;
  dbc?: DbcInfo;
  canExport: boolean;
  active(): boolean;
  range(): TraceRange;
  cursor(): number;
  seek(at: number): void;
  zoom(span: Span, peak: number): void;
  mark(overlay?: LimitsOverlay): void;
  reveal(): void;
  format(): string;
  export(report: Excursions, order?: LimitOrder): void;
}

const note = "边界值正常，缺值断开。跨度取段内首末时间差。";
const template = `
  <div class="tl-form">
    <label>下限<input name="lower" placeholder="不限" inputmode="decimal" autocomplete="off"></label>
    <label>上限<input name="upper" placeholder="不限" inputmode="decimal" autocomplete="off"></label>
    <span class="tl-unit"></span>
    <label title="同向越界的连续帧数，含首末帧">至少连续<input name="min-frames" placeholder="1" inputmode="numeric" autocomplete="off">帧</label>
    <label title="要求首末时间差达到指定毫秒数。填 0 也会排除时间不可用的段">最短跨度<input name="min-ms" placeholder="不限" inputmode="decimal" autocomplete="off">ms</label>
    <label title="相邻两帧间隔超限、时间倒退或时间戳缺失时断开">最大间隔<input name="max-gap-ms" placeholder="不限" inputmode="decimal" autocomplete="off">ms</label>
    <select name="check-span" aria-label="越界检查范围"><option value="group">全组</option><option value="span">当前区间</option></select>
    <button data-limit="run">检查</button>
    <button data-limit="stop" hidden>停止</button>
    <button data-limit="clear">清除</button>
  </div>
  <div class="tl-declared" hidden>
    <span role="status"></span>
    <button data-limit="dbc" title="替换上下限，保留帧数、时间和范围条件">填入 DBC 限值</button>
  </div>
  <div class="tl-note" role="status"></div>
  <div class="tl-summary" hidden></div>
  <div class="tl-detail" hidden>
    <div class="tl-description"></div>
    <div class="tl-actions">
      <button data-limit="prev" aria-label="上一越界段">‹</button>
      <input name="episode" aria-label="越界段序号" inputmode="numeric">
      <span class="tl-count"></span>
      <button data-limit="next" aria-label="下一越界段">›</button>
      <button data-limit="list" title="按方向和时间筛选，按超限幅度、极值、跨度或帧数排序">越界段列表…</button>
      <button data-limit="longest" title="跳到首末时间差最长的有效越界段">最长段</button>
      <button data-limit="start">起点</button>
      <button data-limit="peak">极值</button>
      <button data-limit="end">终点</button>
      <button data-limit="zoom">放大此段</button>
      <button data-limit="copy">复制本段</button>
      <button data-limit="save" title="使用底部所选 CSV 或 TSV 格式，导出本次检查中符合条件的所有越界段">导出越界段…</button>
    </div>
  </div>`;

export class LimitPanel {
  private report?: Excursions;
  private list?: LimitList;
  private query = { ...defaultLimits };
  private version = 0;
  private current = -1;
  private job?: AbortController;
  private readonly lower: HTMLInputElement;
  private readonly upper: HTMLInputElement;
  private readonly minFrames: HTMLInputElement;
  private readonly minMs: HTMLInputElement;
  private readonly maxGapMs: HTMLInputElement;
  private readonly span: HTMLSelectElement;
  private readonly episode: HTMLInputElement;

  constructor(private root: HTMLElement, private toggle: HTMLButtonElement, private host: Host) {
    root.innerHTML = template;
    this.lower = this.get("[name=lower]");
    this.upper = this.get("[name=upper]");
    this.minFrames = this.get("[name=min-frames]");
    this.minMs = this.get("[name=min-ms]");
    this.maxGapMs = this.get("[name=max-gap-ms]");
    this.span = this.get("[name=check-span]");
    this.episode = this.get("[name=episode]");
    this.button("save").hidden = !host.canExport;
    toggle.onclick = () => {
      if (!host.active()) return;
      root.hidden = !root.hidden;
      toggle.setAttribute("aria-expanded", String(!root.hidden));
      this.reset();
      void this.offerDeclaration();
      if (!root.hidden) {
        this.get(".tl-unit").textContent = host.range().field.unit;
        this.lower.focus({ preventScroll: true });
      }
    };
    for (const input of this.inputs()) {
      input.oninput = () => this.reset();
      input.onkeydown = e => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        void this.run();
      };
    }
    this.span.onchange = () => this.reset();
    this.button("run").onclick = () => void this.run();
    this.button("stop").onclick = () => {
      this.reset("已停止越界检查");
      this.button("run").focus();
    };
    this.button("clear").onclick = () => {
      for (const input of this.inputs()) input.value = "";
      this.reset();
      this.lower.focus();
    };
    this.button("prev").onclick = () => this.select(this.current - 1);
    this.button("next").onclick = () => this.select(this.current + 1);
    this.button("longest").onclick = () => { if (this.report) this.select(this.report.longest); };
    this.episode.onchange = () => this.jump();
    this.episode.onkeydown = e => {
      if (e.isComposing || e.key !== "Enter") return;
      e.preventDefault();
      this.jump();
    };
    for (const [name, position] of [["start", "lo"], ["end", "hi"], ["peak", "peak"]] as const) {
      this.button(name).onclick = () => {
        if (this.report && host.active()) host.seek(this.report.at(this.current)[position]);
      };
    }
    this.button("zoom").onclick = () => this.zoom();
    this.button("list").onclick = () => {
      const report = this.report;
      if (!report?.count || !host.active()) return;
      this.list?.close();
      this.list = new LimitList(this.root, report, this.current, this.query, {
        binary: host.binary, format: host.canExport ? host.format() : undefined,
        active: () => this.report === report && host.active(),
        show: (index, destination) => {
          this.select(index, destination === "lo" || destination === "hi" ? destination : "peak");
          if (destination === "source") host.reveal();
          else if (destination === "zoom") this.zoom();
        },
        export: order => host.export(report, order),
      });
    };
    this.button("copy").onclick = () => void this.copy();
    this.button("save").onclick = () => {
      if (this.report?.count && host.active()) host.export(this.report);
    };
  }

  private zoom() {
    if (!this.report || !this.host.active()) return;
    const event = this.report.at(this.current);
    const edge = Math.max(2, Math.ceil((event.hi - event.lo + 1) / 5));
    this.host.zoom({ lo: Math.max(0, event.lo - edge),
      hi: Math.min(this.report.range.values.length - 1, event.hi + edge) }, event.peak);
  }

  private async offerDeclaration() {
    const ticket = ++this.version;
    const bar = this.get(".tl-declared");
    const fill = this.button("dbc");
    const text = this.get(".tl-declared span");
    const { dbc } = this.host;
    bar.hidden = fill.hidden = true;
    fill.onclick = null;
    if (this.root.hidden || !dbc) return;
    const range = this.host.range();
    if (range.field.signal === undefined) return;
    text.textContent = "正在读取 DBC 声明…";
    bar.hidden = false;
    try {
      const { lower, upper, line, constant } = await declaredRange(dbc, range);
      if (ticket !== this.version) return;
      const where = `DBC 第 ${line} 行`;
      text.textContent = `${where} · ${lower} ～ ${upper} ${range.field.unit}`.trimEnd() +
        (constant ? " · 上下限相同，请核对是否为占位值" : "");
      fill.hidden = false;
      fill.onclick = () => {
        if (ticket !== this.version || !this.host.active()) return;
        this.lower.value = lower;
        this.upper.value = upper;
        this.reset(`已填入${where}的限值，可修改后检查。`);
        this.button("run").focus({ preventScroll: true });
      };
    } catch (e) {
      if (ticket !== this.version) return;
      const why = e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
      text.textContent = `无法填入 DBC 限值（${why}），可手动设置`;
    }
  }

  private inputs() { return [this.lower, this.upper, this.minFrames, this.minMs, this.maxGapMs]; }
  private guidance() {
    const duration = this.minMs.value.trim() ? " 按跨度筛选时排除时间不可用的段。" : "";
    const gap = this.maxGapMs.value.trim() ? " 间隔超限、时间缺失或倒退时断开。" : "";
    return note + duration + gap;
  }

  private get<T extends HTMLElement = HTMLElement>(s: string): T { return this.root.querySelector<T>(s)!; }
  private button(name: string): HTMLButtonElement { return this.get(`[data-limit=${name}]`); }
  private tell(message: string, warn = false) {
    this.get(".tl-note").textContent = message;
    this.get(".tl-note").classList.toggle("tl-warn", warn);
  }

  private busy(on: boolean) {
    const run = this.button("run"), stop = this.button("stop");
    const focus = document.activeElement === (on ? run : stop);
    run.hidden = on;
    stop.hidden = !on;
    if (focus) (on ? stop : run).focus();
  }

  private reset(message = this.guidance()) {
    this.job?.abort();
    this.job = undefined;
    this.list?.close();
    this.list = undefined;
    this.query = { ...defaultLimits };
    this.report = undefined;
    this.current = -1;
    this.get(".tl-summary").hidden = this.get(".tl-detail").hidden = true;
    this.get(".tl-summary").textContent = this.get(".tl-description").textContent = "";
    this.host.mark();
    this.busy(false);
    this.tell(message);
  }

  clear() {
    this.root.hidden = true;
    void this.offerDeclaration();
    this.toggle.setAttribute("aria-expanded", "false");
    for (const input of this.inputs()) input.value = "";
    this.span.value = "group";
    this.reset();
  }

  paint() {
    const report = this.report;
    if (!report) return;
    this.host.mark({ limits: report.limits, span: report.range.span,
      selected: this.current >= 0 ? report.at(this.current) : undefined });
  }

  private async run() {
    if (!this.host.active() || this.job) return;
    this.reset();
    const controller = this.job = new AbortController();
    try {
      const limits = readLimits(this.lower.value, this.upper.value, {
        minFrames: this.minFrames.value, minMs: this.minMs.value, maxGapMs: this.maxGapMs.value,
      });
      const range = this.host.range();
      const all = this.span.value === "group";
      if (all) range.span = fullSpan(range.values.length);
      this.busy(true);
      this.tell("正在检查各帧读数…");
      const result = await scanLimits(range, limits, controller.signal);
      if (controller.signal.aborted) return;
      if (!this.host.active()) return this.reset("文档或任务状态已变化，请重新检查");
      this.report = result;
      const { below, above, missing, count, unknownTime } = result;
      const n = (i: number) => i.toLocaleString();
      const summary = this.get(".tl-summary");
      summary.hidden = false;
      const where = all ? "全组" : `组内第 ${n(range.span.lo + 1)}–${n(range.span.hi + 1)} 帧`;
      summary.textContent = `${where} · 越界 ${n(below + above)} 帧，${n(count)} 段 · 低 ${n(below)} · 高 ${n(above)} · 缺值 ${n(missing)}${unknownTime ? " · 时长不可用 " + n(unknownTime) + " 段" : ""}`;
      if (result.splits) summary.textContent += ` · 按间隔断开 ${n(result.splits)} 次`;
      if (result.excluded) {
        summary.textContent += ` · 已排除 ${n(result.excludedFrames)} 帧，${n(result.excluded)} 段`;
        if (result.excludedClock) summary.textContent += `（其中 ${n(result.excludedClock)} 段时长不可用）`;
      }
      if (missing === range.span.hi - range.span.lo + 1) this.tell("此范围没有有效读数");
      else if (!count && result.excluded) this.tell("有越界读数，但没有符合全部条件的段。可放宽帧数或时间条件再检查。");
      if (count) this.select(result.near(this.host.cursor()));
      else this.paint();
    } catch (e) {
      if (!controller.signal.aborted) this.tell(e instanceof Error ? e.message : String(e), true);
    } finally {
      if (this.job === controller) {
        this.job = undefined;
        this.busy(false);
      }
    }
  }

  private jump() {
    if (!this.report) return;
    const n = Number(this.episode.value.trim());
    if (Number.isInteger(n) && n > 0 && n <= this.report.count) this.select(n - 1);
    else {
      this.episode.value = String(this.current + 1);
      this.tell(`请输入 1 至 ${this.report.count} 的越界段序号`, true);
    }
  }

  private select(index: number, position: "lo" | "peak" | "hi" = "peak") {
    const result = this.report;
    if (!result || index < 0 || index >= result.count || !this.host.active()) return;
    this.current = index;
    const { lo, hi, peak, elapsed, issue, below } = result.at(index);
    const { group, values, field } = result.range;
    const from = frameAt(group, lo).lineNumber, to = frameAt(group, hi).lineNumber;
    this.get(".tl-detail").hidden = false;
    this.episode.value = String(index + 1);
    this.get(".tl-count").textContent = "/ " + result.count.toLocaleString();
    this.button("prev").disabled = index === 0;
    this.button("next").disabled = index + 1 === result.count;
    this.button("longest").disabled = result.longest < 0;
    const description = this.get(".tl-description");
    const pos = from === to ? String(from) : `${from}–${to}`;
    const duration = elapsed === undefined ? `时长不可用（${issue}）` : `首末跨度 ${compactNumber(elapsed, 12)} ms`;
    description.textContent = `${below ? "低于下限" : "高于上限"} · ${this.host.binary ? "帧号" : "行号"} ${pos} · 连续 ${hi - lo + 1} 帧 · ${duration} · ${below ? "最低" : "最高"} ${values[peak]} ${field.unit}`;
    this.tell(this.guidance());
    this.paint();
    this.host.seek(position === "lo" ? lo : position === "hi" ? hi : peak);
  }

  private async copy() {
    if (!this.report || !this.host.active()) return;
    const result = this.report;
    try {
      await navigator.clipboard.writeText(excursionText(result, this.current, this.host.binary));
      if (this.report === result) this.tell("已复制本段的范围、时间、极值和检查条件");
    } catch {
      if (this.report === result) this.tell("剪贴板不可用", true);
    }
  }
}
