import { canRegexPreview, type FrameJson, type PatternTrial } from "./ipc";
import { CAN_PATTERN, CAN_REGEX_HINT } from "./can-regex";
import { kindLabel } from "./canseries";
import { openRuleDialog } from "./pattern-dialog";
import type { TrialSource } from "./pattern-rules";

export const CAN_RULE_STORE = "lumelog.can-patterns.v1";
export const canExamples = [
  { name: "微秒 · 通道 · 格式 · 类型", pattern: CAN_PATTERN, ignoreCase: false,
    sample: "0 can0 STD classic 123#01\n100 can1 EXT FD 123#AABB\n10000 can0 STD classic 123#02" },
  { name: "ID#数据 · 可带秒数和通道", ignoreCase: false,
    pattern: String.raw`^(?:\((?<ts>[0-9.]+)\)\s+)?(?:(?<channel>v?can[0-9]+)\s+)?(?<id>(?:0x)?[0-9A-Fa-f]+)#(?<data>.*)$`,
    sample: "(1.005) can1 123#ABCD\nvcan0 18FEF100#01.02.03\n0x321#00 FF" },
  { name: "毫秒 · 通道 · ID · 数据（CSV）", ignoreCase: false,
    pattern: String.raw`^(?<ts_ms>[^,]+),(?<channel>[^,]+),(?<id>[^,]+),(?<data>.*)$`,
    sample: "0,1,0x2AA,00 11\n10,2,123,CC,DD\n20,1,2AA,ABCD" },
  { name: "键值对 · ID 与数据", ignoreCase: true,
    pattern: String.raw`\bid\s*[:=]\s*(?<id>(?:0x)?[a-f0-9]+)\s+data\s*[:=]\s*(?<data>.*)$`,
    sample: "RX ID=0x123 DATA=55-01-02\nTx id:7df data: 00 21\nWARN dropped frame" },
];

function expression(pattern: string, ignore: boolean): string {
  return ignore ? "(?i)" + pattern : pattern;
}

function cells(f: FrameJson): string[] {
  const flags = f.isFd ? ` · BRS ${Number(f.brs)} ESI ${Number(f.esi)}` : "";
  const time = f.timestampMs === undefined ? "缺失" : String(Number(f.timestampMs.toFixed(6)));
  return [f.canIdHex, String(f.channel), time, kindLabel(f) + flags, String(f.dlc), f.dataHex || "—"];
}

async function preview(pattern: string, ignore: boolean, lines: string[]): Promise<PatternTrial> {
  const result = await canRegexPreview(expression(pattern, ignore), lines);
  return {
    keys: ["ID", "通道", "时间 (ms)", "类型", "DLC", "数据"],
    rows: result.map(({ frame, reason }) => ({ cells: frame ? cells(frame) : [], reason })),
  };
}

function summary(result: PatternTrial): string {
  const frames = result.rows.filter(r => !r.reason);
  const missing = frames.filter(r => r.cells[2] === "缺失").length;
  return `识别 ${frames.length}/${result.rows.length} 帧${missing ? " · 缺时间戳 " + missing : ""}`;
}

export function openCanPattern(source: TrialSource, initial: string, target: "panel" | "timing" | "limits",
  apply: (pattern: string, run: boolean) => void): void {
  const ignoreCase = initial.startsWith("(?i)");
  const pattern = ignoreCase ? initial.slice(4) : initial;
  const panel = target === "panel";
  openRuleDialog(source, { pattern, ignoreCase }, (value, ignore, _keys, run, finish) => {
    if (finish()) apply(expression(value, ignore), run);
  }, {
    store: CAN_RULE_STORE, title: "CAN 正则试跑与规则", examples: canExamples,
    hint: CAN_REGEX_HINT + "。可选 channel、extended（STD / EXT）、kind（classic / fd / remote / error）、fd、brs、esi、dlc。每行取首个匹配，使用 Rust 正则。",
    preview, summary, action: panel ? "应用到面板" : target === "limits" ? "填入越界检查" : "填入周期检查",
    alternate: panel ? { name: "decode", label: "应用并解析全文" } : undefined,
    footer: "试跑最多 12 行，不保存样本。时间统一显示为毫秒。",
  });
}
