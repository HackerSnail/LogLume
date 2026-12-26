import type { Cu16Range, FilterStats, LineHit, QueryBatch } from "./ipc";

const RUNS_PER_BLOCK = 1024;

/** Ordered original line numbers. A contiguous run stores its first line and
 * first visible slot. Both lookups are logarithmic in the number of runs.
 * Typed blocks avoid copying all previous data when another batch arrives. */
export class RowIndex {
  private readonly blocks: Uint32Array[] = [];
  private runs = 0;
  private last = -1;
  private count = 0;

  get length(): number { return this.count; }
  get intervals(): number { return this.runs; }

  append(first: number, last: number): void {
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || first <= this.last ||
        last < first || last > 0xffff_ffff) throw new RangeError("原始行号顺序无效");
    if (!this.runs || first !== this.last + 1) {
      const off = (this.runs % RUNS_PER_BLOCK) * 2;
      if (!off) this.blocks.push(new Uint32Array(RUNS_PER_BLOCK * 2));
      const block = this.blocks[this.blocks.length - 1];
      block[off] = first;
      block[off + 1] = this.count;
      this.runs++;
    }
    this.last = last;
    this.count += last - first + 1;
  }

  private value(i: number, field: 0 | 1): number {
    return this.blocks[Math.floor(i / RUNS_PER_BLOCK)][(i % RUNS_PER_BLOCK) * 2 + field];
  }

  private runFor(key: number, field: 0 | 1): number {
    let lo = 0;
    let hi = this.runs;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (this.value(mid, field) <= key) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  private endSlot(run: number): number {
    return run + 1 < this.runs ? this.value(run + 1, 1) : this.count;
  }

  at(slot: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.count) throw new RangeError("结果位置超出范围");
    const i = this.runFor(slot, 1);
    return this.value(i, 0) + slot - this.value(i, 1);
  }

  /** First visible slot whose original line is at least the requested one. */
  lowerBound(line: number): number {
    const i = this.runFor(line, 0);
    if (i < 0) return 0;
    return Math.min(this.endSlot(i), this.value(i, 1) + line - this.value(i, 0));
  }

  has(line: number): boolean {
    const slot = this.lowerBound(line);
    return slot < this.count && this.at(slot) === line;
  }

  /** Translate a half-open range of slots to inclusive source runs without
   * expanding Ctrl+A to millions of individual row ids. */
  ranges(from = 0, end = this.count, limit = 100_000): [number, number][] | null {
    if (from < 0 || end > this.count) throw new RangeError("结果区间超出范围");
    if (from >= end) return [];
    const first = this.runFor(from, 1);
    const last = this.runFor(end - 1, 1);
    if (last - first + 1 > limit) return null;
    const result: [number, number][] = [];
    for (let i = first; i <= last; i++) {
      const base = this.value(i, 1);
      const line = this.value(i, 0);
      result.push([line + Math.max(0, from - base), line + Math.min(this.endSlot(i), end) - base - 1]);
    }
    return result;
  }
}

export class QueryHits {
  readonly rows = new RowIndex();
  readonly matches: RowIndex;
  readonly highlights = new Map<number, Cu16Range[]>();

  constructor(withContext = false) {
    this.matches = withContext ? new RowIndex() : this.rows;
  }

  static from(hits: LineHit[]): QueryHits {
    const result = new QueryHits();
    for (const hit of hits) {
      result.rows.append(hit.line, hit.line);
      if (hit.ranges.length) result.highlights.set(hit.line, hit.ranges);
    }
    return result;
  }

  add(batch: QueryBatch): void {
    if ((this.rows === this.matches) !== (batch.matches === null)) throw new Error("查询模式不一致");
    for (const [first, last] of batch.rows) this.rows.append(first, last);
    for (const [first, last] of batch.matches ?? []) {
      if (!this.rows.has(first) || !this.rows.has(last) ||
          this.rows.lowerBound(last) - this.rows.lowerBound(first) !== last - first) {
        throw new Error("命中行不在结果中");
      }
      this.matches.append(first, last);
    }
    for (const { line, ranges } of batch.highlights) {
      if (!this.matches.has(line)) throw new Error("高亮行不在命中范围内");
      this.highlights.set(line, ranges);
    }
  }

  check(stats: FilterStats): void {
    if (stats.kept !== this.matches.length || stats.selected !== this.rows.length) {
      throw new Error("查询结果行数不一致，请重新查询");
    }
  }
}
