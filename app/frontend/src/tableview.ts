import { save } from "@tauri-apps/plugin-dialog";
import type { EditorHandle } from "./editor";
import { isDraft } from "./drafts";
import {
  IpcError, tableClose, tableOpen, tableOutput, type TableFilter, type TableInfo,
  type TableOp, type TableProgress, type TableRequest, type TableSelection, type TableSort, type TableSpec,
} from "./ipc";
import { columnList, columnsFor, labelFor, orderBy, separator } from "./tablemodel";
import { TableGrid } from "./tablegrid";
import "./tableview.css";

interface TableHost {
  panel: HTMLElement;
  doc(id: number): { revision: number; encoding: string; path: string; editor?: EditorHandle } | null;
  show(): void;
  reveal(id: number, line: number): void;
  create(text: string, name: string): Promise<boolean>;
  copy(text: string): Promise<void>;
  toast(message: string): void;
}

const number = (n: number) => n.toLocaleString();
const message = (e: unknown) => e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
const release = (info?: TableInfo) => { if (info) void tableClose(info.sessionId).catch(() => {}); };

export class TableWorkspace {
  private readonly tabs = new Map<number, TablePanel>();
  private active = -1;

  constructor(private host: TableHost) {}

  activate(id: number): void {
    const previous = this.tabs.get(this.active);
    if (previous?.root.isConnected) previous.suspend();
    this.active = id;
    const panel = this.tabs.get(id);
    const dock = this.host.panel;
    if (panel?.open) {
      this.host.show();
      if (panel.root.parentElement !== dock) dock.replaceChildren(panel.root);
      dock.hidden = false;
      panel.refresh();
    } else {
      dock.hidden = true;
      dock.replaceChildren();
    }
  }

  open(id: number): void {
    let panel = this.tabs.get(id);
    if (!panel) {
      panel = new TablePanel(this.host, id, () => this.hide());
      this.tabs.set(id, panel);
    }
    panel.open = true;
    this.activate(id);
    panel.start();
  }

  hide(): void {
    const panel = this.tabs.get(this.active);
    if (panel) panel.open = false;
    this.activate(this.active);
  }

  invalidate(id: number): void { this.tabs.get(id)?.invalidate(); }

  drop(id: number): void {
    this.tabs.get(id)?.destroy();
    this.tabs.delete(id);
    if (this.active === id) this.activate(-1);
  }
}

const OP_LABELS: [TableOp, string][] = [
  ["contains", "包含"], ["excludes", "不包含"], ["equals", "文本等于"], ["regex", "正则匹配"],
  ["not-regex", "排除正则"], ["ge", "数值 ≥"], ["gt", "数值 >"], ["le", "数值 ≤"],
  ["lt", "数值 <"], ["eq", "数值 ="], ["empty", "为空"], ["nonempty", "非空"],
];

class TablePanel {
  readonly root = document.createElement("section");
  open = false;
  private readonly grid: TableGrid;
  private task?: AbortController;
  private info?: TableInfo;
  private applied?: TableSpec;
  private expanded = false;
  private disposed = false;
  private notice = "";
  private error = false;
  private readonly get = <T extends HTMLElement = HTMLElement>(q: string): T => this.root.querySelector<T>(q)!;
  private readonly input = (key: string) => this.get<HTMLInputElement>(`[data-key="${key}"]`);
  private readonly button = (key: string) => this.get<HTMLButtonElement>(`[data-act="${key}"]`);

