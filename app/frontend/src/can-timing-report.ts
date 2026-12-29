import { groupName, number, renderGrid } from "./can-timing-grid";
import { issues, timing, type Group, type Issue, type Page,
  type Query, type Sort, type TimingInfo } from "./can-timing-model";
import { ReportPages, type ReportHost } from "./can-report-pages";

export class TimingReport extends ReportPages<Query, Page, Group> {
  private sort: Sort = "key";
  private seriesPage = 0;

  constructor(root: HTMLElement, host: ReportHost, info: TimingInfo, name: string, blf: boolean, conditions: string) {
    super(root, host, info, name, blf, conditions, { view: "series", sort: "key" }, timing.page);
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
  }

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

  protected render(page: Page, query: Query): string {
    if (query.view === "series") {
      this.sort = query.sort;
      this.seriesPage = this.offset;
    }
    return renderGrid(this.grid, page, {
      blf: this.blf, reveal: this.host.reveal, detail: (s, reason) => this.detail(s, reason),
    });
  }

  protected syncFilters(events: boolean): void {
    this.field("sort").value = this.sort;
    this.field("issue").hidden = !events;
    this.field("issue").value = this.query.view === "events" ? this.query.issue ?? "" : "";
    this.button("all").textContent = this.group ? groupName(this.group.key) + "  ×" : "";
  }
}
