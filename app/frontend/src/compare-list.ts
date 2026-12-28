import { compareRows, type CompareCell, type CompareInfo, type ComparePage, type CompareRow } from "./ipc";
import { nextBlock, sides, type Side } from "./compare-model";
import { VirtualScroll } from "./virtualscroll";

const HEIGHT = 27;
const PAGE = 144;

function tag(text: string, title: string): HTMLElement {
  const el = document.createElement("small");
  el.textContent = text;
  el.title = title;
  return el;
}

/** The backend already shortened long lines around the first changed
 * character. Keep that character visible even in a narrow grid cell. */
export function appendExcerpt(root: HTMLElement, cell: CompareCell, prefixLimit?: number): void {
  const { text, mark } = cell;
  let start = prefixLimit && mark ? Math.max(0, mark[0] - prefixLimit) : 0;
  if (start && /[\uDC00-\uDFFF]/.test(text[start] ?? "")) start--;
  if (cell.clippedStart || start) root.append(tag("…", "前文已省略"));
  if (mark) {
    const focus = document.createElement("mark");
    focus.textContent = text.slice(...mark);
    root.append(text.slice(start, mark[0]), focus, text.slice(mark[1]));
  } else root.append(text);
  if (cell.clippedEnd) root.append(tag("…", "后文已省略"));
  if (!cell.newline) root.append(tag(" 无末尾换行", "文件末尾没有换行符"));
  else if (!text) root.append(tag("空行", "此行只有换行符"));
}

interface Callbacks {
  checked(index: number): boolean;
  check(index: number): void;
  changed(): void;
  reveal(side: Side): void;
  failed(e: unknown): void;
}

export class CompareList {
  private readonly scroll: VirtualScroll;
  private readonly slice = document.createElement("div");
  private info?: CompareInfo;
  private compact = false;
  private index = 0;
  private page?: ComparePage;
  private task = 0;
  private loading = false;
  private target?: number;
  private row?: CompareRow;
  private side: Side = "right";
  private lastPaint = "";

  constructor(private root: HTMLElement, private host: Callbacks) {
    const pad = document.createElement("div");
    pad.append(this.slice);
    root.append(pad);
    root.style.setProperty("--cmp-row", HEIGHT + "px");
    root.onkeydown = e => this.key(e);
    root.onclick = e => {
      const cell = (e.target as Element).closest<HTMLElement>("[data-side]");
      const item = cell?.closest<HTMLElement>("[data-index]");
      if (!item || !cell) return;
      this.choose(Number(item.dataset.index), cell.dataset.side as Side);
      root.focus({ preventScroll: true });
      if (e.detail === 2) this.host.reveal(this.side);
    };
    this.scroll = new VirtualScroll(root, pad, HEIGHT, () => this.render());
  }

  get current(): CompareRow | undefined { return this.row; }
  get focusSide(): Side { return this.side; }
  private get length(): number { return this.info ? this.compact ? this.info.changedRows : this.info.rows : 0; }

  reset(info?: CompareInfo, compact = false, block: number | null = null): void {
    this.task++;
    this.info = info;
    this.loading = false;
    this.target = undefined;
    this.compact = compact;
    this.index = 0;
    this.row = undefined;
    this.page = undefined;
    this.lastPaint = "";
    this.slice.replaceChildren();
    this.root.removeAttribute("aria-activedescendant");
    this.scroll.update(this.length * HEIGHT);
    this.scroll.scrollTo(0);
    this.host.changed();
    if (this.length) void this.fetch(0, block);
  }

  step(delta: number): void {
    const blocks = this.info?.blocks ?? 0;
    if (!blocks) return;
    const block = this.target === undefined ? nextBlock(this.row, blocks, delta) :
      (this.target + blocks + delta) % blocks;
    if (block !== null) this.go(block);
  }

  go(block: number): void {
    if (!this.info || block < 0 || block >= this.info.blocks || !Number.isInteger(block)) return;
    void this.fetch(0, block);
  }

  private async fetch(start: number, block: number | null): Promise<void> {
    if (!this.info) return;
    const task = ++this.task;
    this.loading = true;
    this.target = block ?? undefined;
    try {
      const page = await compareRows({
        sessionId: this.info.sessionId, start, count: PAGE, compact: this.compact, block,
      });
      if (task !== this.task) return;
      this.loading = false;
      this.target = undefined;
      this.page = page;
      this.lastPaint = "";
      if (page.anchor !== null) {
        this.index = page.anchor;
        this.scroll.scrollTo(Math.max(0, this.index * HEIGHT - this.scroll.height * 0.35));
        this.scroll.revealRow(this.index);
      }
      const selected = this.at(this.index);
      if (selected) this.pick(selected, this.side);
      this.render();
    } catch (e) {
      if (task === this.task) {
        this.loading = false;
        this.target = undefined;
        this.host.failed(e);
      }
    }
  }

