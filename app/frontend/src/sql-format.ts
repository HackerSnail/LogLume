import { formattedText, Layout, MAX_ISSUES, OUTPUT_GROWTH, SyntaxIssue, type FormatPlan } from "./format-plan";
import type { TextSlice } from "./text-job";

type Kind = "word" | "raw" | "quote" | "line" | "block" | "open" | "close" | "comma" | "end" | "batch";
interface Token { start: number; end: number; kind: Kind; word: string }

const major = new Set("SELECT FROM WHERE GROUP ORDER HAVING LIMIT OFFSET VALUES SET INSERT UPDATE DELETE UNION LEFT RIGHT FULL INNER CROSS JOIN RETURNING WITH".split(" "));
const words = new Set([...major, ..."DISTINCT ALL AS AND OR NOT NULL IS IN LIKE BETWEEN EXISTS OUTER ON USING BY INTO CREATE TABLE VIEW INDEX PRIMARY KEY FOREIGN REFERENCES CASE WHEN THEN ELSE END ASC DESC FETCH FIRST ONLY".split(" ")]);
const functions = new Set(["COUNT", "SUM", "AVG", "MIN", "MAX"]);
const word = /[\p{L}\p{M}\p{N}_$@#:]+/uy;
const dollar = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;
const space = /[ \t\r\n\f]/;

function quotedEnd(text: string, start: number): number {
  const delimiter = text[start] === "[" ? "]" : text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\" && delimiter !== "]") {
      // A single backslash before the delimiter is ambiguous between
      // dialects. Accept it for an explicitly escaped PostgreSQL string.
      if (text[i + 1] === delimiter && !(/[eE]/.test(text[start - 1] ?? "") && delimiter === "'" &&
          (start === 1 || !/[\p{L}\p{N}_]/u.test(text[start - 2])))) {
        throw new SyntaxIssue(i, "反斜杠和引号的含义取决于 SQL 方言，请先核对");
      }
      if (text[i + 1] === "\\" || text[i + 1] === delimiter) i++;
    } else if (text[i] === delimiter) {
      if (text[i + 1] !== delimiter) return i + 1;
      i++;
    }
  }
  throw new SyntaxIssue(start, "引号或方括号没有闭合");
}

function blockEnd(text: string, start: number): number {
  let depth = 1;
  for (let i = start + 2; i < text.length; i++) {
    if (text.startsWith("/*", i)) { depth++; i++; }
    else if (text.startsWith("*/", i)) {
      if (!--depth) return i + 2;
      i++;
    }
  }
  throw new SyntaxIssue(start, "块注释没有闭合");
}

function lineEnd(text: string, start: number): number {
  while (start < text.length && text[start] !== "\r" && text[start] !== "\n") start++;
  return start;
}

/** A streaming lexer keeps comments and quoted forms indivisible. No
 * pre-splitting on words, commas or line breaks inside literal text. */
function* tokens(text: string): Generator<Token> {
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  let lineStart = true, statementStart = true;
  while (i < text.length) {
    const c = text[i];
    if (space.test(c)) {
      if (c === "\n" || c === "\r") lineStart = true;
      i++;
      continue;
    }
    const start = i;
    let kind: Kind = "raw", keyword = "";
    if (text.startsWith("--", i) || (c === "#" && (lineStart || space.test(text[i + 1])))) {
      kind = "line";
      i = lineEnd(text, i);
    } else if (text.startsWith("/*", i)) {
      kind = "block";
      i = blockEnd(text, i);
    } else if (c === "'" || c === '"' || c === "\x60" || c === "[") {
      kind = "quote";
      i = quotedEnd(text, i);
    } else if ((c === "q" || c === "Q") && text[i + 1] === "'" && text[i + 2]) {
      const bracket = text[i + 2];
      const stop = ({ "[": "]", "{": "}", "<": ">", "(": ")" } as Record<string, string>)[bracket] ?? bracket;
      const end = text.indexOf(stop + "'", i + 3);
      if (end < 0) throw new SyntaxIssue(i, "引用文本没有闭合");
      kind = "quote";
      i = end + 2;
    } else {
      dollar.lastIndex = word.lastIndex = i;
      const marker = c === "$" && dollar.exec(text)?.[0];
      if (marker) {
        const end = text.indexOf(marker, i + marker.length);
        if (end < 0) throw new SyntaxIssue(i, "美元符号引用没有闭合");
        i = end + marker.length;
        kind = "quote";
      } else if (word.test(text)) {
        i = word.lastIndex;
        kind = "word";
        const raw = text.slice(start, i);
        if (/^[A-Za-z]+$/.test(raw) && text[start - 1] !== "." && text[i] !== ".") {
          const upper = raw.toUpperCase();
          if ((statementStart && upper === "COPY") || (lineStart && (upper === "DELIMITER" || upper === "PROMPT"))) {
            throw new SyntaxIssue(start, "脚本或数据导入指令需要原始换行，请只选择普通 SQL 语句");
          }
          if (upper === "GO" && lineStart && /^\s*(?:\d+\s*)?(?:--.*)?$/.test(text.slice(i, lineEnd(text, i)))) {
            i = lineEnd(text, i);
            kind = "batch";
          } else if (words.has(upper) || (functions.has(upper) && text[i] === "(")) keyword = upper;
        }
      } else {
        if (lineStart && c === "\\") throw new SyntaxIssue(i, "客户端命令需要原始换行，请只选择普通 SQL 语句");
        kind = c === "(" ? "open" : c === ")" ? "close" : c === "," ? "comma" : c === ";" ? "end" : "raw";
        i++;
      }
    }
    lineStart = false;
    if (kind !== "line" && kind !== "block") statementStart = kind === "end" || kind === "batch";
    yield { kind, start, end: i, word: keyword };
  }
}

