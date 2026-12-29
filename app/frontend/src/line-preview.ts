import type { Line } from "@codemirror/state";
import type { EditorHandle } from "./editor";
import { LINE_ACTIONS, LINE_OPS, type LineOp } from "./line-commands";
import { lineScope } from "./line-edit";
import type { LineRequest, LineResult } from "./line-plan";
import { draftText, lineReview, lineSample, PAGE_ROWS, type LineReview, type ReviewMode } from "./line-review";
import { runTextJob } from "./text-job";
import LineWorker from "./line.worker?worker&inline";
import "./replace-view.css";
import "./line-preview.css";

interface Host {
  editor: EditorHandle;
  name: string;
  active(): boolean;
  closed(): void;
  create(text: string, name: string): Promise<boolean>;
  notify(message: string): void;
}

const content = `
  <header>
    <strong id="line-preview-title">行操作预览</strong><span class="rp-file"></span>
    <button data-act="close" aria-label="关闭行操作预览" title="关闭 (Esc)">×</button>
  </header>
  <section class="rp-form">
    <div class="line-controls">
      <select name="op" aria-label="行操作"></select><span class="line-scope"></span>
      <button data-act="preview" title="生成预览 (Ctrl+Enter)">预览</button>
      <button data-act="stop" hidden>停止</button>
    </div>
    <div class="line-help"></div>
    <div class="line-controls">
      <select name="mode" aria-label="显示范围">
        <option value="different">差异位置</option><option value="omitted">移除或合并</option><option value="all">全部行</option>
      </select>
      <label title="半角空格 ·，Tab →，全角空格 □"><input name="space" type="checkbox" checked>显示空白</label>
      <span class="line-pages">
        <button data-act="prev" aria-label="上一页">上一页</button>
        <input type="number" name="page" min="1" value="1" aria-label="前往页码">
        <span class="line-total"></span>
        <button data-act="next" aria-label="下一页">下一页</button>
      </span>
    </div>
  </section>
  <div class="line-columns"><span>处理前</span><span>处理后</span></div>
  <div class="line-body" tabindex="0" aria-label="行操作对照，点击原行号返回原文">
    <div class="line-empty"></div><div class="line-rows"></div>
  </div>
  <div role="status" class="rp-status"></div>
  <footer>
    <span class="rp-count">点原行号可返回原文</span>
    <button data-act="draft" title="将处理后的全文放入新文档（UTF-8，最多 16 MiB）">生成副本</button>
    <button data-act="apply" class="rp-primary">应用到原文</button>
  </footer>`;

export class LinePreview {
  readonly id: number;
  readonly root = document.createElement("dialog");
  private readonly scope;
  private result?: LineReview;
  private operation: LineOp = "dedupe";
  private pending?: AbortController;
  private page = 1;
  private creating = false;

