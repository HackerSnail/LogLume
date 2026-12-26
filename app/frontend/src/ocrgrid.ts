import type { OcrOutcome } from "./ipc";

export const fieldNames = {
  text: "文本",
  integer: "整数",
  decimal: "数值",
  hex: "十六进制",
  bytes: "字节序列",
  time: "时间",
  boolean: "布尔值",
} as const;

export type FieldKind = keyof typeof fieldNames;
export type OcrFormat = "tsv" | "csv" | "aligned" | "plain";
export type OcrRowFilter = "all" | "issues" | "checked";
export type OcrIssue = { kind: "format" | "low"; reason: string };
export interface ColumnCheck { kind: FieldKind; start: number }

const patterns: Record<Exclude<FieldKind, "text">, RegExp> = {
  integer: /^[+-]?\d+$/,
  decimal: /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i,
  hex: /^(?:0x[\da-f]+|[\da-f]{2,})$/i,
  bytes: /^(?:[\da-f]{2}\s+)*[\da-f]{2}$/i,
  time: /^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T])?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/,
  boolean: /^(?:true|false|on|off|yes|no|是|否|开|关)$/i,
};

/** Ignore up to two leading title/header rows for validation only. Never
 * silently drop them from output, and never substitute a guessed character. */
export function inferColumn(values: string[]): ColumnCheck {
  const entries = values.map((v, i) => ({ value: v.trim(), i })).filter((v) => v.value);
  const fallback: ColumnCheck = { kind: "text", start: 0 };
  if (entries.length < 3) return fallback;
  let best = 0;
  let result = fallback;
  const types = Object.keys(patterns) as (keyof typeof patterns)[];
  for (const kind of types) {
    const valid = entries.filter((v) => patterns[kind].test(v.value));
    if (valid.length < 2 || valid.length <= best) continue;
    // "FACE", "fade", and ordinary integers also consist of hex digits.
    if (kind === "hex" && !valid.some(({ value }) => /^0x/i.test(value) ||
      (/\d/.test(value) && /[a-f]/i.test(value)))) continue;
    if (kind === "bytes" && !valid.some(({ value }) => /\s/.test(value))) continue;
    const start = Math.min(valid[0].i, 2);
    const data = entries.filter((e) => e.i >= start);
    if (valid.length < data.length * 0.65) continue;
    best = valid.length;
    result = { kind, start };
  }
  return result;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (/\p{M}/u.test(ch)) continue;
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff01-\uff60]|\p{Extended_Pictographic}/u.test(ch) ? 2 : 1;
  }
  return width;
}

function csv(value: string): string {
  return /[,"\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function formatCells(rows: string[][], format: OcrFormat): string {
  if (format === "csv") return rows.map((row) => row.map(csv).join(",")).join("\n");
  const clean = rows.map((row) => row.map((cell) => cell.replace(/[\t\r\n]+/g, " ")));
  if (format === "tsv") return clean.map((row) => row.join("\t")).join("\n");
  if (format === "plain") return clean.map((row) => row.filter((s) => s.trim()).join(" ")).join("\n");
  const widths: number[] = [];
  for (const row of clean) {
    row.forEach((v, i) => { widths[i] = Math.max(widths[i] ?? 0, displayWidth(v)); });
  }
  return clean.map((row) => row.map((v, i) =>
    v + " ".repeat(widths[i] - displayWidth(v))).join("  ").trimEnd()).join("\n");
}

/** Keep the OCR outcome immutable so any correction can be inspected and
 * reverted. Selections and output are always in original image order. */
export class OcrGrid {
  readonly source: OcrOutcome;
  readonly rows: string[][];
  readonly columns: boolean[];
  readonly included: boolean[];
  readonly checks: ColumnCheck[];
  readonly confidence: (number | null)[][];
  readonly meanConfidence: number | null;
  readonly edits = new Set<string>();
  threshold = 0.6;
  filter: OcrRowFilter = "all";
  firstRow = 0;

  constructor(outcome: OcrOutcome) {
    this.source = outcome;
    const count = outcome.table.column_count;
    this.columns = Array(count).fill(true);
    this.rows = outcome.table.rows.map((row) =>
      Array.from({ length: count }, (_, i) => row[i] ?? ""));
    this.included = this.rows.map(() => true);
    this.checks = this.columns.map((_, col) => inferColumn(this.rows.map((row) => row[col])));
    let sum = 0, weight = 0;
    this.confidence = this.rows.map((row, r) => row.map((_, c) => {
      let lowest: number | null = null;
      for (const id of outcome.table.word_indices[r]?.[c] ?? []) {
        const word = outcome.words[id];
        if (word?.conf == null || !Number.isFinite(word.conf)) continue;
        const length = Math.max(1, Array.from(word.text).length);
        sum += word.conf * length;
        weight += length;
        lowest = Math.min(lowest ?? 1, word.conf);
      }
      return lowest;
    }));
    this.meanConfidence = weight ? sum / weight : null;
  }

  original(row: number, col: number): string {
    return this.source.table.rows[row]?.[col] ?? "";
  }

  edit(row: number, col: number, value: string): void {
    this.rows[row][col] = value;
    const key = `${row}:${col}`;
    if (this.original(row, col) === value) this.edits.delete(key);
    else this.edits.add(key);
  }

  issue(row: number, col: number): OcrIssue | null {
    const value = this.rows[row][col].trim();
    const { kind, start } = this.checks[col];
    if (row >= start && kind !== "text" && !patterns[kind].test(value)) {
      let reason = value ? `不符合“${fieldNames[kind]}”格式` : "该格为空，请核对原图";
      if (/[OlISBZ]/.test(value) && ["integer", "decimal", "bytes", "hex"].includes(kind)) {
        reason += "，请检查 0/O、1/l/I、5/S、8/B 或 2/Z";
      }
      return { kind: "format", reason };
    }
    const score = this.confidence[row][col];
    if (score !== null && score < this.threshold && this.rows[row][col] === this.original(row, col)) {
      return { kind: "low", reason: `识别置信度 ${Math.round(score * 100)}%` };
    }
    return null;
  }

  issues(): [number, number][] {
    const list: [number, number][] = [];
    this.rows.forEach((row, r) => {
      if (this.included[r] && r >= this.firstRow) {
        row.forEach((_, c) => { if (this.columns[c] && this.issue(r, c)) list.push([r, c]); });
      }
    });
    return list;
  }

  outputRows(): number[] {
    const indices: number[] = [];
    this.rows.forEach((row, r) => {
      if (!this.included[r] || r < this.firstRow) return;
      if (this.filter !== "all") {
        const flagged = row.some((_, c) => this.columns[c] && this.issue(r, c));
        if ((this.filter === "issues") !== flagged) return;
      }
      indices.push(r);
    });
    return indices;
  }

  output(format: OcrFormat): string {
    if (!this.columns.some(Boolean)) return "";
    return formatCells(this.outputRows().map((r) =>
      this.rows[r].filter((_, c) => this.columns[c])), format);
  }
}
