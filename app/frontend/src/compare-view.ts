import { save } from "@tauri-apps/plugin-dialog";
import { compareOpen, compareOutput, compareClose, compareBlocks, compareVerify, IpcError, type CompareInfo, type CompareProgress } from "./ipc";
import type { EditorView } from "@codemirror/view";
import { MAX_MERGE, applyMerge, chooseDestination, target } from "./compare-edit";
import { initialKeys, prepareSide, sameSource, sides, type CompareSource, type Side } from "./compare-model";
import { appendExcerpt, CompareList } from "./compare-list";
import "./compare.css";

interface Host {
  active?: number;
  other?: number;
  sources(): CompareSource[];
  editor(id: number): EditorView | undefined;
  merged(id: number, edits: number): void;
  open(): Promise<number | undefined>;
  reveal(id: number, line: number, column: number, length: number): void;
  closed(): void;
}

function chooser(side: Side, name: string): string {
  return `<section class="cmp-source" data-for="${side}">
    <label>${name}<select name="${side}" aria-label="${name}文档"></select></label>
    <button data-act="open-${side}" title="打开文件到${name}">打开…</button>
    <label class="cmp-range">行<input name="${side}-range" type="text" placeholder="全部或 10:200" aria-label="${name}行范围" spellcheck="false"></label>
    <button data-act="selected-${side}" title="使用${name}文档的选中行" hidden>选区</button>
  </section>`;
}

const template = `
  <header><strong id="cmp-title">文件对比</strong><span class="cmp-totals"></span>
    <button data-act="close" title="关闭（Esc）" aria-label="关闭">×</button></header>
  <div class="cmp-sources">
    ${chooser("left", "左侧")}
    <button data-act="swap" title="交换左右文档和行范围" aria-label="交换左右">⇄</button>
    ${chooser("right", "右侧")}
  </div>
  <div class="cmp-tools">
    <label><input name="ignoreCase" type="checkbox">忽略大小写</label>
    <label title="忽略首尾空白，合并连续空白"><input name="ignoreSpace" type="checkbox">忽略空白变化</label>
    <label><input name="compact" type="checkbox">只看差异</label>
    <button data-act="run" class="cmp-primary" title="开始对比（Ctrl+Enter）">对比</button>
    <button data-act="stop" hidden>停止</button>
    <div class="cmp-nav">
      <button data-act="prev" title="上一处（Shift+F3）">↑ 上一处</button>
      <input type="text" inputmode="numeric" aria-label="跳转到第几处差异，输入后按回车" name="block">
      <span class="cmp-count"></span>
      <button data-act="next" title="下一处（F3）">下一处 ↓</button>
    </div>
  </div>
  <div class="cmp-body">
    <div class="cmp-list" role="listbox" aria-label="逐行对比，左右键选择文档，回车回到原文" tabindex="0"></div>
    <div class="cmp-empty"></div>
  </div>
  <div class="cmp-detail" hidden><code dir="auto"></code><code dir="auto"></code></div>
  <div class="cmp-status" role="status"></div>
  <footer>
    <button data-act="left">定位左侧</button><button data-act="right">定位右侧</button>
    <div class="cmp-merge-tools">
      <label title="勾选整处差异，包括此处所有相邻增删行（空格）"><input name="checked" type="checkbox">勾选此处</label>
      <button data-act="all">全选</button>
      <button data-act="merge" title="选择目标侧，在编辑器内合并当前或勾选的整处差异">合并…</button>
    </div>
    <label title="在统一差异中附带相邻行">上下文<input name="context" type="number" value="3" min="0" max="1000">行</label>
    <button data-act="copy" title="复制全部差异，含未勾选项">复制全部差异</button>
    <button data-act="export" title="导出全部差异，含未勾选项（UTF-8 / LF）">导出 .diff…</button>
  </footer>`;

function message(e: unknown): string {
  return e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
}

function release(id: number): void { void compareClose(id).catch(() => {}); }

export class CompareDialog {
  private readonly root = document.createElement("dialog");
  private readonly list: CompareList;
  private sources: CompareSource[] = [];
  private pair?: Record<Side, CompareSource>;
  private info?: CompareInfo;
  private pending?: AbortController;
  private picking = false;
  private lastDetail?: object;
  private readonly checks = new Set<number>();

