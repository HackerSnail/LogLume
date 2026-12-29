import type { ParserColumn, ParserRow } from "./ipc";
import { exportTable, rowBatches, type WriteProgress } from "./parser-export";
import { clipboardLine } from "./parser-results";
import { frameAt } from "./can-trace-data";
import type { TraceFile } from "./can-trace-export";
import type { Excursions, Limits } from "./can-limits";
import { excess, excessText, type LimitOrder } from "./can-limit-order";
import { kindLabel } from "./canseries";

function filtered(limits: Limits): boolean {
  return limits.minFrames !== undefined || limits.minMs !== undefined || limits.maxGapMs !== undefined;
}

export function excursionColumns(binary: boolean, limits: Limits = {}): ParserColumn[] {
  const source = binary ? "帧号" : "行号";
  return [
    ["end", "结束" + source], ["peak", "极值" + source], ["number", "越界段序号"],
    ["channel", "通道"], ["id", "ID"], ["kind", "帧类型"], ["message", "消息"],
    ["field", "读数"], ["definition", "DBC 定义序号"], ["unit", "单位"],
    ["lower", "下限"], ["upper", "上限"], ["side", "越界方向"], ["count", "连续帧数"],
    ["startIndex", "起点组内帧序号"], ["endIndex", "终点组内帧序号"], ["peakIndex", "极值组内帧序号"],
    ["startTime", "起点时间 (ms)"], ["endTime", "终点时间 (ms)"], ["elapsed", "首末跨度 (ms)"],
    ["clock", "时间异常"], ["peakValue", "极值"], ["peakTime", "极值时间 (ms)"], ["peakData", "极值数据 (HEX)"],
    ["from", "检查首帧序号"], ["to", "检查末帧序号"],
    ...(filtered(limits) ? [
      ["minFrames", "最少连续帧数"], ["minMs", "最短跨度 (ms)"], ["maxGapMs", "最大间隔 (ms)"],
    ] : []),
  ].map(([key, label]) => ({ key, label }));
}

const finite = (value?: number) => Number.isFinite(value) ? String(value) : "";

export function excursionRow(report: Excursions, index: number): ParserRow {
  const { group, field, values, span } = report.range;
  const { lo, hi, peak, elapsed, below, issue } = report.at(index);
  const a = frameAt(group, lo), b = frameAt(group, hi), extreme = frameAt(group, peak);
  return {
    line: a.lineNumber,
    cells: [
      String(b.lineNumber), String(extreme.lineNumber), String(index + 1), String(a.channel),
      a.canIdHex, kindLabel(a), a.msgName ?? "", field.label,
      field.signal !== undefined ? String(field.signal + 1) : "", field.unit,
      finite(report.limits.lower), finite(report.limits.upper), below ? "低于下限" : "高于上限", String(hi - lo + 1),
      String(lo + 1), String(hi + 1), String(peak + 1), finite(a.timestampMs), finite(b.timestampMs),
      finite(elapsed), issue ?? "", finite(values[peak]), finite(extreme.timestampMs), extreme.dataHex,
      String(span.lo + 1), String(span.hi + 1),
      ...(filtered(report.limits) ? [
        finite(report.limits.minFrames), finite(report.limits.minMs), finite(report.limits.maxGapMs),
      ] : []),
    ],
  };
}

function listColumns(binary: boolean, limits: Limits) {
  return [...excursionColumns(binary, limits), { key: "excess", label: "超限幅度" }];
}

function listRow(report: Excursions, index: number): ParserRow {
  const row = excursionRow(report, index);
  row.cells.push(excessText(excess(report, report.at(index))));
  return row;
}

function clipboardRows(binary: boolean, columns: ParserColumn[], rows: ParserRow[]) {
  const heading = [binary ? "起始帧号" : "起始行号", ...columns.map(c => c.label)];
  return [clipboardLine(heading), ...rows.map(row => clipboardLine([String(row.line), ...row.cells]))].join("\n");
}

export function excursionText(report: Excursions, index: number, binary: boolean) {
  return clipboardRows(binary, excursionColumns(binary, report.limits), [excursionRow(report, index)]);
}

export function excursionPageText(report: Excursions, indices: number[], binary: boolean) {
  return clipboardRows(binary, listColumns(binary, report.limits), indices.map(i => listRow(report, i)));
}

export function exportExcursions(
  file: TraceFile, report: Excursions, format: "csv" | "tsv", signal: AbortSignal, progress: WriteProgress,
  order?: LimitOrder,
): Promise<number | null> {
  const { group, field, span } = report.range;
  const first = frameAt(group, span.lo);
  const columns = (order ? listColumns : excursionColumns)(file.source.kind === "blf", report.limits);
  const count = order?.count ?? report.count;
  const label = order ? "越界列表" : "越界";
  function* rows() {
    for (let i = 0; i < count; i++) {
      yield order ? listRow(report, order.indices?.[i] ?? i) : excursionRow(report, i);
    }
  }
  return exportTable({
    source: file.source, format, count, columns, trace: true,
    defaultPath: `${file.name}-CAN${first.channel}-${first.canIdHex}-${field.key}-${label}-${span.lo + 1}-${span.hi + 1}.${format}`,
    batches: rowBatches(rows(), columns.length),
  }, signal, progress);
}
