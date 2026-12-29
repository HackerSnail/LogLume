import { formatName, issues, keyName, type Group, type Issue, type Page, type SeriesKey } from "./can-timing-model";

export const number = (n: number) => n.toLocaleString("zh-CN");
export const groupName = (k: SeriesKey) => keyName(k) + " · " + formatName(k);

interface GridActions {
  blf: boolean;
  reveal(line: number): void;
  detail(group: Group, issue?: Issue): void;
}

export function link(label: string, title: string, run: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.addEventListener("click", run);
  return button;
}

export function cell(row: HTMLTableRowElement, value: number | string | HTMLElement, name?: string): HTMLTableCellElement {
  const td = row.insertCell();
  if (name) td.className = name;
  td.append(typeof value === "number" ? number(value) : value);
  return td;
}

/** The copied page keeps plain ungrouped numbers and separate columns for
 * both ends of each interval, including when the on-screen links are hidden. */
export function renderGrid(host: HTMLElement, page: Page, actions: GridActions): string {
  const table = document.createElement("table");
  const header = table.createTHead().insertRow();
  const body = table.createTBody();
  const kind = actions.blf ? "帧" : "行";
  const headings = page.view === "series"
    ? ["通道 / ID", "帧数", "间隔数", "异常", "平均 µs", "最短 µs", "最长 µs", "过短", "过长", "倒退", "缺时间戳", "零间隔", "DLC 变化"]
    : ["通道 / ID", "异常类型", "间隔 µs", "前一" + kind, "当前" + kind];
  for (const label of headings) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    header.append(th);
  }
  const tsv = [headings.join("\t")];
  function key(row: HTMLTableRowElement, k: SeriesKey): void {
    const name = cell(row, keyName(k), "ct-key");
    const sub = document.createElement("small");
    sub.textContent = formatName(k);
    name.append(sub);
  }
  function source(n: number | null): HTMLElement | string {
    if (n === null) return "—";
    return actions.blf ? number(n) : link(number(n), `定位原文第 ${n} 行`, () => actions.reveal(n));
  }
  if (page.view === "series") {
    const h = [...headings];
    for (const i of [6, 5]) h.splice(i + 1, 0, h[i].slice(0, 2) + "前" + kind, h[i].slice(0, 2) + "当前" + kind);
    tsv[0] = h.join("\t");
    for (const s of page.rows) {
      const row = body.insertRow();
      key(row, s.key);
      cell(row, s.frames);
      cell(row, s.intervals);
      const details = (n: number, reason?: Issue) => {
        if (!n) { cell(row, 0, "ct-zero"); return; }
        const what = reason ? issues[reason] : "异常";
        cell(row, link(number(n), `查看 ${groupName(s.key)} 的 ${n} 项${what}`, () => actions.detail(s, reason)), "ct-anomaly");
      };
      details(s.issues);
      cell(row, s.meanUs?.replace(/\.?0+$/, "") ?? "—");
      for (const pair of [s.shortest, s.longest]) {
        const td = cell(row, pair?.us ?? "—");
        if (!pair) continue;
        const span = document.createElement("small");
        span.className = "ct-pair";
        span.append(source(pair.previousLine), " → ", source(pair.line));
        td.append(span);
      }
      details(s.tooShort, "too_short");
      details(s.tooLong, "too_long");
      details(s.reversals, "reversal");
      details(s.missing, "missing_time");
      cell(row, s.zeros);
      cell(row, s.dlcChanges);
      tsv.push([groupName(s.key), s.frames, s.intervals, s.issues, s.meanUs,
        s.shortest?.us, s.shortest?.previousLine, s.shortest?.line, s.longest?.us, s.longest?.previousLine,
        s.longest?.line, s.tooShort, s.tooLong, s.reversals, s.missing, s.zeros, s.dlcChanges].join("\t"));
    }
  } else {
    for (const e of page.rows) {
      const row = body.insertRow();
      key(row, e.key);
      cell(row, issues[e.issue], "ct-anomaly");
      cell(row, e.deltaUs ?? "—");
      cell(row, source(e.previousLine));
      cell(row, source(e.line));
      tsv.push([groupName(e.key), issues[e.issue], e.deltaUs, e.previousLine, e.line].join("\t"));
    }
  }
  host.replaceChildren(table);
  host.scrollTop = host.scrollLeft = 0;
  if (page.total === 0) {
    const note = document.createElement("p");
    note.textContent = page.view === "series" ? "没有符合条件的帧，请检查日志格式和范围。" : "当前范围没有这类异常。";
    host.append(note);
  }
  return tsv.join("\n");
}
