import { tableRows, type TableInfo, type TableRow, type TableSort, type TableWindow } from "./ipc";
import { contains, GUTTER, labelFor, Layout, padded, rectangle, ROW, tiles, type Point, type Rect } from "./tablemodel";
import { VirtualScroll } from "./virtualscroll";

interface GridHost {
  sort(column: number, text: boolean): void;
  reveal(line: number): void;
  copy(): void;
  selected(): void;
  failed(error: unknown): void;
}

interface Page { window: TableWindow; rows: TableRow[] }

export class TableGrid {
  private readonly header: HTMLElement;
  private readonly spacer: HTMLElement;
  private readonly scroller: VirtualScroll;
  private readonly widths = new Map<number, number>();
  private layout?: Layout;
  private sort?: TableSort | null;
  private page?: Page;
  private pending?: TableWindow;
  private frame = 0;
  private keepBottom = false;
  private saved?: { top: number; left: number };
  private dead = false;
  private headerKey = "";
  private anchor?: Point;
  private point?: Point;
  private resize?: () => void;

  constructor(readonly root: HTMLElement, private host: GridHost) {
    root.innerHTML = `<div role="row" class="tbl-head"></div><div class="tbl-spacer"></div>`;
    root.tabIndex = 0;
    root.setAttribute("role", "grid");
    root.setAttribute("aria-label", "分隔符表格。方向键移动，Shift 扩选，回车定位到原文");
    root.setAttribute("aria-multiselectable", "true");
    this.header = root.firstElementChild as HTMLElement;
    this.spacer = root.lastElementChild as HTMLElement;
    // Register before VirtualScroll so keyboard navigation also moves the focus cell.
    root.addEventListener("keydown", this.key);
    this.scroller = new VirtualScroll(root, this.spacer, ROW, this.refresh, this.header, () => this.keepBottom);
    root.addEventListener("scroll", this.refresh);
    root.addEventListener("click", this.click);
    root.addEventListener("dblclick", this.doubleClick);
    root.addEventListener("pointerdown", this.drag);
    this.root.style.setProperty("--tbl-gutter", GUTTER + "px");
    this.root.style.setProperty("--tbl-row", ROW + "px");
  }

  get selection(): Rect | undefined {
    if (this.layout && this.anchor && this.point) return rectangle(this.anchor, this.point, this.layout.info.columns);
  }
  get cursor(): Point | undefined { return this.point; }
  get line(): number | undefined { return this.cursorRow()?.line; }
  get clipped(): boolean { return !!this.cursorRow()?.clipped.includes(this.point!.column); }

  private cursorRow(): TableRow | undefined {
    const page = this.page;
    return page && this.point ? page.rows[this.point.row - page.window.start] : undefined;
  }

  set(info?: TableInfo, order?: TableSort | null, focusColumn = 0): void {
    this.resize?.();
    this.page = this.pending = undefined;
    this.headerKey = "";
    this.anchor = this.point = undefined;
    this.layout = info ? new Layout(info, this.widths) : undefined;
    this.sort = order;
    this.keepBottom = false;
    this.saved = undefined;
    this.root.hidden = !info?.columns;
    this.spacer.replaceChildren();
    this.header.replaceChildren();
    this.root.removeAttribute("aria-activedescendant");
    this.root.setAttribute("aria-rowcount", String(info ? info.matched + 1 : 0));
    this.root.setAttribute("aria-colcount", String(info ? info.columns + 1 : 0));
    this.root.setAttribute("aria-busy", "false");
    this.size();
    this.scroller.scrollTo(0);
    this.root.scrollLeft = 0;
    if (info?.matched) this.select({ row: 0, column: Math.min(info.columns - 1, focusColumn) }, false);
    this.refresh();
  }

  /** WebView2 resets scroll positions when a panel leaves the document. */
  suspend(): void {
    if (this.root.clientHeight) this.saved = { top: this.scroller.top, left: this.root.scrollLeft };
    this.resize?.();
  }

  resume(): void {
    if (this.saved && this.root.clientHeight) {
      this.size();
      this.scroller.scrollTo(this.saved.top);
      this.root.scrollLeft = this.saved.left;
      this.saved = undefined;
    }
    this.refresh();
  }

  private size(): void {
    this.header.style.width = this.spacer.style.width = (this.layout?.width ?? 0) + "px";
    this.scroller.update((this.layout?.info.matched ?? 0) * ROW);
  }

