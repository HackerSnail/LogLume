import type { ParserColumn, ParserRow } from "./ipc";

export type Condition = "has" | "omit" | "equal" | "regex" | "empty" | "filled" | "lt" | "le" | "gt" | "ge";
export interface ParserFilter {
  /** -2 searches all plugin cells, -1 searches original line numbers. */
  column: number;
  op: Condition;
  value: string;
  sensitive: boolean;
}
export interface ParserSort { column: number; descending: boolean; text: boolean }
export interface ParserQuery { filter: ParserFilter | null; sort: ParserSort | null }
export const cellAt = (row: ParserRow, index: number) => index === -1 ? String(row.line) : row.cells[index] ?? "";

// Compare large integer counters and fractional timestamps without rounding
// through Number. Exponents affect magnitude only and never allocate padding.
interface Decimal { sign: number; power: number; digits: string }
function decimal(input: string): Decimal | undefined {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(input.trim());
  if (!m || (!m[2] && !m[3])) return;
  const exponent = Number(m[4] ?? 0);
  if (Math.abs(exponent) > 1e9) return;
  const raw = m[2] + (m[3] ?? "");
  const first = raw.search(/[1-9]/);
  if (first < 0) return { sign: 0, power: 0, digits: "" };
  let end = raw.length;
  while (raw[end - 1] === "0") end--;
  return { sign: m[1] === "-" ? -1 : 1, power: m[2].length - first + exponent, digits: raw.slice(first, end) };
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const compareDecimal = (a: Decimal, b: Decimal) =>
  a.sign - b.sign || a.sign * (a.power - b.power || compareText(a.digits, b.digits));

function predicate({ column, op, value, sensitive }: ParserFilter) {
  let test: (s: string) => boolean;
  const fold = (s: string) => sensitive ? s : s.toLowerCase();
  const needle = fold(value);
  if (op === "regex") {
    let pattern: RegExp;
    try { pattern = new RegExp(value, sensitive ? "u" : "iu"); }
    catch { throw new Error("正则表达式无效，请检查括号和转义"); }
    test = s => pattern.test(s);
  } else if (op === "empty" || op === "filled") {
    test = s => op === "empty" ? s.trim() === "" : s.trim() !== "";
  } else if (op === "lt" || op === "le" || op === "gt" || op === "ge") {
    const limit = decimal(value);
    if (!limit) throw new Error("数值筛选需要有效的十进制数");
    test = s => {
      const n = decimal(s);
      if (!n) return false;
      const order = compareDecimal(n, limit);
      return op === "gt" ? order > 0 : op === "ge" ? order >= 0 : op === "lt" ? order < 0 : order <= 0;
    };
  } else {
    test = op === "equal" ? s => fold(s) === needle : s => fold(s).includes(needle);
  }
  return (row: ParserRow) => {
    const matches = column === -2 ? row.cells.some(test) : test(cellAt(row, column));
    return op === "omit" ? !matches : matches;
  };
}

interface SortKey { raw: string; number?: Decimal; kind: number }
function key(text: string, asText: boolean): SortKey {
  const number = asText ? undefined : decimal(text);
  return { raw: text, number, kind: text.trim() === "" ? 2 : number ? 0 : 1 };
}

/** Worker-side streaming index. Keep no cell data unless needed for sort.
 * Ordinals, rather than line numbers, identify rows even if a plugin emits
 * multiple records per source line. */
export class ParserIndex {
  private readonly hits: Uint32Array;
  private readonly keys: (SortKey | undefined)[] = [];
  private readonly include: (row: ParserRow) => boolean;
  private next = 0;
  private length = 0;

  constructor(private readonly query: ParserQuery, count: number) {
    this.hits = new Uint32Array(count);
    this.include = query.filter ? predicate(query.filter) : () => true;
  }

  push(rows: readonly ParserRow[]): void {
    const { sort } = this.query;
    for (const row of rows) {
      const index = this.next++;
      if (!this.include(row)) continue;
      this.hits[this.length++] = index;
      if (sort) this.keys[index] = key(cellAt(row, sort.column), sort.text);
    }
  }

  finish(): Uint32Array {
    if (this.next !== this.hits.length) throw new Error("解析表格已变化，请重新筛选");
    const order = this.hits.subarray(0, this.length);
    const { sort } = this.query;
    if (sort) {
      const dir = sort.descending ? -1 : 1;
      order.sort((i,j) => {
        const a = this.keys[i]!, b = this.keys[j]!;
        return a.kind - b.kind || dir * (a.number && b.number
          ? compareDecimal(a.number, b.number) : compareText(a.raw, b.raw)) || i - j;
      });
    }
    return order;
  }
}

export interface ParserResult {
  columns: readonly ParserColumn[];
  rows: readonly ParserRow[];
  order?: Uint32Array;
  marked: Uint8Array;
  markedCount: number;
}

export function* selectedRows({ rows, order, marked, markedCount }: ParserResult) {
  for (let i = 0, n = order?.length ?? rows.length; i < n; i++) {
    const index = order ? order[i] : i;
    if (!markedCount || marked[index]) yield rows[index];
  }
}

function safeCell(value: string): string {
  const text = value.replace(/[\r\n\t]+/g, " ");
  return /^[=+\-@]/.test(text.trimStart()) && !decimal(text) ? "'" + text : text;
}

/** One physical clipboard line per row. Do not let text starting with a
 * spreadsheet formula execute on paste. Retain signed numbers as numbers. */
export function clipboardLine(cells: string[]): string {
  return cells.map(safeCell).join("\t");
}

export async function parserTsv(result: ParserResult, signal: AbortSignal): Promise<string> {
  const { columns } = result;
  const encoder = new TextEncoder();
  const header = clipboardLine(["行号", ...columns.map(c => c.label)]);
  const parts = [header];
  let chunk = "";
  let length = encoder.encode(header).length;
  const flush = () => {
    length += encoder.encode(chunk).length;
    if (length > 16 * 1024 * 1024) throw new Error("复制或提取超过 16 MiB，请缩小范围或导出文件");
    parts.push(chunk);
    chunk = "";
  };
  let start = performance.now();
  for (const row of selectedRows(result)) {
    if (signal.aborted) throw new DOMException("已停止", "AbortError");
    chunk += "\r\n" + clipboardLine([String(row.line), ...columns.map((_, i) => cellAt(row, i))]);
    if (chunk.length >= 128 * 1024) flush();
    if (performance.now() - start > 12) {
      await new Promise(resolve => setTimeout(resolve, 0));
      start = performance.now();
    }
  }
  flush();
  if (signal.aborted) throw new DOMException("已停止", "AbortError");
  return parts.join("");
}
