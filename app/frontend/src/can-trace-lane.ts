import { compactNumber, valueText, type Group, type Span, type TraceSeries } from "./can-trace-data";
import { plotTrace, type TracePlot } from "./can-trace-plot";

/** Each reading has its own units, vertical range, missing points and
 * statistics. The dialog owns the horizontal window and frame selection. */
export class TraceLane {
  readonly plot: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly name: HTMLElement;
  private readonly count: HTMLElement;
  private readonly mean: HTMLElement;
  private readonly metrics: HTMLButtonElement[];
  chart?: TracePlot;

  constructor(
    private root: HTMLElement, primary: boolean,
    private line: (i: number) => string, seek: (i: number) => void,
  ) {
    root.innerHTML = `
      <div class="tr-metrics">
        <span class="tr-name"></span>
        <span class="tr-count"></span>
        ${primary ? `<button data-do="limits" aria-expanded="false" title="逐帧检查主读数，定位连续越界段">越界检查</button>
          <button data-do="counter" aria-haspopup="dialog" title="按字节位段或 DBC 原始整数检查跳号、重复和回绕" hidden>计数检查…</button>` : ""}
        <button data-stat="low">最低 <b></b></button>
        <span>平均 <b class="tr-mean"></b></span>
        <button data-stat="high">最高 <b></b></button>
        <button data-stat="gap">缺值 <b></b></button>
      </div>
      <div class="tr-plot" role="slider" tabindex="0" aria-label="${primary ? "主" : "对照"}读数，左右移动，回车定位">
        <svg aria-hidden="true"></svg>
      </div>`;
    this.plot = root.querySelector(".tr-plot")!;
    this.svg = root.querySelector("svg")!;
    this.name = root.querySelector(".tr-name")!;
    this.count = root.querySelector(".tr-count")!;
    this.mean = root.querySelector(".tr-mean")!;
    this.metrics = [...root.querySelectorAll<HTMLButtonElement>("[data-stat]")];
    for (const b of this.metrics) {
      const stat = b.dataset.stat as "low" | "high" | "gap";
      b.dataset.do = (primary ? "" : "compare-") + stat;
      b.onclick = () => {
        const at = this.chart?.stats[stat];
        if (at !== undefined && at >= 0) seek(at);
      };
    }
  }

  clear() {
    this.chart = undefined;
    this.svg.replaceChildren();
    this.root.hidden = true;
  }

  draw(group: Group, { field, values }: TraceSeries, span: Span, time: boolean, step: boolean, dual: boolean) {
    this.root.hidden = false;
    const { lo, hi } = span;
    this.name.hidden = !dual;
    this.name.title = this.name.textContent = field.label + (field.unit ? ` (${field.unit})` : "");
    const chart = this.chart = plotTrace(this.svg, group, values, span, time, step);
    const { stats } = chart;
    this.count.textContent = `有效 ${stats.count.toLocaleString()} / ${(hi - lo + 1).toLocaleString()}`;
    this.mean.textContent = compactNumber(stats.mean);
    this.mean.title = stats.count ? String(stats.mean) : "";
    for (const b of this.metrics) {
      const which = b.dataset.stat as "low" | "high" | "gap";
      const at = stats[which];
      const n = which === "gap" ? hi - lo + 1 - stats.count : values[at];
      b.disabled = at < 0;
      b.querySelector("b")!.textContent = which === "gap" ? n.toLocaleString() : compactNumber(n);
      b.title = at >= 0 ? `${n} · ${this.line(at)}，点击定位` : "当前区间无对应读数";
    }
    this.plot.setAttribute("aria-valuemin", "1");
    this.plot.setAttribute("aria-valuemax", String(group.rows.length));
    return chart;
  }

  read(group: Group, { field, values }: TraceSeries, i: number, pin?: number) {
    this.chart!.mark(i, pin);
    const reading = valueText(group, field, i, values[i]);
    this.plot.setAttribute("aria-valuenow", String(i + 1));
    this.plot.setAttribute("aria-valuetext", `${this.line(i)}，${field.label} ${reading}`);
    return reading;
  }
}
