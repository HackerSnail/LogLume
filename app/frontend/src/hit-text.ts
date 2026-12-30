/** Bounded UTF-8 output shared by direct index reads and capture workers. */
export const MAX_HIT_BYTES = 16 * 1024 * 1024;
const DISTINCT_LIMIT = 200_000;
export const HIT_LIMIT_MESSAGE = "结果超过 16 MiB，请勾选部分命中或缩小查找范围";

export class DistinctHits {
  private readonly values = new Set<string>();
  skipped = 0;
  add(value: string): boolean {
    if (this.values.has(value)) { this.skipped++; return false; }
    if (this.values.size >= DISTINCT_LIMIT) throw new Error("去重后超过 20 万个不同值，请缩小范围或关闭去重");
    this.values.add(value);
    return true;
  }
}

export class HitText {
  private readonly seen?: DistinctHits;
  private readonly encoder = new TextEncoder();
  private readonly parts: string[] = [];
  private buffer: string;
  private bytes = 0;
  count = 0;
  get skipped(): number { return this.seen?.skipped ?? 0; }

  constructor(unique = false, private readonly limit = MAX_HIT_BYTES,
    private readonly separator = "\n", private readonly header = "") {
    if (unique) this.seen = new DistinctHits();
    this.buffer = header;
  }

  private flush(): void {
    this.bytes += this.encoder.encode(this.buffer).length;
    if (this.bytes > this.limit) throw new Error(HIT_LIMIT_MESSAGE);
    this.parts.push(this.buffer);
    this.buffer = "";
  }

  append(value: string, rows = 1): void {
    if (this.seen && !this.seen.add(value)) return;
    if (this.count || this.header) this.buffer += this.separator;
    if (value.length > this.limit - this.bytes - this.buffer.length) throw new Error(HIT_LIMIT_MESSAGE);
    this.buffer += value;
    this.count += rows;
    if (this.buffer.length >= 64 * 1024) this.flush();
  }

  finish() {
    if (!this.count) throw new Error("没有可提取的命中");
    this.flush();
    return { text: this.parts.join(""), count: this.count, ...(this.skipped ? { skipped: this.skipped } : {}) };
  }
}