  refresh = (): void => {
    if (this.frame || this.dead) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint();
    });
  };

  private viewport(): TableWindow | undefined {
    if (!this.layout?.info.columns || !this.root.clientWidth || !this.root.clientHeight) return;
    this.size();
    return this.layout.view(this.root.scrollLeft, this.scroller.top, this.root.clientWidth, this.scroller.height);
  }

  private paint(): void {
    const view = this.viewport();
    if (!this.layout || !view) return;
    this.keepBottom = this.scroller.max > 0 && this.scroller.max - this.scroller.top < 1;
    this.drawHeader(view.firstColumn, view.endColumn);
    if (view.end <= view.start) return;
    // Adjust the page in native coordinates when the browser scrollbar is compressed.
    const page = this.page;
    if (page) {
      for (const row of this.spacer.children as HTMLCollectionOf<HTMLElement>) {
        row.style.top = this.scroller.position(Number(row.dataset.row) * ROW) + "px";
      }
      if (contains(page.window, view)) return;
    }
    if (!this.pending) void this.load(padded(view, this.layout.info));
  }

  private async load(w: TableWindow): Promise<void> {
    this.pending = w;
    this.root.setAttribute("aria-busy", "true");
    let failed = false;
    try {
      const rows: TableRow[] = [];
      for (const tile of tiles(w)) {
        const data = await tableRows(tile);
        if (this.pending !== w || this.dead) return;
        if (data.length !== tile.end - tile.start || data.some(r =>
          !Number.isSafeInteger(r.line) || r.line < 1 || r.cells.length !== tile.endColumn - tile.firstColumn)) {
          throw new Error("表格页不完整，请重新解析");
        }
        for (const [i, row] of data.entries()) {
          const index = tile.start - w.start + i;
          const previous = rows[index];
          if (!previous) rows[index] = row;
          else {
            if (previous.line !== row.line || previous.width !== row.width) throw new Error("表格页已变化，请重新解析");
            previous.cells.push(...row.cells);
            previous.clipped.push(...row.clipped);
          }
        }
      }
      const view = this.viewport();
      if (view && contains(w, view)) {
        this.page = { window: w, rows };
        this.drawRows(this.page);
        this.host.selected();
      }
    } catch (err) {
      if (this.pending !== w || this.dead) return;
      failed = true;
      this.host.failed(err);
    } finally {
      if (this.pending === w) {
        this.pending = undefined;
        this.root.setAttribute("aria-busy", "false");
        if (!failed) this.refresh();
      }
    }
  }

  private position(cell: HTMLElement, column: number): void {
    const offsets = this.layout!.offsets;
    cell.style.left = GUTTER + offsets[column] + "px";
    cell.style.width = offsets[column + 1] - offsets[column] + "px";
  }

  private drawHeader(first: number, end: number): void {
    const key = `${first}-${end}`;
    if (key === this.headerKey || !this.layout) return;
    this.headerKey = key;
    const info = this.layout.info;
    const gutter = document.createElement("button");
    gutter.className = "tbl-origin";
    gutter.textContent = "原行号";
    gutter.title = "恢复文件中的原始顺序";
    gutter.dataset.sort = "-1";
    gutter.disabled = !this.sort;
    this.header.replaceChildren(gutter);
    for (let i = first; i < end; i++) {
      const selected = this.sort?.column === i;
      const label = labelFor(info, i);
      const cell = document.createElement("div");
      cell.className = "tbl-th";
      cell.setAttribute("role", "columnheader");
      cell.setAttribute("aria-colindex", String(i + 2));
      cell.setAttribute("aria-sort", !selected ? "none" : this.sort?.descending ? "descending" : "ascending");
      this.position(cell, i);
      const btn = document.createElement("button");
      btn.dataset.sort = String(i);
      btn.title = `第 ${i + 1} 列 · ${label}\n点击切换升序、降序和原顺序。按住 Alt 按文本排序`;
      const number = document.createElement("span");
      number.textContent = String(i + 1);
      const name = document.createElement("b");
      name.textContent = label;
      if (info.header?.[i]?.trim()) btn.append(number);
      btn.append(name);
      if (selected) btn.append(this.sort?.descending ? " ↓" : " ↑");
      const handle = document.createElement("span");
      handle.className = "tbl-resize";
      handle.dataset.resize = String(i);
      handle.title = "拖动调整列宽，双击按当前页内容调整";
      cell.append(btn, handle);
      this.header.append(cell);
    }
  }

  private drawRows(page: Page): void {
    const frag = document.createDocumentFragment();
    const start = page.window.firstColumn;
    for (const [i, row] of page.rows.entries()) {
      const index = page.window.start + i;
      const el = document.createElement("div");
      el.className = "tbl-row";
      el.dataset.row = String(index);
      el.style.top = this.scroller.position(index * ROW) + "px";
      el.setAttribute("role", "row");
      el.setAttribute("aria-rowindex", String(index + 2));
      const gutter = document.createElement("span");
      gutter.className = "tbl-origin";
      gutter.setAttribute("role", "rowheader");
      gutter.dataset.col = "-1";
      gutter.textContent = String(row.line);
      gutter.title = `原文第 ${row.line} 行 · ${row.width} 列，双击定位`;
      el.append(gutter);
      for (const [j, value] of row.cells.entries()) {
        const column = start + j;
        const cell = document.createElement("span");
        cell.className = "tbl-cell";
        cell.dataset.col = String(column);
        cell.setAttribute("role", "gridcell");
        cell.setAttribute("aria-colindex", String(column + 2));
        cell.id = `tbl-${page.window.sessionId}-${index}-${column}`;
        this.position(cell, column);
        if (column >= row.width) {
          cell.classList.add("is-missing");
          cell.title = "此行缺少该列";
        } else {
          const clipped = row.clipped.includes(column);
          cell.textContent = value.replace(/\r\n|\r|\n/g, " ↵ ").replace(/\t/g, " ⇥ ");
          cell.title = clipped ? `${value}\n仅预览部分内容，复制可取完整值` : value;
          if (clipped) cell.classList.add("is-clipped");
        }
        el.append(cell);
      }
      frag.append(el);
    }
    this.spacer.replaceChildren(frag);
    this.highlight();
  }

  private highlight(): void {
    const pick = this.selection;
    this.root.removeAttribute("aria-activedescendant");
    for (const row of this.spacer.children as HTMLCollectionOf<HTMLElement>) {
      const index = Number(row.dataset.row);
      const active = index === this.point?.row;
      const selected = !!pick && pick.start <= index && index < pick.end;
      row.classList.toggle("is-active", active);
      for (const cell of row.children as HTMLCollectionOf<HTMLElement>) {
        const col = Number(cell.dataset.col);
        const inRange = selected && (col < 0 || (col >= pick!.firstColumn && col < pick!.endColumn));
        const current = active && col === this.point?.column;
        cell.classList.toggle("is-current", current);
        cell.setAttribute("aria-selected", String(inRange));
        if (current && cell.id) this.root.setAttribute("aria-activedescendant", cell.id);
      }
    }
  }

  select(point: Point, extend: boolean): void {
    if (!this.layout?.info.matched) return;
    const { offsets, info } = this.layout;
    const row = Math.max(0, Math.min(info.matched - 1, point.row));
    const column = Math.max(-1, Math.min(info.columns - 1, point.column));
    this.point = { row, column };
    if (!extend || !this.anchor) this.anchor = this.point;
    const y = row * ROW, top = this.scroller.top, visible = Math.max(ROW, this.scroller.height);
    if (y < top) this.scroller.scrollTo(y);
    else if (y + ROW > top + visible) {
      this.scroller.scrollTo(y + ROW - visible);
    }
    this.keepBottom = this.scroller.max > 0 && this.scroller.max - this.scroller.top < 1;
    if (column >= 0) {
      const left = offsets[column], right = offsets[column + 1];
      const width = Math.max(1, this.root.clientWidth - GUTTER);
      if (left < this.root.scrollLeft || right - left > width) this.root.scrollLeft = left;
      else if (right > this.root.scrollLeft + width) this.root.scrollLeft = right - width;
    }
    this.highlight();
    this.host.selected();
    this.refresh();
  }

  selectAll(): void {
    if (!this.layout?.info.matched) return;
    this.anchor = { row: this.layout.info.matched - 1, column: -1 };
    this.point = { row: 0, column: -1 };
    this.highlight();
    this.host.selected();
  }

  async jump(): Promise<void> {
    const point = this.point;
    const layout = this.layout;
    if (!point || !layout) return;
    let line = this.line;
    if (!line) {
      try {
        const [row] = await tableRows({ sessionId: layout.info.sessionId, start: point.row, end: point.row + 1,
          firstColumn: 0, endColumn: 1 });
        if (this.dead || layout !== this.layout || point !== this.point) return;
        line = row?.line;
      } catch (err) {
        if (!this.dead && layout === this.layout) this.host.failed(err);
        return;
      }
    }
    if (line) this.host.reveal(line);
  }

