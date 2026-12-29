import { busId, extended, messageId, typeLabel, type DbcSignal, type Page } from "./dbc-model";
import { call, type DbcMsgSummary, type FrameJson, type SignalValueJson } from "./ipc";
import { floatBits } from "./canseries";
import { clipboardLine } from "./parser-results";

export type Sample = Pick<FrameJson, "lineNumber" | "dataHex" | "isFd" | "brs" | "esi" | "channel">;
export interface TrialRow {
  signal: DbcSignal;
  value: SignalValueJson | null;
  issue: string | null;
}
export interface TrialPage extends Page<TrialRow> {
  counts: { active: number; inactive: number; short: number };
}
export interface TrialQuery {
  message: number;
  data: number[];
  text: string;
  category: "all" | "active" | "inactive" | "short";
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
    v?.physical == null ? "" : String(v.physical), s.unit, v?.enumText ?? "",
    issue ?? (v?.physical == null ? "物理值无效" : v.enumMissing ? "未定义枚举" : ""),
  ];
}

export function trialTsv(msg: DbcMsgSummary, data: number[], rows: TrialRow[]): string {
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