  constructor(private host: Host) {
    this.id = host.editor.docId;
    this.scope = lineScope(host.editor.view.state);
    const { state, inputs, rows } = this.scope;
    const all = state.selection.ranges.length === 1 && state.selection.main.empty;
    const { root } = this;
    root.className = "rp-dialog line-preview";
    root.setAttribute("aria-labelledby", "line-preview-title");
    root.innerHTML = content;
    this.el(".rp-file").textContent = host.name;
    this.el(".rp-file").title = host.name;
    this.el(".line-scope").textContent = `${all ? "全文" : inputs.length + " 组"} · ${rows.toLocaleString()} 行`;
    const select = this.el<HTMLSelectElement>("[name=op]");
    for (const op of LINE_OPS) select.add(new Option(LINE_ACTIONS[op][0], op));
    select.value = this.operation;
    select.onchange = () => {
      this.operation = select.value as LineOp;
      this.choose();
    };
    this.el("[name=mode]").onchange = () => { this.page = 1; this.render(); };
    this.el("[name=space]").onchange = () => this.render();
    const page = this.el<HTMLInputElement>("[name=page]");
    const go = () => {
      this.page = Math.trunc(page.valueAsNumber) || 1;
      this.render();
    };
    page.onchange = go;
    page.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); go(); } };
    this.button("prev").onclick = () => { this.page--; this.render(); };
    this.button("next").onclick = () => { this.page++; this.render(); };
    this.button("preview").onclick = () => void this.preview();
    this.button("stop").onclick = () => this.reset("已停止，原文未改动");
    this.button("close").onclick = () => this.close();
    this.button("apply").onclick = () => this.apply();
    this.button("draft").onclick = () => void this.draft();
    root.oncancel = e => { e.preventDefault(); this.close(); };
    root.onkeydown = e => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void this.preview();
      else if (e.key === "Escape") this.close();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.body.append(root);
    root.showModal();
    select.focus();
    this.choose();
  }

  private el<T extends HTMLElement = HTMLElement>(selector: string): T { return this.root.querySelector<T>(selector)!; }
  private button(action: string): HTMLButtonElement { return this.el(`[data-act=${action}]`); }
  private get mode(): ReviewMode { return this.el<HTMLSelectElement>("[name=mode]").value as ReviewMode; }
  private current() {
    const { state } = this.host.editor.view;
    return this.root.isConnected && this.host.active() && state.doc === this.scope.state.doc &&
      state.selection.eq(this.scope.state.selection);
  }

  close() {
    if (!this.root.isConnected) return;
    this.pending?.abort();
    this.pending = undefined;
    this.result = undefined;
    this.root.close();
    this.root.remove();
    this.host.closed();
  }

  selectionChanged() {
    if (!this.current()) this.close();
  }

  private tell(text: string, error = false) {
    const status = this.el(".rp-status");
    status.textContent = text;
    status.classList.toggle("error", error);
  }

  private reset(message: string) {
    this.pending?.abort();
    this.pending = undefined;
    this.result = undefined;
    this.page = 1;
    this.tell(message);
    this.render();
  }

  private choose() {
    this.el(".line-help").textContent = LINE_ACTIONS[this.operation][1];
    this.el<HTMLSelectElement>("[name=mode]").value = "different";
    this.reset("点击预览查看结果，原文保持不变");
    if (this.scope.rows < 20_000 && this.scope.characters < 1024 * 1024) void this.preview();
  }

  private async preview() {
    if (this.pending || this.creating || !this.current()) return;
    this.result = undefined;
    this.page = 1;
    const controller = this.pending = new AbortController();
    const op = this.operation;
    this.render();
    try {
      const results = await runTextJob<LineRequest, LineResult[]>(() => new LineWorker(),
        this.scope.inputs, { preview: op }, controller.signal, (sent, total) => {
          this.tell(sent < total ? `正在准备 ${Math.floor(sent / total * 100)}%` : "正在计算预览…");
        });
      if (controller.signal.aborted || !this.current()) return;
      const review = this.result = lineReview(this.scope, results);
      const { all, different, omitted } = review.counts;
      const count = (n: number) => n.toLocaleString();
      this.tell(review.plan
        ? `${count(all)} 行 → ${count(all - omitted)} 行 · ${count(different)} 处位置不同 · 移除或合并 ${count(omitted)} 行`
        : "无需更改，原文保持不变");
    } catch (error) {
      if (!controller.signal.aborted) this.tell(error instanceof Error ? error.message : String(error), true);
    } finally {
      if (this.pending === controller) {
        this.pending = undefined;
        this.render();
      }
    }
  }

  private cell(line: Line | null, source: boolean, space: boolean) {
    const cell = document.createElement("div");
    if (!line) {
      cell.className = "line-missing";
      cell.textContent = this.mode === "omitted" ? "已删除" : "此位置无对应行";
      return cell;
    }
    const number = document.createElement(source ? "button" : "span");
    number.textContent = String(line.number);
    number.className = "line-number";
    if (source) {
      number.title = `回到原文第 ${line.number} 行`;
      number.onclick = () => {
        if (!this.current() || this.creating) return;
        this.close();
        this.host.editor.revealLine(line.number);
      };
    }
    const text = document.createElement("code");
    text.textContent = lineSample(line.text, space) || "空行";
    if (!line.length) text.className = "line-blank";
    if (line.length > 400) text.title = `此行长 ${line.length.toLocaleString()}，仅展示首尾`;
    cell.append(number, text);
    return cell;
  }

  private render() {
    const busy = !!this.pending;
    const result = this.result;
    const mode = this.mode;
    const count = result?.counts[mode] ?? 0;
    const pages = Math.max(1, Math.ceil(count / PAGE_ROWS));
    this.page = Math.max(1, Math.min(this.page, pages));
    const page = this.el<HTMLInputElement>("[name=page]");
    page.max = String(pages);
    page.value = String(this.page);
    page.disabled = pages < 2;
    this.el(".line-total").textContent = `/ ${pages}`;
    const pageButton = document.activeElement;
    this.button("prev").disabled = this.page <= 1;
    this.button("next").disabled = this.page >= pages;
    if (pageButton instanceof HTMLButtonElement &&
        (pageButton === this.button("prev") || pageButton === this.button("next")) &&
        pageButton.disabled && !page.disabled) page.focus();
    const preview = this.button("preview"), stop = this.button("stop");
    // Keep focus inside the modal when the active control disappears.
    const swapFocus = document.activeElement === (busy ? preview : stop);
    preview.hidden = busy;
    stop.hidden = !busy;
    if (swapFocus) (busy ? stop : preview).focus();
    preview.disabled = this.creating;
    this.el<HTMLSelectElement>("[name=op]").disabled = this.creating;
    this.button("apply").disabled = !result?.plan || this.creating;
    this.button("draft").disabled = !result?.plan || this.creating;
    this.el(".line-columns span + span").textContent = mode === "omitted" ? "原行去向" : "处理后";
    const empty = this.el(".line-empty");
    empty.hidden = count > 0;
    empty.textContent = busy ? "正在预览…" : !result ? "选择操作后点击预览" :
      mode === "omitted" ? "没有被移除或合并的行" : "没有不同的行";
    const rows = this.el(".line-rows");
    rows.replaceChildren();
    const space = this.el<HTMLInputElement>("[name=space]").checked;
    for (const { before, target, changed } of result?.page(mode, this.page) ?? []) {
      const row = document.createElement("div");
      row.className = changed ? "line-pair changed" : "line-pair";
      row.append(this.cell(before, true, space), this.cell(target, false, space));
      rows.append(row);
    }
    this.el(".line-body").scrollTop = 0;
    this.el(".rp-count").textContent = this.creating ? "正在生成副本…" :
      "点原行号返回原文 · 超长行仅展示首尾";
  }

  private apply() {
    const plan = this.result?.plan;
    if (this.creating || !plan) return;
    if (!this.current()) return this.close();
    try {
      const applied = this.host.editor.applyLineReview(this.scope, this.operation, plan);
      this.close();
      this.host.editor.focus();
      this.host.notify(applied ? "已应用行操作，可一步撤销" : "文档已变化或只读，未修改");
    } catch (error) {
      this.tell(error instanceof Error ? error.message : String(error), true);
    }
  }

  private async draft() {
    if (this.creating || !this.result?.plan || !this.current()) return;
    this.creating = true;
    this.render();
    try {
      const text = draftText(this.result.after);
      const { name } = this.host;
      const dot = name.lastIndexOf(".");
      const copy = dot > 0 ? name.slice(0, dot) + "-行操作" + name.slice(dot) : name + "-行操作.txt";
      if (await this.host.create(text, copy)) this.close();
      else this.tell("创建副本失败，原文保持不变", true);
    } catch (error) {
      if (this.current()) this.tell(error instanceof Error ? error.message : String(error), true);
    } finally {
      this.creating = false;
      if (this.root.isConnected) this.render();
    }
  }
}
