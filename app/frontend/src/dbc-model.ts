import { compareDecimal, decimal } from "./decimal";
import type { CanFilter } from "./canfilter";
import { call, type DbcErrorJson, type DbcInfo, type DbcMsgSummary, type FrameJson } from "./ipc";
import { clipboardLine } from "./parser-results";

export interface Catalog { path: string; name: string; info: DbcInfo }
export interface DbcValue { raw: string; label: string; reachable?: boolean }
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
export type CheckCategory = "all" | "identity" | "layout" | "mux" | "value";
export interface CheckQuery { text: string; category: CheckCategory; offset: number }
type DbcField = Pick<DbcSignal, "startBit" | "length" | "littleEndian">;
export interface DbcCheck {
  message: number;
  position: number | null;
  signal: string | null;
  line: number;
  relatedLine: number | null;
  relatedName: string | null;
  code: string;
  title: string;
  detail: string;
  overlap: [DbcField, DbcField] | null;
}

export function readChecks(dbcId: number, query: CheckQuery): Promise<Page<DbcCheck> & { total: number }> {
  return call("dbc_checks", { dbcId, query });
}

export function checkText(dbcId: number, query: CheckQuery): Promise<string> {
  return call("dbc_check_text", { dbcId, query });
}

export type Definition =
  | { type: "messages"; index: number; msg: DbcMsgSummary }
  | { type: "signals"; signal: DbcSignal; msg: DbcMsgSummary };
export type Entry =
  | Definition
  | { type: "checks"; issue: DbcCheck; msg: DbcMsgSummary }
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

export interface FrameDefinition {
  message: number;
  position?: number;
  actualExtended: boolean;
}

/** Mirror MessageIndex::lookup, including the first declaration for repeated
 * IDs and the low-ID fallback when a text log omits the extended marker. */
export function frameDefinition(
  info: DbcInfo, frame: Pick<FrameJson, "canId" | "isExtended" | "msgName" | "errorFrame">, position?: number,
): FrameDefinition | undefined {
  if (frame.errorFrame || frame.msgName === undefined) return;
  const actualExtended = !!frame.isExtended;
  const format = actualExtended || frame.canId > 0x7ff;
  let message = -1;
  for (let i = 0; i < info.messages.length; i++) {
    const entry = info.messages[i];
    if (busId(entry) !== frame.canId) continue;
    if (extended(entry) === format) { message = i; break; }
    if (!format && message < 0) message = i;
  }
  const msg = info.messages[message];
  if (!msg || msg.name !== frame.msgName) return;
  if (position !== undefined && (!Number.isInteger(position) || position < 0 || position >= msg.signalCount)) return;
  return { message, position, actualExtended };
}

export function entryFilter(entry: Definition, value?: DbcValue): CanFilter {
  const id = busId(entry.msg);
  const filter: CanFilter = { idFrom: id, idTo: id, extended: extended(entry.msg) };
  if (entry.type === "messages") return filter;
  filter.signalName = entry.signal.name;
  filter.signalPosition = entry.signal.position + 1;
  filter.signalOp = value ? "==" : "present";
  if (value) {
    if (entry.signal.kind === "f32" || entry.signal.kind === "f64") filter.signalEnumCode = value.raw;
    else filter.signalRaw = value.raw;
  }
  return filter;
}

export function typeLabel(s: DbcSignal): string {
  return s.kind === "f32" || s.kind === "f64" ? s.kind : s.kind + s.length;
}

export function muxLabel(s: DbcSignal): string {
  if (!s.mux) return "常规";
  return s.mux === "M" ? "选择器 M" : "复用 " + s.mux;
}

/** Keep trailing zeroes and exponent notation. Do not offer a shortcut if the
 * declared range would change in the double-precision physical value field. */
export function physicalBounds(s: DbcSignal) {
  const lower = s.minimum.trim(), upper = s.maximum.trim();
  const a = decimal(lower), b = decimal(upper);
  const at = `DBC 第 ${s.line} 行`;
  if (!a || !b) throw new Error(at + "的限值不是有效十进制数");
  const order = compareDecimal(a, b);
  if (order > 0) throw new Error(at + "的下限高于上限");
  const min = decimal(String(Number(lower))), max = decimal(String(Number(upper)));
  if (!min || !max || compareDecimal(a, min) || compareDecimal(b, max)) {
    throw new Error(at + "的限值超出物理读数精度");
  }
  return { lower, upper, line: s.line, constant: order === 0 };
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
  if (w.kind.startsWith("conflicting VAL_ labels")) return "同一原始值的枚举文本冲突，已省略冲突标签";
  switch (w.kind) {
    case "bad BO_": return "报文声明格式错误";
    case "bad BO_ id": return "报文 ID 超出整数范围";
    case "bad BO_ dlc": return "报文长度无效";
    case "invalid BO_ id (reserved bits 29 or 30 set)": return "报文 ID 占用了第 29 或 30 保留位";
    case "bad SG_": return "信号声明格式错误";
    case "SG_ outside BO_": return "信号缺少有效的报文声明";
    case "bad VAL_": case "empty VAL_": return "枚举声明格式错误或没有可用值";
    case "bad VAL_ id": return "枚举报文 ID 超出整数范围";
    case "missing VAL_ semicolon": return "枚举声明缺少结尾分号";
    case "unexpected text after VAL_": return "枚举声明结尾有多余内容";
    case "ambiguous VAL_ signal": return "枚举对应多个同名信号，未应用该表";
    case "VAL_ references an unknown signal": return "找不到枚举对应的信号，请核对 ID 和名称";
    case "bad VAL_ pair": case "bad VAL_ value": return "枚举值或文本格式错误";
    case "signal length out of range": return "信号长度超出 1–64 位";
    case "bad mux index": return "复用编号无效";
    case "bad start_bit": return "信号起始位无效";
    case "bad length": return "信号长度无效";
    case "bad factor": case "bad offset": case "non-finite factor or offset": return "比例或偏移无效";
    case "SIG_VALTYPE_ 1 requires 32 bits": return "单精度信号需为 32 位";
    case "SIG_VALTYPE_ 2 requires 64 bits": return "双精度信号需为 64 位";
    case "SIG_VALTYPE_ references an unknown signal": return "找不到类型声明对应的信号";
    case "SIG_VALTYPE_ selector must be an integer": return "复用选择器必须为整数";
    case "conflicting SIG_VALTYPE_ declarations": return "同一信号的类型声明冲突";
    case "bad SIG_VALTYPE_": case "bad SIG_VALTYPE_ (expected 0, 1 or 2 and a semicolon)": return "类型声明应为 0、1 或 2，以分号结尾";
    case "bad SIG_VALTYPE_ id": return "类型声明的报文 ID 超出整数范围";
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
  if (row.type === "checks") {
    const r = row.issue;
    return clipboardLine([String(r.line), r.title, hexId(m), extended(m) ? "扩展" : "标准", m.name,
      r.position == null ? "" : String(r.position + 1), r.signal ?? "", String(r.relatedLine ?? ""),
      r.relatedName ?? "", r.code, r.detail]);
  }
  const prefix = [messageId(m), m.name, String(m.dlc), m.transmitter];
  if (row.type === "messages") return clipboardLine([...prefix, String(m.signalCount), String(m.line)]);
  const s = row.signal;
  return clipboardLine([...prefix, s.name, String(s.position + 1), String(s.startBit), String(s.length),
    s.littleEndian ? "Intel" : "Motorola", typeLabel(s), s.mux, String(s.factor), String(s.offset),
    s.minimum, s.maximum, s.unit, s.receivers.join(", "), String(s.line)]);
}
