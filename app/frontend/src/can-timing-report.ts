import { groupName, number, renderGrid } from "./can-timing-grid";
import { issues, pageSize, timing, type Group, type Issue, type Page, type Progress,
  type Query, type Sort, type TimingInfo } from "./can-timing-model";

interface Host {
  run(label: string, task: (progress: Progress, signal: AbortSignal) => Promise<void>): void;
  reveal(line: number): void;
  copy(tsv: string): void;
  save(query: Query, count: number): void;
  error(message: string): void;
}

export class TimingReport {
  private query: Query = { view: "series", sort: "key" };
  private sort: Sort = "key";
  private group?: Group;
  private seriesPage = 0;
  private offset = 0;
  private total = 0;
  private tsv = "";
  private readonly grid: HTMLElement;

  constructor(
    private readonly root: HTMLElement,
    private readonly host: Host,
    readonly info: TimingInfo,
    readonly name: string,
    readonly blf: boolean,
    readonly conditions: string,
  ) {
    this.grid = this.el(".ct-grid");
    this.grid.replaceChildren();
    this.stats();
    this.el(".ct-guide").textContent = blf
      ? "BLF 按解码帧编号，箭头两端为同组相邻帧。"
      : "点行号定位原文，点异常次数查看明细。";
    this.button("series").onclick = () => this.load({ view: "series", sort: this.sort }, this.seriesPage);
    this.button("events").onclick = () => this.load({ view: "events" });
    this.button("all").onclick = () => {
      if (this.query.view === "events") this.load({ view: "events", issue: this.query.issue });
    };
    this.field("sort").onchange = () => this.load({ view: "series", sort: this.field("sort").value as Sort });
    this.field("issue").onchange = () => {
      const issue = this.field("issue").value as Issue | "";
      this.detail(this.group, issue || undefined);
    };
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

  private el<T extends HTMLElement = HTMLElement>(selector: string) { return this.root.querySelector<T>(selector)!; }
  private field(name: string) { return this.el<HTMLInputElement>(`[name="${name}"]`); }
  private button(name: string) { return this.el<HTMLButtonElement>(`[data-action="${name}"]`); }
  private get pages() { return Math.max(1, Math.ceil(this.total / pageSize)); }
  get page() { return this.offset / pageSize + 1; }

  private stats(): void {
    const i = this.info;
    const stats = this.el(".ct-stats");
    const note = document.createElement("div");
    note.className = "ct-metrics";
    const metrics = [["已解码", i.decoded], ["已选帧", i.selected], ["有效间隔", i.intervals],
      ["报文组", i.groups], ["异常", i.issues], ["跳过", i.skipped]] as const;
    for (const [label, value] of metrics) {
      const span = document.createElement("span");
      const count = document.createElement("strong");
      if (label === "异常" && value) count.className = "ct-anomaly";
      count.textContent = number(value);
      span.append(label + " ", count);
      note.append(span);
    }
    stats.replaceChildren(note);
    const description = document.createElement("small");
    description.textContent = this.conditions;
    description.title = this.conditions;
    stats.append(description);
    if (!i.intervals) {
      const warning = document.createElement("strong");
      warning.className = "ct-anomaly";
      warning.textContent = !i.decoded ? "未识别报文，请检查报文源与格式。" : !i.selected
        ? "当前条件没有匹配的帧。" : "没有可测间隔，请检查同组相邻帧的时间戳。";
      stats.append(warning);
    }
    if (!i.issues) return;
    const breakdown = document.createElement("div");
    breakdown.className = "ct-breakdown";
    for (const [issue, value] of [["too_short", i.tooShort], ["too_long", i.tooLong],
      ["reversal", i.reversals], ["missing_time", i.missing]] as const) {
      if (!value) continue;
      const link = document.createElement("button");
      link.textContent = issues[issue] + " " + number(value);
      link.title = "查看所有报文组的" + issues[issue] + "明细";
      link.onclick = () => this.detail(undefined, issue);
      breakdown.append(link);
    }
    stats.append(breakdown);
  }

  private detail(group?: Group, issue?: Issue): void {
    this.load({ view: "events", group: group?.group, issue }, 0, group);
  }

  private go(offset: number): void {
    if (offset === this.offset) { this.sync(); return; }
    if (offset < 0 || offset >= this.total) return;
    this.load(this.query, offset, this.group);
  }

  step(backwards: boolean): void { this.go(this.offset + (backwards ? -pageSize : pageSize)); }

  private load(query: Query, offset = 0, group?: Group): void {
    this.host.run("读取报告", async (progress, signal) => {
      try {
        const page = await timing.page(this.info.sessionId, query, offset, progress, signal);
        if (!signal.aborted) this.show(page, query, offset, group);
      } finally {
        this.sync();
      }
    });
  }

  show(page: Page, query = this.query, offset = this.offset, group?: Group): void {
    this.offset = offset;
    this.query = query;
    this.total = page.total;
    this.group = query.view === "events" && query.group !== undefined ? group : undefined;
    if (query.view === "series") {
      this.sort = query.sort;
      this.seriesPage = offset;
    }
    this.tsv = renderGrid(this.grid, page, {
      blf: this.blf, reveal: this.host.reveal, detail: (s, reason) => this.detail(s, reason),
    });
    this.sync();
  }

  private sync(): void {
    const events = this.query.view === "events";
    this.button("series").setAttribute("aria-pressed", String(!events));
    this.button("events").setAttribute("aria-pressed", String(events));
    this.field("sort").hidden = events;
    this.field("sort").value = this.sort;
    this.field("issue").hidden = !events;
    this.field("issue").value = this.query.view === "events" ? this.query.issue ?? "" : "";
    this.button("all").hidden = !this.group;
    this.button("all").textContent = this.group ? groupName(this.group.key) + "  ×" : "";
    this.button("first").disabled = this.button("prev").disabled = !this.offset;
    this.button("last").disabled = this.button("next").disabled = this.offset + pageSize >= this.total;
    this.field("page").value = String(this.page);
    this.el(".ct-pages").textContent = "/ " + number(this.pages);
    this.el(".ct-count").textContent = `共 ${number(this.total)} ${events ? "条" : "组"}`;
    this.button("copy").disabled = this.button("export").disabled = !this.total;
    this.button("export").textContent = events ? "导出明细 CSV…" : "导出汇总 CSV…";
    this.button("export").title = `按当前筛选和顺序导出全部 ${number(this.total)} 项，单位为微秒`;
  }
}
