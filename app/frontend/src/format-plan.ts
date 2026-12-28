import type { TextSlice } from "./text-job";
import type { JsonCommand } from "./json-format";
import type { XmlCommand } from "./xml-format";
import type { Replacement } from "./replacetools";

export type FormatCommand = JsonCommand | XmlCommand | "sql";
export interface FormatIssue { at: number; message: string }
export interface FormatPlan {
  records: number;
  invalid: number;
  issues: FormatIssue[];
  changes: Replacement[];
}

export const MAX_ISSUES = 1000;
export const OUTPUT_GROWTH = 64 * 1024 * 1024;

export class SyntaxIssue {
  constructor(readonly at: number, readonly message: string) {}
}

/** Keep edits on token boundaries to map selections and bookmarks.
 * For dense changes, coalesce later edits into bounded runs so the UI does
 * not have to deserialize a separate object for every space in a large file. */
export class Layout {
  private pending: string[] = [];
  private start = 0;
  private last = 0;
  private span = 0;
  private base = 0;
  private text = "";
  private growth = 0;
  private anchor = 0;

  constructor(readonly changes: Replacement[], private limit: number, private anchors: number[]) {}

  begin(part: TextSlice): void {
    this.flush();
    this.text = part.text;
    this.base = part.from;
  }

  edit(from: number, to: number, insert: string): void {
    if (to - from === insert.length && this.text.startsWith(insert, from)) return;
    this.growth += insert.length - (to - from);
    if (this.growth > this.limit) throw new Error("排版后文本增长超过 67,108,864 个 UTF-16 码元，请缩小选区");
    if (this.changes.length < 8192) {
      this.changes.push({ from: this.base + from, to: this.base + to, insert });
      return;
    }
    if (this.pending.length && (from - this.last > 4096 || this.span > 32768 || to - this.start > 65536 ||
        this.anchors[this.anchor] <= this.base + to)) this.flush();
    if (!this.pending.length) {
      this.start = from;
      while (this.anchors[this.anchor] < this.base + from) this.anchor++;
    } else this.pending.push(this.text.slice(this.last, from));
    this.pending.push(insert);
    this.last = to;
    this.span += insert.length;
  }

  flush(): void {
    if (!this.pending.length) return;
    this.changes.push({ from: this.base + this.start, to: this.base + this.last, insert: this.pending.join("") });
    this.pending = [];
    this.span = 0;
  }
}

export function formattedText(text: string, changes: readonly Replacement[]): string {
  let from = 0;
  const out: string[] = [];
  for (const c of changes) {
    out.push(text.slice(from, c.from), c.insert);
    from = c.to;
  }
  out.push(text.slice(from));
  return out.join("");
}