  constructor(private host: Host) {
    const root = this.root;
    root.className = "cmp-dialog";
    root.setAttribute("aria-labelledby", "cmp-title");
    root.innerHTML = template;
    this.list = new CompareList(this.el(".cmp-list"), {
      changed: () => this.sync(), reveal: side => this.reveal(side),
      checked: n => this.checks.has(n), check: n => this.check(n),
      failed: e => this.reset(message(e), true),
    });
    const sources = host.sources();
    const [left, right] = initialKeys(sources, host.active, host.other);
    this.fill(sources, { left, right });
    for (const side of sides) {
      this.action(`open-${side}`).onclick = () => void this.open(side);
      this.action(side).onclick = () => this.reveal(side);
      this.select(side).onchange = () => {
        this.range(side).value = "";
        this.prepare();
      };
      this.range(side).oninput = () => this.reset();
      this.range(side).onkeydown = e => {
        if (!e.isComposing && e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          void this.run();
        }
      };
      this.action(`selected-${side}`).onclick = () => {
        this.range(side).value = this.source(side)?.selected ?? "";
        this.reset();
      };
    }
    this.action("swap").onclick = () => {
      const a = this.select("left"), b = this.select("right");
      [a.value, b.value] = [b.value, a.value];
      const x = this.range("left"), y = this.range("right");
      [x.value, y.value] = [y.value, x.value];
      this.prepare();
    };
    this.action("run").onclick = () => void this.run();
    this.action("stop").onclick = () => this.stop();
    this.action("prev").onclick = () => this.list.step(-1);
    this.action("next").onclick = () => this.list.step(1);
    this.input("checked").onchange = () => {
      const block = this.list.current?.block;
      if (block != null) this.check(block);
    };
    this.action("all").onclick = () => this.checkAll();
    this.action("merge").onclick = () => void this.merge();
    this.action("copy").onclick = () => void this.output(false);
    this.action("export").onclick = () => void this.output(true);
    this.action("close").onclick = () => this.close();
    for (const name of ["ignoreSpace", "ignoreCase"]) {
      this.input(name).onchange = () => {
        if (this.info || this.pending) void this.run();
      };
    }
    this.input("compact").onchange = () => {
      if (!this.info) return;
      const row = this.list.current;
      const block = this.info.blocks ? row?.block ?? Math.min(row?.before ?? 0, this.info.blocks - 1) : null;
      this.list.reset(this.info, this.compact, block);
    };
    const block = this.input("block");
    block.onfocus = () => block.select();
    block.onblur = () => this.sync();
    block.onkeydown = e => {
      if (e.key !== "Enter" || e.isComposing || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      const n = Number(block.value);
      if (Number.isInteger(n) && n >= 1 && n <= (this.info?.blocks ?? 0)) {
        this.el(".cmp-list").focus();
        this.list.go(n - 1);
        this.describe();
      } else this.tell("请输入差异范围内的序号", true);
    };
    root.oncancel = e => { e.preventDefault(); this.close(); };
    root.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") this.close();
      else if (e.key === "F3" && !e.ctrlKey && !e.metaKey && !e.altKey) this.list.step(e.shiftKey ? -1 : 1);
      else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void this.run();
      else return;
      e.preventDefault();
    };
    document.body.append(root);
    root.showModal();
    this.prepare();
    if (left && right) this.el(".cmp-list").focus();
    else this.action(left ? "open-right" : "open-left").focus();
  }

  private el(selector: string): HTMLElement { return this.root.querySelector(selector)!; }
  private action(name: string): HTMLButtonElement { return this.root.querySelector(`[data-act=${name}]`)!; }
  private input(name: string): HTMLInputElement { return this.root.querySelector(`input[name=${name}]`)!; }
  private range(side: Side): HTMLInputElement { return this.input(`${side}-range`); }
  private select(side: Side): HTMLSelectElement { return this.root.querySelector(`select[name=${side}]`)!; }
  private source(side: Side): CompareSource | undefined { return this.sources.find(s => s.key === this.select(side).value); }
  private get compact(): boolean { return this.input("compact").checked; }

  close(): void {
    if (!this.root.isConnected) return;
    this.dismissMerge();
    this.pending?.abort();
    if (this.info) release(this.info.sessionId);
    this.list.destroy();
    this.root.close();
    this.root.remove();
    this.host.closed();
  }

  invalidate(id: number): void {
    if (!this.root.isConnected) return;
    const affected = sides.some(side => this.source(side)?.id === id);
    this.fill(this.host.sources(), { left: this.select("left").value, right: this.select("right").value });
    if (!affected) return;
    this.updateChoices();
    this.reset("原文已变化，请确认范围后重新对比", true);
  }

