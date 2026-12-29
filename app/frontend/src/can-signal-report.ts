import { ReportPages, type ReportHost } from "./can-report-pages";
import { link, number } from "./can-timing-grid";
import { fieldName, renderSignals } from "./can-signal-report-grid";
import { defaultSummary, signalReport, type ClockFilter, type Definition, type Direction, type Filter,
  type SignalGroup, type SignalInfo, type SignalPage, type SignalQuery, type Sort } from "./can-signal-report-model";

export class SignalReport extends ReportPages<SignalQuery, SignalPage, SignalGroup> {
  private summary = defaultSummary;
  private summaryOffset = 0;

  constructor(root: HTMLElement, host: ReportHost, info: SignalInfo, name: string, blf: boolean,
    conditions: string, private readonly narrow: (field: Definition) => void) {
    super(root, host, info, name, blf, conditions, defaultSummary, signalReport.page, "段");
    this.stats(info);
    this.el(".ct-guide").textContent = (blf ? "BLF 按解码帧编号。" : "点行号定位原文。") +
      "点信号名单独检查，点越界计数查看明细。";
    this.button("series").onclick = () => this.load(this.summary, this.summaryOffset);
    this.button("events").onclick = () => this.load({ view: "runs" });
    this.button("all").onclick = () => this.details();
    const search = this.field("search");
    const find = () => this.load({ view: "signals", sort: this.field("sort").value as Sort,
      filter: this.field("filter").value as Filter, search: search.value.trim() });
    this.button("find").onclick = this.field("sort").onchange = this.field("filter").onchange = find;
    search.onkeydown = e => {
      if (e.isComposing || e.key !== "Enter") return;
      e.preventDefault();
      find();
    };
    search.oninput = () => {
      if (!search.value && this.summary.search) find();
    };
    this.field("direction").onchange = this.field("clock").onchange = () => this.details(this.group);
  }

  private details(group?: SignalGroup): void {
    const direction = this.field("direction").value as Direction | "";
    const clock = this.field("clock").value as ClockFilter | "";
    this.load({ view: "runs", group: group?.group, direction: direction || undefined, clock: clock || undefined }, 0, group);
  }

  private stats(i: SignalInfo): void {
    const stats = this.el(".ct-stats");
    const t = i.limits;
    const metrics = document.createElement("div");
    metrics.className = "ct-metrics";
    const errors = t.short + t.badSelector + t.nonFinite;
    for (const [label, value, alarm] of [["已选帧", i.selected], ["信号组", i.groups], ["有效读数", t.readings],
      ["异常读数", errors, true], ["越界段", i.issues, true], ["越界读数", t.above + t.below, true],
      ["排除段", t.excluded]] as const) {
      const span = document.createElement("span");
      const count = document.createElement("strong");
      if (alarm && value) count.className = "ct-anomaly";
      count.textContent = number(value);
      span.append(label + " ", count);
      metrics.append(span);
    }
    const description = document.createElement("small");
    description.title = description.textContent = this.conditions;
    stats.replaceChildren(metrics, description);
    if (!t.readings) {
      const warning = document.createElement("strong");
      warning.className = "ct-anomaly";
      warning.textContent = !i.decoded ? "未识别报文，请检查报文源与格式。" : !i.selected
        ? "没有匹配的帧，请检查 ID、格式和 DBC 定义。" : "无有效读数，请核对数据长度和复用条件。";
      stats.append(warning);
    }
    const breakdown = document.createElement("div");
    breakdown.className = "ct-breakdown";
    for (const [label, n, query] of [
      ["超上限", t.above, { view: "runs", direction: "above" }],
      ["低于下限", t.below, { view: "runs", direction: "below" }],
      ["跨度未知", t.unknownSpan, { view: "runs", clock: "unknown" }],
      ["异常读数", errors, { ...defaultSummary, filter: "missing", sort: "missing" }],
      ["已排除", t.excluded, { ...defaultSummary, filter: "excluded", sort: "excluded" }],
    ] as const) {
      if (!n) continue;
      const unit = label === "跨度未知" || label === "已排除" ? " 段" : " 次";
      breakdown.append(link(label + " " + number(n) + unit, "查看所有信号的" + label + "记录", () => this.load(query)));
    }
    const details = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = "检查统计";
    const text = document.createElement("div");
    text.textContent = [["解码帧", i.decoded], ["跳过", i.skipped], ["候选定义", t.definitions],
      ["忽略无效范围", t.ignoredBounds], ["无匹配报文", t.unmatched], ["无所选定义", t.noBounds],
      ["复用未激活", t.inactive], ["短帧", t.short], ["选择器异常", t.badSelector], ["非有限", t.nonFinite],
      ["排除读数", t.excludedFrames], ["按间隔断段", t.splits]]
      .map(([label, n]) => label + " " + number(Number(n))).join(" · ");
    details.append(title, text);
    stats.append(breakdown, details);
  }

  protected render(page: SignalPage, query: SignalQuery): string {
    if (query.view === "signals") {
      this.summary = query;
      this.summaryOffset = this.offset;
    }
    return renderSignals(this.grid, page, {
      blf: this.blf, reveal: this.host.reveal, narrow: this.narrow,
      detail: (group, direction) => this.load({ view: "runs", group: group.group, direction }, 0, group),
    });
  }

  protected syncFilters(details: boolean): void {
    this.el(".ct-find").hidden = this.field("filter").hidden = details;
    this.field("search").value = this.summary.search;
    this.field("sort").value = this.summary.sort;
    this.field("filter").value = this.summary.filter;
    this.field("direction").hidden = this.field("clock").hidden = !details;
    this.field("direction").value = this.query.view === "runs" ? this.query.direction ?? "" : "";
    this.field("clock").value = this.query.view === "runs" ? this.query.clock ?? "" : "";
    const clear = this.button("all");
    clear.textContent = this.group ? fieldName(this.group.field) + "  ×" : "";
    clear.title = this.group ? "清除组筛选 · " + fieldName(this.group.field) : "";
  }
}
