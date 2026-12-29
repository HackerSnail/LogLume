import { save } from "@tauri-apps/plugin-dialog";
import type { Text } from "@codemirror/state";
import { docLinesAt, docSelectionText, IpcError, type AlertHit, type RecordPrefix, type RecordSelection } from "./ipc";
import type { RowIndex } from "./queryindex";
import { addQueryMarks, editorPreview, editorText, expandMarks, filterMarks, preview,
  type BookmarkRange, type BookmarkRow } from "./bookmark-model";
import { BookmarkList } from "./bookmark-list";
import "./bookmark-view.css";

interface AlertRows {
  hits: AlertHit[];
  prefix: RecordPrefix;
  mark(lines: number[]): string;
}

interface Host {
  alerts?: AlertRows;
  id: number;
  name: string;
  path: string;
  revision: number;
  encoding: string;
  doc?: Text;
  eol: string;
  lines: number[];
  current: number;
  visible?: RowIndex;
  matches?: RowIndex;
  available(): { count: number; done: boolean };
  valid(): boolean;
  apply(lines: number[]): void;
  jump(line: number): void;
  create(text: string, name: string): Promise<boolean>;
  closed(): void;
}

function message(e: unknown): string {
  return e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
}

const template = `
  <header>
    <strong id="bm-title">书签列表</strong>
    <span class="bm-file"></span>
    <button data-action="close" title="关闭（Esc）" aria-label="关闭">×</button>
  </header>
  <div class="bm-filter">
    <input type="search" placeholder="筛选行号或行首文字，#15 精确找行" aria-label="筛选行号或预览文字" spellcheck="false">
    <label><input type="checkbox" data-field="visible" checked>仅当前结果</label>
    <button data-action="add">添加查询命中</button>
  </div>
  <div class="bm-heading">
    <label><input type="checkbox" data-field="all" aria-label="全选当前列表">全选</label>
    <span class="bm-total"></span>
    <button data-action="undo" hidden>撤销</button>
    <button data-action="remove">移除勾选</button>
    <button data-action="inspect" title="查看当前命中的完整原文，按页查找" hidden>查看整行</button>
    <button data-action="mark" title="仅标记勾选的命中行，跳过前后文和已有书签" hidden>加入书签</button>
  </div>
  <div class="bm-body">
    <div class="bm-list" role="listbox" aria-label="书签行，空格勾选，回车定位" aria-multiselectable="true" tabindex="0"></div>
    <div class="bm-empty"></div>
  </div>
  <div class="bm-snapshot" hidden></div>
  <div class="bm-options">
    <span>每条前</span><input type="number" data-field="before" value="0" min="0" max="1000" aria-label="向前包含行数">
    <span>行、后</span><input type="number" data-field="after" value="0" min="0" max="1000" aria-label="向后包含行数">
    <span>行</span><strong class="bm-count"></strong>
  </div>
  <div class="bm-message"><span class="bm-notice" role="status"></span>
    <button data-action="cancel" hidden>取消导出</button>
    <button data-action="retry" hidden>重试预览</button>
  </div>
  <footer>
    <button data-action="copy" title="复制勾选行及前后文">复制</button>
    <button data-action="numbered">复制含行号</button>
    <button data-action="extract">提取到新文档</button>
    <button data-action="export">导出…</button>
    <button data-action="exportNumbered" title="原行号与完整内容用制表符分隔，另存为 UTF-8 文本">导出含行号…</button>
    <button data-action="jump" class="bm-primary" title="定位当前行（Enter）">跳到原文</button>
  </footer>`;

type Output = "copy" | "numbered" | "extract" | "export" | "exportNumbered";
const outputs: Output[] = ["copy", "numbered", "extract", "export", "exportNumbered"];

export class BookmarkDialog {
  private readonly root = document.createElement("dialog");
  private readonly list: BookmarkList;
  private readonly checked: Set<number>;
  private all: BookmarkRow[] = [];
  private filtered: BookmarkRow[] = [];
  private undo?: { rows: BookmarkRow[]; checked: Set<number>; current?: number };
  private busy = false;
  private exporting?: AbortController;
  private stale = false;
  private generation = 0;
  private loading = false;
  private note = "";
  private error = false;
  readonly id: number;