  private at(i: number): CompareRow | undefined {
    return this.page?.rows[i - this.page.start];
  }

  private pick(row: CompareRow, side: Side): void {
    this.row = row;
    this.side = row[side] ? side : side === "left" ? "right" : "left";
    this.host.changed();
  }

  private choose(index: number, side: Side): void {
    if (!this.length) return;
    this.index = Math.max(0, Math.min(index, this.length - 1));
    const row = this.at(this.index);
    if (row) this.pick(row, side);
    else { this.row = undefined; this.host.changed(); }
    this.scroll.revealRow(this.index);
    this.render();
    this.paint();
  }

  private key(e: KeyboardEvent): void {
    if (!this.length || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const page = Math.max(1, Math.floor(this.scroll.height / HEIGHT) - 1);
    switch (e.key) {
      case " ": if (this.row?.block != null) this.host.check(this.row.block); break;
      case "Enter": this.host.reveal(this.side); break;
      case "ArrowUp": this.choose(this.index - 1, this.side); break;
      case "ArrowDown": this.choose(this.index + 1, this.side); break;
      case "ArrowLeft": this.choose(this.index, "left"); break;
      case "ArrowRight": this.choose(this.index, "right"); break;
      case "Home": this.choose(0, this.side); break;
      case "End": this.choose(this.length - 1, this.side); break;
      case "PageUp": this.choose(this.index - page, this.side); break;
      case "PageDown": this.choose(this.index + page, this.side); break;
      default: return;
    }
    e.preventDefault();
  }

  paintChecks(): void {
    for (const item of this.slice.querySelectorAll<HTMLElement>("[data-block]")) {
      const checked = this.host.checked(Number(item.dataset.block));
      item.classList.toggle("checked", checked);
      if (checked) item.setAttribute("aria-description", "已勾选用于合并");
      else item.removeAttribute("aria-description");
    }
  }

  private paint(): void {
    this.root.removeAttribute("aria-activedescendant");
    for (const item of this.slice.querySelectorAll<HTMLElement>("[data-index]")) {
      const current = Number(item.dataset.index) === this.index;
      item.setAttribute("aria-selected", String(current));
      item.classList.toggle("active-block", this.row?.block != null && item.dataset.block === String(this.row.block));
      if (current) this.root.setAttribute("aria-activedescendant", item.id);
      for (const cell of item.children) {
        cell.classList.toggle("picked", current && (cell as HTMLElement).dataset.side === this.side);
      }
    }
  }

  private render(): void {
    if (!this.length) return;
    const top = this.scroll.top;
    const start = Math.max(0, Math.floor(top / HEIGHT) - 4);
    const end = Math.min(this.length, start + Math.min(PAGE - 2, Math.ceil(this.scroll.height / HEIGHT) + 10));
    if (!this.at(start) || !this.at(end - 1)) {
      if (!this.loading) {
        const margin = Math.floor((PAGE - (end - start)) / 2);
        void this.fetch(Math.max(0, start - margin), null);
      }
      return;
    }
    this.slice.style.transform = `translateY(${this.scroll.position(start * HEIGHT)}px)`;
    const prefix = Math.max(2, Math.floor((this.root.clientWidth / 2 - 100) / 35));
    const key = `${start}/${end}/${prefix}`;
    if (this.lastPaint === key) return;
    this.lastPaint = key;
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const row = this.at(i)!;
      const item = document.createElement("div");
      item.dataset.index = String(i);
      item.id = "cmp-row-" + i;
      item.setAttribute("role", "option");
      item.setAttribute("aria-posinset", String(i + 1));
      item.setAttribute("aria-setsize", String(this.length));
      if (row.block !== null) item.dataset.block = String(row.block);
      item.classList.toggle("changed", row.block !== null);
      item.classList.toggle("boundary", this.compact && row.first);
      item.classList.toggle("ignored", row.ignored);
      for (const side of sides) {
        const el = document.createElement("div");
        el.dataset.side = side;
        const value = row[side];
        if (value) {
          const number = document.createElement("span");
          const sign = row.ignored ? "≈" : row.block === null ? "" : side === "left" ? "−" : "+";
          number.textContent = `${value.line} ${sign}`;
          const code = document.createElement("code");
          appendExcerpt(code, value, prefix);
          el.append(number, code);
        } else el.className = "gap";
        item.append(el);
      }
      frag.append(item);
    }
    this.slice.replaceChildren(frag);
    this.paintChecks();
    this.paint();
  }

  destroy(): void {
    this.task++;
    this.scroll.destroy();
  }
}
