import type { FifBatch, FifHit } from "./ipc";
import { VirtualScroll } from "./virtualscroll";
import { tabBadge } from "./findtabs";

const HEIGHT = 50;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

/** Use an absolute path for opening, a root-relative one for display. */
export function containingFolder(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  if (i < 0) return path ? "." : "";
  if (i === 0 || (i === 2 && path[1] === ":")) return path.slice(0, i + 1);
  return path.slice(0, i);
}

export function formatHit(h: FifHit): string {
  return `${h.path}:${h.line}:${h.column}: ${h.text}`;
}

/** Only select text still present at the reported column. Results were read
 * from disk and may refer to a different revision of an open document. */
export function hitSpan(source: string, hit: FifHit): [number, number] | null {
  const start = hit.column - 1;
  const end = start + hit.length;
  const [a, b] = hit.mark;
  if (start < 0 || end > source.length || source.slice(start, start + b - a) !== hit.text.slice(a, b)) return null;
  return [start, end];
}

export class FindResults {
  private hits: FifHit[] = [];
  private visible = this.hits;
  private filter = "";
  private selected = -1;
  private readonly scroll: VirtualScroll;
  private readonly pad: HTMLElement;
  private frame = 0;
  private lastHeight = 0;
  private readonly rows: HTMLElement;

  constructor(
    private root: HTMLElement,
    private changed: () => void,
    activate: () => void,
    actions: (e: MouseEvent) => void,
    copy: () => void,
    private usable: (hit: FifHit) => boolean = () => true,
  ) {
    this.pad = document.createElement("div");
    this.rows = document.createElement("div");
    this.rows.className = "ff-rows";
    this.pad.append(this.rows);
    root.append(this.pad);
    root.onkeydown = e => {
      if (e.isComposing || !this.count) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        e.preventDefault();
        copy();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const page = Math.max(1, Math.floor(this.scroll.height / HEIGHT) - 1);
      switch (e.key) {
        case "ArrowDown": this.select(this.selected + 1); break;
        case "ArrowUp": this.select(this.selected - 1); break;
        case "PageDown": this.select(this.selected + page); break;
        case "PageUp": this.select(this.selected - page); break;
        case "Home": this.select(0); break;
        case "End": this.select(this.count - 1); break;
        case "Enter": activate(); break;
        default: return;
      }
      e.preventDefault();
    };
    const choose = (e: MouseEvent) => {
      const row = (e.target as Element).closest<HTMLElement>("[data-index]");
      if (!row) return;
      e.preventDefault();
      e.stopPropagation();
      this.select(Number(row.dataset.index));
      if (e.type === "contextmenu") actions(e);
      else activate();
    };
    root.onclick = root.oncontextmenu = choose;
    this.scroll = new VirtualScroll(root, this.pad, HEIGHT, moved => {
      // Shrinking the dialog after copying or resizing should not hide a
      // selected row. A deliberate scroll away from the row stays put.
      const y = this.selected * HEIGHT;
      if (!moved && this.scroll.height < this.lastHeight && y >= this.scroll.top &&
          y + HEIGHT <= this.scroll.top + this.lastHeight + 1) this.select(this.selected);
      else this.paint();
    });
  }

  get filtered(): readonly FifHit[] { return this.visible; }
  get count(): number { return this.visible.length; }
  get total(): number { return this.hits.length; }
  get position(): number { return this.selected + 1; }
  get current(): FifHit | undefined { return this.visible[this.selected]; }

  private matches(h: FifHit): boolean {
    return h.path.toLowerCase().includes(this.filter) || h.text.toLowerCase().includes(this.filter);
  }

