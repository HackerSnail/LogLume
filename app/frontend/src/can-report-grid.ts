import "./can-report-grid.css";

export const pageSize = 50;
export const pager = (label: string) => `
  <div class="tl-pages">
    <button data-list="prev">上一页</button>
    <input name="page" inputmode="numeric" aria-label="${label}页码">
    <span class="tl-pages-of"></span>
    <button data-list="next">下一页</button>
    <span class="tl-position"></span>
    <button data-list="copy">复制本页</button>
    <button data-list="save" title="按列表顺序导出全部匹配项，包含其他页"></button>
  </div>`;

interface GridHost {
  id: string;
  row(position: number): HTMLTableRowElement;
  changed(position: number): void;
  open(): void;
  tell(message: string): void;
}

/** Keeps just one page in the DOM. The owning report maps visible positions
 * back to the original group or excursion indices for copying and navigation. */
export class ReportGrid {
  readonly table: HTMLTableElement;
  private page: HTMLInputElement;
  private prev: HTMLButtonElement;
  private next: HTMLButtonElement;
  private pages: HTMLElement;
  private scroller: HTMLElement;
  private count = 0;
  selected = -1;
  first = -1;

  constructor(root: HTMLElement, private host: GridHost) {
    this.table = root.querySelector("table")!;
    this.page = root.querySelector("[name=page]")!;
    this.prev = root.querySelector("[data-list=prev]")!;
    this.next = root.querySelector("[data-list=next]")!;
    this.pages = root.querySelector(".tl-pages-of")!;
    this.scroller = root.querySelector(".tl-scroll")!;
    this.prev.onclick = () => this.select(this.first - pageSize);
    this.next.onclick = () => this.select(this.first + pageSize);
    this.table.onkeydown = e => this.key(e);
    this.page.onchange = () => this.jump();
    this.page.onkeydown = e => {
      if (e.isComposing || e.key !== "Enter") return;
      e.preventDefault();
      if (this.jump()) this.table.focus({ preventScroll: true });
    };
  }

  reset(count: number, position = 0) {
    this.first = this.selected = -1;
    this.count = count;
    this.table.removeAttribute("aria-activedescendant");
    this.table.tBodies[0].replaceChildren();
    this.page.disabled = !count;
    this.pages.textContent = "/ " + Math.ceil(count / pageSize).toLocaleString() + " 页";
    if (count) this.select(position);
    else {
      this.prev.disabled = this.next.disabled = true;
      this.page.value = "0";
      this.host.changed(-1);
    }
  }

  private row(position: number) {
    const row = this.host.row(position);
    row.id = this.host.id + "-row-" + position;
    row.setAttribute("aria-selected", "false");
    row.onclick = () => { this.table.focus({ preventScroll: true }); this.select(position); };
    row.ondblclick = () => { this.select(position); this.host.open(); };
    return row;
  }

  private select(position: number) {
    if (!this.count) return;
    const i = this.selected = Math.max(0, Math.min(this.count - 1, position));
    const first = Math.floor(i / pageSize) * pageSize;
    const { table, scroller } = this;
    const body = table.tBodies[0];
    if (first !== this.first) {
      this.first = first;
      body.replaceChildren(...Array.from({ length: Math.min(pageSize, this.count - first) }, (_, j) => this.row(first + j)));
    }
    body.querySelector("[aria-selected=true]")?.setAttribute("aria-selected", "false");
    const row = body.rows[i - first];
    row.setAttribute("aria-selected", "true");
    table.setAttribute("aria-activedescendant", row.id);
    const top = row.offsetTop - table.tHead!.offsetHeight;
    const bottom = row.offsetTop + row.offsetHeight - scroller.clientHeight;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (bottom > scroller.scrollTop) scroller.scrollTop = bottom;
    this.prev.disabled = first === 0;
    this.next.disabled = first + pageSize >= this.count;
    this.page.value = String(1 + first / pageSize);
    this.host.changed(i);
  }

  private jump() {
    if (!this.count) return false;
    const n = Number(this.page.value), pages = Math.ceil(this.count / pageSize);
    if (Number.isInteger(n) && n >= 1 && n <= pages) {
      this.select((n - 1) * pageSize);
      return true;
    }
    this.page.value = String(this.first / pageSize + 1);
    this.host.tell(`请输入 1 至 ${pages} 的页码`);
    return false;
  }

  private key(e: KeyboardEvent) {
    if (e.target !== this.table || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || !this.count) return;
    const positions: Record<string, number> = {
      ArrowUp: this.selected - 1, ArrowDown: this.selected + 1, Home: 0, End: this.count - 1,
      PageUp: this.selected - pageSize, PageDown: this.selected + pageSize,
    };
    if (e.key === "Enter") this.host.open();
    else if (typeof positions[e.key] === "number") this.select(positions[e.key]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
}