  /** A delayed watcher event may describe the version we just opened.
   * Recheck that session before discarding a user's selection. An in-flight
   * scan already verifies its disk version before returning any results. */
  diskChanged(id: number): void {
    const info = this.info;
    if (info && sides.some(side => this.pair?.[side].id === id && this.pair[side].saved)) {
      void this.verify(info);
    }
  }

  private async verify(info: CompareInfo): Promise<boolean> {
    try {
      await compareVerify(info.sessionId);
      return this.info === info && this.valid();
    } catch (e) {
      if (this.info === info && this.root.isConnected) this.reset(message(e), true);
      return false;
    }
  }

  private valid(): boolean {
    if (!this.pair || !this.root.isConnected) return false;
    const current = this.host.sources();
    for (const side of sides) {
      const s = this.pair[side];
      if (!sameSource(s, current.find(c => c.key === s.key))) {
        this.invalidate(s.id);
        return false;
      }
    }
    return true;
  }

  private fill(sources: CompareSource[], keys: Record<Side, string>): void {
    this.sources = sources;
    for (const side of sides) {
      const select = this.select(side);
      select.replaceChildren(new Option("选择已打开的文档", ""));
      for (const s of sources) {
        const option = new Option(s.label, s.key);
        option.title = s.path;
        select.append(option);
      }
      select.value = sources.some(s => s.key === keys[side]) ? keys[side] : "";
    }
  }

  private async open(side: Side): Promise<void> {
    if (this.picking || this.pending) return;
    this.picking = true;
    this.sync();
    try {
      const id = await this.host.open();
      if (id === undefined || !this.root.isConnected) return;
      const keys = { left: this.select("left").value, right: this.select("right").value };
      keys[side] = String(id);
      this.fill(this.host.sources(), keys);
      this.range(side).value = "";
      this.picking = false;
      this.prepare();
    } catch (e) {
      if (this.root.isConnected) this.tell(message(e), true);
    } finally {
      this.picking = false;
      if (this.root.isConnected) this.sync();
    }
  }

  private prepare(): void {
    this.updateChoices();
    if (!this.source("left") || !this.source("right")) return this.reset();
    if (sides.some(side => this.source(side)?.large && !this.range(side).value)) {
      for (const side of sides) if (!this.range(side).value) this.range(side).value = "1:10000";
      return this.reset("文件较大，已填入前 10,000 行。可分别调整范围后按“对比”");
    }
    void this.run();
  }

  private updateChoices(): void {
    for (const side of sides) {
      const value = this.source(side);
      this.select(side).title = value?.path ?? "";
      this.action(`selected-${side}`).hidden = !value?.selected;
    }
  }

  private dismissMerge(): void {
    if (this.picking) document.querySelector<HTMLDialogElement>("dialog.cmp-merge[open]")?.close();
  }

  private reset(note?: string, error = false): void {
    this.dismissMerge();
    this.pending?.abort();
    this.pending = undefined;
    if (this.info) release(this.info.sessionId);
    this.info = undefined;
    this.checks.clear();
    this.pair = undefined;
    this.el(".cmp-totals").textContent = "";
    this.list.reset();
    this.tell(note ?? "每侧最多 100 万行、64 MiB 解码文本。行范围含首尾，留空对比全文。", error);
  }

  private tell(note: string, error = false): void {
    const status = this.el(".cmp-status");
    status.textContent = note;
    status.classList.toggle("error", error);
  }

  private stop(): void {
    if (!this.info) return this.reset("已停止对比");
    this.pending?.abort();
    this.pending = undefined;
    this.sync();
    this.tell("已请求停止导出");
  }

  private progress(p: CompareProgress): void {
    if (p.stage === "align") this.tell("正在对齐相同的行…");
    else if (p.stage === "output") this.tell("正在生成统一差异…");
    else this.tell(`正在读取${p.stage === "left" ? "左" : "右"}侧 · ${p.lines.toLocaleString()} 行`);
  }

  private async run(): Promise<void> {
    if (this.picking || (this.pending && this.info)) return;
    const left = this.source("left"), right = this.source("right");
    if (!left || !right) return this.reset("请选择要对比的两份文档");
    this.reset();
    this.pair = { left, right };
    if (!this.valid()) return;
    const job = this.pending = new AbortController();
    this.sync();
    this.tell("正在准备文档…");
    try {
      const prepare = (side: Side) => {
        try { return prepareSide(this.pair![side], this.range(side).value); }
        catch (e) { throw new Error((side === "left" ? "左侧" : "右侧") + message(e)); }
      };
      const info = await compareOpen({
        left: prepare("left"), right: prepare("right"), ignoreCase: this.input("ignoreCase").checked,
        ignoreSpace: this.input("ignoreSpace").checked,
      }, p => this.progress(p), job.signal);
      if (job.signal.aborted || !this.valid()) { release(info.sessionId); return; }
      this.pending = undefined;
      this.info = info;
      this.list.reset(info, this.compact, info.blocks ? 0 : null);
      this.describe();
    } catch (e) {
      if (!job.signal.aborted && this.root.isConnected) this.reset(message(e), true);
    }
  }

