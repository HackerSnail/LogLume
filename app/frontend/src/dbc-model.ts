import type { CanFilter } from "./canfilter";
import { call, type DbcErrorJson, type DbcInfo, type DbcMsgSummary } from "./ipc";
import { clipboardLine } from "./parser-results";

export interface Catalog { path: string; name: string; info: DbcInfo }
export interface DbcValue { raw: string; label: string }
export interface DbcSignal {
  message: number;
  position: number;
  line: number;
  name: string;
  startBit: number;
  length: number;
  requiredBytes: number;
  littleEndian: boolean;
  kind: "i" | "u" | "f32" | "f64";
  mux: string;
  factor: number;
  offset: number;
  minimum: string;
  maximum: string;
  unit: string;
  receivers: string[];
  enumCount: number;
  matched: DbcValue | null;
}
export type Category = "all" | "float" | "enum" | "mux" | "overrun";
export interface SignalQuery { message?: number; text: string; offset: number; category: Category }
export interface Page<T> { count: number; offset: number; limit: number; rows: T[] }
export type Entry =
  | { type: "messages"; index: number; msg: DbcMsgSummary }
  | { type: "signals"; signal: DbcSignal; msg: DbcMsgSummary }
  | { type: "warnings"; warning: DbcErrorJson };
export type Mode = Entry["type"];

export function readSignals(dbcId: number, query: SignalQuery): Promise<Page<DbcSignal>> {
  return call("dbc_signals", { dbcId, query });
}

export function readValues(dbcId: number, s: DbcSignal, text: string, offset: number): Promise<Page<DbcValue>> {
  return call("dbc_values", { dbcId, message: s.message, position: s.position, text, offset });
}

export function busId(m: DbcMsgSummary): number { return m.id & 0x1fffffff; }
export function hexId(m: DbcMsgSummary): string { return "0x" + busId(m).toString(16).toUpperCase(); }
export function extended(m: DbcMsgSummary): boolean { return m.id >= 0x80000000 || busId(m) > 0x7ff; }
export function messageId(m: DbcMsgSummary): string {
  return hexId(m) + (extended(m) ? " · 扩展" : " · 标准");
}

export function entryFilter(entry: Exclude<Entry, { type: "warnings" }>, value?: DbcValue): CanFilter {
  const id = busId(entry.msg);
  const filter: CanFilter = { idFrom: id, idTo: id, extended: extended(entry.msg) };
  if (entry.type === "messages") return filter;
  filter.signalName = entry.signal.name;
  filter.signalPosition = entry.signal.position + 1;
  filter.signalOp = value ? "==" : "present";
  if (value) filter.signalRaw = value.raw;
  return filter;
}

export function typeLabel(s: DbcSignal): string {
  return s.kind === "f32" || s.kind === "f64" ? s.kind : s.kind + s.length;
}

export function muxLabel(s: DbcSignal): string {
  if (!s.mux) return "常规";
  return s.mux === "M" ? "选择器 M" : "复用 " + s.mux;
}

export function formula(s: DbcSignal): string {
  const offset = !s.offset ? "" : (s.offset < 0 ? " − " : " + ") + Math.abs(s.offset);
  return "原始值" + (s.factor === 1 ? "" : " × " + s.factor) + offset;
}

/** Index by raw bit significance, from LSB to MSB. DBC Motorola starts at
 * the MSB and jumps from bit 0 to bit 7 of the next payload byte. */
export function signalBits(s: Pick<DbcSignal, "length" | "startBit" | "littleEndian">): number[] {
  const bits: number[] = [];
  let bit = s.startBit;
  for (let i = 0; i < s.length; i++) {
    bits.push(bit);
    bit += s.littleEndian ? 1 : bit % 8 === 0 ? 15 : -1;
  }
  return s.littleEndian ? bits : bits.reverse();
}

export function reason(w: DbcErrorJson): string {
  switch (w.kind) {
    case "bad BO_": return "报文声明格式错误";
    case "bad SG_": return "信号声明格式错误";
    case "SG_ outside BO_": return "信号缺少有效的报文声明";
    case "bad VAL_ pair": case "bad VAL_ value": return "枚举值或文本格式错误";
    case "signal length out of range": return "信号长度超出 1–64 位";
    case "bad factor": case "non-finite factor or offset": return "比例或偏移无效";
    case "SIG_VALTYPE_ 1 requires 32 bits": return "单精度信号需为 32 位";
    case "SIG_VALTYPE_ 2 requires 64 bits": return "双精度信号需为 64 位";
    case "ambiguous SIG_VALTYPE_ signal": return "同名信号的浮点声明有歧义";
    default: return w.kind;
  }
}

export function localEntries(info: DbcInfo, mode: "messages" | "warnings", text: string): Entry[] {
  const terms = text.toLowerCase().trim().split(/\s+/);
  const matches = (s: string) => {
    const haystack = s.toLowerCase();
    return terms.every(t => haystack.includes(t));
  };
  const rows: Entry[] = [];
  if (mode === "messages") {
    info.messages.forEach((msg, index) => {
      if (!text || matches([messageId(msg), msg.name, busId(msg), msg.id, msg.transmitter].join(" "))) {
        rows.push({ type: mode, index, msg });
      }
    });
  } else {
    for (const warning of info.errors) {
      if (!text || matches([warning.line, warning.kind, reason(warning), warning.context].join(" "))) {
        rows.push({ type: mode, warning });
      }
    }
  }
  return rows;
}

export function entryText(row: Entry): string {
  if (row.type === "warnings") {
    const w = row.warning;
    return clipboardLine([String(w.line), reason(w), w.kind, w.context]);
  }
  const m = row.msg;
  const prefix = [messageId(m), m.name, String(m.dlc), m.transmitter];
  if (row.type === "messages") return clipboardLine([...prefix, String(m.signalCount), String(m.line)]);
  const s = row.signal;
  return clipboardLine([...prefix, s.name, String(s.position + 1), String(s.startBit), String(s.length),
    s.littleEndian ? "Intel" : "Motorola", typeLabel(s), s.mux, String(s.factor), String(s.offset),
    s.minimum, s.maximum, s.unit, s.receivers.join(", "), String(s.line)]);
}
