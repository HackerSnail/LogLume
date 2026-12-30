import type { Text } from "@codemirror/state";
import { save } from "@tauri-apps/plugin-dialog";
import { exportText, IpcError } from "./ipc";
import { changePreview } from "./replace-job";
import type { MatchIndex } from "./find-index";
import type { CaptureSource } from "./find-capture";
import { HitChecks, hitBookmarks, hitChunks, hitOutput, type HitFormat, type HitRanges, type HitStats } from "./find-output";
import { VirtualScroll } from "./virtualscroll";
import "./find-list.css";

const HEIGHT = 27;
let serial = 0;
type Action = "copy" | "draft" | "export" | "preview";
type Output = HitFormat | "template";

export interface FindActions {
  docId?: number;
  create(text: string, name: string): Promise<boolean>;
  bookmarks(): number[];
  apply(lines: number[]): void;
}

const template = `
  <div class="ef-tools">
    <button data-hit="check" title="勾选全部命中（Ctrl+A）">全勾</button>
    <button data-hit="clear" title="清空勾选（Esc）">清空</button>
    <span class="ef-target"></span>
    <select aria-label="提取内容">
      <option value="matches">匹配文本</option>
      <option value="lines">所在行（行号去重）</option>
      <option value="tsv">行列与匹配 TSV</option>
      <option value="template" hidden>捕获组模板</option>
    </select>
    <label class="ef-unique" title="完全相同的值只取第一个，区分大小写，最多 20 万个不同值"><input type="checkbox">去重</label>
    <button data-hit="copy" title="复制勾选项，未勾选时复制全部命中">复制</button>
    <button data-hit="draft" title="提取为新文档，保留原文">提取</button>
    <button data-hit="export" title="分块另存为 UTF-8 文件，可中途停止。捕获组模板最多 16 MiB">导出…</button>
    <button data-hit="marks" title="给匹配所在的原始行添加书签，最多 2,000 条">加书签</button>
    <button data-hit="stop" hidden>停止</button>
  </div>
  <div class="ef-template" hidden>
    <label>模板<input type="text" spellcheck="false" aria-label="提取模板" placeholder="例如 $1\\t$&lt;rpm&gt;"></label>
    <button data-hit="preview" title="试取前 3 处，显示可用组名（Enter）">试取</button>
    <small>$1 编号组 · $&lt;名称&gt; 命名组 · $&amp; 整个匹配 · $$ 美元符 · \\t 制表 · \\n 换行</small>
  </div>
  <div class="ef-info" role="status"></div>
  <div class="ef-rows" role="listbox" aria-label="查找结果，空格勾选，回车定位原文" aria-multiselectable="true" tabindex="0"></div>`;

/** The tab's index is the only source of match locations. The DOM and
 * preview text cover only the viewport, even for millions of matches. */
export class FindList {
  readonly root = document.createElement("div");
  private readonly id = "ef-list-" + ++serial;
  private readonly list: HTMLElement;
  private readonly rows = document.createElement("div");
  private readonly scroll: VirtualScroll;
  private readonly mode: HTMLSelectElement;
  private readonly info: HTMLElement;
  private readonly unique: HTMLInputElement;
  private readonly template: HTMLInputElement;
  private readonly formatRow: HTMLElement;
  private index = 0;
  private checks = new HitChecks(0);
  private hits?: MatchIndex;
  private doc?: Text;
  private job?: AbortController;
  private committing = false;

