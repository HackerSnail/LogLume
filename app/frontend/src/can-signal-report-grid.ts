import { cell, groupName, link, number } from "./can-timing-grid";
import { formatName, keyName } from "./can-timing-model";
import { clipboardLine } from "./parser-results";
import { clocks, directions, type Definition, type Direction, type SignalGroup, type SignalPage } from "./can-signal-report-model";

interface Actions {
  blf: boolean;
  reveal(line: number): void;
  detail(group: SignalGroup, direction?: Direction): void;
  narrow(field: Definition): void;
}

export const fieldName = (d: Definition) => `${groupName(d.key)} · ${d.message} · #${d.position} ${d.signal}`;
const plain = (values: (string | number | null | undefined)[]) => clipboardLine(values.map(v => v == null ? "" : String(v)));

function sub(td: HTMLElement, ...values: (string | HTMLElement)[]) {
  const note = document.createElement("small");
  note.append(...values);
  td.append(note);
}

export function renderSignals(host: HTMLElement, page: SignalPage, actions: Actions): string {
  const kind = actions.blf ? "帧" : "行";
  const summary = page.view === "signals";
  const table = document.createElement("table");
  const header = table.createTHead().insertRow();
  const body = table.createTBody();
  const labels = summary
    ? ["信号 / 报文", "越界段", "超上限帧", "低于下限帧", "物理范围", "最小值", "最大值", "有效读数", "总帧数",
      "短帧", "选择器异常", "非有限", "未激活", "排除段", "排除帧", "断段", "跨度未知", "DBC 定义"]
    : ["信号 / 报文", "方向", "帧数", "峰值", "越界幅度", "物理范围", "首" + kind, "峰值" + kind, "末" + kind,
      "跨度 µs", "时间状态", "峰值原始值", "开始 µs", "峰值 µs", "结束 µs", "DBC 定义"];
  for (const label of labels) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    header.append(th);
  }
  const tsv = [plain(["通道 / ID", "报文", "DBC 格式", "定义序号", "信号", "DBC 行号", "单位", "物理下限", "物理上限",
    ...(summary ? ["越界段", "超上限帧", "低于下限帧", "最小值", "最小值" + kind, "最小值对应原始值", "最小值时间 µs",
      "最大值", "最大值" + kind, "最大值对应原始值", "最大值时间 µs", ...labels.slice(7, -1)]
      : [...labels.slice(1, 5), ...labels.slice(6, -1)])])];

  function source(n: number): HTMLElement | string {
    return actions.blf ? number(n) : link(number(n), `定位原文第 ${n} 行`, () => actions.reveal(n));
  }
  function key(row: HTMLTableRowElement, d: Definition) {
    const name = link(d.signal, `单独检查 ${fieldName(d)}，可修改限值`, () => actions.narrow(d));
    const td = cell(row, name, "ct-key");
    sub(td, `${keyName(d.key)} · ${formatName(d.key)}`);
    td.title = fieldName(d);
    return [groupName(d.key), d.message, d.dbcExtended ? "扩展" : "标准", d.position, d.signal,
      d.declaration, d.unit, d.lower, d.upper];
  }
  function definition(row: HTMLTableRowElement, d: Definition) {
    const td = cell(row, d.message, "ct-definition-cell");
    td.title = fieldName(d);
    sub(td, `${d.dbcExtended ? "扩展" : "标准"} · #${d.position} · 第 ${d.declaration} 行`);
  }
  function bounds(row: HTMLTableRowElement, d: Definition) {
    const td = cell(row, `${d.lower ?? "−∞"} … ${d.upper ?? "∞"}`, "ct-bound");
    if (d.unit) sub(td, d.unit);
    td.title = [d.lower ?? "−∞", "…", d.upper ?? "∞", d.unit].join(" ").trim();
  }
  if (page.view === "signals") {
    for (const s of page.rows) {
      const row = body.insertRow();
      const meta = key(row, s.field);
      const details = (n: number, direction?: Direction) => {
        if (!n) { cell(row, 0, "ct-zero"); return; }
        const what = direction ? directions[direction] + "帧" : "越界段";
        const title = `查看 ${fieldName(s.field)} 的${what}明细`;
        cell(row, link(number(n), title, () => actions.detail(s, direction)), "ct-anomaly");
      };
      details(s.events);
      details(s.above, "above");
      details(s.below, "below");
      bounds(row, s.field);
      const points = [s.minimum, s.maximum];
      for (const p of points) {
        const td = cell(row, p ? String(p.value) : "—");
        if (p) {
          sub(td, kind + " ", source(p.line));
          td.title = `原始值 ${p.raw} · ${p.us === null ? "缺时间戳" : p.us + " µs"}`;
        }
      }
      const counts = [s.readings, s.frames, s.short, s.badSelector, s.nonFinite, s.inactive,
        s.excluded, s.excludedFrames, s.splits, s.unknownSpan];
      counts.forEach((n, i) => cell(row, n, !n ? "ct-zero" : i >= 2 && i <= 4 ? "ct-anomaly" : undefined));
      definition(row, s.field);
      tsv.push(plain([...meta, s.events, s.above, s.below,
        ...points.flatMap(p => [p?.value, p?.line, p?.raw, p?.us]), ...counts]));
    }
  } else {
    for (const r of page.rows) {
      const row = body.insertRow();
      const meta = key(row, r.field);
      cell(row, directions[r.direction], "ct-anomaly");
      cell(row, r.frames);
      cell(row, String(r.peak.value));
      cell(row, r.excess === null ? "—" : String(r.excess));
      bounds(row, r.field);
      for (const n of [r.firstLine, r.peak.line, r.lastLine]) cell(row, source(n));
      cell(row, r.spanUs ?? "—");
      cell(row, clocks[r.clock], r.clock === "valid" ? undefined : "ct-anomaly");
      const values = [r.peak.raw, r.startUs, r.peak.us, r.endUs];
      for (const value of values) cell(row, value ?? "—");
      definition(row, r.field);
      tsv.push(plain([...meta, directions[r.direction], r.frames, r.peak.value, r.excess, r.firstLine,
        r.peak.line, r.lastLine, r.spanUs, clocks[r.clock], ...values]));
    }
  }
  host.replaceChildren(table);
  host.scrollTop = host.scrollLeft = 0;
  if (!page.total) {
    const note = document.createElement("p");
    note.textContent = summary ? "没有符合条件的信号组，请检查搜索词和筛选条件。" : "当前条件下没有越界段。";
    host.append(note);
  }
  return tsv.join("\n");
}