  constructor(private host: TableHost, private id: number, private close: () => void) {
    this.root.className = "tbl-view";
    this.root.setAttribute("aria-label", "分隔符表格");
    this.root.innerHTML = `
      <div class="tbl-tools">
        <div class="tbl-bar">
          <strong>表格</strong>
          <div class="tbl-source">
            <select data-key="delimiter" aria-label="分隔符">
              <option value="auto">自动识别</option><option value=",">逗号</option><option value="tab">Tab</option>
              <option value=";">分号</option><option value="|">竖线</option><option value="custom">自定义</option>
            </select>
            <input data-key="custom" hidden type="text" maxlength="2" aria-label="自定义分隔符">
            <label><input data-key="header" type="checkbox" checked>首行表头</label>
            <label>跳过<input type="text" data-key="skip" value="0" inputmode="numeric" aria-label="跳过前几行">行</label>
          </div>
          <button data-act="run" title="按当前设置解析或重新应用筛选（Enter）">解析</button>
          <button data-act="stop" hidden>停止</button>
          <button data-act="filter" aria-expanded="false">筛选</button>
          <button data-act="output" aria-expanded="false">提取 / 导出</button>
          <button data-act="expand" title="切换表格高度">放大</button>
          <button data-act="close" aria-label="收起表格" title="收起表格（Esc）">×</button>
        </div>
        <div class="tbl-filters" hidden>
          <div class="tbl-conditions"></div>
          <datalist id="tbl-columns-${id}"></datalist>
          <div class="tbl-actions">
            <button data-act="add">＋ 条件</button>
            <label><input type="checkbox" data-key="case">区分大小写</label>
            <label><input type="checkbox" data-key="textsort">按文本排序</label>
            <button data-act="reset" title="恢复全部数据和原文件顺序">清除筛选和排序</button>
            <button data-act="apply">应用</button>
          </div>
        </div>
        <div class="tbl-output" hidden>
          <select data-key="scope" aria-label="提取行范围">
            <option value="all">全部结果</option><option value="selection">当前选区</option>
          </select>
          <label>列号<input data-key="columns" type="text" placeholder="全部，如 3,1,5-8" title="按所填顺序输出，空白时使用所选范围内的列"></label>
          <select data-key="format" aria-label="输出格式"><option value="tsv">TSV</option><option value="csv">CSV</option></select>
          <label><input type="checkbox" data-key="out-header" checked>表头</label>
          <label><input type="checkbox" data-key="numbers">原行号</label>
          <button data-act="copy-results">复制结果</button>
          <button data-act="draft">新建文档</button>
          <button data-act="export">导出文件…</button>
        </div>
      </div>
      <progress max="1000" hidden aria-label="表格任务进度"></progress>
      <div class="tbl-notice" role="status" hidden></div>
      <div class="tbl-grid"></div>
      <div class="tbl-empty" hidden></div>
      <div class="tbl-foot">
        <span class="tbl-stats"></span>
        <button data-act="issue" hidden></button>
        <span class="tbl-range"></span>
        <button data-act="jump" title="定位到当前记录的第一行（Enter）">定位原文</button>
        <button data-act="copy" title="复制选区，单个单元格保留完整原值（Ctrl+C）">复制</button>
        <button data-act="clear" title="释放此表格，保留解析设置">清空</button>
      </div>
    `;
    this.grid = new TableGrid(this.get(".tbl-grid"), {
      sort: (i, text) => {
        if (this.task) return;
        const useText = text || this.input("textsort").checked;
        void this.run(i < 0 ? null : orderBy(this.applied?.order ?? null, i, useText), i);
      },
      reveal: line => this.reveal(line),
      copy: () => void this.output("copy"),
      selected: () => this.selected(),
      failed: e => this.tell(message(e), true),
    });
    this.addFilter();
    this.root.addEventListener("click", e => {
      const action = (e.target as Element).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (action) this.action(action);
    });
    this.get(".tbl-tools").addEventListener("input", e => this.changed(e.target as HTMLElement));
    this.get(".tbl-tools").addEventListener("change", e => this.changed(e.target as HTMLElement));
    this.root.addEventListener("keydown", e => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (this.task) this.stop();
        else if (!this.get(".tbl-filters").hidden || !this.get(".tbl-output").hidden) this.section();
        else this.close();
      } else if (e.key === "Enter" && e.target instanceof HTMLInputElement && !e.target.closest(".tbl-output")) {
        void this.run();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    });
    this.render();
  }

  start(): void {
    if (!this.info && !this.task) void this.run();
    else this.grid.root.focus({ preventScroll: true });
  }

  suspend(): void { this.grid.suspend(); }

  refresh(): void {
    this.host.panel.classList.toggle("is-large", this.expanded);
    this.button("expand").textContent = this.expanded ? "还原" : "放大";
    this.grid.resume();
  }

  private action(action: string): void {
    switch (action) {
      case "run": case "apply": void this.run(); break;
      case "stop": this.stop(); break;
      case "filter": case "output": this.section(action); break;
      case "expand": this.expanded = !this.expanded; this.refresh(); break;
      case "close": this.close(); break;
      case "clear": this.clear(); this.tell("已清空表格，点击解析可重新读取"); break;
      case "add": this.addFilter(true); break;
      case "reset":
        this.get(".tbl-conditions").replaceChildren();
        this.addFilter();
        this.input("textsort").checked = this.input("case").checked = false;
        void this.run(null);
        break;
      case "jump": void this.grid.jump(); break;
      case "issue": if (this.info?.firstRagged) this.reveal(this.info.firstRagged); break;
      case "copy": case "copy-results": case "draft": case "export": void this.output(action); break;
    }
  }

  private reveal(line: number): void {
    if (!this.root.isConnected || !this.open) return;
    if (this.expanded) {
      this.expanded = false;
      this.refresh();
    }
    this.host.reveal(this.id, line);
  }

  private section(key?: "filter" | "output"): void {
    for (const k of ["filter", "output"]) {
      const box = this.get(k === "filter" ? ".tbl-filters" : ".tbl-output");
      box.hidden = k !== key || !box.hidden;
      this.button(k).setAttribute("aria-expanded", String(!box.hidden));
      if (box.hidden) continue;
      if (k === "filter") {
        this.get<HTMLInputElement>(".tbl-value").focus();
      } else {
        this.input("columns").focus();
      }
    }
    this.grid.refresh();
  }

  private addFilter(focus = false): void {
    const row = document.createElement("div");
    row.className = "tbl-condition";
    row.innerHTML = `
      <input class="tbl-column" type="text" inputmode="numeric" list="tbl-columns-${this.id}" placeholder="所有列" aria-label="列号，留空搜索所有列">
      <select aria-label="筛选条件"></select>
      <input type="text" class="tbl-value" placeholder="筛选值，按 Enter 应用" aria-label="筛选值">
      <button aria-label="删除条件" title="删除条件">×</button>`;
    for (const [op, label] of OP_LABELS) row.querySelector("select")!.add(new Option(label, op));
    row.querySelector("button")!.onclick = () => {
      row.remove();
      if (!this.get(".tbl-conditions").childElementCount) this.addFilter();
      this.tell("");
    };
    this.get(".tbl-conditions").append(row);
    if (focus) {
      const col = this.grid.cursor?.column ?? -1;
      if (col >= 0) row.querySelector<HTMLInputElement>(".tbl-column")!.value = String(col + 1);
      row.querySelector<HTMLInputElement>(".tbl-value")!.focus();
    }
  }

  private changed(el: HTMLElement): void {
    if (el.closest(".tbl-output")) return;
    if (el === this.input("delimiter")) {
      this.input("custom").hidden = this.input("delimiter").value !== "custom";
    }
    const row = el.closest<HTMLElement>(".tbl-condition");
    if (row && el instanceof HTMLSelectElement) {
      const empty = el.value === "empty" || el.value === "nonempty";
      const value = row.querySelector<HTMLInputElement>(".tbl-value")!;
      value.disabled = empty;
      value.placeholder = empty ? "无需填写" : "筛选值，按 Enter 应用";
    }
    this.tell("");
  }

