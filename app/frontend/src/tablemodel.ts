import type { TableInfo, TableSort, TableWindow } from "./ipc";

export const ROW = 25;
export const GUTTER = 78;
export interface Point { row: number; column: number }
export interface Rect { start: number; end: number; firstColumn: number; endColumn: number }

export function rectangle(anchor: Point, cursor: Point, width: number): Rect {
  const allColumns = anchor.column < 0 || cursor.column < 0;
  return {
    start: Math.min(anchor.row, cursor.row),
    end: Math.max(anchor.row, cursor.row) + 1,
    firstColumn: allColumns ? 0 : Math.min(anchor.column, cursor.column),
    endColumn: allColumns ? width : Math.max(anchor.column, cursor.column) + 1,
  };
}

export function columnsFor(rect: Rect, width: number): number[] {
  return rect.firstColumn === 0 && rect.endColumn === width ? [] :
    Array.from({ length: rect.endColumn - rect.firstColumn }, (_, i) => i + rect.firstColumn);
}

export function columnList(text: string, width: number): number[] {
  if (!text.trim()) return [];
  const result = new Set<number>();
  const fail = () => new Error(`请填写 1 至 ${width} 的列号，多个列号用逗号分隔`);
  for (const item of text.split(/[,，]/)) {
    const m = item.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw fail();
    const first = Number(m[1]), last = m[2] ? Number(m[2]) : first;
    if (first < 1 || first > last || last > width) throw fail();
    for (let i = first - 1; i < last; i++) {
      if (result.has(i)) throw new Error(`第 ${i + 1} 列重复了`);
      result.add(i);
    }
  }
  return [...result];
}

export function separator(code: string, custom: string): string | null {
  if (code === "auto") return null;
  const value = code === "custom" ? custom : code === "tab" ? "\t" : code;
  if ([...value].length !== 1 || /["\n\r\0]/.test(value)) {
    throw new Error("请输入单个分隔符，不能使用引号或换行");
  }
  return value;
}

export function orderBy(prev: TableSort | null, column: number, text: boolean): TableSort | null {
  if (!prev || prev.column !== column || prev.text !== text) return { column, descending: false, text };
  return prev.descending ? null : { column, descending: true, text };
}

export const labelFor = (info: TableInfo, i: number) =>
  info.header?.[i]?.replace(/\s+/g, " ").trim() || `列 ${i + 1}`;

export function contains(page: TableWindow, view: TableWindow): boolean {
  return page.sessionId === view.sessionId && page.start <= view.start && page.end >= view.end &&
    page.firstColumn <= view.firstColumn && page.endColumn >= view.endColumn;
}

export function padded(view: TableWindow, info: TableInfo): TableWindow {
  // Try to keep the overscan within one IPC window.
  const extra = Math.max(0, Math.min(3, Math.floor((128 - view.endColumn + view.firstColumn) / 2)));
  const firstColumn = Math.max(0, view.firstColumn - extra);
  const endColumn = Math.min(info.columns, view.endColumn + extra);
  const capacity = Math.min(256, Math.floor(8192 / Math.max(1, endColumn - firstColumn)));
  const more = Math.max(0, Math.min(18, Math.floor((capacity - view.end + view.start) / 2)));
  return {
    ...view, firstColumn, endColumn,
    start: Math.max(0, view.start - more),
    end: Math.min(info.matched, view.end + more),
  };
}

/** Do not clip a large or zoomed-out viewport to one IPC request. */
export function* tiles(view: TableWindow): Generator<TableWindow> {
  for (let firstColumn = view.firstColumn; firstColumn < view.endColumn; firstColumn += 128) {
    const endColumn = Math.min(view.endColumn, firstColumn + 128);
    const capacity = Math.min(256, Math.floor(8192 / (endColumn - firstColumn)));
    for (let start = view.start; start < view.end; start += capacity) {
      yield { ...view, start, end: Math.min(view.end, start + capacity), firstColumn, endColumn };
    }
  }
}

/** Only a few columns are mounted, even for a 4096-channel measurement. */
export class Layout {
  readonly offsets: number[] = [0];

  constructor(readonly info: TableInfo, readonly widths = new Map<number, number>()) {
    for (let i = 0; i < info.columns; i++) {
      const auto = Math.min(300, Math.max(138, labelFor(info, i).length * 9 + 66));
      this.offsets.push(this.offsets[i] + (widths.get(i) ?? auto));
    }
  }

  get width(): number { return GUTTER + this.offsets[this.info.columns]; }

  private at(x: number): number {
    let low = 0, high = this.info.columns;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (this.offsets[mid] <= x) low = mid;
      else high = mid;
    }
    return low;
  }

  view(left: number, top: number, width: number, height: number): TableWindow {
    const start = Math.min(this.info.matched, Math.max(0, Math.floor(top / ROW)));
    const firstColumn = this.at(left);
    const endColumn = Math.min(this.info.columns, this.at(left + Math.max(1, width - GUTTER) - 1) + 1);
    return {
      sessionId: this.info.sessionId, firstColumn, endColumn, start,
      end: Math.min(this.info.matched, Math.ceil((top + height) / ROW)),
    };
  }
}
