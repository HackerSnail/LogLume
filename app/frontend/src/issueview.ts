import { save } from "@tauri-apps/plugin-dialog";
import type { EditorHandle } from "./editor";
import {
  IpcError, issueExport, issueRun, type IssueGroup, type IssueGrouping,
  type IssueSummary, type QuerySpec,
} from "./ipc";
import { IssueList } from "./issuelist";
import { checkReport, displayed, issueQuery, reportTsv, type Order } from "./issuemodel";
import { lineInput } from "./lineinput";
import type { RecordPoint } from "./recordindex";
import "./issueview.css";

interface Host {
  panel: HTMLElement;
  doc(id: number): { revision: number; encoding: string; path: string; editor?: EditorHandle } | null;
  query(id: number): QuerySpec | undefined;
  show(): void;
  reveal(id: number, line: number, point?: RecordPoint, current?: () => boolean): void;
  create(text: string, name: string): Promise<boolean>;
  copy(text: string): Promise<void>;
  toast(message: string): void;
}

interface Report {
  stats: IssueSummary;
  rows: IssueGroup[];
  grouping: IssueGrouping;
  spec?: QuerySpec;
  editor: boolean;
  revision: number;
}

const num = (n: number) => n.toLocaleString();
const message = (e: unknown) => e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);

export class IssueWorkspace {
  private tabs = new Map<number, IssuePanel>();
  private active = -1;
  constructor(private host: Host) {}

  activate(id: number): void {
    this.active = id;
    const view = this.tabs.get(id);
    const dock = this.host.panel;
    if (view?.open) {
      this.host.show();
      if (view.root.parentElement !== dock) dock.replaceChildren(view.root);
      dock.hidden = false;
      view.refresh();
    } else {
      dock.hidden = true;
      dock.replaceChildren();
    }
  }

  open(id: number, matches = false): void {
    let panel = this.tabs.get(id);
    if (!panel) {
      panel = new IssuePanel(this.host, id, () => this.hide());
      this.tabs.set(id, panel);
    }
    panel.open = true;
    this.activate(id);
    panel.start(matches);
  }

  hide(): void {
    const panel = this.tabs.get(this.active);
    if (!panel?.open) return;
    panel.open = false;
    panel.stop();
    this.activate(this.active);
  }

  queryChanged(id: number): void { this.tabs.get(id)?.queryChanged(); }
  invalidate(id: number): void { this.tabs.get(id)?.invalidate("文档已变化，请重新汇总"); }

  drop(id: number): void {
    this.tabs.get(id)?.destroy();
    this.tabs.delete(id);
    if (this.active === id) this.activate(-1);
  }
}

class IssuePanel {
  readonly root = document.createElement("section");
  open = false;
  private readonly list: IssueList;
  private report?: Report;
  private shown: IssueGroup[] = [];
  private task?: AbortController;
  private saving = false;
  private expanded = false;
  private disposed = false;
  private readonly get = <T extends HTMLElement = HTMLElement>(q: string): T => this.root.querySelector<T>(q)!;
  private readonly button = (key: string) => this.get<HTMLButtonElement>(`[data-act="${key}"]`);
  private readonly select = (key: string) => this.get<HTMLSelectElement>(`[data-key="${key}"]`);
  private readonly search = () => this.get<HTMLInputElement>('[data-key="search"]');