private spec(order: TableSort | null): TableSpec {
    const skip = this.input("skip").value.trim() || "0";
    if (!/^\d+$/.test(skip) || !Number.isSafeInteger(Number(skip))) {
      throw new Error("跳过行数须填非负整数");
    }
    const conditions: TableFilter[] = [];
    for (const row of this.root.querySelectorAll(".tbl-condition")) {
      const field = row.querySelector<HTMLInputElement>(".tbl-column")!.value.trim();
      const op = row.querySelector("select")!.value as TableOp;
      const noValue = op === "empty" || op === "nonempty";
      const value = noValue ? "" : row.querySelector<HTMLInputElement>(".tbl-value")!.value;
      if (!noValue && !value) {
        if (field || op !== "contains") throw new Error("请填写筛选值或移除空条件");
        continue;
      }
      if (field && (!/^\d+$/.test(field) || Number(field) < 1 || Number(field) > 4096)) {
        throw new Error("列号从 1 开始，留空可在所有列中查找");
      }
      conditions.push({ column: field ? Number(field) - 1 : null, op, value, caseSensitive: this.input("case").checked });
    }
    return {
      delimiter: separator(this.input("delimiter").value, this.input("custom").value),
      header: this.input("header").checked, skipLines: Number(skip), conditions, order,
    };
  }

  private currentOrder(): TableSort | null {
    const order = this.applied?.order;
    return order ? { ...order, text: this.input("textsort").checked } : null;
  }

  private dirty(): boolean {
    if (!this.applied) return false;
    try { return JSON.stringify(this.spec(this.currentOrder())) !== JSON.stringify(this.applied); }
    catch { return true; }
  }

  private details(): void {
    const info = this.info;
    const el = this.get(".tbl-stats");
    const issue = this.button("issue");
    const count = this.applied?.conditions.length ?? 0;
    this.button("filter").textContent = count ? `筛选 (${count})` : "筛选";
    const auto = this.get<HTMLOptionElement>('[data-key="delimiter"] option[value="auto"]');
    el.textContent = el.title = "";
    issue.hidden = !info?.ragged;
    auto.textContent = "自动识别";
    if (!info) return;
    const delim = ({ ",": "逗号", "\t": "Tab", ";": "分号", "|": "竖线" } as Record<string, string>)[info.delimiter] ?? info.delimiter;
    if (!this.applied?.delimiter) auto.textContent = `自动 · ${delim}`;
    const total = info.matched === info.records ? number(info.records) : `${number(info.matched)} / ${number(info.records)}`;
    const source = info.editor ? "编辑器" : (this.host.doc(this.id)?.encoding ?? "");
    el.textContent = `${total} 条 · ${number(info.columns)} 列` +
      (info.multiline ? ` · ${number(info.multiline)} 条跨行` : "") + (info.editor ? " · 编辑器" : "");
    el.title = `${source} · ${delim}分隔 · 共 ${number(info.lines)} 个物理行，跳过 ${number(info.skipped)} 行` +
      `\n${number(info.records)} 条数据，匹配 ${number(info.matched)} 条，${number(info.multiline)} 条含换行，${number(info.invalidLines)} 行存在解码异常`;
    issue.textContent = `${number(info.ragged)} 条列数不齐`;
    issue.title = `定位首处列数不齐的记录（原文第 ${info.firstRagged} 行）`;
  }

  private selected(): void {
    const rect = this.grid.selection;
    const cursor = this.grid.cursor;
    const range = this.get(".tbl-range");
    const one = rect && rect.end - rect.start === 1 && rect.endColumn - rect.firstColumn === 1 && cursor?.column !== -1;
    range.textContent = !rect ? "" : one
      ? `${this.grid.line ? "原行 " + number(this.grid.line) : "第 " + number(rect.start + 1) + " 条"} · 第 ${rect.firstColumn + 1} 列`
      : `已选 ${number(rect.end - rect.start)} 行 × ${number(rect.endColumn - rect.firstColumn)} 列`;
    if (one && this.grid.clipped) range.textContent += " · 部分预览";
    range.title = "方向键移动，Shift 扩选，点击原行号选整行，Ctrl+A 全选。复制时使用完整内容";
    this.button("jump").disabled = !rect;
    this.button("copy").disabled = !rect || !!this.task;
    this.button("copy").textContent = one ? "复制单元格" : "复制选区";
  }

  private render(): void {
    const busy = !!this.task;
    const changed = this.dirty();
    const info = this.info;
    this.button("run").hidden = busy;
    this.button("run").textContent = changed ? "应用" : info ? "刷新" : "解析";
    this.button("stop").hidden = !busy;
    this.button("stop").disabled = !!this.task?.signal.aborted;
    this.button("clear").disabled = !info || busy;
    this.button("output").disabled = !info;
    for (const act of ["apply", "reset", "add"]) this.button(act).disabled = busy;
    for (const act of ["draft", "export", "copy-results"]) this.button(act).disabled = busy || changed || !info?.matched;
    this.get<HTMLElement>(".tbl-filters").inert = busy;
    this.get<HTMLElement>(".tbl-source").inert = busy;
    this.get("progress").hidden = !busy;
    const notice = this.get(".tbl-notice");
    const warning = info?.invalidLines ? `${number(info.invalidLines)} 行有解码异常，请核对文档编码` : "";
    notice.textContent = this.notice || (changed ? "条件已改动，仍显示上次结果。应用后可提取和导出" : warning);
    notice.classList.toggle("is-error", this.error || (!this.notice && !changed && !!warning));
    notice.hidden = !notice.textContent;
    const empty = this.get(".tbl-empty");
    empty.hidden = !!info?.matched;
    empty.textContent = busy ? "正在读取表格…" : !info ? "选择分隔符后点击解析" : info.records ?
      "没有符合条件的记录" : info.header ? "只读到表头。若首行是数据，请取消勾选首行表头" : "没有可用数据";
    this.grid.root.hidden = !info?.columns;
    this.grid.root.classList.toggle("is-empty", !info?.matched);
    this.selected();
  }

  private tell(text: string, error = false): void {
    this.notice = text;
    this.error = error;
    this.render();
  }

  private current(ctl: AbortController): boolean { return !this.disposed && this.task === ctl; }

  private begin(label: string): AbortController {
    const ctl = this.task = new AbortController();
    this.get<HTMLProgressElement>("progress").value = 0;
    this.tell(label + "…");
    return ctl;
  }

  private progress(ctl: AbortController, label: string): (p: TableProgress) => void {
    return p => {
      if (!this.current(ctl) || ctl.signal.aborted) return;
      const value = p.total ? p.completed / p.total : 0;
      this.get<HTMLProgressElement>("progress").value = value * 1000;
      this.get(".tbl-notice").textContent = p.sorting ? `正在排序 ${number(p.matched)} 条记录…` :
        `${label} ${Math.floor(value * 100)}% · ${number(p.scanned)} 条` +
        (p.matched !== p.scanned ? ` · 匹配 ${number(p.matched)} 条` : "");
    };
  }

  private stop(): void {
    if (!this.task) return;
    this.task.abort();
    this.tell("正在停止…");
  }

  private finish(ctl: AbortController, text: string, error = false): void {
    if (!this.current(ctl)) return;
    this.task = undefined;
    this.tell(text, error);
  }

  private async run(order = this.currentOrder(), focusColumn = order?.column ?? 0): Promise<void> {
    if (this.task || this.disposed) return;
    const source = this.host.doc(this.id);
    if (!source) return;
    let spec: TableSpec;
    try { spec = this.spec(order); }
    catch (e) { this.tell(message(e), true); return; }
    const { revision, encoding, path, editor } = source;
    const req: TableRequest = { ...spec, docId: this.id, revision, encoding };
    const ctl = this.begin("解析中");
    try {
      if (editor && (editor.isDirty() || isDraft(path) || editor.normalizedLines())) {
        req.text = editor.snapshot().doc.toString();
      }
      const info = await tableOpen(req, this.progress(ctl, "解析中"), ctl.signal);
      const now = this.host.doc(this.id);
      if (!this.current(ctl) || ctl.signal.aborted || !now || now.revision !== revision || now.encoding !== encoding) {
        release(info);
        this.finish(ctl, ctl.signal.aborted ? "解析已停止" : "文档已变化，请重新解析");
        return;
      }
      if (!this.applied || this.applied.header !== spec.header) this.input("out-header").checked = spec.header;
      if (!this.info || this.info.columns !== info.columns) this.input("columns").value = "";
      release(this.info);
      this.info = info;
      this.applied = spec;
      if (order) this.input("textsort").checked = order.text;
      const list = this.get("datalist");
      list.replaceChildren();
      for (let i = 0; i < info.columns; i++) {
        const option = document.createElement("option");
        option.value = String(i + 1);
        option.label = labelFor(info, i);
        list.append(option);
      }
      this.details();
      // Give the viewport its final height before positioning the first row.
      this.finish(ctl, "");
      this.grid.set(info, order, Math.max(0, focusColumn));
      if (this.root.isConnected && this.open && info.matched) this.grid.root.focus({ preventScroll: true });
    } catch (err) {
      this.finish(ctl, ctl.signal.aborted ? "解析已停止" : message(err), !ctl.signal.aborted);
    }
  }

