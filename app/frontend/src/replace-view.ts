import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ReplaceList } from "./replace-list";
import { applyBatch, checkedDocuments, planBatch, type BatchReceipt, type DocumentPlan, type ReplaceTarget } from "./replace-batch";
import { confirmBatch, ReplaceDocuments } from "./replace-documents";
import { applyReviewed, changePreview, replaceJob, revealChange, selectionInputs } from "./replace-job";
import type { ReplaceOptions, ReplacePlan } from "./replacetools";
import type { TextInput } from "./text-job";
import "./replace-view.css";

interface Host {
  id: number;
  view: EditorView;
  name: string;
  valid(): boolean;
  targets?(): ReplaceTarget[];
  multiple?: boolean;
  applied?(receipt: BatchReceipt): void;
  results?: { count: number; partial: boolean; back(): void };
  closed(): void;
  create(text: string, name: string): Promise<boolean>;
  notify(message: string): void;
}

// Keep only the last executed form in this tab's lifetime. No file contents
// or replacement expressions are written to persistent storage.
const recent = new WeakMap<EditorView, ReplaceOptions>();
const template = `
  <header>
    <strong id="rp-title">查找并替换</strong><span class="rp-file"></span>
    <select name="scope" aria-label="替换范围"><option value="all">全文</option><option value="selection">选区</option></select>
    <button data-act="close" title="关闭（Esc）" aria-label="关闭">×</button>
  </header>
  <div class="rp-origin" hidden>
    <button data-act="back">返回查找结果</button>
    <span></span>
  </div>
  <section class="rp-form">
    <div class="rp-fields">
      <label>查找<textarea name="find" spellcheck="false" rows="2" placeholder="文字或正则表达式"></textarea></label>
      <label>替换为<textarea name="replacement" spellcheck="false" rows="2" placeholder="留空可删除命中内容"></textarea></label>
    </div>
    <div class="rp-controls">
      <label><input type="checkbox" name="regex">正则</label>
      <label><input type="checkbox" name="caseSensitive">区分大小写</label>
      <label><input type="checkbox" name="wholeWord">整词</label>
      <label title="识别反斜杠换行与制表符，正则表达式使用自身转义规则"><input type="checkbox" name="escapes">转义 \\n \\t</label>
      <label title="让 ^ 和 $ 匹配每一行的首尾"><input type="checkbox" name="multiline">逐行锚点</label>
      <label title="允许 ^ 或前瞻等匹配在零宽位置插入文字"><input type="checkbox" name="allowEmpty">允许零宽</label>
      <button data-act="preview" title="预览（Ctrl+Enter）">预览</button>
      <button data-act="stop" hidden>停止</button>
    </div>
  </section>
  <div class="rp-layout">
    <aside class="rp-documents" hidden></aside>
    <div class="rp-review">
  <div class="rp-heading">
    <label><input type="checkbox" name="all" aria-label="勾选全部改动">行:列</label>
    <span>替换前</span><span>替换后</span>
  </div>
  <div class="rp-body">
    <div class="rp-list" role="listbox" aria-label="待替换内容，空格勾选，回车回到原文" aria-multiselectable="true" tabindex="0"></div>
    <div class="rp-empty"></div>
  </div>
  <div class="rp-detail" hidden><code dir="auto"></code><code dir="auto"></code></div>
    </div>
  </div>
  <div class="rp-status" role="status"></div>
  <footer>
    <button data-act="invert">反选</button>
    <button data-act="reveal" title="关闭预览并定位当前匹配">回到原文</button>
    <span class="rp-count"></span>
    <button data-act="draft" title="将应用勾选改动后的全文放入新文档，保留原文">生成副本</button>
    <button data-act="apply" class="rp-primary">替换勾选项</button>
  </footer>`;

export class ReplaceDialog {
  readonly id: number;
  private readonly doc: Text;
  private readonly selected: TextInput[];
  private readonly root = document.createElement("dialog");
  private readonly list: ReplaceList;
  private plan?: ReplacePlan;
  private signature = "";
  private pending?: AbortController;
  private stale = false;
  private creating = false;
  private detail?: object;
  private documents?: ReplaceDocuments;
  private applying = false;

