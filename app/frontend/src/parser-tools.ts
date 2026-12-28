import { IpcError, type ParserColumn, type ParserRow } from "./ipc";
import { exportParser, type ParserFormat, type ParserSource } from "./parser-export";
import { indexParserRows } from "./parser-job";
import { type Condition, type ParserQuery, type ParserResult, type ParserSort, parserTsv } from "./parser-results";
import "./parser-tools.css";

export interface ParserActions {
  source?(): ParserSource | undefined;
  copy(text: string): Promise<void>;
  draft(text: string): Promise<boolean>;
  toast(text: string): void;
}
interface Grid {
  repaint(): void;
  reveal(index: number): void;
  focus(): void;
  pageSize(): number;
  activate(line: number): void;
}

const conditions: [Condition, string][] = [
  ["has", "包含"], ["omit", "不含"], ["equal", "等于"], ["regex", "正则"],
  ["gt", "数值 >"], ["ge", "数值 ≥"], ["lt", "数值 <"], ["le", "数值 ≤"],
  ["empty", "为空"], ["filled", "非空"],
];
const pressable = (name: string, label: string, title: string, run: () => void) => {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.dataset.action = name;
  btn.textContent = label;
  btn.title = title;
  btn.onclick = run;
  return btn;
};

export class ParserTools {
  readonly controls = document.createElement("div");
  readonly tally = document.createElement("span");
  private field = document.createElement("select");
  private condition = document.createElement("select");
  private value = document.createElement("input");
  private sensitive = pressable("case", "Aa", "区分大小写", () => {
    this.sensitive.setAttribute("aria-pressed", String(!this.matchCase));
  });
  private apply = pressable("apply", "筛选", "按当前条件筛选全部解析结果（Enter）", () => void this.filter());
  private reset = pressable("reset", "重置", "取消筛选、排序和勾选，恢复解析顺序", () => this.clear());
  private stop = pressable("cancel", "停止", "停止操作，保留此前的结果", () => this.cancel());
  private copy = pressable("copy", "复制", "复制勾选行，未勾选时复制当前结果（带表头 TSV）", () => void this.output("copy"));
  private draft = pressable("draft", "提取", "按当前顺序新建 TSV 文档（带表头）", () => void this.output("draft"));
  private format = document.createElement("select");
  private export = pressable("export", "导出本批…", "按表格顺序导出本批勾选行，未勾选时导出当前结果", () => void this.output("file"));
  private rows: readonly ParserRow[] = [];
  private columns: readonly ParserColumn[] = [];
  private query: ParserQuery = { filter: null, sort: null };
  private order?: Uint32Array;
  private marked = new Uint8Array(0);
  private markedCount = 0;
  private anchor = -1;
  private operation?: AbortController;
  private parsing = false;
  private message = "";
  cursor = -1;

