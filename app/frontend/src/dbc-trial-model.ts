import { busId, extended, messageId, physicalBounds, typeLabel, type DbcSignal, type Page } from "./dbc-model";
import { call, type DbcMsgSummary, type FrameJson, type SignalValueJson } from "./ipc";
import { floatBits } from "./canseries";
import { clipboardLine } from "./parser-results";

export type Sample = Pick<FrameJson, "lineNumber" | "dataHex" | "isFd" | "brs" | "esi" | "channel">;
export const changeText = {
  same: "未变化", modified: "值变化", gained: "新增读数", lost: "缺失读数", status: "原因变化",
};
type Change = keyof typeof changeText;
export interface Reading {
  value: SignalValueJson | null;
  issue: string | null;
}
export interface TrialRow extends Reading {
  signal: DbcSignal;
  before?: Reading & { change: Change };
}
export interface TrialPage extends Page<TrialRow> {
  counts: { active: number; inactive: number; short: number };
  differences?: Record<Exclude<Change, "same">, number>;
}
export interface TrialQuery {
  message: number;
  data: number[];
  text: string;
  category: "all" | "active" | "inactive" | "short" | "compared" | "changed" | Exclude<Change, "same">;
  baseline?: number[];
  offset: number;
}

export function readTrial(dbcId: number, query: TrialQuery): Promise<TrialPage> {
  return call("dbc_trial", { dbcId, query });
}

/** Never join two half bytes across a separator. */
export function parsePayload(input: string): number[] {
  const value = input.trim();
  if (!value) return [];
  if (value.length > 1024) throw new Error("输入过长，请仅粘贴载荷字节");
  const bytes: number[] = [];
  for (const part of value.split(/\s*[,.:]\s*|\s+/)) {
    const hex = part.replace(/^0x/i, "");
    if (!/^[0-9a-f]+$/i.test(hex)) throw new Error("请输入十六进制载荷，可用空格、逗号、冒号或点分隔字节");
    if (hex.length % 2) throw new Error("每个字节需要两位十六进制数");
    if (bytes.length + hex.length / 2 > 64) throw new Error("CAN 载荷最多 64 字节");
    for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  }
  return bytes;
}

export const hexByte = (b: number) => b.toString(16).toUpperCase().padStart(2, "0");
export const payloadText = (data: number[], sep = " ") => data.map(hexByte).join(sep);

export function candumpText(msg: DbcMsgSummary, data: number[], sample?: Sample) {
  const id = busId(msg).toString(16).toUpperCase().padStart(extended(msg) ? 8 : 3, "0");
  const fd = sample?.isFd || data.length > 8;
  const flags = Number(!!sample?.brs) + 2 * Number(!!sample?.esi);
  return `can${sample?.channel ?? 0} ${id}${fd ? "##" + flags : "#"}${payloadText(data, "")}`;
}

export function trialCells(row: TrialRow): string[] {
  const { signal: s, value: v, issue } = row;
  const raw = v ? v.rawFloat ?? v.rawExact ?? String(v.raw) : "";
  return [
    String(s.position + 1), s.name, s.mux, raw,
    v?.physical == null ? "" : Object.is(v.physical, -0) ? "-0" : String(v.physical), s.unit, v?.enumText ?? "",
    issue ?? (v?.physical == null ? "物理值无效" : v.enumMissing ? "未定义枚举" : ""),
  ];
}

export function trialTsv(msg: DbcMsgSummary, data: number[], rows: TrialRow[], baseline?: number[]): string {
  if (baseline) return comparisonTsv(msg, data, rows, baseline);
  const bytes = payloadText(data, "");
  const header = ["序号", "信号", "复用", "原始值", "物理值", "单位", "枚举", "状态",
    "类型", "浮点原始位", "起始位", "位长", "位序", "声明行号", "报文", "ID", "载荷 (HEX)"];
  return [clipboardLine(header), ...rows.map(row => {
    const s = row.signal;
    return clipboardLine([...trialCells(row), typeLabel(s), floatBits(row.value ?? undefined),
      String(s.startBit), String(s.length), s.littleEndian ? "Intel" : "Motorola", String(s.line),
      msg.name, messageId(msg), bytes]);
  })].join("\r\n");
}

