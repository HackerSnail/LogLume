import { EditorSelection, type Text } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { isIMEEvent } from "./shell";
import { setFindActive } from "./editor";
import { runTextJob, type TextInput } from "./text-job";
import { replaceJob, selectionInputs } from "./replace-job";
import { literalInput, MatchIndex, type MatchData } from "./find-index";
import { FindList, type FindActions } from "./find-list";
import { paintFind, watchFind } from "./find-marks";
import type { MatchOptions, ReplaceOptions } from "./replacetools";
import FindWorker from "./find.worker?worker&inline";
import "./logfind.css";
import "./editor-find.css";

export interface FindPreview { options: ReplaceOptions; scope?: TextInput[] }
type Direction = 1 | -1;
const AUTO_SIZE = 8 * 1024 * 1024;
const MAX_CURSORS = 5000;

const template = `
  <div class="lf-row">
    <button data-action="expand" aria-label="展开替换" aria-expanded="false" title="展开替换">›</button>
    <div class="lf-entry">
      <input type="text" class="lf-pattern" aria-label="查找内容" spellcheck="false" placeholder="查找，按 Enter 定位">
      <button data-mode="case" title="区分大小写" aria-label="区分大小写" aria-pressed="false">Aa</button>
      <button data-mode="word" title="Unicode 整词" aria-label="整词" aria-pressed="false">整词</button>
      <button data-mode="regex" title="JS 正则，^ 和 $ 按行匹配" aria-label="正则表达式" aria-pressed="false">.*</button>
      <button data-mode="escapes" title="识别反斜杠转义，正则模式只作用于替换文本" aria-label="转义换行和制表符" aria-pressed="false">\\n</button>
    </div>
    <label class="lf-scope" hidden><input type="checkbox">仅选区</label>
    <div class="lf-nav">
      <span class="lf-count" hidden>
        <input type="text" class="lf-ordinal" inputmode="numeric" aria-label="命中序号" title="输入序号，按 Enter 跳转">
        <span class="lf-total"></span>
      </span>
      <button data-action="prev" title="上一处（Shift+Enter 或 Shift+F3）" aria-label="上一处">↑</button>
      <button data-action="next" title="下一处（Enter 或 F3）" aria-label="下一处">↓</button>
      <button data-action="results" aria-expanded="false" title="浏览、勾选、复制和提取命中（Alt+Enter）">结果列表</button>
      <button data-action="select" title="选中全部命中，可用多个光标同时编辑">全选命中</button>
      <button data-action="stop" hidden>停止</button>
    </div>
    <button data-action="close" title="关闭（Esc）" aria-label="关闭">×</button>
  </div>
  <div class="lf-row ef-replace" hidden>
    <input type="text" aria-label="替换为" spellcheck="false" placeholder="替换为，留空删除">
    <button data-action="one" title="替换已选中的匹配并定位下一处">替换当前</button>
    <button data-action="preview" title="预览并勾选要替换的匹配">替换预览…</button>
  </div>
  <progress hidden></progress>
  <div class="lf-note" role="status"></div>`;

