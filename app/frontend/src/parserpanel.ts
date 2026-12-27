// The plugin dock and document viewer share a virtual grid. Only the parser
// uses the filter/sort controls and actionable source-line column.
import { ParserTools, type ParserActions } from "./parser-tools";
import { cellAt, clipboardLine } from "./parser-results";
import { showContextMenu } from "./contextmenu";
import type { ParserRow } from "./ipc";
import { visibleWindow, ROW_HEIGHT } from "./listview";
import { VirtualScroll } from "./virtualscroll";

export interface ParserColumnSpec {
  key: string;
  label: string;
}

/** Accumulates parsed rows in arrival order; the table's data source. */
export class RowStore {
  private rows: ParserRow[] = [];
  private rev = 0;

  push(rows: ParserRow[]): void {
    for (const r of rows) this.rows.push(r);
    this.rev++;
  }

  all(): readonly ParserRow[] {
    return this.rows;
  }

  clear(): void {
    this.rows = [];
    this.rev++;
  }

  get length(): number {
    return this.rows.length;
  }

  get revision(): number {
    return this.rev;
  }
}

export interface ParserPanelOpts {
  /** Fires with the row's 1-based source line when a row is activated. */
  onRowActivate(lineNumber: number): void;
  /** Surfaces a render-time problem in Chinese (never throws into the host). */
  onError(e: string): void;
  actions?: ParserActions;
}

export class ParserPanel {
  private store: RowStore | null = null;
  private columns: ParserColumnSpec[] = [];
  private tools?: ParserTools;

  private cachedRev = -1;
  private cachedCols: ParserColumnSpec[] | null = null;

  private lastFirst = -1;
  private lastLast = -1;
  private forceRepaint = false;
  private renderQueued = false;

  private root!: HTMLElement;
  private thead!: HTMLElement;
  private bodyScroller!: HTMLElement;
  private spacer!: HTMLElement;
  private rowsBox!: HTMLElement;
  private statusEl!: HTMLElement;

  private scroll!: VirtualScroll;
  private destroyed = false;

  constructor(host: HTMLElement, opts: ParserPanelOpts) {
    this.opts = opts;
    this.buildSkeleton(host);
  }

  private opts: ParserPanelOpts;

  attachStore(store: RowStore): void {
    if (this.store !== store) {
      this.cachedRev = -1;
      this.scroll.scrollTo(0);
      this.bodyScroller.scrollLeft = 0;
    }
    this.store = store;
    this.forceRepaint = true;
    this.render();
  }

  /** Swap the column set (plugin change / reload); clears painted rows. */
  setColumns(columns: ParserColumnSpec[]): void {
    this.columns = columns;
    this.forceRepaint = true;
    this.render();
  }

  setStatus(text: string): void {
    this.statusEl.textContent = text;
    this.statusEl.title = text;
  }

  destroy(): void {
    this.destroyed = true;
    this.tools?.cancel();
    this.scroll.destroy();
    this.root.remove();
  }

  // ---- DOM skeleton ---------------------------------------------------------