  private describe(): void {
    const s = this.info;
    if (!s) return;
    const stats = this.el(".cmp-totals");
    stats.replaceChildren();
    for (const [label, count] of [["新增", s.inserted], ["删除", s.deleted], ["修改", s.modified]] as const) {
      const item = document.createElement("span");
      item.textContent = `${label} ${count.toLocaleString()}`;
      stats.append(item);
    }
    const note = [`左 ${s.leftLines.toLocaleString()} 行 · 右 ${s.rightLines.toLocaleString()} 行`];
    if (s.ignored) note.push(`已忽略 ${s.ignored.toLocaleString()} 行差别`);
    if (s.coarse) note.push("密集改动已整段列出，可缩小范围再比");
    else if (s.blocks) note.push("F3 切换差异 · 双击或回车定位原文");
    else note.push("所选范围内无差异");
    if (sides.some(side => this.pair?.[side].saved)) {
      note.push("磁盘侧按当前编码读取，合并只修改编辑器");
    }
    this.tell(note.join(" · "));
  }

  private sync(): void {
    const pending = !!this.pending;
    const locked = this.picking || (pending && !!this.info);
    const s = this.info;
    const row = this.list.current;
    const canRun = !!this.source("left") && !!this.source("right");
    // Hiding or disabling the focused button sends keyboard events to the
    // document body in WebView2. Keep navigation and Escape inside the modal.
    const focus = document.activeElement;
    if ((focus === this.action("stop") && !pending) ||
        (focus === this.action("run") && pending) ||
        (focus instanceof HTMLButtonElement && this.root.contains(focus) && (locked || this.picking))) {
      this.el(".cmp-list").focus({ preventScroll: true });
    }
    for (const side of sides) {
      this.select(side).disabled = locked;
      this.range(side).disabled = locked;
      this.action(`open-${side}`).disabled = this.picking || pending;
      this.action(`selected-${side}`).disabled = locked;
      this.action(side).disabled = locked || !row?.[side] || !!this.pair?.[side].saved;
      this.action(side).title = this.pair?.[side].saved ? "磁盘版本没有独立标签" : "";
    }
    this.input("ignoreCase").disabled = this.input("ignoreSpace").disabled = locked;
    this.action("run").hidden = pending;
    this.action("run").disabled = this.picking || !canRun;
    this.action("stop").hidden = !pending;
    this.action("swap").disabled = locked || !canRun;
    for (const key of ["prev", "next"]) this.action(key).disabled = !s?.blocks;
    for (const key of ["copy", "export"]) this.action(key).disabled = !s?.blocks || pending || this.picking;
    const writable = !!s?.blocks && (!!this.destination("left") || !!this.destination("right"));
    this.el(".cmp-merge-tools").hidden = !writable;
    this.input("checked").disabled = locked || row?.block == null;
    this.input("checked").checked = row?.block != null && this.checks.has(row.block);
    this.action("all").disabled = locked;
    this.action("all").textContent = this.checks.size ? "清空" : "全选";
    this.action("merge").textContent = this.checks.size ? `合并 ${this.checks.size} 处…` : "合并此处…";
    this.action("merge").disabled = locked || (!this.checks.size && row?.block == null);
    this.input("context").disabled = locked;
    const block = this.input("block");
    block.disabled = !s?.blocks;
    if (document.activeElement !== block) block.value = row?.block != null ? String(row.block + 1) : "";
    this.el(".cmp-count").textContent = `/ ${(s?.blocks ?? 0).toLocaleString()} 处`;
    const empty = this.el(".cmp-empty");
    empty.hidden = !!s && !!(this.compact ? s.changedRows : s.rows);
    empty.textContent = s ? "所选范围内无差异" : pending ? "正在对比…" :
      !canRun ? "从标签中选择文档，或打开另一份文件" : "按 Ctrl+Enter 开始对比";
    const detail = this.el(".cmp-detail");
    detail.hidden = !row;
    if (row && this.lastDetail !== row) {
      for (const [i, side] of sides.entries()) {
        const el = detail.children[i] as HTMLElement;
        const value = row[side];
        el.replaceChildren();
        if (value) appendExcerpt(el, value);
        else el.textContent = "—";
      }
      detail.scrollTop = 0;
    }
    this.lastDetail = row;
  }

