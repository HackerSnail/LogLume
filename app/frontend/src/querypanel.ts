import { save } from "@tauri-apps/plugin-dialog";
import type { EditorHandle, EditorSnapshot } from "./editor";
import type { ListView } from "./listview";
import { isDraft } from "./drafts";
import {
  docSelectionText, exportLines, filterRun, IpcError,
  type FilterCondition, type FilterStats, type QueryProgress, type QueryRequest, type QuerySpec,
} from "./ipc";
import {
  blankForm, BUILTIN_QUERIES, editorRows, hasScope, parsePresets, querySpec,
  type QueryForm, type QueryPreset,
} from "./query";
import { QueryHits } from "./queryindex";
import { setEditorQuery } from "./querymarks";
import "./querypanel.css";

const PRESETS = "lumelog.query.presets.v1";
const num = (n: number) => n.toLocaleString();
const message = (err: unknown) => err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err);

interface QueryDoc {
  revision: number;
  encoding: string;
  path: string;
  editor?: EditorHandle;
  list?: ListView;
}

interface QueryHost {
  panel: HTMLElement;
  doc(id: number): QueryDoc | null;
  create(text: string, name: string): Promise<boolean>;
  copy(text: string): Promise<void>;
  toast(message: string): void;
  confirm(question: string): Promise<boolean>;
  summarize?(id: number): void;
  changed?(id: number): void;
  beforeListJump?(id: number): void;
}

export interface QueryResult {
  hits: QueryHits;
  spec: QuerySpec;
  stats: FilterStats;
  cursor: number;
}

function saved(): QueryPreset[] {
  try { return parsePresets(localStorage.getItem(PRESETS)); } catch { return []; }
}

function savePresets(presets: QueryPreset[]): void {
  try { localStorage.setItem(PRESETS, JSON.stringify(presets)); }
  catch { throw new Error("无法写入本地查询预设，请检查存储空间"); }
}

/** A single mounted panel, with independent forms, results and pending jobs
 * per document. Switching tabs does not route callbacks to another tab. */
export class QueryWorkspace {
  private readonly tabs = new Map<number, QueryPanel>();
  private activeId: number | null = null;

  constructor(private host: QueryHost) {}

  activate(id: number): void {
    this.activeId = id;
    const panel = this.tabs.get(id);
    this.host.panel.replaceChildren(...(panel ? [panel.root] : []));
    if (panel) panel.activate();
    else this.host.panel.style.display = "none";
  }

  open(id: number, initial?: string): void {
    if (!this.tabs.has(id)) {
      const panel = new QueryPanel(this.host, id);
      this.tabs.set(id, panel);
    }
    this.activate(id);
    this.tabs.get(id)!.open(initial);
  }

  drop(id: number): void {
    this.tabs.get(id)?.destroy();
    this.tabs.delete(id);
    if (this.activeId === id) this.activate(-1);
  }

  invalidate(id: number, afterEdit = false): void {
    this.tabs.get(id)?.invalidate(afterEdit);
  }

  showSourceLine(id: number, line: number): void {
    this.tabs.get(id)?.showSourceLine(line);
  }

  result(id: number): QueryResult | undefined { return this.tabs.get(id)?.result; }

  collapse(id: number): void { this.tabs.get(id)?.collapse(); }

  cycle(id: number, direction: number): boolean {
    const panel = this.tabs.get(id);
    if (!panel?.result?.hits.matches.length) return false;
    panel.cycle(direction);
    return true;
  }
}

class QueryPanel {
  readonly root = document.createElement("section");
  result?: QueryResult;
  private task?: AbortController;
  private expanded = false;
  private disposed = false;
  private notice = "";
  private error = false;
  private presets: QueryPreset[] = [];
  private askPath = false;
  private generation = 0;
  private bufferMode = false;
  private readonly get = <T extends HTMLElement = HTMLElement>(q: string): T => this.root.querySelector<T>(q)!;
  private readonly input = (role: string) => this.get<HTMLInputElement>(`[data-key="${role}"]`);
  private readonly button = (key: string) => this.get<HTMLButtonElement>(`[data-action="${key}"]`);
  private readonly select = (key: string) => this.get<HTMLSelectElement>(`[data-key="${key}"]`);