  private buildSkeleton(host: HTMLElement): void {
    this.root = document.createElement("div");
    this.root.className = "canpanel parser-grid";

    const toolbar = document.createElement("div");
    toolbar.className = "can-toolbar";
    this.statusEl = document.createElement("span");
    this.statusEl.className = "can-status";
    toolbar.append(this.statusEl);

    const scroller = document.createElement("div");
    scroller.className = "can-scroll";
    scroller.tabIndex = 0;
    scroller.setAttribute("aria-label", "解析表格");
    scroller.style.position = "relative";
    scroller.style.overflow = "auto";
    this.bodyScroller = scroller;

    this.spacer = document.createElement("div");
    this.spacer.className = "parser-spacer";
    this.spacer.style.position = "relative";
    this.spacer.style.width = "100%";

    this.rowsBox = document.createElement("div");
    this.rowsBox.style.position = "absolute";
    this.rowsBox.style.left = "0";
    this.rowsBox.style.right = "0";
    this.spacer.append(this.rowsBox);
    scroller.append(this.spacer);

    this.thead = document.createElement("div");
    this.thead.className = "can-thead";

    scroller.prepend(this.thead);
    this.root.append(toolbar, scroller);
    host.append(this.root);
    this.scroll = new VirtualScroll(scroller, this.spacer, ROW_HEIGHT, () => this.render(), this.thead);
    if (this.opts.actions) {
      const tools: ParserTools = this.tools = new ParserTools(this.opts.actions, {
        repaint: () => { this.forceRepaint = true; this.render(); },
        focus: () => scroller.focus({ preventScroll: true }),
        pageSize: () => Math.max(1, Math.floor(this.scroll.height / ROW_HEIGHT) - 1),
        reveal: i => {
          this.scroll.update(tools.count * ROW_HEIGHT);
          this.scroll.revealRow(i);
          this.forceRepaint = true;
          this.render();
        },
        activate: this.opts.onRowActivate,
      });
      this.root.classList.add("parser-results");
      toolbar.prepend(tools.tally);
      toolbar.before(tools.controls);
      scroller.addEventListener("keydown", e => {
        if (e.target === scroller) tools.keydown(e);
      }, true);
      scroller.addEventListener("contextmenu", e => this.rowMenu(e));
    }
  }

  setRunning(running: boolean): void {
    this.tools?.setRunning(running);
    this.forceRepaint = true;
    this.render();
  }

  resetRows(): void {
    if (this.store) this.tools?.bind(this.store.all(), this.columns);
    this.forceRepaint = true;
    this.render();
  }

  // ---- rendering ------------------------------------------------------------

