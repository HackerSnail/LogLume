import type { RecordBucket } from "./ipc";

export interface RecordPoint {
  column: number;
  length: number;
  /** Visible portion of a file search result for verification. */
  expected?: string;
}

/** Count all hits with a compact per-page index. Resolve one ordinal on
 * demand, keeping only the active page's start offsets in the browser. */
export class RecordIndex {
  readonly total: number;
  private readonly prefixes: number[] = [];
  private cached?: { page: number; text: string; starts: number[] };

  constructor(readonly needle: string, private readonly buckets: RecordBucket[]) {
    if (!needle) throw new Error("请输入查找词");
    let total = 0;
    let page = -1;
    for (const b of buckets) {
      if (!Number.isSafeInteger(b.page) || b.page <= page || !Number.isSafeInteger(b.column) || b.column < 1 ||
          !Number.isInteger(b.count) || b.count < 1 || b.count > 65540 || !Number.isInteger(b.first) || b.first < 0 ||
          !Number.isInteger(b.last) || b.last < b.first || b.last > 65540 ||
          b.last - b.first < (b.count - 1) * needle.length || (b.count === 1 && b.first !== b.last)) {
        throw new Error("整行查找位置无效，请重新查找");
      }
      this.prefixes.push(total);
      total += b.count;
      page = b.page;
    }
    this.total = total;
  }

  /** A zero-based ordinal in source order, with wrap-around. */
  at(ordinal: number): { ordinal: number; bucket: RecordBucket; index: number } {
    if (!this.total || !Number.isSafeInteger(ordinal)) throw new RangeError("查找位置超出范围");
    const n = (ordinal % this.total + this.total) % this.total;
    let lo = 0;
    let hi = this.prefixes.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.prefixes[mid] <= n) lo = mid;
      else hi = mid;
    }
    return { ordinal: n, bucket: this.buckets[lo], index: n - this.prefixes[lo] };
  }

  offset(bucket: RecordBucket, index: number, text: string): number {
    const { first, last, count, page } = bucket;
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new RangeError("查找位置超出范围");
    if (!this.cached || this.cached.page !== page || this.cached.text !== text) {
      const starts: number[] = [];
      let start = first;
      // The last hit can continue into the next page. All other hits are
      // complete and start after the preceding non-overlapping occurrence.
      while (start >= 0 && start < last && starts.length < count) {
        if (!text.startsWith(this.needle, start)) break;
        starts.push(start);
        start = text.indexOf(this.needle, start + this.needle.length);
      }
      if (starts.length !== count - 1 || last >= text.length ||
          !text.startsWith(this.needle.slice(0, text.length - last), last)) {
        throw new Error("行内容已变化，请重新查找");
      }
      starts.push(last);
      this.cached = { page, text, starts };
    }
    return this.cached.starts[index];
  }
}