  constructor(private host: Host, seed?: ReplaceOptions, scopeInput?: TextInput[]) {
    this.id = host.id;
    this.doc = host.view.state.doc;
    this.selected = scopeInput ?? selectionInputs(host.view.state);
    const root = this.root;
    root.id = "rp-modal";
    root.className = "rp-dialog";
    root.setAttribute("aria-labelledby", "rp-title");
    root.innerHTML = template;
    this.el(".rp-file").textContent = host.name;
    this.el(".rp-file").title = host.name;
    const scope = this.scope;
    if (this.selected.length) {
      scope.options[1].textContent = `仅选区（${this.selected.length} 段）`;
      if (!seed || scopeInput) scope.value = "selection";
    } else scope.options[1].disabled = true;
    if (host.results) {
      scope.replaceChildren(new Option("仅结果行", "tabs"));
      this.el(".rp-origin").hidden = false;
      this.action("back").onclick = () => { this.close(); host.results?.back(); };
    } else if (host.targets) {
      scope.add(new Option("多个文档…", "tabs"));
      if (host.multiple) scope.value = "tabs";
    }
    const initial = seed ?? recent.get(host.view);
    if (initial) {
      this.area("find").value = initial.find;
      this.area("replacement").value = initial.replacement;
      this.field("regex").checked = initial.mode === "regex";
      for (const name of ["caseSensitive", "wholeWord", "escapes", "multiline", "allowEmpty"] as const) {
        this.field(name).checked = !!initial[name];
      }
    }
    this.list = new ReplaceList(this.el(".rp-list"), this.doc, () => this.sync(), () => this.reveal());
    this.el(".rp-form").oninput = () => this.reset();
    scope.onchange = () => this.reset();
    this.field("all").onchange = () => this.list.checkAll(this.field("all").checked);
    this.action("invert").onclick = () => this.list.invert();
    this.action("close").onclick = () => this.close();
    this.action("preview").onclick = () => void this.preview();
    this.action("stop").onclick = () => this.reset("已停止，原文保持不变");
    this.action("reveal").onclick = () => this.reveal();
    this.action("apply").onclick = () => void this.apply();
    this.action("draft").onclick = () => void this.draft();
    root.oncancel = e => { e.preventDefault(); this.close(); };
    root.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") this.close();
      else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void this.preview();
      else return;
      e.preventDefault();
    };
    document.body.append(root);
    root.showModal();
    this.reset();
    this.area("find").focus();
    this.area("find").select();
  }

  private el(selector: string): HTMLElement { return this.root.querySelector(selector)!; }
  private action(name: string): HTMLButtonElement { return this.root.querySelector(`[data-act=${name}]`)!; }
  private field(name: string): HTMLInputElement { return this.root.querySelector(`input[name=${name}]`)!; }
  private area(name: string): HTMLTextAreaElement { return this.root.querySelector(`textarea[name=${name}]`)!; }
  private get scope(): HTMLSelectElement { return this.root.querySelector("select")!; }

  close(): void {
    if (!this.root.isConnected) return;
    this.pending?.abort();
    this.pending = undefined;
    this.list.destroy();
    this.root.close();
    this.root.remove();
    this.host.closed();
  }

  invalidate(id = this.id): void {
    if (this.applying) return;
    if (id !== this.id) {
      if (this.documents?.targets.some(t => t.id === id) && (this.documents.picked.has(id) || !this.plan && !this.pending)) {
        const previous = this.documents.picked;
        this.documents = undefined;
        this.reset("有文档发生变化，请核对勾选范围并重新预览", true, previous);
      }
      return;
    }
    this.stale = true;
    this.reset("原文已变化，请关闭并重新打开替换预览", true);
  }

  private valid(): boolean {
    if (!this.root.isConnected || this.stale) return false;
    if (this.host.valid() && this.host.view.state.doc === this.doc && !this.host.view.state.readOnly) return true;
    this.invalidate();
    return false;
  }

  private options(): ReplaceOptions {
    const regex = this.field("regex").checked;
    return {
      find: this.area("find").value, replacement: this.area("replacement").value,
      mode: regex ? "regex" : "literal", caseSensitive: this.field("caseSensitive").checked,
      wholeWord: this.field("wholeWord").checked, escapes: this.field("escapes").checked,
      multiline: regex && this.field("multiline").checked, allowEmpty: regex && this.field("allowEmpty").checked,
    };
  }

  private reset(note?: string, error = false, previous?: ReadonlySet<number>): void {
    this.pending?.abort();
    this.pending = undefined;
    this.plan = undefined;
    this.signature = "";
    if (this.host.results) this.scope.value = "tabs";
    const multiple = !!this.host.targets && this.scope.value === "tabs";
    const box = this.el(".rp-documents");
    this.root.classList.toggle("rp-multi", multiple);
    box.hidden = !multiple;
    if (multiple && !this.documents) {
      const targets = this.host.targets!();
      this.documents = new ReplaceDocuments(box, this.host.results ? targets.filter(t => t.lines?.length) : targets, () => this.sync(),
        item => this.showDocument(item), () => this.refreshDocuments(), previous);
    } else if (multiple) this.documents?.reset();
    else { this.documents = undefined; box.replaceChildren(); }
    this.el(".rp-file").textContent = this.host.results ? "按原文行号逐行查找" :
      multiple ? "仅可编辑文档 · 排除录宏和读写中的标签" : this.host.name;
    this.el(".rp-file").title = this.el(".rp-file").textContent ?? "";
    this.action("draft").hidden = multiple;
    this.action("invert").textContent = multiple ? "反选本篇" : "反选";
    this.field("all").setAttribute("aria-label", multiple ? "勾选本篇全部改动" : "勾选全部改动");
    this.list.load([], this.doc);
    const regex = this.field("regex").checked;
    for (const key of ["multiline", "allowEmpty"]) this.field(key).parentElement!.hidden = !regex;
    this.tell(note ?? (regex ? "支持 $1、$<名称>、$&、$$ · 空匹配默认跳过"
      : "可直接粘贴多行 · Ctrl+Enter 预览 · 留空替换为删除"), error);
  }

  private refreshDocuments(): void {
    const previous = this.documents?.picked;
    this.documents = undefined;
    this.reset(undefined, false, previous);
  }

  private showDocument(item: DocumentPlan): void {
    this.plan = item.plan;
    this.el(".rp-file").textContent = this.el(".rp-file").title = item.target.title;
    this.list.load(item.plan.changes, item.doc, item.checks, item.position);
  }

  private tell(note: string, error = false): void {
    const status = this.el(".rp-status");
    status.textContent = note;
    status.classList.toggle("error", error);
  }

  private sync(): void {
    const { selected, length, current } = this.list;
    const busy = !!this.pending;
    const locked = this.stale || this.creating;
    const documents = this.documents;
    const active = documents?.active;
    if (active) {
      active.selected = selected;
      active.position = this.list.position;
    }
    const counts = documents?.refresh();
    this.el(".rp-documents").inert = locked || busy;
    this.el(".rp-form").inert = locked;
    this.scope.disabled = locked || !!this.host.results;
    if (this.host.results && documents) {
      const { count, partial } = this.host.results;
      const selectedLines = documents.selection.reduce((n, t) => n + t.lines!.length, 0);
      const skipped = count - documents.targets.reduce((n, t) => n + t.lines!.length, 0);
      const parts = [`仅在 ${selectedLines.toLocaleString()} 行内重新查找全部匹配`];
      if (skipped) parts.push(`跳过 ${skipped.toLocaleString()} 行，只读、忙碌或已过期`);
      if (partial) parts.push("上次查找不完整，仅含已列出的结果行");
      if (this.field("regex").checked) parts.push("替换使用 JavaScript 正则，语法和匹配结果可能不同");
      const note = parts.join(" · ");
      const origin = this.el(".rp-origin span");
      if (origin.textContent !== note) origin.textContent = note;
      this.action("back").disabled = this.creating;
    }
    this.el(".rp-list").inert = locked;
    this.action("preview").hidden = busy;
    this.action("preview").disabled = locked || !this.area("find").value || documents?.picked.size === 0;
    this.action("preview").textContent = documents ? "预览 " + documents.picked.size + " 份" : "预览";
    this.action("stop").hidden = !busy;
    const all = this.field("all");
    all.indeterminate = !!selected && selected < length;
    all.checked = !!length && length === selected;
    all.disabled = locked || !length;
    this.action("invert").disabled = locked || !length;
    this.action("reveal").disabled = locked || !current;
    this.action("draft").disabled = locked || !!documents || !selected;
    this.action("apply").disabled = locked || (documents ? !active || !counts?.selected : !selected);
    this.action("apply").textContent = documents ? "核对并替换…" : "替换勾选项";
    this.el(".rp-count").textContent = counts
      ? active ? `${counts.files} 份 · 已勾选 ${counts.selected.toLocaleString()} / ${counts.total.toLocaleString()} 处`
        : `已选择 ${counts.files} / ${counts.total} 份文档`
      : length ? `已勾选 ${selected.toLocaleString()} / ${length.toLocaleString()} 处` : "";
    const empty = this.el(".rp-empty");
    empty.hidden = !!length;
    empty.textContent = this.stale ? "请重新预览" : busy ? "正在查找…" :
      this.plan ? (this.plan.matches ? "替换前后相同，无需更改" : "没有可替换的匹配") : "预览后可逐条勾选改动";
    const detail = this.el(".rp-detail");
    detail.hidden = !current;
    if (current && this.detail !== current) {
      const info = changePreview(active?.doc ?? this.doc, current, 2048, 0);
      detail.children[0].textContent = info.removed || "（空位置）";
      detail.children[1].textContent = info.added || "（删除）";
      detail.scrollTop = 0;
    }
    this.detail = current;
  }

  private formKey(): string { return JSON.stringify([this.options(), this.scope.value]); }

  private async preview(): Promise<void> {
    if (this.pending || this.creating || !this.valid()) return;
    this.reset();
    const options = this.options();
    if (!options.find) { this.tell("请填写查找内容", true); this.area("find").focus(); return; }
    const input = this.scope.value === "selection" ? this.selected : [{ doc: this.doc, from: 0, to: this.doc.length }];
    const controller = this.pending = new AbortController();
    const signature = this.formKey();
    recent.set(this.host.view, options);
    this.sync();
    try {
      const documents = this.documents;
      if (documents) {
        const targets = documents.selection;
        const plans = await planBatch(targets, options, controller.signal, (target, index, sent, total) => {
          const phase = sent < total ? `正在准备 ${Math.floor(sent / total * 100)}%` : "正在匹配，可随时停止";
          this.tell(`${index + 1} / ${targets.length} · ${target.name} · ${phase}`);
        });
        if (controller.signal.aborted || !this.valid()) return;
        if (signature !== this.formKey()) return this.reset("条件已变化，请重新预览");
        this.pending = undefined;
        this.signature = signature;
        documents.review(plans);
        const sum = (key: "matches" | "skipped" | "unchanged") => plans.reduce((n, item) => n + item.plan[key], 0);
        const parts = [`匹配 ${sum("matches").toLocaleString()} 处`];
        if (sum("skipped")) parts.push(`跳过 ${sum("skipped").toLocaleString()} 处零宽匹配`);
        if (sum("unchanged")) parts.push(`${sum("unchanged").toLocaleString()} 处内容相同`);
        if (plans.some(p => p.selected)) parts.push("点文件名核对 · 空格勾选 · 各文档可单独撤销");
        this.tell(parts.join(" · "));
        return;
      }
      const plan = await replaceJob(input, options, controller.signal, (sent, total) => {
        this.tell(sent < total ? `正在准备 ${Math.floor(sent / total * 100)}%` : "正在匹配，可随时停止");
      });
      if (controller.signal.aborted || !this.valid()) return;
      if (signature !== this.formKey()) return this.reset("条件已变化，请重新预览");
      this.pending = undefined;
      this.plan = plan;
      this.signature = signature;
      this.list.load(plan.changes);
      const parts = [`匹配 ${plan.matches.toLocaleString()} 处`];
      if (plan.skipped) parts.push(`已跳过 ${plan.skipped.toLocaleString()} 处零宽匹配`);
      if (plan.unchanged) parts.push(`${plan.unchanged.toLocaleString()} 处内容相同`);
      if (plan.changes.length) parts.push("空格勾选 · Shift 连选 · 回车定位");
      this.tell(parts.join(" · "));
    } catch (e) {
      if (!controller.signal.aborted && this.valid()) this.reset(e instanceof Error ? e.message : String(e), true);
    }
  }

  private reviewed(): boolean {
    if (!this.valid() || !this.plan || this.pending || this.creating) return false;
    if (this.signature === this.formKey()) return true;
    this.reset("条件已变化，请重新预览", true);
    return false;
  }

  private reveal(): void {
    const row = this.list.current;
    if (!row || !this.reviewed()) return;
    const active = this.documents?.active;
    if (active && (!active.target.current() || active.target.view.state.doc !== active.doc)) {
      this.reset("原文已变化，请重新预览", true);
      return;
    }
    this.close();
    active?.target.activate();
    revealChange(active?.target.view ?? this.host.view, row);
  }

  private async apply(): Promise<void> {
    if (!this.reviewed()) return;
    const documents = this.documents;
    if (documents?.plans) {
      const items = checkedDocuments(documents.plans);
      if (!items.length) return;
      this.creating = true;
      this.sync();
      try {
        const choice = await confirmBatch(items);
        if (choice !== "apply" || !this.valid() || documents !== this.documents || !this.plan ||
            this.signature !== this.formKey()) return;
        this.applying = true;
        const receipt = applyBatch(items);
        this.host.applied?.(receipt);
        this.close();
        this.host.view.focus();
        const count = items.reduce((n, item) => n + item.changes.length, 0);
        this.host.notify(`已替换 ${items.length} 份文档中的 ${count.toLocaleString()} 处，尚未写盘。可在命令面板撤销上次多文档替换`);
      } catch (e) {
        if (this.root.isConnected) this.reset(e instanceof Error ? e.message : String(e), true);
      } finally {
        this.creating = this.applying = false;
        if (this.root.isConnected) this.sync();
      }
      return;
    }
    if (!this.list.selected) return;
    const changes = this.list.chosen();
    try {
      applyReviewed(this.host.view, this.doc, changes);
      this.close();
      this.host.view.focus();
      this.host.notify(`已替换 ${changes.length.toLocaleString()} 处，可一步撤销`);
    } catch (e) { this.tell(e instanceof Error ? e.message : String(e), true); }
  }

  private async draft(): Promise<void> {
    if (this.documents || !this.reviewed() || !this.list.selected) return;
    this.creating = true;
    this.sync();
    try {
      const changes = this.host.view.state.changes(this.list.chosen());
      const max = 16 * 1024 * 1024;
      const large = () => new Error("生成副本限 16 MiB，可在原文替换后另存为");
      if (changes.newLength > max) throw large();
      const text = changes.apply(this.doc).toString();
      if (new TextEncoder().encode(text).length > max) throw large();
      const name = this.host.name;
      const dot = name.lastIndexOf(".");
      const copy = dot > 0 ? name.slice(0, dot) + "-替换" + name.slice(dot) : name + "-替换.txt";
      if (await this.host.create(text, copy)) this.close();
      else this.tell("创建副本失败，原文保持不变", true);
    } catch (e) {
      if (this.valid()) this.tell(e instanceof Error ? e.message : String(e), true);
    } finally {
      this.creating = false;
      if (this.root.isConnected) this.sync();
    }
  }
}