  render(): void {
    if (this.destroyed || this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.paintNow();
    });
  }

  private paintNow(): void {
    if (this.destroyed) return;
    try {
      this.renderInner();
    } catch (e) {
      this.opts.onError(`解析表格渲染出错：${String(e)}`);
    }
  }

  private renderInner(): void {
    const store = this.store;
    const rev = store ? store.revision : 0;
    const dataChanged =
      rev !== this.cachedRev || this.columns !== this.cachedCols;
    if (dataChanged) {
      if (this.cachedCols !== this.columns) this.renderHeader();
      this.tools?.bind(store?.all() ?? [], this.columns);
      this.cachedRev = rev;
      this.cachedCols = this.columns;
    }
    if (this.tools && (this.forceRepaint || dataChanged)) this.refreshHeader(this.tools);
    const n = this.tools?.count ?? store?.length ?? 0;
    this.scroll.update(Math.max(n, 1) * ROW_HEIGHT);
    const { first, last } = visibleWindow(this.scroll.top, this.scroll.height, n, ROW_HEIGHT, 16);
    this.rowsBox.style.transform = `translateY(${this.scroll.position(first * ROW_HEIGHT)}px)`;
    if (dataChanged || this.forceRepaint || first !== this.lastFirst || last !== this.lastLast) {
      this.paintRows(store ? store.all() : [], first, last);
      this.lastFirst = first;
      this.lastLast = last;
      this.forceRepaint = false;
    }
  }

  private renderHeader(): void {
    const tools = this.tools;
    const width = (tools ? 116 : 84) + 130 * this.columns.length;
    const widths = (tools ? "32px " : "") + "84px " +
      (this.columns.length ? `repeat(${this.columns.length}, minmax(130px, 1fr))` : "");
    this.bodyScroller.style.setProperty("--parser-width", width + "px");
    this.bodyScroller.style.setProperty("--parser-cols", widths);
    const hrow = document.createElement("div");
    hrow.className = "can-hrow";
    if (tools) {
      const all = document.createElement("input");
      all.type = "checkbox";
      all.className = "parser-all";
      all.title = "全选当前结果 / 取消勾选";
      all.setAttribute("aria-label", all.title);
      all.onchange = () => tools.toggleAll(all.checked);
      hrow.append(all);
    }
    ["行号", ...this.columns.map(c => c.label)].forEach((label, i) => {
      const column = i - 1;
      const cell = document.createElement(tools ? "button" : "div");
      cell.className = "can-cell";
      cell.textContent = label;
      cell.title = label;
      if (tools) {
        cell.dataset.column = String(column);
        cell.title += " · 点击升序、降序或恢复原序，Shift 点击按文本排序";
        cell.onclick = e => tools.sortBy(column, e.shiftKey);
      }
      hrow.append(cell);
    });
    this.thead.replaceChildren(hrow);
  }

  private refreshHeader(tools: ParserTools): void {
    const all = this.thead.querySelector<HTMLInputElement>(".parser-all")!;
    all.disabled = tools.locked || !tools.count;
    all.checked = tools.all;
    all.indeterminate = tools.some && !tools.all;
    this.thead.querySelectorAll<HTMLButtonElement>("button").forEach(btn => {
      const state = tools.sort?.column === Number(btn.dataset.column)
        ? tools.sort.descending ? "descending" : "ascending" : "none";
      if (btn.dataset.sort !== state) btn.dataset.sort = state;
      btn.disabled = tools.locked || !tools.count;
    });
  }

  private rowMenu(e: MouseEvent): void {
    const tools = this.tools;
    const target = e.target as Element;
    const row = target.closest<HTMLElement>(".can-row");
    if (!tools || !row) return;
    e.preventDefault();
    e.stopPropagation();
    const index = Number(row.dataset.rowIndex);
    const source = tools.row(index);
    if (!source) return;
    const col = Number(target.closest<HTMLElement>(".can-cell")?.dataset.column ?? -1);
    const value = cellAt(source, col);
    const copy = (text: string) => void this.opts.actions?.copy(text).catch(() => this.opts.onError("复制失败"));
    const revision = this.store?.revision;
    const current = () => this.store?.revision === revision && tools.row(index) === source;
    const text = clipboardLine([String(source.line), ...this.columns.map((_, i) => cellAt(source, i))]);
    showContextMenu(e.clientX, e.clientY, [
      { label: "复制单元格", icon: "i-copy", run: () => copy(value) },
      { label: "复制整行", icon: "i-copy", run: () => copy(text) },
      { label: tools.checked(index) ? "取消勾选本行" : "勾选本行", disabled: tools.locked,
        run: () => { if (current()) tools.toggle(index, false); } },
      { label: "只看相同值", disabled: tools.locked, run: () => { if (current()) tools.only(col, value); } },
      "sep",
      { label: "在原文中定位", icon: "i-target",
        run: () => { if (current()) this.opts.onRowActivate(source.line); } },
    ]);
  }

  private paintRows(rows: readonly ParserRow[], first: number, last: number): void {
    this.rowsBox.textContent = "";
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const tools = this.tools;
      const r = tools ? tools.row(i) : rows[i];
      if (!r) continue;
      const row = document.createElement("div");
      row.className = "can-row";
      row.dataset.rowIndex = String(i);
      row.style.top = `${(i - first) * ROW_HEIGHT}px`;
      if (tools) {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.tabIndex = -1;
        box.checked = tools.checked(i);
        box.disabled = tools.locked;
        box.setAttribute("aria-label", `勾选原文第 ${r.line} 行`);
        box.onclick = e => {
          e.stopPropagation();
          tools.toggle(i, e.shiftKey);
          this.bodyScroller.focus({ preventScroll: true });
        };
        row.append(box);
        row.classList.toggle("checked", box.checked);
        row.classList.toggle("current", tools.cursor === i);
      }
      let column = -1;
      for (const value of [String(r.line), ...this.columns.map((_, j) => r.cells[j] ?? "")]) {
        const cell = document.createElement("div");
        cell.className = "can-cell";
        cell.dataset.column = String(column++);
        cell.textContent = value === "" ? "–" : value.replace(/\r\n?|\n/g, "↵").replaceAll("\t", "⇥");
        cell.title = value;
        row.append(cell);
      }
      row.onclick = e => {
        if (tools && (e.ctrlKey || e.metaKey || e.shiftKey)) {
          tools.toggle(i, e.shiftKey);
          this.bodyScroller.focus({ preventScroll: true });
          return;
        }
        if (tools) {
          tools.cursor = i;
          this.forceRepaint = true;
          this.render();
        }
        this.opts.onRowActivate(r.line);
      };
      frag.append(row);
    }
    this.rowsBox.append(frag);
  }

}
