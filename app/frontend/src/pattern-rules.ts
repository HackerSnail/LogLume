import type { Text } from "@codemirror/state";
import { docLinesAt } from "./ipc";

export const PATTERN_STORE = "lumelog.field-patterns.v1";
export interface Rule { name: string; pattern: string; ignoreCase: boolean }
export const examples: (Rule & { sample: string })[] = [
  { name: "设备与转速", pattern: String.raw`ECU(?<id>[0-9]+)\s+RPM:(?<rpm>[0-9.]+)`, ignoreCase: false,
    sample: "ECU07 RPM:0012.50\nECU13 RPM:3500\nECU08 离线" },
  { name: "时间、模块与消息", pattern: String.raw`^\[?(?<time>\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\]?\s+\[(?<module>[^\]]+)\]\s*(?<message>.*)$`,
    ignoreCase: false, sample: "[09:20:41.034] [ECU] 电压偏低\n09:20:41 [CAN] Frame lost" },
  { name: "CAN 文本帧", pattern: String.raw`^(?:\((?<time>[0-9.]+)\)\s+)?(?<bus>\S+)\s+(?<id>[0-9a-f]+)#(?<data>[0-9a-f]*)$`,
    ignoreCase: true, sample: "(1734250183.007) can0 1AF#01AB37\ncan1 430#0123" },
  { name: "传感器读数", pattern: String.raw`(?<sensor>[\w.]+)\s*[:=]\s*(?<value>[-+]?\d+(?:\.\d+)?)\s*(?<unit>[^\s,;]*)`,
    ignoreCase: false, sample: "温度 = -10.250 °C\nmotor.voltage: 24.0 V\nspeed=01234rpm" },
];

const encoder = new TextEncoder();
const MAX_RULES = 32;
function clean(input: unknown): Rule {
  const r = input as Partial<Rule> | null;
  if (typeof r?.name !== "string" || r.name !== r.name.trim() ||
      !r.name || r.name.length > 48 || /\p{Cc}/u.test(r.name) ||
      typeof r.pattern !== "string" || !r.pattern || /[\r\n]/.test(r.pattern) ||
      encoder.encode(r.pattern).length > 8192 || typeof r.ignoreCase !== "boolean") {
    throw new Error("请检查规则名称和表达式，名称最多 48 个字符");
  }
  // Only these three fields are eligible for local persistence.
  return { name: r.name, pattern: r.pattern, ignoreCase: r.ignoreCase };
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;
export class RuleBook {
  private version: string | null;
  rules: Rule[];

  constructor(private storage: StorageLike, private storeKey = PATTERN_STORE) {
    this.version = storage.getItem(this.storeKey);
    const list: unknown = this.version === null ? [] : JSON.parse(this.version);
    if (!Array.isArray(list) || list.length > MAX_RULES) throw new Error("规则列表无效");
    this.rules = list.map(clean);
    if (new Set(this.rules.map(r => r.name)).size !== this.rules.length) throw new Error("规则名称重复");
  }

  save(input: Rule): void {
    const rule = clean(input);
    this.write([rule, ...this.rules.filter(item => item.name !== rule.name)]);
  }

  remove(name: string): void {
    this.write(this.rules.filter(item => item.name !== name));
  }

  private write(next: Rule[]): void {
    if (next.length > MAX_RULES) throw new Error("本机最多保存 32 条规则，请先移除不再使用的规则");
    if (this.version !== this.storage.getItem(this.storeKey)) throw new Error("规则列表已变化，请重新打开窗口");
    const data = JSON.stringify(next);
    this.storage.setItem(this.storeKey, data);
    this.version = data;
    this.rules = next;
  }
}

export interface TrialSource {
  name: string;
  id: number;
  cursor: number;
  doc?: Text;
  current(): boolean;
  available(): { lines: number; indexing: boolean };
}

const TOO_LARGE = "试跑样本超过 64 KiB，请选择其他位置或粘贴短样本";
export function trialLines(raw: string): string[] {
  if (raw.length > 65536) throw new Error(TOO_LARGE);
  const rows = raw.replace(/\r\n?/g, "\n").split("\n");
  if (rows[rows.length - 1] === "") rows.pop();
  if (rows.length > 12) throw new Error("试跑样本最多 12 行");
  if (encoder.encode(raw).length > 65536) throw new Error(TOO_LARGE);
  return rows;
}

/** Sample only complete records. Never silently parse a clipped log preview
 * as if it were the end of the line. Keep the usable prefix of a window. */
export async function readTrial(source: TrialSource, first: number): Promise<string[]> {
  if (!Number.isSafeInteger(first) || first < 1) throw new Error("取样行号应为正整数");
  const { lines, indexing } = source.available();
  if (first > lines) throw new Error(indexing ? "取样行尚未索引，请稍后再试" : "取样行超出文档范围");
  const count = Math.min(12, lines - first + 1);
  const entries: string[] = [];
  let budget = 65536;
  const append = (text: string): boolean => {
    budget -= encoder.encode(text).length + 1;
    if (budget < 0) return false;
    entries.push(text);
    return true;
  };
  if (source.doc) {
    for (let n = first; n < first + count; n++) {
      const line = source.doc.line(n);
      if (line.from === source.doc.length) break;
      if (line.length >= budget || !append(line.text)) break;
    }
  } else {
    const page = await docLinesAt(source.id, Array.from({ length: count }, (_, i) => first + i - 1));
    if (page.invalidCount) throw new Error("样本中存在解码异常，请检查编码或粘贴样本");
    for (const line of page.lines) {
      if (line.sourceBytes != null || !append(line.text)) break;
    }
  }
  if (!entries.length) {
    if (source.doc && source.doc.line(first).from === source.doc.length) throw new Error("该行没有可取样的内容");
    throw new Error(TOO_LARGE);
  }
  return entries;
}
