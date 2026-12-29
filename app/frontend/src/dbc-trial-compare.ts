import { el } from "./dbc-detail";
import { changeText, trialCells, trialInput, type TrialPage, type TrialRow } from "./dbc-trial-model";

export function comparisonSummary(d: NonNullable<TrialPage["differences"]>, label: string) {
  return `上行为${label}，下行为当前 · 全报文值变化 ${d.modified} · 新增读数 ${d.gained} · 缺失读数 ${d.lost} · 原因变化 ${d.status}`;
}

function readingFields(row: TrialRow) {
  const cells = trialCells(row);
  if (row.value?.enumText === "") cells[6] = "（空文本）";
  return cells;
}

export function renderReadings(tr: HTMLTableRowElement, row: TrialRow) {
  const current = readingFields(row);
  for (const cell of current) tr.append(el("td", "", cell || "—"));
  const before = row.before;
  if (before) {
    const original = { signal: row.signal, ...before };
    const left = readingFields(original);
    const change = el("small", "dt-transition", changeText[before.change]);
    if (before.change !== "same") change.classList.add("dt-different");
    tr.cells[1].append(change);
    for (const k of [3, 4, 6, 7]) {
      const was = el("div", "dt-old", left[k] || "—");
      const now = el("div", "dt-new", current[k] || "—");
      if (k === 3) {
        const baseBits = trialInput(original, "bits"), nowBits = trialInput(row, "bits");
        was.title = baseBits;
        now.title = nowBits;
        if (baseBits !== nowBits && current[k] === left[k]) {
          was.append(" · " + baseBits);
          now.append(" · " + nowBits);
        }
      }
      tr.cells[k].replaceChildren(was, now);
    }
  }
  if ([row.value, before?.value].some(v => v?.rawExact && !v.floatType)) {
    tr.cells[4].title = "物理值按双精度浮点数计算，完整整数见原始值";
  }
}
