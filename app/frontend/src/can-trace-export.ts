import type { ParserColumn, ParserRow } from "./ipc";
import { exportTable, rowBatches, type TableSource, type WriteProgress } from "./parser-export";
import { frameAt, signalAt, timeDelta, valueText, type Channel, type Group, type Span } from "./can-trace-data";
import { floatBits, kindLabel } from "./canseries";

export interface TraceFile { source: TableSource; name: string }
export interface TraceRange {
  group: Group;
  field: Channel;
  values: Float64Array;
  span: Span;
  pin?: number;
}

export function traceColumns({ field, pin }: TraceRange): ParserColumn[] {
  const pairs = [
    ["index", "组内帧序号"], ["time", "时间 (ms)"], ["channel", "通道"], ["id", "ID"],
    ["kind", "帧类型"], ["message", "消息"], ["dlc", "DLC"], ["data", "数据 (HEX)"],
    ["reading", "读数"], ["value", "值"], ["unit", "单位"], ["status", "状态"],
  ];
  if (field.signal !== undefined) pairs.push(
    ["definition", "DBC 定义序号"], ["raw", "原始值"], ["bits", "浮点原始位"], ["label", "枚举"]);
  if (pin !== undefined) pairs.push(
    ["reference", "参考帧组内序号"], ["deltaTime", "时间差 (ms)"], ["deltaValue", "读数差"]);
  return pairs.map(([key, label]) => ({ key, label }));
}

function finite(n: number) {
  return Number.isFinite(n) ? String(n) : "";
}

/** Iterate the captured frames, never chart pixels. Keep missing rows, exact
 * integer bits and invalid floats so a spike or gap can be audited later. */
export function* traceRows({ group, field, values, span, pin }: TraceRange): Generator<ParserRow> {
  const ref = pin === undefined ? undefined : frameAt(group, pin);
  for (let i = span.lo; i <= span.hi; i++) {
    const f = frameAt(group, i), v = values[i];
    const s = field.signal === undefined ? undefined : signalAt(f, field.signal);
    const status = [
      Number.isFinite(v) ? "" : valueText(group, field, i, v),
      s?.enumMissing ? "枚举未定义" : s?.enumText === "" ? "枚举空文本" : "",
    ].filter(Boolean).join(" · ");
    const cells = [
      String(i + 1), String(f.timestampMs ?? ""), String(f.channel), f.canIdHex, kindLabel(f),
      f.msgName ?? "", String(f.dlc), f.dataHex, field.label, finite(v), field.unit,
      status,
    ];
    if (field.signal !== undefined) {
      const raw = s?.rawExact ?? String(s?.raw ?? "");
      cells.push(String(field.signal + 1), s?.rawFloat ?? raw, floatBits(s), s?.enumText ?? "");
    }
    if (pin !== undefined) {
      const dt = timeDelta(f.timestampMs, ref?.timestampMs);
      cells.push(String(pin + 1), finite(dt), finite(v - values[pin]));
    }
    yield { line: f.lineNumber, cells };
  }
}

export function exportTrace(
  file: TraceFile, range: TraceRange, format: "csv" | "tsv", signal: AbortSignal, progress: WriteProgress,
): Promise<number | null> {
  const { group, field, span: { lo, hi } } = range;
  const f = frameAt(group, lo);
  const columns = traceColumns(range);
  return exportTable({
    source: file.source, format, count: hi - lo + 1, columns, trace: true,
    defaultPath: `${file.name}-CAN${f.channel}-${f.canIdHex}-${field.key}-${lo + 1}-${hi + 1}.${format}`,
    batches: rowBatches(traceRows(range), columns.length),
  }, signal, progress);
}