  append(part: FifBatch, max: number): void {
    for (const { rows, path, absolute, encoding, tab } of part.files) {
      if (!path || !absolute || !encoding || rows.length + this.total > max) throw new Error("查找结果数量异常");
      for (const h of rows) {
        const [a, b] = h.mark;
        if (!positive(h.line) || !positive(h.column) || !Number.isSafeInteger(h.length) || h.length < 0 ||
            !Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a || b > h.text.length || b - a > h.length) {
          throw new Error("查找结果位置异常");
        }
        const hit = { path, absolute, encoding, tab, ...h };
        this.hits.push(hit);
        if (this.filter && this.matches(hit)) this.visible.push(hit);
      }
    }
    if (this.selected < 0 && this.count) this.selected = 0;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.refresh());
  }

  reset(): void {
    this.hits = [];
    this.narrow("");
  }

  narrow(text: string): void {
    this.filter = text.toLowerCase();
    this.visible = this.filter ? this.hits.filter(h => this.matches(h)) : this.hits;
    this.selected = this.count ? 0 : -1;
    this.scroll.scrollTo(0);
    this.refresh();
  }

  /** Share only the rows currently visible through the secondary filter. */
  listing(): string {
    const lines: string[] = [];
    let length = 0;
    for (const item of this.visible) {
      const line = formatHit(item);
      length += line.length + 1;
      if (length > 8 * 1024 * 1024) throw new Error("清单太长，请先在结果中筛选后再试");
      lines.push(line);
    }
    return lines.join("\n");
  }

  refresh(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.scroll.update(this.count * HEIGHT);
    this.paint();
    this.changed();
  }

  select(index: number): void {
    if (!this.count) return;
    this.selected = Math.min(this.count - 1, Math.max(0, index));
    const y = this.selected * HEIGHT;
    if (this.scroll.top > y) this.scroll.scrollTo(y);
    else if (this.scroll.top + this.scroll.height < y + HEIGHT) {
      this.scroll.scrollTo(y + HEIGHT - this.scroll.height);
    }
    this.paint();
    this.changed();
  }

  cycle(step: number): void {
    if (this.count) this.select((this.selected + step + this.count) % this.count);
  }

  /** Skip stale references in one pass, with at most one repaint. */
  seek(step: number, advance: boolean): boolean {
    for (let i = 0; i < this.count; i++) {
      const at = (this.selected + (i + Number(advance)) * step + this.count) % this.count;
      if (this.usable(this.visible[at])) {
        this.select(at);
        return true;
      }
    }
    return false;
  }

  private paint(): void {
    if (this.scroll.height > 0) this.lastHeight = this.scroll.height;
    const first = Math.max(0, Math.floor(this.scroll.top / HEIGHT) - 3);
    const last = Math.min(this.count, first + Math.ceil(this.scroll.height / HEIGHT) + 7);
    this.rows.style.transform = `translateY(${this.scroll.position(first * HEIGHT)}px)`;
    const fragment = document.createDocumentFragment();
    this.root.removeAttribute("aria-activedescendant");
    for (let i = first; i < last; i++) {
      const item = this.visible[i];
      const row = document.createElement("div");
      row.className = "ff-hit";
      row.id = `ff-hit-${i}`;
      row.dataset.index = String(i);
      row.style.height = HEIGHT + "px";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(i === this.selected));
      row.setAttribute("aria-posinset", String(i + 1));
      row.setAttribute("aria-setsize", String(this.count));
      if (i === this.selected) this.root.setAttribute("aria-activedescendant", row.id);
      row.title = `${item.absolute}:${item.line}:${item.column}\n${item.text}`;
      const label = document.createElement("div");
      label.className = "ff-file";
      const path = document.createElement("span");
      const name = document.createElement("bdi");
      name.textContent = item.path;
      path.append(name);
      const pos = document.createElement("b");
      pos.textContent = `${item.line}:${item.column}`;
      const codec = document.createElement("small");
      const stale = !this.usable(item);
      row.classList.toggle("ff-stale", stale);
      codec.textContent = (stale ? "已过期 · " : "") + (item.tab ? tabBadge(item.tab) + " · " : "") + item.encoding;
      label.append(path, pos, codec);
      const line = document.createElement("code");
      const [a, b] = item.mark;
      const left = document.createElement("span");
      const prefix = document.createElement("bdi");
      prefix.textContent = item.text.slice(0, a);
      left.append(prefix);
      const mark = document.createElement("mark");
      mark.textContent = item.text.slice(a, b);
      const after = document.createElement("span");
      after.textContent = item.text.slice(b);
      line.append(left, mark, after);
      row.append(label, line);
      fragment.append(row);
    }
    this.rows.replaceChildren(fragment);
  }
}