function message(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/** Owned by an editable tab. Positions refer only to the immutable document
 * captured for a particular job. Nothing is persisted to storage. */
export class EditorFindBar {
  readonly root = document.createElement("section");
  private readonly input: HTMLInputElement;
  private readonly replacement: HTMLInputElement;
  private readonly ordinal: HTMLInputElement;
  private readonly only: HTMLInputElement;
  private readonly unwatch: () => void;
  private opened = false;
  private matches?: MatchIndex;
  private scope: TextInput[] = [];
  private job?: AbortController;
  private waiting?: Direction;
  private timer?: ReturnType<typeof setTimeout>;
  private composing = false;
  private editing = false;

  private results?: FindList;

  constructor(private view: EditorView, private preview: (seed: FindPreview) => void,
    private readonly actions?: FindActions) {
    this.root.className = "log-find editor-find";
    this.root.hidden = true;
    this.root.setAttribute("role", "search");
    this.root.setAttribute("aria-label", "在当前文档中查找和替换");
    this.root.innerHTML = template;
    this.input = this.get(".lf-pattern");
    this.ordinal = this.get(".lf-ordinal");
    this.only = this.get(".lf-scope input");
    this.replacement = this.get(".ef-replace input");
    this.input.addEventListener("compositionstart", () => { this.composing = true; this.reset(); });
    this.input.addEventListener("compositionend", () => { this.composing = false; this.changed(); });
    this.input.oninput = () => { if (!this.composing) this.changed(); };
    this.input.onpaste = e => this.paste(e, this.input);
    this.replacement.onpaste = e => this.paste(e, this.replacement);
    this.only.onchange = () => this.changed();
    this.ordinal.onfocus = () => this.ordinal.select();
    this.ordinal.onblur = () => this.showOrdinal();
    this.root.onclick = e => {
      const b = (e.target as Element).closest("button");
      if (!b) return;
      if (b.dataset.mode) {
        this.mode(b.dataset.mode, !this.mode(b.dataset.mode));
        this.changed();
        this.input.focus();
        return;
      }
      switch (b.dataset.action) {
        case "prev": this.step(-1); break;
        case "next": this.step(1); break;
        case "close": this.close(); break;
        case "stop": this.stop(); break;
        case "select": this.selectMatches(); break;
        case "results": this.toggleResults(); break;
        case "expand": this.expand(); break;
        case "one": void this.replaceOne(); break;
        case "preview": this.openPreview(); break;
      }
    };
    this.root.onkeydown = e => {
      if (isIMEEvent(e) || this.composing) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "Enter") this.toggleResults();
      else if (e.altKey) return;
      else if (e.key === "Escape") this.escape();
      else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) this.openPreview();
      else if (e.ctrlKey || e.metaKey || e.key !== "Enter") return;
      else if (e.target === this.ordinal) this.jump();
      else if (e.target === this.input) this.step(e.shiftKey ? -1 : 1);
      else if (e.target === this.replacement) void this.replaceOne();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    this.unwatch = watchFind(view, u => this.update(u));
    this.sync();
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  private button(key: string): HTMLButtonElement { return this.get(`[data-action=${key}]`); }

  private mode(key: string, value?: boolean): boolean {
    const b = this.get(`[data-mode=${key}]`);
    if (value != null) b.setAttribute("aria-pressed", String(value));
    return b.getAttribute("aria-pressed") === "true";
  }

  private options(): MatchOptions {
    const regex = this.mode("regex");
    return { find: this.input.value, mode: regex ? "regex" : "literal", caseSensitive: this.mode("case"),
      wholeWord: this.mode("word"), multiline: regex, escapes: this.mode("escapes") };
  }

  /** Single-line inputs silently strip line endings. When pasted text
   * needs escapes, keep existing literal backslashes in both fields intact.
   * A regex already has its own grammar, including backreferences. */
  private paste(e: ClipboardEvent, field: HTMLInputElement): void {
    const text = e.clipboardData?.getData("text/plain");
    if (!text || !/[\r\n\t]/.test(text) || field.readOnly) return;
    e.preventDefault();
    const from = field.selectionStart ?? 0, to = field.selectionEnd ?? from;
    if (field === this.input && this.mode("regex")) {
      field.setRangeText(text.replace(/\r\n?|\n/g, "\\n").replaceAll("\t", "\\t"), from, to, "end");
    } else if (this.mode("escapes")) {
      field.setRangeText(literalInput(text).text, from, to, "end");
    } else {
      const before = literalInput(field.value.slice(0, from) + text, true).text;
      field.value = before + literalInput(field.value.slice(to), true).text;
      field.setSelectionRange(before.length, before.length);
      const other = field === this.input ? this.replacement : this.input;
      if (other !== this.input || !this.mode("regex")) other.value = literalInput(other.value, true).text;
      this.mode("escapes", true);
    }
    if (field === this.input) this.changed();
  }

  private inputs(): TextInput[] {
    const doc = this.view.state.doc;
    if (!this.only.checked) return [{ doc, from: 0, to: doc.length }];
    if (!this.scope.length || this.scope.some(input => input.doc !== doc)) {
      throw new Error("原选区已变化，请重新选择或取消“仅选区”");
    }
    return this.scope;
  }

  /** Open from Ctrl+H or the dedicated preview button with the original
   * search ranges even after selection moved to the current match. */
  seed(): FindPreview | undefined {
    if (this.root.hidden || !this.input.value) return;
    if (this.job || this.timer) this.stop();
    const options = { ...this.options(), replacement: this.replacement.value };
    return { options, scope: this.only.checked ? this.inputs().slice() : undefined };
  }

  private openPreview(): void {
    try {
      const seed = this.seed();
      if (seed) this.preview(seed);
      else this.input.focus();
    } catch (e) { this.tell(message(e), true); }
  }

  private expand(): void {
    const row = this.get(".ef-replace");
    row.hidden = !row.hidden;
    const button = this.button("expand");
    button.setAttribute("aria-expanded", String(!row.hidden));
    button.title = row.hidden ? "展开替换" : "收起替换";
    button.setAttribute("aria-label", button.title);
    (row.hidden ? this.input : this.replacement).focus();
  }

  open(initial?: string, repeat?: Direction): void {
    const { doc, selection } = this.view.state;
    const sel = selection.main;
    const own = this.root.contains(document.activeElement);
    const isHit = this.matches?.exact(sel) !== undefined;
    if ((!repeat || !this.input.value) && !own && (!isHit || !this.opened)) {
      this.scope = selectionInputs(this.view.state);
      this.only.checked = false;
      const selected = initial ?? (sel.empty || sel.to - sel.from > 4096 ? "" : doc.sliceString(sel.from, sel.to));
      if (selected) {
        const literal = literalInput(selected, this.mode("escapes"));
        if (literal.escapes && !this.mode("escapes")) this.replacement.value = literalInput(this.replacement.value, true).text;
        this.input.value = literal.text;
        this.mode("regex", false);
        this.mode("escapes", literal.escapes);
      }
      this.reset();
    }
    if (!this.opened) setFindActive(this.view, true);
    this.opened = true;
    this.root.hidden = false;
    this.sync();
    this.input.focus();
    this.input.select();
    if (repeat && this.input.value) this.step(repeat);
    else if (!this.matches && !this.job) this.schedule();
  }

  private toggleResults(): void {
    if (this.results) { this.hideResults(); this.input.focus(); return; }
    const results = this.results = new FindList((index, focus) => {
      this.display(index);
      if (focus) this.view.focus();
    }, this.actions, () => ({ inputs: this.inputs(), options: this.options() }));
    const button = this.button("results");
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-controls", results.elementId);
    this.root.append(results.root);
    this.sync();
    if (this.matches?.count) results.focus();
    else {
      this.input.focus();
      if (!this.matches && !this.job && this.input.value) void this.scan();
    }
  }

  private hideResults(): void {
    this.results?.destroy();
    this.results = undefined;
    this.button("results").setAttribute("aria-expanded", "false");
    this.button("results").removeAttribute("aria-controls");
  }

  escape(): void {
    if (this.results?.escape()) return;
    if (this.results?.root.contains(document.activeElement)) {
      this.hideResults();
      this.input.focus();
      return;
    }
    this.close();
  }

  activate(active: boolean): void {
    this.root.hidden = !active || !this.opened;
    if (!active) this.results?.pause();
    if (!active && (this.job || this.timer)) this.reset("已暂停，按 Enter 继续查找");
  }

  close(): void {
    this.hideResults();
    this.opened = false;
    this.root.hidden = true;
    this.only.checked = false;
    this.scope = [];
    this.reset();
    setFindActive(this.view, false);
    this.view.focus();
  }

  destroy(): void {
    this.hideResults();
    this.opened = false;
    clearTimeout(this.timer);
    this.job?.abort();
    this.job = undefined;
    this.unwatch();
    this.root.remove();
  }

  private update(u: ViewUpdate): void {
    if (!this.opened) return;
    if (u.docChanged) {
      // This runs inside the editor update. The decoration plugin already
      // cleared its own marks, so no nested dispatch is needed.
      this.scope = this.scope.map(s => ({
        doc: u.state.doc, from: u.changes.mapPos(s.from, -1), to: u.changes.mapPos(s.to, 1),
      })).filter(s => s.to > s.from);
      // An edit spanning separate selections can map them into the same
      // inserted text. Don't silently widen a restricted search.
      if (this.scope.some((s, i) => i > 0 && s.from < this.scope[i - 1].to)) this.scope = [];
      this.reset("", false, false);
      if (this.only.checked && !this.scope.length) this.tell("原选区已删除或重叠，请重新选择或取消“仅选区”", true);
      else if (!this.root.hidden) this.schedule();
    } else if (u.selectionSet) this.showOrdinal();
  }

  private changed(): void {
    this.reset();
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.input.value || this.composing || this.root.hidden || this.job) return;
    const length = this.only.checked ? this.scope.reduce((n, r) => n + r.to - r.from, 0) : this.view.state.doc.length;
    if (length > AUTO_SIZE) { this.tell("文档较大，按 Enter 开始查找"); return; }
    this.timer = setTimeout(() => { this.timer = undefined; void this.scan(); }, 220);
  }

  private reset(note = "", error = false, clear = true): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.job?.abort();
    this.job = undefined;
    this.waiting = undefined;
    this.editing = false;
    this.matches = undefined;
    if (clear) paintFind(this.view, null);
    this.sync();
    this.tell(note, error);
  }

  private stop(): void {
    if (this.editing) {
      this.job?.abort();
      this.editing = false;
      this.job = undefined;
      this.tell("已停止替换");
      this.sync();
    } else this.reset("已停止查找");
    this.input.focus();
  }

  private tell(note: string, error = false): void {
    const status = this.get(".lf-note");
    status.textContent = note;
    status.classList.toggle("lf-error", error);
  }

  private showOrdinal(): void {
    if (!this.matches?.count) return;
    const current = this.matches.exact(this.view.state.selection.main);
    if (document.activeElement !== this.ordinal) this.ordinal.value = current == null ? "" : String(current + 1);
    this.ordinal.placeholder = "—";
    if (current !== undefined) this.results?.select(current);
  }

  private sync(): void {
    const n = this.matches?.count ?? 0;
    this.get(".lf-count").hidden = !n;
    this.get(".lf-total").textContent = `/ ${n.toLocaleString()}`;
    this.ordinal.size = Math.min(10, Math.max(3, String(n).length));
    this.results?.load(this.view.state.doc, this.matches, this.matches?.exact(this.view.state.selection.main), this.mode("regex"));
    this.showOrdinal();
    this.button("stop").hidden = !this.job;
    this.get("progress").hidden = !this.job;
    this.get(".lf-scope").hidden = !this.scope.length && !this.only.checked;
    this.button("select").disabled = !!this.job || !n || n > MAX_CURSORS;
    this.button("select").title = n > MAX_CURSORS ? "一次最多选择 5,000 处，请缩小范围" : "选中全部命中，可用多个光标同时编辑";
    this.button("one").disabled = !!this.job || !n;
    this.button("preview").disabled = this.editing;
    this.replacement.readOnly = this.editing;
  }

  step(direction: Direction): void {
    if (this.composing) return;
    if (!this.input.value) { this.tell("请输入查找内容"); this.input.focus(); return; }
    if (this.editing) return;
    if (this.job) { this.waiting = direction; return; }
    if (!this.matches) { void this.scan(direction); return; }
    const move = this.matches.step(this.view.state.selection.main, direction);
    if (move) this.display(move.index, move.wrapped ? (direction > 0 ? "已回到开头" : "已回到末尾") : "");
  }

  private async scan(direction?: Direction): Promise<void> {
    if (!this.input.value || this.root.hidden || this.job) return;
    this.reset();
    const job = this.job = new AbortController();
    this.waiting = direction;
    const { doc } = this.view.state;
    this.sync();
    try {
      const data = await runTextJob<MatchOptions, MatchData>(() => new FindWorker(), this.inputs(),
        this.options(), job.signal, (sent, total) => this.progress(sent, total, "查找"));
      if (!this.active(job, doc)) return;
      this.job = undefined;
      this.matches = new MatchIndex(data);
      paintFind(this.view, this.matches);
      this.sync();
      this.resultNote();
      const move = this.waiting;
      this.waiting = undefined;
      if (move) this.step(move);
    } catch (e) {
      if (this.active(job, doc)) this.reset(message(e), true);
    }
  }

  private active(job: AbortController, doc: Text): boolean {
    return this.job === job && !job.signal.aborted && this.view.state.doc === doc && !this.root.hidden;
  }

  private progress(sent: number, total: number, action: string): void {
    this.tell(sent < total ? `正在准备 ${Math.floor(sent / total * 100)}%` : `正在${action}，可随时停止`);
  }

  private resultNote(extra = ""): void {
    const hits = this.matches;
    if (!hits) return;
    const parts: string[] = [];
    if (!hits.count) parts.push("没有找到匹配");
    if (hits.skipped) parts.push(`已跳过 ${hits.skipped.toLocaleString()} 处零宽匹配，可在替换预览中开启`);
    if (extra) parts.push(extra);
    this.tell(parts.join(" · "));
  }

  private display(index: number, note = ""): void {
    if (!this.matches || this.root.hidden) return;
    const { from, to } = this.matches.at(index);
    this.view.dispatch({ selection: EditorSelection.single(from, to),
      effects: EditorView.scrollIntoView(from, { y: "center" }), userEvent: "select.search" });
    this.showOrdinal();
    this.resultNote(note);
  }

  private jump(): void {
    const n = Number(this.ordinal.value);
    if (!Number.isSafeInteger(n) || n < 1 || n > (this.matches?.count ?? 0)) {
      this.tell("请输入范围内的命中序号", true);
      this.ordinal.select();
      return;
    }
    this.input.focus();
    this.display(n - 1);
  }

  private selectMatches(): void {
    const hits = this.matches;
    if (!hits?.count || hits.count > MAX_CURSORS || this.job) return;
    const main = hits.exact(this.view.state.selection.main) ?? 0;
    const ranges = Array.from({ length: hits.count }, (_, i) => {
      const { from, to } = hits.at(i);
      return EditorSelection.range(from, to);
    });
    this.view.dispatch({ selection: EditorSelection.create(ranges, main), userEvent: "select.search",
      effects: EditorView.scrollIntoView(ranges[main].from, { y: "center" }) });
    this.view.focus();
    this.resultNote(`已选中 ${hits.count.toLocaleString()} 处`);
  }

  private async replaceOne(): Promise<void> {
    const matches = this.matches;
    const view = this.view;
    if (this.job || !matches?.count || view.state.readOnly || !view.state.facet(EditorView.editable)) return;
    const { doc, selection } = view.state;
    const hit = matches.exact(selection.main);
    if (hit === undefined || selection.ranges.length !== 1) { this.step(1); return; }
    const only = matches.at(hit);
    const input = this.inputs().find(s => s.from <= only.from && s.to >= only.to);
    if (!input) return;
    const options = { ...this.options(), replacement: this.replacement.value, only };
    const job = this.job = new AbortController();
    this.editing = true;
    this.sync();
    try {
      const plan = await replaceJob([input], options, job.signal,
        (sent, total) => this.progress(sent, total, "核对匹配"));
      if (!this.active(job, doc)) return;
      this.job = undefined;
      this.editing = false;
      this.sync();
      if (!view.state.selection.eq(selection) || view.state.readOnly || !view.state.facet(EditorView.editable)) {
        this.tell("选区已变化，未替换", true);
        return;
      }
      const change = plan.changes[0];
      if (!change) { this.step(1); this.resultNote("替换内容相同，已跳过"); return; }
      view.dispatch({ changes: change, selection: { anchor: change.from + change.insert.length },
        annotations: isolateHistory.of("full"), userEvent: "input.replace" });
      if (!this.only.checked || this.scope.length) this.step(1);
    } catch (e) {
      if (this.job === job) this.reset(message(e), true);
      else if (!job.signal.aborted) this.tell(message(e), true);
    }
  }
}