  static fromAlerts(options: Pick<Host, "id" | "name" | "path" | "encoding" | "current" | "valid" | "jump" | "create" | "closed"> & AlertRows): BookmarkDialog {
    const { hits, prefix, mark, ...common } = options;
    const rows = [...hits].sort((a, b) => a.line - b.line);
    return new BookmarkDialog({
      ...common, revision: prefix.revision, eol: "", lines: rows.map(row => row.line),
      alerts: { hits: rows, prefix, mark },
      available: () => ({ count: prefix.records, done: true }),
      apply: () => {},
    });
  }

  get fromAlerts(): boolean { return !!this.host.alerts; }

  constructor(private host: Host) {
    this.id = host.id;
    const root = this.root;
    root.className = "bookmark-dialog";
    root.setAttribute("aria-labelledby", "bm-title");
    root.innerHTML = template;
    document.body.append(root);
    this.checked = new Set(host.lines);
    const name = this.get(".bm-file");
    name.textContent = host.name;
    name.title = host.path;
    this.field("visible").parentElement!.hidden = !host.visible;
    const add = this.action("add");
    add.hidden = !host.matches?.length;
    add.title = `只添加 ${host.matches?.length.toLocaleString() ?? 0} 条直接命中，跳过前后文`;
    this.action("export").title = host.doc ? "用当前编辑内容导出为 UTF-8" : "按源文件编码与换行导出完整行";
    this.list = new BookmarkList(this.get(".bm-list"), this.checked, () => this.resetNotice(), line => this.jump(line));
    if (host.alerts) {
      const { hits, prefix } = host.alerts;
      this.get("#bm-title").textContent = "提取提醒命中";
      this.search.placeholder = "筛选行号或命中预览，#15 精确找行";
      this.get(".bm-list").setAttribute("aria-label", "命中行，空格勾选，回车定位");
      this.action("remove").hidden = true;
      this.action("inspect").hidden = false;
      this.action("inspect").onclick = () => void this.inspect();
      this.action("mark").hidden = false;
      this.action("mark").onclick = () => this.mark();
      const meta = this.get(".bm-snapshot");
      meta.hidden = false;
      meta.textContent = `固定最近 ${hits.length} 条命中 · ${host.encoding} · 原文截至第 ${prefix.records.toLocaleString()} 行，后续写入不计入`;
    }
    this.search.oninput = () => this.filter();
    this.search.onkeydown = e => this.list.key(e);
    this.field("visible").onchange = () => this.filter();
    this.field("all").onchange = () => {
      const on = this.field("all").checked;
      for (const { line } of this.filtered) {
        if (on) this.checked.add(line);
        else this.checked.delete(line);
      }
      this.list.paintChecked();
      this.resetNotice();
    };
    for (const field of ["before", "after"]) this.field(field).oninput = () => this.resetNotice();
    this.action("add").onclick = () => this.change("add");
    this.action("remove").onclick = () => this.change("remove");
    this.action("undo").onclick = () => this.change("undo");
    this.action("retry").onclick = () => { this.resetNotice(); void this.load(); };
    this.action("cancel").onclick = () => this.cancelExport();
    this.action("close").onclick = () => this.close();
    this.action("jump").onclick = () => this.jump(this.list.current?.line);
    for (const action of outputs) this.action(action).onclick = () => void this.output(action);
    const escape = () => this.exporting ? this.cancelExport() : this.close();
    root.oncancel = e => { e.preventDefault(); escape(); };
    root.onkeydown = e => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && e.target === this.get(".bm-list")) {
        e.preventDefault();
        void this.output(e.shiftKey ? "numbered" : "copy");
      } else if (e.key === "Escape") {
        e.preventDefault();
        escape();
      }
    };
    root.showModal();
    this.all = host.alerts?.hits.map(hit => ({ line: hit.line, sample: hit.text, mark: hit.mark }))
      ?? host.lines.map(line => ({ line }));
    this.filter(host.current);
    this.search.focus();
    if (!host.alerts) void this.load();
  }

  private get(selector: string): HTMLElement { return this.root.querySelector(selector)!; }
  private action(key: string): HTMLButtonElement { return this.root.querySelector(`[data-action=${key}]`)!; }
  private field(key: string): HTMLInputElement { return this.root.querySelector(`[data-field=${key}]`)!; }
  private get search(): HTMLInputElement { return this.root.querySelector('input[type="search"]')!; }
  private get subset(): RowIndex | undefined { return this.field("visible").checked ? this.host.visible : undefined; }

  close(): void {
    if (!this.root.isConnected) return;
    this.generation++;
    this.exporting?.abort();
    this.list.destroy();
    this.root.close();
    this.root.remove();
    this.host.closed();
  }

  invalidate(): void {
    this.stale = true;
    this.exporting?.abort();
    this.generation++;
    this.sync();
  }

  private valid(): boolean {
    if (this.stale || !this.root.isConnected) return false;
    if (this.host.valid()) return true;
    this.invalidate();
    return false;
  }

  /** A deferred log index may initially cover only the first few bookmarks. */
  indexed(): void {
    if (!this.valid()) return;
    const { count, done } = this.host.available();
    if (done) {
      // An estimate can be longer than the real file. Trim undo as well so
      // restoring a batch cannot resurrect marks past the actual end.
      if (this.undo) this.undo.rows = this.undo.rows.filter(r => r.line <= count);
      if (this.all.some(r => r.line > count)) {
        this.all = this.all.filter(r => r.line <= count);
        this.filter();
      }
    }
    if (!this.loading && this.action("retry").hidden &&
        this.all.some(r => r.sample === undefined && r.line <= count)) void this.load();
    else this.sync();
  }

  private async load(): Promise<void> {
    if (!this.valid()) return;
    const version = ++this.generation;
    this.action("retry").hidden = true;
    this.loading = false;
    const { count, done } = this.host.available();
    if (done) this.all = this.all.filter(r => r.line <= count);
    const waiting = this.all.filter(r => r.sample === undefined && r.line <= count);
    if (!waiting.length) { this.filter(); return; }
    this.loading = true;
    try {
      const doc = this.host.doc;
      if (doc) {
        for (const row of waiting) Object.assign(row, editorPreview(doc, row.line));
      } else {
        const page = await docLinesAt(this.id, waiting.map(row => row.line - 1));
        if (version !== this.generation || !this.valid()) return;
        page.lines.forEach(({ index, text, sourceBytes }, i) =>
          Object.assign(waiting[i], preview(index + 1, text, sourceBytes != null)));
      }
      this.loading = false;
      this.filter(undefined, true);
      // Index progress can arrive while the previous sparse read is in flight.
      if (!done && this.host.available().count > count) this.indexed();
    } catch (e) {
      if (version === this.generation && this.valid()) {
        this.loading = false;
        this.action("retry").hidden = false;
        this.tell(message(e), true);
      }
    }
  }

  private filter(near?: number, keepNotice = false): void {
    this.filtered = filterMarks(this.all, this.search.value, this.subset);
    this.list.update(this.filtered, near);
    if (keepNotice) this.sync();
    else this.resetNotice();
  }

  private resetNotice(): void { this.tell(""); }

  private tell(text: string, error = false): void {
    this.note = text;
    this.error = error;
    this.sync();
  }

  private chosen(): number[] {
    return this.filtered.filter(r => this.checked.has(r.line)).map(r => r.line);
  }

  private range(selected: number[]): BookmarkRange {
    const { count, done } = this.host.available();
    const after = this.field("after").valueAsNumber;
    if (!done && selected.some(line => line + after > count)) throw new Error("所选行或前后文仍在索引…");
    return expandMarks(selected, this.field("before").valueAsNumber, after, count, this.subset);
  }

  private sync(): void {
    const selected = this.chosen();
    const count = this.filtered.length;
    const n = selected.length;
    const all = this.field("all");
    all.checked = !!count && n === count;
    all.indeterminate = !!n && n < count;
    all.disabled = !count;
    this.get(".bm-total").textContent = `已勾选 ${n} / ${count} 条` + (count === this.all.length ? "" : ` · 共 ${this.all.length} 条`);
    const pending = this.all.some(row => row.sample === undefined);
    const failed = !this.action("retry").hidden;
    const empty = this.get(".bm-empty");
    empty.hidden = count > 0;
    empty.textContent = this.fromAlerts ? "没有符合条件的命中" : !this.all.length ? "还没有书签，点击原文行号旁的书签栏即可添加"
      : failed ? "预览读取失败，请重试" : pending ? "正在读取书签行…" : "没有符合条件的书签";
    const disabled = this.stale || this.busy;
    this.action("mark").disabled = disabled || !n;
    this.action("remove").disabled = disabled || !n;
    this.action("add").disabled = disabled;
    this.action("undo").hidden = !this.undo;
    this.action("undo").disabled = disabled;
    this.action("inspect").disabled = disabled || !count;
    this.action("jump").disabled = disabled || !count;
    this.get(".bm-body").inert = disabled;
    this.get(".bm-filter").inert = disabled;
    this.get(".bm-heading").inert = disabled;
    this.get(".bm-options").inert = disabled;
    this.action("retry").disabled = disabled;
    let hint = failed ? "预览读取失败，请重试" : pending ? "正在读取书签行…"
      : count < this.all.length ? "只处理当前列表中的勾选项，清除筛选后保留其他勾选"
      : this.fromAlerts ? "按原文顺序提取完整行 · 书签仅标记命中行 · 空格勾选 · 回车定位"
      : "筛选行首 320 字 · 空格勾选 · 回车定位";
    let error = this.error;
    let range: BookmarkRange | undefined;
    try {
      if (n) range = this.range(selected);
    } catch (e) {
      hint = message(e);
      error = true;
    }
    this.get(".bm-count").textContent = range ? `合计 ${range.count.toLocaleString()} 行，已去重` : "";
    const notice = this.get(".bm-notice");
    const stale = this.fromAlerts ? "日志或提醒已更换，请重新打开提取窗口" : "原文或查询范围已改变，请关闭并重新打开书签列表";
    notice.textContent = this.stale ? stale : this.note || hint;
    notice.classList.toggle("error", this.stale || error);
    for (const action of outputs) this.action(action).disabled = disabled || !range?.count;
  }

  private jump(line?: number): void {
    if (!line || this.busy || !this.valid()) return;
    this.close();
    this.host.jump(line);
  }

  private async inspect(): Promise<void> {
    const { alerts, revision, encoding, name } = this.host;
    const hit = alerts?.hits.find(row => row.line === this.list.current?.line);
    if (!alerts || !hit || this.busy || !this.valid()) return;
    this.busy = true;
    this.sync();
    try {
      const { showRecord } = await import("./recordview");
      if (!this.valid()) return;
      const index = hit.line - 1;
      showRecord({ docId: this.id, revision, encoding, ranges: [[index, index]], prefix: alerts.prefix }, name,
        { column: hit.column, length: hit.length, expected: hit.text.slice(...hit.mark) });
    } catch (e) {
      if (this.valid()) this.tell(message(e), true);
    } finally {
      this.busy = false;
      if (this.root.isConnected) this.sync();
    }
  }

  private mark(): void {
    if (!this.host.alerts || this.busy || !this.valid()) return;
    const selected = this.chosen();
    if (!selected.length) return;
    try { this.tell(this.host.alerts.mark(selected)); }
    catch (e) { this.tell(message(e), true); }
  }

  private change(kind: "add" | "remove" | "undo"): void {
    if (this.fromAlerts) return;
    if (this.busy || !this.valid()) return;
    try {
      const prev = { rows: this.all.slice(), checked: new Set(this.checked), current: this.list.current?.line };
      let near = prev.current;
      if (kind === "add" && this.host.matches) {
        const byLine = new Map(this.all.map(r => [r.line, r]));
        const next = addQueryMarks([...byLine.keys()], this.host.matches);
        if (next.length === this.all.length) return this.tell("查询命中都已有书签");
        this.all = next.map(line => byLine.get(line) ?? { line });
        for (const line of next) if (!byLine.has(line)) this.checked.add(line);
        this.search.value = "";
      } else if (kind === "remove") {
        const targets = new Set(this.chosen());
        this.all = this.all.filter(r => !targets.has(r.line));
        for (const line of targets) this.checked.delete(line);
      } else if (kind === "undo" && this.undo) {
        this.all = this.undo.rows;
        near = this.undo.current;
        this.checked.clear();
        for (const line of this.undo.checked) this.checked.add(line);
      } else return;
      this.undo = kind === "undo" ? undefined : prev;
      this.host.apply(this.all.map(r => r.line));
      this.filter(near);
      void this.load();
    } catch (e) { this.tell(message(e), true); }
  }

  private cancelExport(): void {
    if (!this.exporting || this.action("cancel").disabled) return;
    this.action("cancel").disabled = true;
    this.get(".bm-notice").textContent = "正在取消…";
    this.exporting.abort();
  }

  private async saveText(selection: RecordSelection, name: string, numbered: boolean): Promise<void> {
    const path = await save({ defaultPath: name + (numbered ? "-含行号.txt" : ".txt") });
    if (!path || !this.valid()) return this.resetNotice();
    const { doc, eol } = this.host;
    const controller = this.exporting = new AbortController();
    const cancel = this.action("cancel");
    cancel.hidden = cancel.disabled = false;
    cancel.focus();
    try {
      const { streamSelections } = await import("./find-report");
      const done = await streamSelections([{
        title: this.host.name, selection, source: { doc, current: () => this.valid() },
        separator: /^(crlf|mixed)$/i.test(eol) ? "\r\n" : "\n",
      }], numbered, path, controller.signal, ({ phase, bytes, total }) => {
        const notice = this.get(".bm-notice");
        if (phase === "commit") {
          cancel.disabled = true;
          notice.textContent = "正在写入目标文件…";
        } else if (phase === "verify") notice.textContent = "正在核对原文…";
        else notice.textContent = `正在导出 UTF-8 文本 · ${total ? Math.floor(bytes / total * 100) : 100}%`;
      });
      if (this.valid()) this.tell(done ? "已导出 UTF-8 文本至 " + path : "已取消导出，目标文件保持原样");
    } finally {
      this.exporting = undefined;
      cancel.hidden = true;
    }
  }

  private async output(action: Output): Promise<void> {
    if (!this.valid() || this.busy) return;
    const host = this.host;
    const active = document.activeElement;
    this.busy = true;
    this.tell("正在准备…");
    try {
      const range = this.range(this.chosen());
      if (!range.count) return this.resetNotice();
      const selection: RecordSelection = { docId: this.id, revision: host.revision, encoding: host.encoding, ranges: range.ranges };
      if (host.alerts) selection.prefix = host.alerts.prefix;
      const name = host.name.replace(/\.[^.]+$/, "") + (host.alerts ? "-提醒" : "-书签");
      if (action === "export" || action === "exportNumbered") {
        if (host.doc || action === "exportNumbered") {
          await this.saveText(selection, name, action === "exportNumbered");
        } else {
          const { saveRecords } = await import("./recordview");
          if (!this.valid()) return;
          const ext = host.name.match(/\.[^.]+$/)?.[0] || ".log";
          this.tell(await saveRecords(selection, name + ext, () => this.valid()) ?? "");
        }
        return;
      }
      const numbered = action === "numbered";
      const text = host.doc ? editorText(host.doc, range, numbered) : await docSelectionText(selection, numbered);
      if (!this.valid()) return;
      if (action === "extract") {
        if (await host.create(text, name + ".txt")) this.close();
        else this.tell("未能新建文档，请重试", true);
      } else {
        await navigator.clipboard.writeText(text);
        this.tell(`已复制 ${range.count.toLocaleString()} 行`);
      }
    } catch (e) {
      if (this.valid()) {
        const reason = message(e);
        this.tell(reason.includes("16 MiB") ? "结果超过 16 MiB，请改用导出或缩小范围" : reason, true);
      }
    } finally {
      this.busy = false;
      if (this.root.isConnected) {
        this.sync();
        if (active instanceof HTMLElement && this.root.contains(active)) active.focus();
      }
    }
  }
}