  constructor(private host: Host, private id: number, close: () => void) {
    this.root.className = "issues";
    this.root.setAttribute("aria-label", "离线错误汇总");
    this.root.innerHTML = `
      <div class="issues-tools">
        <div class="issues-bar">
          <strong title="在本机按中英文关键词识别候选行，请回看原文确认">离线错误汇总</strong>
          <select data-key="scope" aria-label="汇总范围">
            <option value="all">整个文档</option>
            <option value="query">仅查询命中</option>
          </select>
          <select data-key="group" aria-label="分组方式" title="合并变动字段会忽略开头的时间、请求编号、序号、进程和耗时等，保留故障码与 CAN ID">
            <option value="message">忽略行首时间</option>
            <option value="fold">合并变动字段</option>
            <option value="exact">整行相同</option>
          </select>
          <button data-act="run">汇总</button><button data-act="stop" hidden>停止</button>
          <button data-act="expand" title="切换汇总面板高度">放大</button>
          <button data-act="close" title="收起（Esc）" aria-label="收起错误汇总">×</button>
        </div>
        <div class="issues-filter">
          <div class="issues-levels" role="group" aria-label="按级别筛选"></div>
          <input type="search" data-key="search" spellcheck="false" placeholder="筛选示例或时间" aria-label="筛选示例或时间">
          <select data-key="order" aria-label="组的顺序">
            <option value="count">频次优先</option><option value="level">级别优先</option>
            <option value="first">首次出现</option><option value="last">最近出现</option>
          </select>
        </div>
      </div>
      <progress max="100" aria-label="汇总进度" hidden></progress>
      <div class="issues-status" role="status" hidden></div>
      <div class="issues-summary">
        <span></span>
        <button data-act="limit" title="超长行或分组达到上限后仍计入总数，点击定位第一条未分组的行" hidden></button>
      </div>
      <div class="issues-list" role="listbox" tabindex="0" aria-label="候选分组，上下键选择，Enter 定位首次，Shift+Enter 定位末次"></div>
      <div class="issues-empty" hidden></div>
      <div class="issues-actions">
        <select data-key="examples" aria-label="选择示例行" title="最多保留最早的 7 行和最后一行"></select>
        <button data-act="locate" title="定位到所选示例行">定位</button>
        <button data-act="last" title="定位到最后一次出现的行（Shift+Enter）">末次</button>
        <button data-act="copy" title="复制筛选后的所有分组为 TSV，列表内 Ctrl+C 只复制当前组">复制结果</button>
        <button data-act="draft" title="按当前顺序将筛选后的分组提取到新文档">提取</button>
        <button data-act="export" title="按当前顺序导出筛选后的分组">导出 CSV…</button>
        <button data-act="clear" title="释放本标签的汇总结果">清空</button>
      </div>
    `;
    for (const [level, label] of [["", "全部"], ["fatal", "致命"], ["error", "错误"], ["warn", "告警"]]) {
      const button = document.createElement("button");
      button.dataset.filter = level;
      button.setAttribute("aria-pressed", String(!level));
      button.innerHTML = label + " <b>0</b>";
      button.onclick = () => { this.level = level; this.filter(); };
      this.get(".issues-levels").append(button);
    }
    this.list = new IssueList(this.get(".issues-list"), () => this.examples(), line => this.reveal(line), () => void this.output("one"));
    this.button("close").onclick = close;
    this.button("expand").onclick = () => { this.expanded = !this.expanded; this.refresh(); };
    this.button("run").onclick = () => void this.run();
    this.button("stop").onclick = () => this.stop();
    this.button("clear").onclick = () => this.invalidate("已清空汇总结果");
    this.button("limit").onclick = () => this.reveal(this.report?.stats.firstUngrouped);
    this.button("locate").onclick = () => this.reveal(Number(this.select("examples").value));
    this.button("last").onclick = () => this.reveal(this.list.current?.last);
    this.select("examples").onchange = () => this.button("locate").click();
    for (const action of ["copy", "draft", "export"]) this.button(action).onclick = () => void this.output(action);
    this.search().oninput = this.select("order").onchange = () => this.filter();
    this.select("scope").onchange = this.select("group").onchange = () => this.render();
    this.root.onkeydown = event => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (this.task) this.stop();
        else if (this.search().value) { this.search().value = ""; this.filter(); }
        else close();
      } else if (event.key === "Enter" && event.target === this.search()) {
        this.reveal(this.list.current?.first);
      } else return;
      event.preventDefault();
      event.stopPropagation();
    };
  }

  private level = "";

  start(matches: boolean): void {
    if (matches && !this.host.query(this.id)) {
      this.notice("请先执行行查询，再汇总命中行", true);
      return;
    }
    if (matches && this.task && this.select("scope").value !== "query") {
      this.task.abort();
      this.task = undefined;
    }
    if (matches) this.select("scope").value = "query";
    if (!this.report || matches && this.report.spec !== this.host.query(this.id)) void this.run();
    else this.get(".issues-list").focus();
  }

  refresh(): void {
    this.host.panel.classList.toggle("is-large", this.expanded);
    this.button("expand").textContent = this.expanded ? "还原" : "放大";
    this.render();
    this.list.refresh();
  }

  stop(): void {
    if (!this.task) return;
    this.task.abort();
    this.notice("正在停止…");
    this.render();
  }

  queryChanged(): void {
    if ((this.report?.spec && this.report.spec !== this.host.query(this.id)) ||
        (this.task && this.select("scope").value === "query")) {
      this.invalidate("行查询结果已变化，请重新汇总");
    } else this.render();
  }

  invalidate(reason: string): void {
    if (!this.report && !this.task) return;
    this.task?.abort();
    this.task = undefined;
    this.report = undefined;
    this.notice(reason);
    this.filter();
  }

  destroy(): void {
    this.disposed = true;
    this.task?.abort();
    this.task = undefined;
    this.list.destroy();
    this.root.remove();
  }

  private notice(text: string, error = false): void {
    const status = this.get(".issues-status");
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle("is-error", error);
  }

  private reveal(line?: number | null): void {
    const report = this.report;
    if (!line || !report || !this.open) return;
    const g = this.list.current;
    if (g && g.examples.includes(line)) this.select("examples").value = String(line);
    const point = g?.first === line ? { column: g.column, length: g.length } : undefined;
    this.host.reveal(this.id, line, point, () => this.report === report && this.open && !this.disposed);
  }

  private examples(): void {
    const g = this.list.current;
    const select = this.select("examples");
    select.replaceChildren(...(g?.examples.map((n, i) => new Option(
      `${i === 0 ? "首次" : n === g.last ? "末次" : "示例"} · 第 ${n} 行`, String(n),
    )) ?? []));
    select.disabled = this.button("locate").disabled = !g;
    this.button("last").disabled = !g || g.last === g.first;
  }

  private filter(): void {
    this.shown = displayed(this.report?.rows ?? [], this.level, this.search().value, this.select("order").value as Order);
    this.render();
    this.list.update(this.shown);
  }

  private render(): void {
    const report = this.report;
    const s = report?.stats;
    const busy = !!this.task || this.saving;
    const scope = this.select("scope");
    const query = this.host.query(this.id);
    scope.options[1].disabled = !query;
    scope.title = query ? "仅查询命中会忽略前后文" : "先执行行查询，即可只统计命中行";
    if (!query) scope.value = "all";
    scope.disabled = this.select("group").disabled = busy;
    this.button("run").hidden = !!this.task;
    this.button("run").disabled = this.saving;
    this.button("run").textContent = report ? "重新汇总" : "汇总";
    this.button("run").title = "离线错误汇总 · 在本机按关键词识别候选行";
    this.button("stop").hidden = this.get("progress").hidden = !this.task;
    this.button("stop").disabled = !!this.task?.signal.aborted;
    this.button("clear").disabled = busy || !s;
    this.get(".issues-filter").hidden = !s;
    for (const k of ["copy", "draft", "export"]) this.button(k).disabled = busy || !this.shown.length;
    this.get(".issues-actions").hidden = !s;
    this.get(".issues-summary").hidden = !s;
    this.get(".issues-list").hidden = !this.shown.length;
    const empty = this.get(".issues-empty");
    empty.hidden = !!this.shown.length;
    empty.textContent = !s ? (this.task ? "正在本机分析文档…" : "按中英文关键词识别候选行，结果请结合原文确认") :
      s.groups ? "当前筛选没有匹配的分组，试试“全部”或清空筛选词" :
      s.ungrouped ? "候选行超过分组限制，点击上方的未分组提示定位" : "没有发现符合条件的告警、错误或致命信息";
    if (!s || !report) return;
    const total = s.fatal + s.errors + s.warnings;
    const counts: Record<string, number> = { "": total, fatal: s.fatal, error: s.errors, warn: s.warnings };
    this.root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach(button => {
      const level = button.dataset.filter!;
      button.setAttribute("aria-pressed", String(this.level === level));
      button.querySelector("b")!.textContent = num(counts[level]);
    });
    const text = this.get(".issues-summary span");
    const changed = this.select("group").value !== report.grouping || (scope.value === "query") !== !!report.spec;
    text.classList.toggle("is-changed", changed);
    text.textContent = (changed ? "设置已变，仍显示上次结果 · " : "") +
      (report.editor ? "编辑器" : "原文件") + (report.spec ? " · 仅命中 " : " · 全文 ") + num(s.considered) + " 行" +
      ` · ${num(this.shown.length)} / ${num(s.groups)} 组` +
      (s.invalidLines ? ` · ${num(s.invalidLines)} 行解码异常` : "");
    text.title = text.textContent + "。按关键词统计候选行，级别计数包含未分组行，导出仅含当前筛选后的组。";
    const limit = this.button("limit");
    limit.hidden = !s.ungrouped;
    limit.textContent = `${num(s.ungrouped)} 行未分组 ↗`;
  }

  private async run(): Promise<void> {
    if (this.task || this.saving || this.disposed) return;
    const doc = this.host.doc(this.id);
    if (!doc) return;
    const spec = this.select("scope").value === "query" ? this.host.query(this.id) : undefined;
    const grouping = this.select("group").value as IssueGrouping;
    const ctl = this.task = new AbortController();
    const current = () => this.task === ctl && !this.disposed;
    const progress = this.get<HTMLProgressElement>("progress");
    progress.value = 0;
    this.notice("正在本机扫描…");
    this.render();
    try {
      const source = lineInput(doc, doc.editor);
      const query = issueQuery(this.id, source, spec);
      const rows: IssueGroup[] = [];
      const stats = await issueRun(query, grouping, batch => {
        if (rows.length + batch.groups.length > 20_000) throw new Error("汇总组数异常");
        rows.push(...batch.groups);
      }, p => {
        if (!current() || ctl.signal.aborted) return;
        progress.value = p.total ? 100 * p.bytes / p.total : 0;
        this.notice(`扫描 ${Math.floor(progress.value)}% · 已读 ${num(p.scanned)} 行 · 候选 ${num(p.written)} 行`);
      }, ctl.signal);
      if (!current()) return;
      if (stats.cancelled || ctl.signal.aborted) {
        this.notice(this.report ? "已停止，保留上次汇总" : "已停止汇总");
        return;
      }
      const now = this.host.doc(this.id);
      if (!now || now.revision !== doc.revision || now.path !== doc.path || now.encoding !== doc.encoding ||
          now.editor !== doc.editor || spec && spec !== this.host.query(this.id)) {
        this.invalidate("文档或查询已变化，请重新汇总");
        return;
      }
      checkReport(stats, rows);
      this.report = { stats, rows, grouping, spec, editor: source.text !== null, revision: source.revision };
      this.notice("");
      this.filter();
    } catch (e) {
      if (current()) this.notice(message(e) + (this.report ? "，保留上次汇总" : ""), true);
    } finally {
      if (current()) {
        this.task = undefined;
        this.render();
      }
    }
  }

  private async output(action: string): Promise<void> {
    const report = this.report;
    const doc = this.host.doc(this.id);
    if (!report || !doc || this.task || this.saving || !this.shown.length) return;
    const groups = action === "one" && this.list.current ? [this.list.current] : this.shown;
    const base = doc.path.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") || "日志";
    const current = () => !this.disposed && this.report === report;
    this.saving = true;
    this.render();
    try {
      if (action === "export") {
        const path = await save({
          title: `导出当前 ${num(groups.length)} 组错误汇总`, defaultPath: base + "-错误汇总.csv",
          filters: [{ name: "CSV", extensions: ["csv"] }],
        });
        if (!path || !current() || this.shown !== groups) return;
        await issueExport(this.id, report.revision, groups, path);
        this.host.toast(`已导出 ${num(groups.length)} 组 · ${path}`);
      } else if (action === "draft") {
        await this.host.create(reportTsv(groups), base + "-错误汇总.tsv");
      } else {
        await this.host.copy(reportTsv(groups));
        this.host.toast(`已复制 ${num(groups.length)} 组，可粘贴到表格软件`);
      }
    } catch (e) {
      if (current() && this.root.isConnected) this.notice(message(e), true);
      else this.host.toast(message(e));
    } finally {
      this.saving = false;
      if (!this.disposed) this.render();
    }
  }
}