  constructor(private host: QueryHost, private id: number) {
    this.root.className = "line-query";
    this.root.setAttribute("aria-label", "日志行查询");
    this.root.innerHTML = `
      <div class="q-controls">
        <div class="q-head">
          <strong>行查询</strong>
          <select data-key="preset" aria-label="选择查询预设"></select>
          <button data-action="save-preset">保存预设</button>
          <button data-action="delete-preset" hidden>删除预设</button>
          <span class="q-source"></span>
          <button data-action="reset" title="清空所有条件并移除结果">重置</button>
          <button data-action="close" aria-label="收起行查询" title="收起（Esc）">×</button>
        </div>
        <div class="q-preset-store" hidden>
          <input data-key="name" type="text" maxlength="72" placeholder="预设名称" aria-label="预设名称">
          <button data-action="store">保存到本机</button><button data-action="dismiss">取消</button>
        </div>
        <div class="query-conds"></div>
        <div class="q-options">
          <button data-action="add" title="添加条件">＋ 条件</button>
          <select data-key="any" aria-label="包含条件组合" title="排除条件始终生效">
            <option value="all">全部包含</option><option value="any">任一包含</option>
          </select>
          <label><input type="checkbox" data-key="case">区分大小写</label>
          <span class="q-context">前 <input type="text" inputmode="numeric" data-key="before" aria-label="前文行数">
            后 <input type="text" inputmode="numeric" data-key="after" aria-label="后文行数"> 行</span>
          <button data-action="scope" aria-expanded="false">行号与时间</button>
          <label class="q-hide"><input type="checkbox" data-key="hide">只看结果</label>
          <label><input type="checkbox" data-key="highlight">高亮</label>
        </div>
        <div class="q-scope" hidden>
          <div>
            <label>行号 <input type="text" data-key="from" inputmode="numeric" placeholder="首行" aria-label="起始行号"></label>
            至 <input type="text" data-key="to" inputmode="numeric" placeholder="末行" aria-label="结束行号">
            <select data-key="format" aria-label="时间格式">
              <option value="none">不限时间</option><option value="iso">日期与时间</option>
              <option value="clock">时分秒</option><option value="epoch_s">Unix 秒</option><option value="epoch_ms">Unix 毫秒</option>
            </select>
          </div>
          <div class="q-time" hidden>
            <input data-key="since" type="text" aria-label="开始时间"> 至
            <input data-key="until" type="text" aria-label="结束时间">
            <label><input type="checkbox" data-key="untimed">保留无时间戳行</label>
            <input data-key="extract" type="text" placeholder="自动提取首个时间，可填正则 (?&lt;ts&gt;…)" aria-label="时间戳抽取正则">
          </div>
        </div>
      </div>
      <div class="q-foot">
        <button data-action="expand">行查询</button>
        <button data-action="run" title="应用当前条件（Enter）">查询</button>
        <button data-action="stop" hidden>停止</button>
        <button data-action="prev" title="上一个命中（Shift+F3）" aria-label="上一个命中">↑</button>
        <button data-action="next" title="下一个命中（F3）" aria-label="下一个命中">↓</button>
        <span class="q-tally"></span>
        <button data-action="clear" title="移除结果并保留条件">清除结果</button>
        <button data-action="copy" title="复制所有结果，包含上下文">复制结果</button>
        <button data-action="extract" title="将结果提取到新文档">提取</button>
        <button data-action="issues" title="在本机汇总直接命中的行，不含前后文">错误汇总</button>
        <button data-action="export">导出…</button>
      </div>
      <div class="q-notice" role="status" hidden></div>
      <progress max="100" hidden></progress>`;

    const actions: Record<string, () => void> = {
      run: () => void this.run(false),
      export: () => void this.run(true),
      clear: () => this.clear(),
      reset: () => { this.clear(); this.setForm(blankForm()); this.edited(); this.focusInput(); },
      close: () => this.collapse(),
      expand: () => this.open(),
      add: () => { this.addCondition(blankForm().conditions[0]).focus(); this.edited(); },
      scope: () => this.scope(this.get(".q-scope").hidden),
      prev: () => this.cycle(-1),
      next: () => this.cycle(1),
      stop: () => this.stop(),
      copy: () => void this.extract(false),
      extract: () => void this.extract(true),
      issues: () => this.host.summarize?.(this.id),
      "save-preset": () => this.promptName(),
      "delete-preset": () => void this.deletePreset(),
      dismiss: () => { this.get(".q-preset-store").hidden = true; },
      store: () => void this.storePreset(),
    };
    for (const [action, run] of Object.entries(actions)) this.button(action).onclick = run;
    this.root.addEventListener("input", (e) => {
      const t = e.target as HTMLInputElement;
      if (t.dataset.key === "name" || t.dataset.key === "preset") return;
      if (t.dataset.key === "format") this.format();
      if (this.result && (t.dataset.key === "hide" || t.dataset.key === "highlight")) this.renderView(false);
      this.edited();
    });
    this.root.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!this.get(".q-preset-store").hidden) this.get(".q-preset-store").hidden = true;
        else if (this.task) this.stop();
        else this.collapse();
      } else if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type !== "checkbox") {
        e.preventDefault();
        if (e.target === this.input("name")) void this.storePreset();
        else void this.run(false);
      }
    });
    this.select("preset").onchange = () => {
      const p = this.presets[Number(this.select("preset").value)];
      if (!p || !this.select("preset").value) return;
      this.setForm(p.form);
      if (this.result) this.renderView(false);
      this.edited(true);
      this.focusInput();
    };
    this.setForm(blankForm());
  }

  activate(): void {
    this.refreshPresets();
    this.render();
  }

  open(initial?: string): void {
    this.expanded = true;
    if (initial && !this.task) {
      const form = blankForm();
      form.conditions[0].text = initial;
      this.setForm(form);
      this.edited();
    }
    this.render();
    this.focusInput();
  }

  private focusInput(): void {
    const input = this.get<HTMLInputElement>(".query-cond input");
    input.focus();
    input.select();
  }

  collapse(): void {
    this.expanded = false;
    this.get(".q-preset-store").hidden = true;
    this.render();
    const doc = this.host.doc(this.id);
    (doc?.editor ?? doc?.list)?.focus();
  }

  private addCondition(c: FilterCondition): HTMLInputElement {
    const el = document.createElement("div");
    el.className = "query-cond";
    el.innerHTML = `
      <select data-role="mode" aria-label="条件类型"><option value="include">包含</option><option value="exclude">排除</option></select>
      <select data-role="kind" aria-label="匹配方式"><option value="literal">字面</option><option value="regex">正则</option></select>
      <input type="text" placeholder="输入文本或正则，按 Enter 查询" aria-label="查询内容" spellcheck="false">
      <button aria-label="删除条件" title="删除条件">×</button>`;
    el.querySelector<HTMLSelectElement>("[data-role=mode]")!.value = c.mode;
    el.querySelector<HTMLSelectElement>("[data-role=kind]")!.value = c.kind;
    const input = el.querySelector("input")!;
    input.value = c.text;
    el.querySelector("button")!.onclick = () => {
      el.remove();
      if (!this.root.querySelector(".query-cond")) this.addCondition(blankForm().conditions[0]).focus();
      this.edited();
    };
    this.get(".query-conds").append(el);
    return input;
  }

  private form(): QueryForm {
    const value = (key: string) => this.input(key).value;
    const checked = (key: string) => this.input(key).checked;
    const conditions = Array.from(this.root.querySelectorAll(".query-cond"), (row): FilterCondition => ({
      mode: row.querySelector<HTMLSelectElement>("[data-role=mode]")!.value as FilterCondition["mode"],
      kind: row.querySelector<HTMLSelectElement>("[data-role=kind]")!.value as FilterCondition["kind"],
      text: row.querySelector("input")!.value,
    }));
    return {
      conditions, matchAny: value("any") === "any", caseSensitive: checked("case"),
      hideNon: checked("hide"), highlight: checked("highlight"), before: value("before"), after: value("after"),
      fromLine: value("from"), toLine: value("to"), format: value("format") as QueryForm["format"],
      extract: value("extract"), since: value("since"), until: value("until"), keepUntimed: checked("untimed"),
    };
  }

  private setForm(form: QueryForm): void {
    this.get(".query-conds").replaceChildren();
    for (const c of form.conditions) this.addCondition(c);
    this.select("any").value = form.matchAny ? "any" : "all";
    this.input("case").checked = form.caseSensitive;
    this.input("hide").checked = form.hideNon;
    this.input("highlight").checked = form.highlight;
    this.input("before").value = form.before;
    this.input("after").value = form.after;
    this.input("from").value = form.fromLine;
    this.input("to").value = form.toLine;
    this.select("format").value = form.format;
    this.input("since").value = form.since;
    this.input("until").value = form.until;
    this.input("untimed").checked = form.keepUntimed;
    this.input("extract").value = form.extract;
    this.scope(hasScope(form));
    this.format();
  }

  private scope(open: boolean): void {
    this.get(".q-scope").hidden = !open;
    this.button("scope").setAttribute("aria-expanded", String(open));
  }

  private format(): void {
    const format = this.select("format").value;
    this.get(".q-time").hidden = format === "none";
    const hint = format === "iso" ? "2026-01-01 12:00:00" : format === "clock" ? "12:00:00.500" :
      format === "epoch_s" ? "秒" : "毫秒";
    this.input("since").placeholder = "起 " + hint;
    this.input("until").placeholder = "止 " + hint;
    this.get(".q-time").title = format === "clock"
      ? "起始时刻晚于结束时刻时跨午夜匹配" : "两端均包含，留空不限制该端";
  }

  private preset(): QueryPreset | undefined {
    const value = this.select("preset").value;
    return value === "" ? undefined : this.presets[Number(value)];
  }

  private refreshPresets(selected = this.preset()): void {
    const select = this.select("preset");
    select.replaceChildren(new Option("查询预设", ""));
    this.presets = [...BUILTIN_QUERIES, ...saved()];
    let selectedValue = "";
    for (const [name, start, end] of [
      ["常用条件", 0, BUILTIN_QUERIES.length],
      ["我的预设", BUILTIN_QUERIES.length, this.presets.length],
    ] as const) {
      if (start === end) continue;
      const group = document.createElement("optgroup");
      group.label = name;
      for (let i = start; i < end; i++) {
        const p = this.presets[i];
        const option = new Option(p.name, String(i));
        group.append(option);
        if (p.name === selected?.name && JSON.stringify(p.form) === JSON.stringify(selected.form)) {
          selectedValue = option.value;
        }
      }
      select.append(group);
    }
    select.value = selectedValue;
  }

  private promptName(): void {
    this.get(".q-preset-store").hidden = false;
    const active = this.preset();
    const name = this.input("name");
    name.value = active && !BUILTIN_QUERIES.includes(active) ? active.name : "";
    name.focus();
    name.select();
  }

  private async storePreset(): Promise<void> {
    const name = this.input("name").value.trim();
    try {
      if (!name) throw new Error("请填写预设名称");
      if (BUILTIN_QUERIES.some((p) => p.name === name)) throw new Error("请使用与内置预设不同的名称");
      const form = this.form();
      querySpec(form);
      const entries = saved();
      const i = entries.findIndex((p) => p.name === name);
      if (i >= 0 && !await this.host.confirm(`覆盖本机已有的查询预设“${name}”？`)) return;
      if (this.disposed) return;
      const preset = { name, form };
      if (i >= 0) entries[i] = preset;
      else entries.push(preset);
      savePresets(entries);
      this.refreshPresets(preset);
      this.get(".q-preset-store").hidden = true;
      this.host.toast(`已保存查询预设“${name}”`);
      this.render();
    } catch (err) { this.tell(message(err), true); }
  }

  private async deletePreset(): Promise<void> {
    const preset = this.preset();
    if (!preset || BUILTIN_QUERIES.includes(preset)) return;
    try {
      if (!await this.host.confirm(`从本机删除查询预设“${preset.name}”？`) || this.disposed) return;
      savePresets(saved().filter((p) => p.name !== preset.name));
      this.refreshPresets();
      this.render();
    } catch (err) { this.tell(message(err), true); }
  }

  private differs(): boolean {
    if (!this.result) return false;
    try { return JSON.stringify(querySpec(this.form())) !== JSON.stringify(this.result.spec); }
    catch { return true; }
  }

  private edited(keepPreset = false): void {
    if (!keepPreset) this.select("preset").value = "";
    this.get(".q-preset-store").hidden = true;
    if (this.task) return;
    this.tell("");
  }

  private tell(text: string, error = false): void {
    this.notice = text;
    this.error = error;
    this.render();
  }

  private render(): void {
    if (this.disposed) return;
    const doc = this.host.doc(this.id);
    const result = this.result;
    const busy = !!this.task || this.askPath;
    const changed = this.differs();
    if (this.root.parentElement === this.host.panel) {
      this.host.panel.style.display = this.expanded || result || busy ? "flex" : "none";
    }
    this.get(".q-controls").hidden = !this.expanded;
    this.get(".q-hide").hidden = !doc?.list;
    this.bufferMode = !!doc && useBuffer(doc);
    this.get(".q-source").textContent = doc && this.bufferMode
      ? (doc.editor?.isDirty() || isDraft(doc.path) ? "未保存内容" : "编辑器换行") + " · 导出 UTF-8"
      : doc ? `原文件 · ${doc.encoding}` : "";
    const preset = this.preset();
    this.button("delete-preset").hidden = !preset || BUILTIN_QUERIES.includes(preset);
    this.button("expand").hidden = this.expanded;
    this.button("run").hidden = !!this.task || !this.expanded;
    this.button("stop").hidden = !this.task;
    this.button("stop").disabled = !!this.task?.signal.aborted;
    this.button("reset").disabled = busy;
    this.button("run").disabled = busy;
    this.button("export").hidden = !this.expanded;
    this.button("export").disabled = busy;
    this.button("export").title = "按当前条件重新扫描并导出，包含上下文";
    this.button("export").textContent = changed ? "按新条件导出…" : "导出…";
    this.button("clear").hidden = !result;
    this.button("clear").disabled = busy;
    this.button("issues").hidden = !this.host.summarize || !result?.stats.kept || !this.expanded;
    this.button("issues").disabled = busy || changed;
    for (const key of ["prev", "next", "copy", "extract"]) {
      this.button(key).hidden = !result?.stats.kept || (!this.expanded && (key === "copy" || key === "extract"));
      this.button(key).disabled = busy || (changed && (key === "copy" || key === "extract"));
    }
    const tally = this.get(".q-tally");
    tally.textContent = result
      ? result.stats.kept ? `${num(result.cursor + 1)} / ${num(result.stats.kept)} 命中` +
        (result.stats.selected !== result.stats.kept ? ` · 共 ${num(result.stats.selected)} 行` : "")
        : "没有匹配行" : "";
    tally.title = result ? `已扫描 ${num(result.stats.scanned)} 行，含上下文共 ${num(result.stats.selected)} 行` : "";
    tally.classList.toggle("q-outdated", changed);
    const notice = this.get(".q-notice");
    notice.textContent = this.notice || (changed ? "条件已变更，当前仍显示上次结果。按 Enter 重新查询" :
      result?.stats.truncated && this.expanded ? "仅标注前 5 万处匹配文字，行数、导航和导出仍覆盖全部命中" : "");
    notice.classList.toggle("q-error", this.error);
    notice.hidden = !notice.textContent;
    this.get("progress").hidden = !this.task;
  }

  /** An explicit source jump should not silently highlight the nearest match. */
  showSourceLine(line: number): void {
    if (!this.result || !this.input("hide").checked || this.result.hits.rows.has(line - 1)) return;
    this.input("hide").checked = false;
    this.renderView(false);
    this.render();
  }

  private renderView(jump: boolean, cycleOnly = false): void {
    const doc = this.host.doc(this.id);
    const result = this.result;
    const highlight = this.input("highlight").checked;
    const active = result?.hits.matches.length ? result.hits.matches.at(result.cursor) : -1;
    if (doc?.list) {
      if (jump && result && active >= 0) this.host.beforeListJump?.(this.id);
      if (!cycleOnly) doc.list.setView(result?.hits ?? null, !!result && this.input("hide").checked, !!result && highlight);
      if (jump && result && active >= 0) doc.list.scrollToHit(result.cursor, Math.min(3, result.spec.before));
    } else if (doc?.editor) {
      setEditorQuery(doc.editor.view, result ? { hits: result.hits, active, highlight } : null, jump);
    }
  }

  cycle(direction: number): void {
    const result = this.result;
    if (!result?.stats.kept || this.task) return;
    result.cursor = (result.cursor + direction + result.stats.kept) % result.stats.kept;
    this.renderView(true, true);
    this.render();
  }

  private stop(): void {
    if (!this.task) return;
    this.task.abort();
    this.tell("正在停止…");
  }

  private clear(): void {
    if (this.result) {
      this.result = undefined;
      this.host.changed?.(this.id);
      this.renderView(false);
    }
    this.tell("");
  }

  invalidate(afterEdit: boolean): void {
    this.generation++;
    const doc = this.host.doc(this.id);
    if (!this.result && !this.askPath && !this.task) {
      // Do not rebuild the controls on every keystroke after the results
      // have already been removed. Undo can still change the source label.
      if (!afterEdit || this.bufferMode !== (!!doc && useBuffer(doc))) this.render();
      return;
    }
    this.task?.abort();
    this.task = undefined;
    this.askPath = false;
    const hadResult = !!this.result;
    this.result = undefined;
    if (hadResult) {
      // CodeMirror rejects nested dispatches during onEdit. The plugin also
      // clears itself on text changes, but an EOL-only change has no transaction.
      if (afterEdit) queueMicrotask(() => {
        if (!this.result && !this.disposed) this.renderView(false);
      });
      else this.renderView(false);
    }
    this.tell("文档已变化，按 Enter 重新查询");
  }

  destroy(): void {
    this.disposed = true;
    this.generation++;
    this.task?.abort();
    this.task = undefined;
    this.result = undefined;
    this.root.remove();
  }

  private async extract(draft: boolean): Promise<void> {
    const doc = this.host.doc(this.id);
    const result = this.result;
    if (!doc || !result?.stats.selected || this.task || this.differs()) return;
    try {
      let text: string;
      if (doc.editor) text = editorRows(doc.editor.view.state.doc, result.hits.rows);
      else {
        const ranges = result.hits.rows.ranges();
        if (!ranges) throw new Error("结果超过 10 万个分散区间，请缩小范围或导出结果");
        text = await docSelectionText({
          docId: this.id, revision: doc.revision, encoding: doc.encoding, ranges,
        }, false);
      }
      if (this.disposed || result !== this.result) return;
      if (draft) await this.host.create(text, resultName(doc.path));
      else {
        await this.host.copy(text);
        this.host.toast(`已复制 ${num(result.stats.selected)} 行查询结果`);
      }
    } catch (err) { this.tell(message(err), true); }
  }

  private async run(exporting: boolean): Promise<void> {
    if (this.disposed || this.task || this.askPath) return;
    const doc = this.host.doc(this.id);
    if (!doc) return;
    const { path, editor, encoding, revision } = doc;
    const snapshot: EditorSnapshot | undefined = editor?.snapshot();
    const generation = ++this.generation;
    const current = () => !this.disposed && this.generation === generation;
    const unchanged = () => {
      const now = this.host.doc(this.id);
      return current() && now && now.revision === revision && now.encoding === encoding &&
        now.editor === editor && (!snapshot || editor?.unchanged(snapshot));
    };
    try {
      const spec = querySpec(this.form(), exporting);
      let target: string | null = null;
      if (exporting) {
        this.askPath = true;
        this.render();
        if (!spec.conditions.length && !spec.time && !spec.lineFrom && !spec.lineTo &&
            !await this.host.confirm("未设置筛选条件，将导出全部行，是否继续？")) return;
        if (!unchanged()) return;
        target = await save({ defaultPath: resultName(path), title: "导出当前条件匹配的行及上下文" });
        if (!target || !unchanged()) return;
        this.askPath = false;
      }
      const ctl = this.task = new AbortController();
      const action = exporting ? "导出" : "查询";
      const progress = this.get<HTMLProgressElement>("progress");
      progress.value = 0;
      this.tell(`正在${action}…`);
      const report = (p: QueryProgress) => {
        if (!current() || ctl.signal.aborted) return;
        const pct = p.total ? Math.min(100, Math.floor(100 * p.bytes / p.total)) : 0;
        progress.value = pct;
        const notice = this.get(".q-notice");
        notice.textContent = `${action} ${pct}% · 已扫描 ${num(p.scanned)} 行，选中 ${num(p.written)} 行`;
      };
      const request: QueryRequest = { ...spec, docId: this.id, revision, encoding };
      if (snapshot && useBuffer(doc)) {
        request.text = snapshot.doc.toString();
        request.eol = snapshot.eol.toUpperCase() === "MIXED" ? "CRLF" : snapshot.eol;
      }
      if (target) {
        const s = await exportLines(request, target, report, ctl.signal);
        const outcome = s.errored ? "导出失败" : s.cancelled ? "已停止导出" : "导出完成";
        const detail = s.outputMessage || (s.errored ? "无法写入目标文件" : target);
        const info = `${outcome} · ${num(s.written)} 行 · ${detail}`;
        if (current()) this.tell(info, s.errored);
        if (!current() || this.root.parentElement !== this.host.panel || !this.expanded) this.host.toast(info);
      } else {
        const hits = new QueryHits(!!(spec.before || spec.after));
        const stats = await filterRun(request, (part) => hits.add(part), report, ctl.signal);
        if (!current()) return;
        if (ctl.signal.aborted || stats.cancelled) {
          this.tell(this.result ? "已停止查询，保留上次结果" : "已停止查询");
          return;
        }
        if (!unchanged()) { this.invalidate(false); return; }
        hits.check(stats);
        this.result = { hits, spec, stats, cursor: 0 };
        this.host.changed?.(this.id);
        this.tell("");
        this.renderView(true);
      }
    } catch (err) {
      if (current()) this.tell(message(err) + (this.result && !exporting ? "，保留上次结果" : ""), true);
      else if (exporting) this.host.toast(message(err));
    } finally {
      if (current()) {
        this.askPath = false;
        this.task = undefined;
        this.render();
      }
    }
  }
}

function useBuffer(doc: QueryDoc): boolean {
  return !!doc.editor && (doc.editor.isDirty() || isDraft(doc.path) || doc.editor.normalizedLines());
}

function resultName(path: string): string {
  const name = path.split(/[\\/]/).pop() || "日志";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)}-筛选${name.slice(dot)}` : `${name}-筛选.log`;
}
