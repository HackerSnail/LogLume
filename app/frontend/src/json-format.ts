import type { TextSlice } from "./text-job";
import { formattedText, Layout, MAX_ISSUES, OUTPUT_GROWTH, SyntaxIssue, type FormatPlan } from "./format-plan";

export type JsonCommand = "json" | "json-min" | "json-check" | "jsonl-check" | "jsonl-min";
const isSpace = (c: string) => c === " " || c === "\n" || c === "\r" || c === "\t";
const digit = (c: string) => c >= "0" && c <= "9";

function stringEnd(text: string, i: number, end: number): number {
  while (++i < end) {
    const c = text[i];
    if (c === '"') return i + 1;
    if (c < " ") throw new SyntaxIssue(i, "字符串中不能有未转义的控制字符");
    if (c !== "\\") continue;
    if (++i >= end) throw new SyntaxIssue(end, "转义序列不完整");
    if (text[i] === "u") {
      for (let n = 0; n < 4; n++) {
        if (++i >= end || !/[0-9a-f]/i.test(text[i])) throw new SyntaxIssue(i, "Unicode 转义需要四位十六进制数字");
      }
    } else if (!'"\\/bfnrt'.includes(text[i])) throw new SyntaxIssue(i, "字符串中的转义无效");
  }
  throw new SyntaxIssue(end, "字符串缺少结束双引号");
}

function numberEnd(text: string, pos: number, end: number): number {
  let i = pos;
  const digits = () => {
    const start = i;
    while (i < end && digit(text[i])) i++;
    if (start === i) throw new SyntaxIssue(i, "这里需要数字");
  };
  if (text[i] === "-") i++;
  if (text[i] === "0") {
    if (++i < end && digit(text[i])) throw new SyntaxIssue(i, "整数部分不能以多余的零开头");
  } else digits();
  if (i < end && text[i] === ".") { i++; digits(); }
  if (i < end && (text[i] === "e" || text[i] === "E")) {
    i++;
    if (i < end && (text[i] === "+" || text[i] === "-")) i++;
    digits();
  }
  return i;
}

type Phase = "value" | "object" | "array" | "key" | "item" | "colon" | "after";

/** Strict, iterative JSON grammar. Never instantiate a JS object or Number
 * from the source. Keys, duplicates, escape spelling and numbers survive. */
function parse(text: string, pos: number, end: number, pretty: boolean, layout?: Layout): void {
  // One bit per level, even for a malformed record consisting entirely
  // of opening brackets. No recursive calls and no one-object-per-level cost.
  const stack: number[] = [];
  let depth = 0;
  let phase: Phase = "value";
  const newline = () => pretty ? "\n" + "  ".repeat(depth) : "";
  let i = pos;
  for (;;) {
    const previous = i;
    while (i < end && isSpace(text[i])) i++;
    const c = i < end ? text[i] : "";
    const top = depth - 1;
    const closing = depth === 0 ? "" : (stack[top >>> 5] & (1 << (top & 31))) ? "}" : "]";
    if (phase === "after" && !closing) {
      if (c) throw new SyntaxIssue(i, "根值之后还有多余内容");
      layout?.edit(previous, end, end > pos && text[end - 1] === "\n" ? "\n" : "");
      return;
    }
    if (!c) {
      const missing = phase === "colon" ? "冒号" : phase === "key" ? "字段名" :
        phase === "after" || phase === "array" || phase === "object" ? closing : "JSON 值";
      throw new SyntaxIssue(end, `缺少${missing}`);
    }
    if (phase === "colon") {
      if (c !== ":") throw new SyntaxIssue(i, "字段名后需要冒号");
      layout?.edit(previous, i, "");
      i++;
      phase = "value";
      continue;
    }
    if ((phase === "object" || phase === "array" || phase === "after") && c === closing) {
      depth--;
      layout?.edit(previous, i, phase === "after" ? newline() : "");
      i++;
      phase = "after";
      continue;
    }
    if (phase === "after") {
      if (c !== ",") throw new SyntaxIssue(i, `需要逗号或 ${closing}`);
      layout?.edit(previous, i, "");
      i++;
      phase = closing === "}" ? "key" : "item";
      continue;
    }
    if (phase === "object" || phase === "key") {
      if (c !== '"') throw new SyntaxIssue(i, "对象字段名需要双引号");
      layout?.edit(previous, i, newline());
      i = stringEnd(text, i, end);
      phase = "colon";
      continue;
    }
    layout?.edit(previous, i, phase === "value" ? (pretty && depth ? " " : "") : newline());
    if (c === "[" || c === "{") {
      const word = depth >>> 5, bit = 1 << (depth & 31);
      stack[word] = c === "{" ? (stack[word] | bit) : (stack[word] & ~bit);
      depth++;
      phase = c === "[" ? "array" : "object";
      i++;
      continue;
    }
    if (c === '"') i = stringEnd(text, i, end);
    else if (c === "-" || digit(c)) i = numberEnd(text, i, end);
    else {
      const literal = c === "n" ? "null" : c === "f" ? "false" : c === "t" ? "true" : "";
      if (!literal) throw new SyntaxIssue(i, "这里需要 JSON 值");
      for (const ch of literal) {
        if (i >= end || text[i] !== ch) throw new SyntaxIssue(i, `应该为 ${literal}`);
        i++;
      }
    }
    phase = "after";
  }
}

/** Each nonblank JSON Lines record is independent. All selected ranges
 * must succeed before any changes can be applied to the document. */
export function jsonPlan(input: Iterable<TextSlice>, kind: JsonCommand, growth = OUTPUT_GROWTH, anchors: number[] = []): FormatPlan {
  const result: FormatPlan = { changes: [], issues: [], records: 0, invalid: 0 };
  const lines = kind.startsWith("jsonl");
  let writer = kind.endsWith("-check") ? undefined : new Layout(result.changes, growth, [...anchors].sort((a, b) => a - b));
  let previous = 0;
  for (const part of input) {
    const { from, text } = part;
    if (!Number.isSafeInteger(from) || from < previous) throw new Error("选区已变化，请重新选择");
    previous = from + text.length;
    writer?.begin(part);
    let start = from === 0 && text[0] === "\uFEFF" ? 1 : 0;
    while (start <= text.length) {
      const lf = lines ? text.indexOf("\n", start) : -1;
      const end = lf < 0 ? text.length : lf;
      let content = start;
      if (lines) while (content < end && isSpace(text[content])) content++;
      if (!lines || content < end) {
        result.records++;
        try {
          parse(text, start, end, kind === "json" && !!writer, writer);
        } catch (e) {
          if (!(e instanceof SyntaxIssue)) throw e;
          writer = undefined;
          result.changes.length = 0;
          result.invalid++;
          if (result.issues.length < MAX_ISSUES) result.issues.push({ at: from + e.at, message: e.message });
        }
      }
      if (lf < 0) break;
      start = lf + 1;
    }
  }
  writer?.flush();
  return result;
}

export function jsonText(text: string, kind: JsonCommand) {
  try {
    const { changes, issues } = jsonPlan([{ from: 0, text }], kind);
    if (issues.length) {
      const { at, message } = issues[0];
      return { ok: false as const, error: `JSON 无效，位置 ${at + 1}，${message}` };
    }
    return { ok: true as const, text: formattedText(text, changes) };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
}