function clause(token: Token, previous: Token): boolean {
  if (!major.has(token.word)) return false;
  if (token.word === "JOIN" && /^(LEFT|RIGHT|FULL|INNER|CROSS|OUTER)$/.test(previous.word)) return false;
  return !(token.word === "FROM" && previous.word === "DELETE");
}

function layoutSql(text: string, writer?: Layout): boolean {
  const stack: { at: number; multiline: boolean }[] = [];
  let indent = 0;
  let previous: Token | undefined;
  for (const t of tokens(text)) {
    const opening = previous?.kind === "open";
    const subquery = opening && (t.word === "SELECT" || t.word === "WITH" || t.word === "VALUES");
    if (subquery) {
      stack[stack.length - 1].multiline = true;
      indent++;
    }
    let closeBlock = false;
    if (t.kind === "close") {
      const open = stack.pop();
      if (!open) throw new SyntaxIssue(t.start, "缺少对应的左括号");
      closeBlock = open.multiline;
      if (closeBlock) indent--;
    }
    if (previous && writer) {
      const gap = text.slice(previous.end, t.start);
      const wasBreak = /[\r\n]/.test(gap);
      const inClause = !stack.length || stack[stack.length - 1].multiline;
      const newline = () => "\n" + "  ".repeat(indent);
      let next = gap ? " " : "";
      if (previous.kind === "line" || previous.kind === "batch" || t.kind === "batch" || closeBlock || subquery) {
        next = newline();
      } else if (t.kind === "line" || t.kind === "block" || previous.kind === "block") {
        if (wasBreak) next = newline();
        else if (previous.kind === "block" && clause(t, previous)) next = newline();
      } else if (previous.kind === "quote" && t.kind === "quote" && wasBreak) {
        // Adjacent string literals separated by a newline have a special
        // meaning in SQL. Keep the boundary even inside a function.
        next = newline();
      } else if (t.kind === "comma" || t.kind === "end" || t.kind === "close") {
        next = "";
      } else if (previous.kind === "end" || (inClause && (previous.kind === "comma" || clause(t, previous)))) {
        next = newline();
      } else if (previous.kind === "comma") {
        next = " ";
      } else if (opening) {
        next = "";
      } else if (t.kind === "open" && (previous.word === "FROM" || previous.word === "IN" ||
          previous.word === "AS" || previous.word === "EXISTS" || previous.word === "VALUES")) {
        next = " ";
      }
      writer.edit(previous.end, t.start, next);
    }
    if (t.word) writer?.edit(t.start, t.end, t.word);
    if (t.kind === "open") {
      if (stack.length >= 65536) throw new SyntaxIssue(t.start, "括号嵌套超过 65,536 层，请缩小选区");
      stack.push({ at: t.start, multiline: false });
    }
    previous = t;
  }
  if (stack.length) throw new SyntaxIssue(stack[stack.length - 1].at, "左括号没有闭合");
  return !!previous;
}

export function sqlPlan(input: Iterable<TextSlice>, anchors: number[] = []): FormatPlan {
  const plan: FormatPlan = { records: 0, invalid: 0, changes: [], issues: [] };
  let writer: Layout | undefined = new Layout(plan.changes, OUTPUT_GROWTH, [...anchors].sort((a, b) => a - b));
  let end = 0;
  for (const part of input) {
    if (!Number.isSafeInteger(part.from) || part.from < end) throw new Error("选区已变化，请重新选择");
    end = part.from + part.text.length;
    writer?.begin(part);
    try {
      if (layoutSql(part.text, writer)) plan.records++;
    } catch (e) {
      if (!(e instanceof SyntaxIssue)) throw e;
      writer = undefined;
      plan.changes.length = 0;
      plan.records++;
      plan.invalid++;
      if (plan.issues.length < MAX_ISSUES) plan.issues.push({ at: part.from + e.at, message: e.message });
    }
  }
  writer?.flush();
  return plan;
}

/** Standalone string API. An ambiguous or unfinished fragment is left as is. */
export function formatSql(text: string): string {
  return formattedText(text, sqlPlan([{ from: 0, text }]).changes);
}