  private reveal(side: Side): void {
    const cell = this.list.current?.[side], source = this.pair?.[side];
    if (!cell || !source || this.picking || this.pending || !this.valid()) return;
    if (source.saved) return this.tell("磁盘版本没有独立标签，请切换到编辑中的版本后定位");
    this.close();
    this.host.reveal(source.id, cell.line, cell.column, cell.mark ? cell.mark[1] - cell.mark[0] : 0);
  }

  private destination(side: Side) {
    const s = this.pair?.[side];
    return s && !s.saved ? target(this.host.editor(s.id)) : undefined;
  }

  private check(index: number): void {
    if (!this.info || index < 0 || index >= this.info.blocks || this.pending || this.picking ||
        this.el(".cmp-merge-tools").hidden) return;
    if (this.checks.has(index)) this.checks.delete(index);
    else if (this.checks.size < MAX_MERGE) this.checks.add(index);
    else { this.sync(); return this.tell("一次最多合并 10,000 处差异，请分批勾选", true); }
    this.list.paintChecks();
    this.sync();
  }

  private checkAll(): void {
    if (!this.info || this.pending || this.picking) return;
    if (this.checks.size) this.checks.clear();
    else {
      if (this.info.blocks > MAX_MERGE) return this.tell("差异超过 10,000 处，请缩小范围或分批勾选", true);
      for (let i = 0; i < this.info.blocks; i++) this.checks.add(i);
    }
    this.list.paintChecks();
    this.sync();
  }

  private async merge(): Promise<void> {
    if (this.picking || this.pending || !this.info || !this.pair || !this.valid()) return;
    const info = this.info;
    const pair = this.pair;
    const current = this.list.current?.block;
    const checked = this.checks.size > 0;
    const indices = checked ? [...this.checks].sort((a, b) => a - b) : current != null ? [current] : [];
    if (!indices.length) return;
    const targets = { left: this.destination("left"), right: this.destination("right") };
    if (!targets.left && !targets.right) return this.tell("请在一侧选择可编辑的文档", true);
    this.picking = true;
    this.sync();
    this.tell("正在核对完整差异…");
    try {
      const blocks = await compareBlocks(info.sessionId, indices);
      if (this.info !== info || !this.valid()) return;
      if (blocks.length !== indices.length) throw new Error("差异数据不完整，请重新对比");
      const dest = await chooseDestination(pair, targets, blocks, checked);
      if (this.info !== info || !this.valid()) return;
      if (dest === "cancel") return this.describe();
      this.tell("正在核对合并前的文档版本…");
      if (!await this.verify(info) || this.info !== info || !this.valid()) return;
      const editor = targets[dest];
      if (!editor || this.destination(dest)?.view !== editor.view) throw new Error("目标文档已关闭或只读");
      const edits = applyMerge(editor, dest, blocks);
      this.close();
      this.host.merged(pair[dest].id, edits);
    } catch (e) {
      if (this.root.isConnected && this.info === info) this.tell(message(e), true);
    } finally {
      this.picking = false;
      if (this.root.isConnected) this.sync();
    }
  }

  private async output(file: boolean): Promise<void> {
    if (this.picking || this.pending || !this.info?.blocks || !this.valid()) return;
    const context = this.input("context").valueAsNumber;
    if (!Number.isInteger(context) || context < 0 || context > 1000) return this.tell("上下文应为 0 到 1000 行", true);
    const job = this.pending = new AbortController();
    const info = this.info;
    this.sync();
    try {
      const path = file ? await save({ defaultPath: this.pair!.right.name + ".diff",
        filters: [{ name: "统一差异", extensions: ["diff", "patch"] }] }) : null;
      if (job.signal.aborted || (file && !path) || !this.valid()) return;
      const text = await compareOutput(info.sessionId, path, context, p => this.progress(p), job.signal);
      if (job.signal.aborted || !this.valid()) return;
      if (text !== null) {
        try { await navigator.clipboard.writeText(text); }
        catch { throw new Error("无法写入剪贴板，请改用导出"); }
      }
      if (!job.signal.aborted) this.tell(path ? `已导出统一差异 · ${path}` : "已复制统一差异");
    } catch (e) {
      if (!job.signal.aborted) this.tell(message(e), true);
    } finally {
      if (this.pending === job && this.root.isConnected) { this.pending = undefined; this.sync(); }
    }
  }
}