  constructor(private readonly go: (index: number, focus: boolean) => void, private readonly actions?: FindActions,
    private readonly capture?: () => CaptureSource) {
    this.root.className = "ef-results";
    this.root.innerHTML = template;
    this.mode = this.root.querySelector("select")!;
    this.info = this.root.querySelector(".ef-info")!;
    this.unique = this.root.querySelector(".ef-unique input")!;
    this.formatRow = this.root.querySelector(".ef-template")!;
    this.template = this.formatRow.querySelector("input")!;
    this.template.value = "$1";
    this.template.title = this.formatRow.querySelector("small")!.textContent!;
    this.template.oninput = this.unique.onchange = () => this.tell("");
    this.template.onkeydown = e => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        void this.output("preview");
      }
    };
    this.template.onpaste = e => {
      const text = e.clipboardData?.getData("text/plain");
      if (!text || !/[\r\n\t]/.test(text) || this.template.readOnly) return;
      e.preventDefault();
      this.template.setRangeText(text.replace(/\r\n?|\n/g, "\\n").replaceAll("\t","\\t"),
        this.template.selectionStart ?? 0, this.template.selectionEnd ?? 0, "end");
      this.tell("");
    };
    this.list = this.root.querySelector(".ef-rows")!;
    this.list.id = this.id;
    this.list.style.setProperty("--ef-height", HEIGHT + "px");
    const pad = document.createElement("div");
    pad.append(this.rows);
    this.list.append(pad);
    this.list.onkeydown = e => this.key(e);
    this.list.onclick = e => {
      const target = e.target as Element;
      const row = target.closest<HTMLElement>("[data-index]");
      if (!row || !this.hits?.count) return;
      const i = Number(row.dataset.index);
      const check = !!target.closest(".ef-box") || e.ctrlKey || e.metaKey || e.shiftKey;
      this.focus();
      if (check) {
        if (this.job) return;
        this.go(i, false);
        this.toggle(e.shiftKey);
      } else this.go(i, e.detail >= 2);
    };
    this.scroll = new VirtualScroll(this.list, pad, HEIGHT, () => this.render());
    this.button("check").onclick = () => this.all(true);
    this.button("clear").onclick = () => this.all(false);
    this.button("marks").onclick = () => this.bookmark();
    this.button("stop").onclick = () => this.stop();
    for (const key of ["copy", "draft", "export", "preview"] as const) this.button(key).onclick = () => void this.output(key);
    this.mode.onchange = () => {
      this.tell("");
      this.update();
      if (this.mode.value === "template") { this.template.focus(); this.template.select(); }
    };
    if (!actions) this.button("draft").hidden = this.button("marks").hidden = true;
    this.update();
  }

  get elementId(): string { return this.id; }

  private button(key: string) {
    return this.root.querySelector<HTMLButtonElement>(`[data-hit=${key}]`)!;
  }

  focus(): void { this.list.focus({ preventScroll: true }); }

  load(doc: Text, hits: MatchIndex | undefined, current?: number, regex = false): void {
    const option = this.mode.querySelector<HTMLOptionElement>("[value=template]")!;
    option.hidden = !regex || !this.capture;
    if (option.hidden && this.mode.value === "template") {
      this.mode.value = "matches";
      this.update();
    }
    if (this.hits === hits && this.doc === doc) return;
    this.resetJob();
    this.hits = hits;
    this.doc = doc;
    this.checks = new HitChecks(hits?.count ?? 0);
    this.list.style.setProperty("--ef-content", this.checks.total * HEIGHT + 2 + "px");
    this.index = current ?? 0;
    this.tell("");
    this.update();
    this.scroll.update(this.checks.total * HEIGHT);
    this.scroll.scrollTo(0);
    this.scroll.revealRow(this.index);
    this.render();
  }

  select(index: number): void {
    if (!this.hits || index < 0 || index >= this.hits.count) return;
    this.index = index;
    const top = this.scroll.top;
    this.scroll.revealRow(index);
    if (this.scroll.top !== top) this.render();
    else this.paint();
  }

  private tell(text: string, error = false): void {
    this.info.textContent = text;
    this.info.title = text;
    this.info.classList.toggle("lf-error", error);
  }

  private update(): void {
    const { count, total } = this.checks;
    const disabled = !total || !!this.job;
    this.mode.disabled = disabled;
    this.formatRow.hidden = this.mode.value !== "template";
    this.template.readOnly = !!this.job;
    this.unique.disabled = disabled;
    this.unique.parentElement!.hidden = this.mode.value !== "matches" && this.mode.value !== "template";
    this.button("preview").disabled = disabled;
    this.button("check").disabled = disabled || count === total;
    this.button("clear").disabled = disabled || !count;
    this.button("stop").hidden = !this.job || this.committing;
    this.list.hidden = !total;
    for (const name of ["copy", "draft", "export", "marks"]) this.button(name).disabled = disabled;
    const target = this.root.querySelector<HTMLElement>(".ef-target")!;
    target.textContent = !total ? "暂无匹配" : count ? `勾选 ${count.toLocaleString()} 处` : `全部 ${total.toLocaleString()} 处`;
    target.title = "输出勾选项，未勾选时输出全部。列表内 Ctrl+C 复制勾选项或当前项。";
  }

  private all(on: boolean): void {
    if (this.job) return;
    this.checks.all(on);
    this.changed();
  }

  private toggle(extend: boolean): void {
    if (this.job) return;
    this.checks.toggle(this.index, extend);
    this.changed();
  }

  private changed(): void {
    this.tell("");
    this.update();
    this.paint();
    this.focus();
  }

  private key(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229 || e.altKey || !this.hits?.count) return;
    const page = Math.max(1, Math.floor(this.scroll.height / HEIGHT) - 1);
    let next = this.index;
    if (e.ctrlKey || e.metaKey) {
      if (e.key.toLowerCase() === "a") this.all(true);
      else if (e.key.toLowerCase() === "c") {
        const ranges = this.checks.count ? this.checks.ranges : [[this.index, this.index + 1]] as const;
        void this.output("copy", ranges, e.shiftKey ? "tsv" : undefined);
      } else return;
    } else if (e.key === " ") this.toggle(e.shiftKey);
    else if (e.key === "Enter") this.go(this.index, true);
    else if (e.key === "ArrowDown") next++;
    else if (e.key === "ArrowUp") next--;
    else if (e.key === "PageDown") next += page;
    else if (e.key === "PageUp") next -= page;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = this.hits.count - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    if (next !== this.index) this.go(Math.max(0, Math.min(this.hits.count - 1, next)), false);
  }

  /** Escape gives a cancellable operation and then the checked set priority. */
  escape(): boolean {
    if (this.job) { this.stop(); return true; }
    if (this.checks.count && this.root.contains(document.activeElement)) { this.all(false); return true; }
    return false;
  }

  private resetJob(): void {
    this.job?.abort();
    this.job = undefined;
    this.committing = false;
  }

  private stop(): void {
    if (!this.job || this.committing) return;
    this.pause();
    this.focus();
  }

  pause(): void {
    if (this.job && !this.committing) {
      this.resetJob();
      this.update();
      this.tell("已停止提取");
    }
  }

  private bookmark(): void {
    if (!this.hits?.count || !this.doc || !this.actions || this.job) return;
    try {
      const before = this.actions.bookmarks();
      const lines = hitBookmarks(this.doc, this.hits, this.checks.targets, before);
      const added = lines.length - before.length;
      if (added) this.actions.apply(lines);
      this.tell(added ? `已添加 ${added} 条书签，可按 F2 跳转` : "匹配所在行均已有书签");
    } catch (err) { this.tell(String((err as Error).message), true); }
  }

  private async output(action: Action, ranges: HitRanges = this.checks.targets, mode = this.mode.value as Output) {
    const { hits, doc } = this;
    if (!hits?.count || !doc || this.job) return;
    const job = this.job = new AbortController();
    const { signal } = job;
    const name = mode === "tsv" ? "查找结果.tsv" : mode === "lines" ? "命中行.txt" :
      mode === "template" ? "捕获组.txt" : "匹配文本.txt";
    const unique = (mode === "matches" || mode === "template") && this.unique.checked;
    const template = this.template.value;
    if (action !== "preview" || document.activeElement !== this.template) this.focus();
    this.update();
    this.tell("正在提取…");
    const unit = mode === "lines" ? "行" : "处";
    const complete = ({ count, skipped }: HitStats) => {
      if (this.job !== job) return;
      const actionName = action === "copy" ? "已复制" : action === "draft" ? "已提取" : "已导出";
      this.tell(`${actionName} ${count.toLocaleString()} ${unit}` +
        (skipped ? ` · 已去除 ${skipped.toLocaleString()} 处重复值` : ""));
    };
    try {
      if (action === "export" && mode !== "template") {
        const target = await save({ defaultPath: name });
        signal.throwIfAborted();
        if (!target) { this.tell(""); return; }
        const { streamText } = await import("./text-stream");
        let count = 0;
        const chunks = hitChunks(doc, hits, ranges, mode, signal, n => { count = n; }, unique);
        const result = await streamText(chunks, {
          path: target, docId: this.actions?.docId, signal,
          current: () => this.job === job && this.doc === doc && this.hits === hits,
          progress: (bytes, committing) => {
            if (committing) {
              this.committing = true;
              this.update();
              this.tell("正在写入目标文件…");
            } else this.tell(`正在导出 ${count.toLocaleString()} ${unit} · ${(bytes / 1048576).toFixed(1)} MiB，可停止`);
          },
        });
        if (result) complete(result);
        else if (this.job === job) this.tell("已取消导出，目标文件保持原样");
        return;
      }
      let output: { text: string; count: number; skipped?: number };
      if (mode === "template") {
        if (!this.capture) throw new Error("请先开启正则查找");
        const source = this.capture();
        const { captureJob } = await import("./capture-job");
        const result = await captureJob(source, hits, ranges, template, unique, action === "preview", signal,
          (sent,total) => this.tell(sent < total ? `正在准备 ${Math.floor(sent / total * 100)}%` : "正在核对捕获组，可随时停止"));
        signal.throwIfAborted();
        if (result.kind === "preview") {
          this.tell(`${result.groups} · 试取 ${result.samples.length} 处（去重前）\n${result.samples.join("  │  ")}`);
          return;
        }
        output = result;
      } else {
        output = await hitOutput(doc, hits, ranges, mode, signal,
          n => this.tell(`已提取 ${n.toLocaleString()} ${mode === "lines" ? "行" : "处"}，可随时停止`), undefined, unique);
      }
      const { text } = output;
      signal.throwIfAborted();
      const target = action === "export" ? await save({ defaultPath: name }) : undefined;
      signal.throwIfAborted();
      if (target === null) { this.tell(""); return; }
      this.committing = true;
      this.update();
      if (action === "copy") await navigator.clipboard.writeText(text);
      else if (action === "draft") {
        if (!await this.actions?.create(text, name)) throw new Error("无法新建结果文档");
      } else if (target) await exportText(target, text);
      else throw new Error("请选择有效的导出路径");
      complete(output);
    } catch (err) {
      if (this.job === job) this.tell(err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err), true);
    } finally {
      if (this.job === job) { this.resetJob(); this.update(); }
    }
  }

  private paint(): void {
    this.list.removeAttribute("aria-activedescendant");
    for (const row of this.rows.querySelectorAll<HTMLElement>("[data-index]")) {
      const i = Number(row.dataset.index);
      row.setAttribute("aria-selected", String(this.checks.has(i)));
      row.classList.toggle("current", this.index === i);
      if (this.index === i) this.list.setAttribute("aria-activedescendant", row.id);
    }
  }

  private render(): void {
    const first = Math.max(0, Math.floor(this.scroll.top / HEIGHT) - 3);
    const end = Math.min(this.checks.total, first + Math.ceil(this.scroll.height / HEIGHT) + 7);
    this.rows.style.transform = `translateY(${this.scroll.position(first * HEIGHT)}px)`;
    const fragment = document.createDocumentFragment();
    const context = Math.max(3, Math.min(60, Math.floor((this.list.clientWidth - 170) / 24)));
    for (let i = first; i < end; i++) {
      const row = document.createElement("div");
      const hit = this.hits!.at(i);
      const cell = changePreview(this.doc!, { ...hit, insert: "" }, 180, context);
      row.id = this.id + "-" + i;
      row.dataset.index = String(i);
      row.setAttribute("role", "option");
      row.setAttribute("aria-posinset", String(i + 1));
      row.setAttribute("aria-setsize", String(this.checks.total));
      row.innerHTML = '<span class="ef-box" aria-hidden="true"></span><b></b><code><bdi></bdi><mark></mark><bdi></bdi></code>';
      const position = `${cell.line}:${cell.column}`;
      row.children[1].textContent = position;
      const code = row.children[2];
      code.children[0].textContent = cell.before;
      code.children[1].textContent = cell.removed;
      code.children[2].textContent = cell.after;
      row.title = `第 ${i + 1} 处 · 第 ${cell.line} 行，第 ${cell.column} 列\n${code.textContent}`;
      fragment.append(row);
    }
    this.rows.replaceChildren(fragment);
    this.paint();
  }

  destroy(): void {
    this.resetJob();
    this.scroll.destroy();
    this.root.remove();
  }
}
