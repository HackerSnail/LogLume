import type { ParserColumn, ParserRow } from "./ipc";
import { clipboardLine } from "./parser-results";
import { exportTable, rowBatches, type WriteProgress } from "./parser-export";
import { kindLabel } from "./canseries";
import type { TraceFile } from "./can-trace-export";
import { counterLabels, type CounterReport } from "./can-counter";

export function counterColumns(binary: boolean): ParserColumn[] {
  return [
    ["previousLine", binary ? "上一帧号" : "上一行号"], ["index", "组内帧序号"], ["state", "计数状态"],
    ["previous", "上一原始值"], ["expected", "期望值"], ["value", "当前原始值"], ["skipped", "单圈跳过值数"],
    ["elapsed", "间隔 (ms)"], ["clock", "时间说明"], ["beforeTime", "上一帧时间 (ms)"], ["time", "当前帧时间 (ms)"],
    ["channel", "通道"], ["id", "ID"], ["kind", "帧类型"], ["message", "消息"],
    ["field", "读数"], ["definition", "DBC 定义序号"], ["byte", "字节序号"], ["offset", "起始位"], ["width", "位宽"],
    ["start", "起始值"], ["modulus", "模数"], ["step", "步长"], ["maxGap", "最大间隔 (ms)"],
    ["first", "检查首帧序号"], ["last", "检查末帧序号"], ["beforeData", "上一帧数据 (HEX)"], ["data", "当前帧数据 (HEX)"],
  ].map(([key, label]) => ({ key, label }));
}

const text = (n?: number | bigint) => typeof n === "bigint" || Number.isFinite(n) ? String(n) : "";

export function counterRow(report: CounterReport, index: number): ParserRow {
  const { field, span } = report.range;
  const { start, modulus, step, maxGapMs, bits } = report.settings;
  const { kind, frame, before, ms, previous, expected, value, skipped, clock } = report.at(index);
  return {
    line: frame.lineNumber,
    cells: [
      text(before?.lineNumber), text(index + 1), counterLabels[kind], text(previous), text(expected), text(value),
      text(skipped), text(ms), clock, text(before?.timestampMs), text(frame.timestampMs), text(frame.channel),
      frame.canIdHex, kindLabel(frame), frame.msgName ?? "", field.label, field.signal === undefined ? "" : text(field.signal + 1),
      text(field.byte), text(bits?.offset), text(bits?.width), text(start), text(modulus), text(step), text(maxGapMs),
      text(span.lo + 1), text(span.hi + 1), before?.dataHex ?? "", frame.dataHex,
    ],
  };
}

export function counterText(report: CounterReport, rows: Uint32Array, binary: boolean) {
  const lines = [clipboardLine([binary ? "帧号" : "行号", ...counterColumns(binary).map(c => c.label)])];
  for (const index of rows) {
    const row = counterRow(report, index);
    lines.push(clipboardLine([String(row.line), ...row.cells]));
  }
  return lines.join("\n");
}

export function exportCounter(
  file: TraceFile, report: CounterReport, indices: Uint32Array,
  format: "csv" | "tsv", signal: AbortSignal, progress: WriteProgress,
) {
  const { field, span } = report.range;
  const { frame } = report.at(span.lo);
  const columns = counterColumns(file.source.kind === "blf");
  function* rows() {
    for (const index of indices) yield counterRow(report, index);
  }
  return exportTable({
    source: file.source, format, count: indices.length, columns, trace: true,
    defaultPath: `${file.name}-CAN${frame.channel}-${frame.canIdHex}-${field.key}-计数-${span.lo + 1}-${span.hi + 1}.${format}`,
    batches: rowBatches(rows(), columns.length),
  }, signal, progress);
}