function comparisonTsv(msg: DbcMsgSummary, data: number[], rows: TrialRow[], baseline: number[]) {
  const header = ["序号", "信号", "复用", "变化", "单位", "基准原始值", "当前原始值", "基准物理值", "当前物理值",
    "基准枚举", "当前枚举", "基准状态", "当前状态", "基准位模式", "当前位模式", "类型", "起始位", "位长", "位序",
    "声明行号", "报文", "ID", "基准载荷 (HEX)", "当前载荷 (HEX)"];
  const base = payloadText(baseline, ""), bytes = payloadText(data, "");
  return [clipboardLine(header), ...rows.map(row => {
    if (!row.before) throw new Error("缺少基准读数，请重新试算");
    const a = { signal: row.signal, ...row.before };
    const s = row.signal;
    const left = trialCells(a), right = trialCells(row);
    return clipboardLine([right[0], s.name, s.mux, changeText[row.before.change], s.unit,
      left[3], right[3], left[4], right[4], left[6], right[6], left[7], right[7],
      trialInput(a, "bits"), trialInput(row, "bits"), typeLabel(s), String(s.startBit), String(s.length),
      s.littleEndian ? "Intel" : "Motorola", String(s.line), msg.name, messageId(msg), base, bytes]);
  })].join("\r\n");
}

export const TRIAL_COPY_LIMIT = 16 * 1024 * 1024;

/** Walk declarations once, independent of the page currently on screen.
 * A changed query, closing the dialog or explicit cancellation aborts copying. */
export async function collectTrialTsv(
  dbcId: number, msg: DbcMsgSummary, query: TrialQuery, count: number,
  current: () => boolean, progress: (n: number) => void,
): Promise<string | undefined> {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let cursor = 0, length = 0, done = 0;
  while (done < count) {
    if (!current()) return;
    const rows = await call<TrialRow[]>("dbc_trial_chunk", { dbcId, query, cursor });
    if (!current()) return;
    const invalid = new Error("试算结果已变化，请重试");
    if (!rows.length || done + rows.length > count) throw invalid;
    for (const { signal } of rows) {
      if (signal.message !== query.message || signal.position < cursor || signal.position >= msg.signalCount) throw invalid;
      cursor = signal.position + 1;
    }
    let text = trialTsv(msg, query.data, rows, query.baseline);
    if (done) text = text.slice(text.indexOf("\r\n"));
    length += encoder.encode(text).length;
    if (length > TRIAL_COPY_LIMIT) throw new Error("内容超过 16 MiB，请缩小筛选范围");
    chunks.push(text);
    done += rows.length;
    progress(done);
  }
  return current() ? chunks.join("") : undefined;
}

export type InputMode = "raw" | "bits" | "physical";
export function trialPresets(s: DbcSignal, mode: InputMode): [string, string][] {
  if (mode === "physical") {
    try {
      const { lower, upper, constant } = physicalBounds(s);
      return constant ? [["声明值", lower]] : [["声明下限", lower], ["声明上限", upper]];
    } catch {
      return [];
    }
  }
  const width = BigInt(s.length);
  if (mode === "bits") {
    return [["全 0", "0x0"], ["全 1", "0x" + ((1n << width) - 1n).toString(16).toUpperCase()]];
  }
  if (s.kind === "f32" || s.kind === "f64") return [["−0", "-0"], ["+0", "0"]];
  const span = 1n << (s.kind === "i" ? width - 1n : width);
  return [["最小值", s.kind === "i" ? String(-span) : "0"], ["最大值", String(span - 1n)]];
}

export interface TrialEdit {
  message: number;
  position: number;
  data: number[];
  mode: InputMode;
  text: string;
}
export interface TrialPreview {
  data: number[];
  value: SignalValueJson;
  bits: string;
  affected: number;
  examples: string[];
  warnings: string[];
}

export function previewEdit(dbcId: number, edit: TrialEdit): Promise<TrialPreview> {
  return call("dbc_preview_edit", { dbcId, edit });
}

export function trialInput(row: TrialRow, mode: InputMode): string {
  const { value: v, signal: s } = row;
  if (!v) return "";
  if (mode === "bits") {
    const bits = BigInt.asUintN(s.length, BigInt(v.rawExact ?? v.raw));
    return "0x" + bits.toString(16).toUpperCase().padStart(Math.ceil(s.length / 4), "0");
  }
  if (mode === "physical") return v.physical === null ? "" : Object.is(v.physical, -0) ? "-0" : String(v.physical);
  return v.rawFloat ?? v.rawExact ?? String(v.raw);
}

/** Group continuous typing and keep programmatic replacements reversible.
 * Bound both the number of snapshots and the size of malformed pasted text. */
export class TrialHistory {
  private past: string[] = [];
  private future: string[] = [];
  private typing = false;
  constructor(private current: string) {}

  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  finish() { this.typing = false; }

  record(value: string, typing = false) {
    if (value === this.current) return;
    if ((!typing || !this.typing) && this.current.length <= 1024) {
      this.past.push(this.current);
      if (this.past.length > 50) this.past.shift();
    }
    this.future = [];
    this.current = value;
    this.typing = typing;
  }

  step(redo: boolean) {
    this.finish();
    const from = redo ? this.future : this.past;
    const to = redo ? this.past : this.future;
    const next = from.pop();
    if (next !== undefined) {
      if (this.current.length <= 1024) to.push(this.current);
      this.current = next;
    }
    return this.current;
  }
}
