import type { Command } from "./palette";

/** Palette, macro deserialization and worker progress share one set of
 * operation names. Persisted macro keys remain independent of the labels. */
export const LINE_ACTIONS = {
  "sort-asc": ["行排序（升序）", "按本机语言规则比较整行文本"],
  "sort-desc": ["行排序（降序）", "按本机语言规则比较整行文本"],
  "sort-natural-asc": ["自然排序（升序）", "按文本中的数字段排序，例如设备2、设备10"],
  "sort-natural-desc": ["自然排序（降序）", "按文本中的数字段排序，例如设备10、设备2"],
  "sort-number-asc": ["数值排序（升序）", "精确比较十进制数和科学计数法，非数值行位置不变"],
  "sort-number-desc": ["数值排序（降序）", "精确比较十进制数和科学计数法，非数值行位置不变"],
  reverse: ["行反转", "颠倒各组的行顺序"],
  dedupe: ["行去重", "完全相同的行只保留首次出现的一行"],
  "dedupe-adjacent": ["连续行去重", "仅合并连续出现的相同行，保留首次出现的一行"],
  "keep-repeated": ["仅保留重复行", "保留出现两次及以上的行，包括第一次出现的行"],
  "keep-unique": ["仅保留不重复行", "只保留出现一次的行，删除重复行的所有副本"],
  "drop-empty": ["删除空行", "同时删除仅含空白字符的行"],
  "collapse-empty": ["合并连续空行", "连续的空白行只保留第一行，保留原有空白字符"],
  trim: ["Trim 行首尾空格", "去掉每行两端的空白字符"],
  "trim-start": ["删除行首空格", "去掉每行开头的空白字符，保留行尾"],
  "trim-end": ["删除行尾空格", "去掉每行末尾的空白字符，保留缩进"],
  upper: ["转大写", "将每行文字转换为大写"],
  lower: ["转小写", "将每行文字转换为小写"],
  join: ["合并为一行", "去掉两端空白，用一个空格连接所有非空行"],
} as const;

export type LineOp = keyof typeof LINE_ACTIONS;
export const LINE_OPS = Object.keys(LINE_ACTIONS) as LineOp[];

export function lineCommands(run: (op: LineOp) => void): Command[] {
  return LINE_OPS.map(op => ({
    id: op === "reverse" || op === "join" ? op + "-lines" : op,
    title: LINE_ACTIONS[op][0],
    detail: LINE_ACTIONS[op][1],
    run: () => run(op),
  }));
}
