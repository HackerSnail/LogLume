import type { Text } from "@codemirror/state";
import type { CompareRow, CompareSide } from "./ipc";

export type Side = "left" | "right";
export const sides: Side[] = ["left", "right"];

export interface CompareSource {
  id: number;
  key: string;
  name: string;
  label: string;
  path: string;
  revision: number;
  encoding: string;
  saved: boolean;
  /** Immutable editor buffer only when the disk would supply other text. */
  doc?: Text;
  large: boolean;
  selected?: string;
}

export function initialKeys(sources: CompareSource[], active?: number, other?: number): [string, string] {
  const current = sources.filter(s => !s.saved);
  const right = current.find(s => s.id === active) ?? current[0];
  if (!right) return ["", ""];
  let left = current.find(s => s.id === other && s !== right);
  if (!left) left = sources.find(s => s.saved && s.id === right.id);
  if (!left) left = current[current.indexOf(right) - 1] ?? current.find(s => s !== right);
  return left ? [left.key, right.key] : [right.key, ""];
}

export function parseSpan(value: string): { first: number; last: number | null } {
  const s = value.trim();
  if (!s) return { first: 1, last: null };
  const match = /^(\d*)\s*[:：]\s*(\d*)$/.exec(s);
  const error = () => new Error("行范围应为正整数或起始行:结束行，例如 50:200");
  if (!match && !/^\d+$/.test(s)) throw error();
  if (match && !match[1] && !match[2]) throw error();
  const first = match ? Number(match[1] || 1) : Number(s);
  const last = match ? match[2] ? Number(match[2]) : null : first;
  if (first < 1 || first > 0xffff_ffff || (last != null && (last < first || last > 0xffff_ffff))) throw error();
  return { first, last };
}

/** Send only the requested range of a modified editor. Include its trailing
 * LF if present, but never treat the final caret line as an extra record. */
export function prepareSide(source: CompareSource, range: string): CompareSide {
  const { doc, id: docId, name, revision, encoding } = source;
  const { first, last } = parseSpan(range);
  let text = null;
  if (doc && !source.saved) {
    const limit = 64 * 1024 * 1024;
    const records = doc.lines - Number(doc.line(doc.lines).length === 0);
    if (first > Math.max(records, 1)) throw new Error("起始行超出文档范围");
    const stop = Math.min(records, last ?? records);
    const from = doc.line(first).from;
    const to = stop < doc.lines ? doc.line(stop + 1).from : doc.length;
    const large = () => new Error("每侧限 100 万行、64 MiB 解码文本，请缩小行范围");
    if (stop - first + 1 > 1_000_000 || to - from > limit) throw large();
    text = doc.sliceString(from, to);
    if (text.length > limit / 3 && new TextEncoder().encode(text).length > limit) throw large();
  }
  const side: CompareSide = { docId, input: { revision, encoding, text }, name, first, last };
  if (source.saved) side.currentDisk = true;
  return side;
}

export function nextBlock(row: CompareRow | undefined, blocks: number, delta: number): number | null {
  if (!blocks) return null;
  if (!row) return delta < 0 ? blocks - 1 : 0;
  const target = row.block === null ? row.before - Number(delta < 0) : row.block + delta;
  return (target + blocks) % blocks;
}

export function sameSource(a: CompareSource, b: CompareSource | undefined): boolean {
  return !!b && a.key === b.key && a.path === b.path && a.revision === b.revision &&
    a.encoding === b.encoding && a.doc === b.doc;
}
