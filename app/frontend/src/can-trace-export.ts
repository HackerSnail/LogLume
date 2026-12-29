import type { ParserColumn, ParserRow } from "./ipc";
import { exportTable, rowBatches, type TableSource, type WriteProgress } from "./parser-export";
import { frameAt, signalAt, timeDelta, valueText, type Group, type Span, type TraceSeries } from "./can-trace-data";
import { floatBits, kindLabel } from "./canseries";
import { clipboardLine } from "./parser-results";

export interface TraceFile { source: TableSource; name: string }
export interface TraceRange extends TraceSeries {
  group: Group;
  compare?: TraceSeries;
  span: Span;
  pin?: number;
}

export function traceColumns({ field, pin, compare }: TraceRange): ParserColumn[] {
  const pairs = [
    ["index", "组内帧序号"], ["time", "时间 (ms)"], ["channel", "通道"], ["id", "ID"],
    ["kind", "帧类型"], ["message", "消息"], ["dlc", "DLC"], ["data", "数据 (HEX)"],
    ["reading", "读数"], ["value", "值"], ["unit", "单位"], ["status", "状态"],
  ];
  if (field.signal !== undefined) pairs.push(
    ["definition", "DBC 定义序号"], ["raw", "原始值"], ["bits", "浮点原始位"], ["label", "枚举"]);
  if (pin !== undefined) pairs.push(
    ["reference", "参考帧组内序号"], ["deltaTime", "时间差 (ms)"], ["deltaValue", "读数差"]);
  if (compare) {
    pairs.push(["compareReading", "对照读数"], ["compareValue", "对照值"],
      ["compareUnit", "对照单位"], ["compareStatus", "对照状态"]);
    if (compare.field.signal !== undefined) pairs.push(
      ["compareDefinition", "对照 DBC 定义序号"], ["compareRaw", "对照原始值"],
      ["compareBits", "对照浮点原始位"], ["compareLabel", "对照枚举"]);
    if (pin !== undefined) pairs.push(["compareDeltaValue", "对照读数差"]);
  }
  return pairs.map(([key, label]) => ({ key, label }));
}

function finite(n: number) {
  return Number.isFinite(n) ? String(n) : "";
}

function appendReading(cells: string[], group: Group, { field, values }: TraceSeries, i: number) {
  const v = values[i];
  const s = field.signal === undefined ? undefined : signalAt(frameAt(group, i), field.signal);
  const status = [
    Number.isFinite(v) ? "" : valueText(group, field, i, v),
    s?.enumMissing ? "枚举未定义" : s?.enumText === "" ? "枚举空文本" : "",
  ].filter(Boolean).join(" · ");
  cells.push(field.label, finite(v), field.unit, status);
  if (field.signal !== undefined) {
    const raw = s?.rawExact ?? String(s?.raw ?? "");
    cells.push(String(field.signal + 1), s?.rawFloat ?? raw, floatBits(s), s?.enumText ?? "");
  }
}

function traceRow(range: TraceRange, i: number): ParserRow {
  const { group, values, compare, pin } = range;
  const f = frameAt(group, i);
  const cells = [
    String(i + 1), String(f.timestampMs ?? ""), String(f.channel), f.canIdHex, kindLabel(f),
    f.msgName ?? "", String(f.dlc), f.dataHex,
  ];
  appendReading(cells, group, range, i);
  if (pin !== undefined) {
    const dt = timeDelta(f.timestampMs, frameAt(group, pin).timestampMs);
    cells.push(String(pin + 1), finite(dt), finite(values[i] - values[pin]));
  }
  if (compare) {
    appendReading(cells, group, compare, i);
    if (pin !== undefined) cells.push(finite(compare.values[i] - compare.values[pin]));
  }
  return { line: f.lineNumber, cells };
}

/** Iterate the captured frames, never chart pixels. Preserve both readings
 * on the same row, even if one is absent in this multiplexed branch. */
export function* traceRows(range: TraceRange): Generator<ParserRow> {
  for (let i = range.span.lo; i <= range.span.hi; i++) yield traceRow(range, i);
}

/** Keep the original compact, ten-column clipboard format for a single
 * reading. Comparisons share the export schema including gaps and deltas. */
export function traceText(range: TraceRange, cursor: number, binary: boolean) {
  const { group, pin, field, values } = range;
  const items = pin === undefined || pin === cursor ? [cursor] : [pin, cursor];
  const columns = range.compare ? traceColumns(range).map(c => c.label) :
    ["组内帧序号", "时间 (ms)", "通道", "ID", "帧类型", "读数", "值", "单位", "数据"];
  const lines = [clipboardLine([binary ? "帧号" : "行号", ...columns])];
  for (const i of items) {
    const f = frameAt(group, i);
    const cells = range.compare ? traceRow(range, i).cells : [
      String(i + 1), String(f.timestampMs ?? ""), String(f.channel), f.canIdHex, kindLabel(f),
      field.label, finite(values[i]), field.unit, f.dataHex,
    ];
    lines.push(clipboardLine([String(f.lineNumber), ...cells]));
  }
  return lines.join("\n");
}

export function exportTrace(
  file: TraceFile, range: TraceRange, format: "csv" | "tsv", signal: AbortSignal, progress: WriteProgress,
): Promise<number | null> {
  const { group, field, span: { lo, hi } } = range;
  const f = frameAt(group, lo);
  const columns = traceColumns(range);
  const key = range.compare ? field.key + "-" + range.compare.field.key : field.key;
  return exportTable({
    source: file.source, format, count: hi - lo + 1, columns, trace: true,
    defaultPath: `${file.name}-CAN${f.channel}-${f.canIdHex}-${key}-${lo + 1}-${hi + 1}.${format}`,
    batches: rowBatches(traceRows(range), columns.length),
  }, signal, progress);
}
