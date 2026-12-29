import { number } from "./can-timing-grid";
import { pageSize, type Progress, type Query, type TimingInfo } from "./can-timing-model";
import type { SignalQuery } from "./can-signal-report-model";

export interface ReportHost {
  run(label: string, task: (progress: Progress, signal: AbortSignal) => Promise<void>): void;
  reveal(line: number): void;
  copy(tsv: string): void;
  save(query: Query | SignalQuery, count: number): void;
  error(message: string): void;
}

/** Only commit the requested page and its filters after a successful read.
 * On cancellation, the controls, clipboard and export all keep the last page. */
export abstract class ReportPages<Q extends Query | SignalQuery, P extends { total: number }, G> {
  protected group?: G;
  protected readonly grid: HTMLElement;
  protected offset = 0;
  private total = 0;
  private tsv = "";

  constructor(
    private readonly root: HTMLElement,
    protected readonly host: ReportHost,
    readonly info: TimingInfo,
    readonly name: string,
    readonly blf: boolean,
    readonly conditions: string,
    protected query: Q,
    private readonly fetchPage: (id: number, q: Q, offset: number, progress: Progress, signal: AbortSignal) => Promise<P>,
    private readonly detailUnit = "条",
  ) {
    this.grid = this.el(".ct-grid");
    this.grid.replaceChildren();
    this.button("first").onclick = () => this.go(0);
    this.button("prev").onclick = () => this.go(this.offset - pageSize);
    this.button("next").onclick = () => this.go(this.offset + pageSize);
    this.button("last").onclick = () => this.go((this.pages - 1) * pageSize);
    this.field("page").onkeydown = event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      const value = this.field("page").value.trim();
      const page = Number(value);
      if (!/^\d+$/.test(value) || page < 1 || page > this.pages) {
        this.host.error(`页码应为 1 到 ${this.pages}`);
        this.field("page").select();
        return;
      }
      this.go((page - 1) * pageSize);
    };
    this.button("copy").onclick = () => this.host.copy(this.tsv);
    this.button("export").onclick = () => this.host.save(this.query, this.total);
  }

  protected el<T extends HTMLElement = HTMLElement>(selector: string) { return this.root.querySelector<T>(selector)!; }
  protected field(name: string) { return this.el<HTMLInputElement>(`[name="${name}"]`); }
  protected button(name: string) { return this.el<HTMLButtonElement>(`[data-action="${name}"]`); }
  private get pages() { return Math.max(1, Math.ceil(this.total / pageSize)); }
  get page() { return this.offset / pageSize + 1; }

  private go(offset: number): void {
    if (offset === this.offset) { this.sync(); return; }
    if (offset < 0 || offset >= this.total) return;
    this.load(this.query, offset, this.group);
  }

  step(backwards: boolean): void { this.go(this.offset + (backwards ? -pageSize : pageSize)); }

  protected load(query: Q, offset = 0, group?: G): void {
    this.host.run("读取报告", async (progress, signal) => {
      try {
        const page = await this.fetchPage(this.info.sessionId, query, offset, progress, signal);
        if (!signal.aborted) this.show(page, query, offset, group);
      } finally {
        this.sync();
      }
    });
  }

  protected abstract render(page: P, query: Q): string;
  protected abstract syncFilters(details: boolean): void;

  show(page: P, query = this.query, offset = this.offset, group?: G): void {
    this.offset = offset;
    this.query = query;
    this.total = page.total;
    this.group = group;
    this.tsv = this.render(page, query);
    this.sync();
  }

  private sync(): void {
    const details = this.query.view === "events" || this.query.view === "runs";
    this.button("series").setAttribute("aria-pressed", String(!details));
    this.button("events").setAttribute("aria-pressed", String(details));
    this.field("sort").hidden = details;
    this.button("all").hidden = !this.group;
    this.syncFilters(details);
    this.button("first").disabled = this.button("prev").disabled = !this.offset;
    this.button("last").disabled = this.button("next").disabled = this.offset + pageSize >= this.total;
    this.field("page").value = String(this.page);
    this.el(".ct-pages").textContent = "/ " + number(this.pages);
    this.el(".ct-count").textContent = `共 ${number(this.total)} ${details ? this.detailUnit : "组"}`;
    this.button("copy").disabled = this.button("export").disabled = !this.total;
    this.button("export").textContent = details ? "导出明细 CSV…" : "导出汇总 CSV…";
    this.button("export").title = `按当前筛选和顺序导出全部 ${number(this.total)} 项，时间单位为微秒`;
  }
}