private selection(quick: boolean): TableSelection {
    const info = this.info!;
    const picked = quick || this.input("scope").value === "selection";
    const rect = picked ? this.grid.selection : undefined;
    if (picked && !rect) throw new Error("请先选择要提取的行或单元格");
    const single = quick && !!rect && rect.end === rect.start + 1 && rect.endColumn === rect.firstColumn + 1
      && this.grid.cursor?.column !== -1;
    const fields = quick ? [] : columnList(this.input("columns").value, info.columns);
    const columns = single ? [rect!.firstColumn] : fields.length || !rect ? fields : columnsFor(rect, info.columns);
    return {
      sessionId: info.sessionId, start: rect?.start ?? 0, end: rect?.end ?? info.matched, columns,
      header: !quick && this.input("out-header").checked, lineNumbers: !quick && this.input("numbers").checked,
      format: single ? "cell" : quick || this.input("format").value === "tsv" ? "tsv" : "csv",
    };
  }

  private async output(action: "copy" | "copy-results" | "export" | "draft"): Promise<void> {
    if (!this.info?.matched || this.task || this.disposed) return;
    if (action !== "copy" && this.dirty()) { this.tell("请先应用新条件"); return; }
    let selection: TableSelection;
    try { selection = this.selection(action === "copy"); }
    catch (e) { this.tell(message(e), true); return; }
    const path = this.host.doc(this.id)?.path;
    if (!path) return;
    const base = isDraft(path) ? "表格" : path.split(/[/\\]/).pop()!.replace(/\.[^.]+$/, "");
    const name = `${base}-提取.${selection.format}`;
    const label = action === "export" ? "导出中" : action === "draft" ? "提取中" : "复制中";
    const ctl = this.begin(label);
    try {
      let target: string | null = null;
      if (action === "export") {
        target = await save({
          defaultPath: name, filters: [{ name: selection.format.toUpperCase(), extensions: [selection.format] }],
        });
        if (!this.current(ctl) || ctl.signal.aborted || !target) { this.finish(ctl, ""); return; }
      }
      const result = await tableOutput(selection, target, this.progress(ctl, label), ctl.signal);
      if (!this.current(ctl)) return;
      if (target) {
        const text = `已导出 ${number(result.written)} 条 · ${target}`;
        this.finish(ctl, text);
        if (!this.root.isConnected) this.host.toast(text);
        return;
      }
      if (ctl.signal.aborted || !this.root.isConnected) { this.finish(ctl, "操作已停止"); return; }
      if (result.text === null) throw new Error("未收到表格内容，请重试");
      if (action === "draft") {
        const ok = await this.host.create(result.text, name);
        this.finish(ctl, ok ? `已提取 ${number(result.written)} 条至新文档` : "创建文档失败", !ok);
      } else {
        await this.host.copy(result.text);
        this.finish(ctl, selection.format === "cell" ? "已复制完整单元格" : `已复制 ${number(result.written)} 条`);
      }
    } catch (err) {
      this.finish(ctl, ctl.signal.aborted ? "已停止，未覆盖目标文件" : message(err), !ctl.signal.aborted);
    }
  }

  invalidate(): void {
    if (!this.info && !this.task) return;
    this.clear();
    this.tell("文档已变化，点击解析可读取当前内容");
  }

  private clear(): void {
    this.task?.abort();
    this.task = undefined;
    release(this.info);
    this.info = this.applied = undefined;
    this.grid.set();
    this.get("datalist").replaceChildren();
    if (!this.get(".tbl-output").hidden) this.section();
    this.details();
  }

  destroy(): void {
    this.disposed = true;
    this.clear();
    this.grid.destroy();
    this.root.remove();
  }
}