private click = (event: MouseEvent): void => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>("[data-sort]");
    if (button) {
      this.host.sort(Number(button.dataset.sort), event.altKey);
      return;
    }
    const cell = event.target.closest<HTMLElement>("[data-col]");
    const row = cell?.closest<HTMLElement>("[data-row]");
    if (!row || !cell) return;
    this.root.focus({ preventScroll: true });
    this.select({ row: Number(row.dataset.row), column: Number(cell.dataset.col) }, event.shiftKey);
  };

  private doubleClick = (event: MouseEvent): void => {
    if (!(event.target instanceof Element) || !this.layout) return;
    const handle = event.target.closest<HTMLElement>("[data-resize]");
    if (handle) {
      const column = Number(handle.dataset.resize);
      const page = this.page;
      const values = [labelFor(this.layout.info, column)];
      if (page) for (const row of page.rows) values.push(row.cells[column - page.window.firstColumn] ?? "");
      const width = Math.max(...values.map(s => [...s].reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 8 : 14), 0)));
      this.sizeColumn(column, width + 62);
    } else if (event.target.closest("[data-col]")) {
      void this.jump();
    }
  };

  private sizeColumn(column: number, width: number): void {
    if (!this.layout) return;
    this.widths.set(column, Math.max(80, Math.min(900, Math.round(width))));
    this.layout = new Layout(this.layout.info, this.widths);
    this.size();
    for (const cell of this.header.querySelectorAll<HTMLElement>(".tbl-th")) {
      this.position(cell, Number(cell.querySelector<HTMLElement>("[data-sort]")!.dataset.sort));
    }
    for (const cell of this.spacer.querySelectorAll<HTMLElement>(".tbl-cell")) {
      this.position(cell, Number(cell.dataset.col));
    }
    this.refresh();
  }

  private drag = (event: PointerEvent): void => {
    if (!(event.target instanceof HTMLElement) || !this.layout || event.button !== 0) return;
    const handle = event.target.closest<HTMLElement>("[data-resize]");
    if (!handle) return;
    event.preventDefault();
    this.resize?.();
    const column = Number(handle.dataset.resize);
    const width = this.layout.offsets[column + 1] - this.layout.offsets[column];
    const move = (e: PointerEvent) => this.sizeColumn(column, width + e.clientX - event.clientX);
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      this.resize = undefined;
    };
    this.resize = end;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
  };

  private key = (event: KeyboardEvent): void => {
    if (event.target !== this.root || !this.layout || !this.point || event.altKey) return;
    const { matched, columns } = this.layout.info;
    const ctrl = event.ctrlKey || event.metaKey;
    let { row, column } = this.point;
    const page = Math.max(1, Math.floor(this.scroller.height / ROW) - 1);
    const key = event.key.toLowerCase();
    if (ctrl && key === "a") this.selectAll();
    else if (ctrl && key === "c") this.host.copy();
    else if (key === "enter") void this.jump();
    else {
      switch (key) {
        case "arrowdown": row = ctrl ? matched - 1 : row + 1; break;
        case "arrowup": row = ctrl ? 0 : row - 1; break;
        case "arrowleft": column = ctrl ? 0 : Math.max(0, column - 1); break;
        case "arrowright": column = ctrl ? columns - 1 : column + 1; break;
        case "pageup": row -= page; break;
        case "pagedown": row += page; break;
        case "home": if (ctrl) row = 0; column = 0; break;
        case "end": if (ctrl) row = matched - 1; column = columns - 1; break;
        default: return;
      }
      this.select({ row, column }, event.shiftKey);
    }
    event.preventDefault();
    event.stopPropagation();
  };

  destroy(): void {
    this.dead = true;
    this.resize?.();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.scroller.destroy();
    this.root.removeEventListener("scroll", this.refresh);
    this.root.removeEventListener("keydown", this.key);
    this.root.removeEventListener("click", this.click);
    this.root.removeEventListener("dblclick", this.doubleClick);
    this.root.removeEventListener("pointerdown", this.drag);
  }
}