  constructor(private readonly actions: ParserActions, private readonly grid: Grid) {
    this.controls.className = "parser-controls";
    this.tally.className = "parser-tally";
    this.tally.setAttribute("role", "status");
    this.field.setAttribute("aria-label", "筛选列");
    this.condition.setAttribute("aria-label", "筛选条件");
    for (const [id, label] of conditions) this.condition.add(new Option(label, id));
    this.condition.onchange = () => this.update();
    this.value.type = "search";
    this.value.placeholder = "筛选内容";
    this.value.setAttribute("aria-label", "筛选内容");
    this.sensitive.setAttribute("aria-pressed", "false");
    this.sensitive.setAttribute("aria-label", "区分大小写");
    this.controls.append(this.field, this.condition, this.value, this.sensitive,
      this.apply, this.reset, this.stop, this.copy, this.draft);
    if (actions.source) {
      this.format.setAttribute("aria-label", "导出格式");
      this.format.title = "CSV、TSV 对公式形文本加单引号，JSONL 保留原始字符串";
      for (const f of ["csv", "tsv", "jsonl"]) this.format.add(new Option(f.toUpperCase(), f));
      this.controls.append(this.format, this.export);
    }
    this.controls.addEventListener("keydown", e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && e.target === this.value && !this.apply.disabled) void this.filter();
      else if (e.key === "Escape") {
        if (this.operation) this.cancel();
        else this.grid.focus();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.controls.hidden = true;
  }

  private get matchCase() { return this.sensitive.getAttribute("aria-pressed") === "true"; }
  get count() { return this.order?.length ?? this.rows.length; }
  get sort() { return this.query.sort; }
  get locked() { return this.parsing || !!this.operation; }
  get some() { return this.markedCount > 0; }
  get all() { return this.some && this.markedCount === this.count; }
  source(i: number) { return this.order ? this.order[i] : i; }
  row(i: number) { return this.rows[this.source(i)]; }
  checked(i: number) { return !!this.marked[this.source(i)]; }

  bind(rows: readonly ParserRow[], columns: readonly ParserColumn[]): void {
    if (this.rows === rows && this.columns === columns) {
      this.update();
      return;
    }
    this.rows = rows;
    this.columns = columns;
    this.controls.hidden = !columns.length;
    this.field.replaceChildren(new Option("全部数据列", "-2"), new Option("原行号", "-1"));
    columns.forEach(({ label }, i) => this.field.add(new Option(label, String(i))));
    this.clear();
  }

  setRunning(running: boolean): void {
    this.parsing = running;
    if (running) this.clear();
    else this.update();
  }

  private update(): void {
    const empty = !this.rows.length;
    const disabled = this.locked || empty;
    const noText = ["empty", "filled"].includes(this.condition.value);
    this.field.disabled = this.condition.disabled = this.apply.disabled = disabled;
    this.value.disabled = disabled || noText;
    this.sensitive.disabled = disabled || noText || ["lt", "le", "gt", "ge"].includes(this.condition.value);
    this.reset.disabled = this.locked;
    this.stop.hidden = !this.operation;
    this.apply.title = this.query.filter
      ? "已应用筛选。修改条件后按 Enter 或点击筛选更新"
      : "按当前条件筛选全部解析结果（Enter）";
    this.copy.disabled = this.draft.disabled = this.locked || !this.count;
    this.export.disabled = this.format.disabled = this.copy.disabled;
    this.apply.classList.toggle("is-active", !!this.query.filter);
    const state = this.message || (empty ? "" : [
      this.order ? `显示 ${this.count} / ${this.rows.length} 行` : `${this.count} 行`,
      this.markedCount ? `勾选 ${this.markedCount} 行` : "",
      this.sort?.text ? "文本排序" : "",
    ].filter(Boolean).join(" · "));
    this.tally.textContent = state;
    this.tally.title = state;
  }

  private clear(): void {
    this.cancel();
    this.field.value = "-2";
    this.value.value = "";
    this.condition.value = "has";
    this.sensitive.setAttribute("aria-pressed", "false");
    this.query = { filter: null, sort: null };
    this.order = undefined;
    this.marked = new Uint8Array(0);
    this.anchor = this.cursor = -1;
    this.markedCount = 0;
    this.message = "";
    this.update();
    this.grid.reveal(0);
  }

  cancel(): void {
    this.operation?.abort();
    this.operation = undefined;
    this.message = "";
    this.update();
    this.grid.repaint();
  }

  private async filter() {
    const op = this.condition.value as Condition;
    const value = this.value.value;
    const filter = value || ["empty", "filled", "equal"].includes(op) ?
      { column: Number(this.field.value), op, value, sensitive: this.matchCase } : null;
    await this.compute({ filter, sort: this.sort });
  }

  only(column: number, value: string) {
    if (this.locked) return;
    this.field.value = String(column);
    this.condition.value = "equal";
    this.sensitive.setAttribute("aria-pressed", "true");
    this.value.value = value;
    // A search input strips line breaks. A context filter still has to test
    // the actual multiline value from the plugin.
    void this.compute({ filter: { column, op: "equal", value, sensitive: true }, sort: this.sort });
  }

  sortBy(column: number, text: boolean): void {
    if (this.locked || !this.rows.length) return;
    const old = this.sort;
    const same = old && column === old.column && text === old.text;
    const sort: ParserSort | null = same && old.descending ? null : { column, text, descending: !!same };
    void this.compute({ filter: this.query.filter, sort });
  }

  private async compute(query: ParserQuery): Promise<void> {
    if (this.locked) return;
    const job = this.operation = new AbortController();
    this.message = "处理中…";
    this.update();
    this.grid.repaint();
    try {
      const order = query.sort || query.filter ? await indexParserRows(this.rows, query, job.signal, sent => {
        this.message = sent === this.rows.length && query.sort ? "正在排序…" : `已扫描 ${sent} / ${this.rows.length} 行`;
        this.update();
      }) : undefined;
      if (this.operation !== job) return;
      if (query.filter !== this.query.filter) {
        this.marked = new Uint8Array(0);
        this.markedCount = 0;
      }
      this.order = order;
      this.query = query;
      this.cursor = this.anchor = -1;
      this.grid.reveal(0);
    } catch (err) {
      if (!job.signal.aborted) this.actions.toast(err instanceof Error ? err.message : String(err));
    } finally {
      if (this.operation === job) this.cancel();
    }
  }

  toggleAll(on: boolean): void {
    if (this.locked) return;
    this.marked = new Uint8Array(on ? this.rows.length : 0);
    if (on) {
      if (!this.order) this.marked.fill(1);
      else for (const i of this.order) this.marked[i] = 1;
    }
    this.markedCount = on ? this.count : 0;
    this.anchor = -1;
    this.update();
    this.grid.repaint();
  }

  toggle(i: number, extend: boolean): void {
    if (this.locked || !this.row(i)) return;
    if (!this.marked.length) this.marked = new Uint8Array(this.rows.length);
    const to = extend && this.anchor >= 0 ? this.anchor : i;
    const next = to === i ? Number(!this.checked(i)) : Number(this.checked(to));
    for (let j = Math.min(i, to); j <= Math.max(i, to); j++) {
      const id = this.source(j);
      this.markedCount += next - this.marked[id];
      this.marked[id] = next;
    }
    this.cursor = i;
    this.anchor = to;
    this.update();
    this.grid.repaint();
  }

  keydown(e: KeyboardEvent): void {
    if (e.isComposing || e.altKey) return;
    if (e.key === "Escape" && this.operation) this.cancel();
    else if (this.locked || !this.count) return;
    else if (e.ctrlKey || e.metaKey) {
      if (e.key.toLowerCase() === "a") this.toggleAll(true);
      else if (e.key.toLowerCase() === "c") void this.output("copy");
      else return;
    } else {
      const page = this.grid.pageSize();
      let target = this.cursor;
      switch (e.key) {
        case "Home": target = 0; break;
        case "End": target = this.count - 1; break;
        case "ArrowUp": target--; break;
        case "ArrowDown": target++; break;
        case "PageUp": target -= page; break;
        case "PageDown": target += page; break;
        case " ": this.toggle(Math.max(target, 0), e.shiftKey); break;
        case "Enter": this.grid.activate(this.row(Math.max(target, 0)).line); break;
        case "Escape": this.toggleAll(false); break;
        default: return;
      }
      this.cursor = Math.min(this.count - 1, Math.max(0, target));
      this.grid.reveal(this.cursor);
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private async output(kind: "copy" | "draft" | "file"): Promise<void> {
    if (this.locked || !this.count) return;
    const result: ParserResult = { rows: this.rows, columns: this.columns,
      marked: this.marked, markedCount: this.markedCount, order: this.order };
    const count = this.markedCount || this.count;
    const job = this.operation = new AbortController();
    this.message = kind === "file" ? "选择导出位置…" : `正在提取 ${count} 行…`;
    this.update();
    this.grid.repaint();
    try {
      if (kind === "file") {
        const source = this.actions.source?.();
        if (!source) throw new Error("解析来源已变化，请重新解析");
        const format = this.format.value as ParserFormat;
        const saved = await exportParser(result, source, format, job.signal, (n, committing) => {
          if (this.operation !== job) return;
          this.message = committing ? "正在提交导出文件…" : `已写入 ${n} / ${count} 行`;
          this.tally.textContent = this.message;
          this.stop.hidden = committing;
        });
        if (saved !== null) this.actions.toast(`已导出 ${saved} 行 ${format.toUpperCase()}`);
        return;
      }
      const text = await parserTsv(result, job.signal);
      if (this.operation !== job) return;
      if (kind === "copy") {
        await this.actions.copy(text);
        this.actions.toast(`已复制 ${count} 行及表头`);
      } else await this.actions.draft(text);
    } catch (err) {
      if (!job.signal.aborted) this.actions.toast(err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err));
    } finally {
      if (this.operation === job) this.cancel();
    }
  }
}
