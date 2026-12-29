import { open, save } from "@tauri-apps/plugin-dialog";
import { ENCODINGS } from "./encoding-menu";
import { fifRun, IpcError, type FifHit, type FifRequest, type FifStats } from "./ipc";
import { humanSize } from "./recovery";
import { containingFolder, FindResults, formatHit } from "./findresults";
import { inScope, scopeNames, searchTabs, type TabScope, type TabSearch } from "./findtabs";
import { foundLines, type FoundLines } from "./find-lines";
import "./findfiles.css";

interface Host {
  tabs?: TabSearch;
  replace?(range: FoundLines): Promise<boolean>;
  marks?: import("./find-result-marks").LookupMarks;
  extract?: import("./find-extract").LookupSource;
  currentPath(): string;
  reveal(hit: FifHit): Promise<boolean>;
  create(text: string, name: string): Promise<boolean>;
  copy(text: string): Promise<void>;
}

const count = (n: number) => n.toLocaleString();
const message = (e: unknown) => e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);

export class FindFiles {
  private readonly dialog = document.createElement("dialog");
  private readonly get = <T extends HTMLElement = HTMLElement>(q: string): T => this.dialog.querySelector<T>(q)!;
  private readonly input = (key: string) => this.get<HTMLInputElement>(`[data-key="${key}"]`);
  private readonly button = (act: string) => this.get<HTMLButtonElement>(`[data-act="${act}"]`);
  private readonly results: FindResults;
  private task?: AbortController;
  private opening = false;
  private visited?: FifHit;
  private last?: FifRequest;
  private lastScope?: TabScope;
  private partial = false;
  private description = "";

  constructor(private host: Host) {
    const d = this.dialog;
    d.id = "fif-modal";
    d.className = "ff";
    d.setAttribute("aria-labelledby", "ff-title");
    d.innerHTML = `
      <header>
        <strong id="ff-title">在文件中查找</strong><span>每行显示首处匹配</span>
        <button type="button" data-act="close" title="关闭并保留结果（Esc）" aria-label="关闭">×</button>
      </header>
      <form>
        <fieldset>
          <div class="ff-line ff-scope">
            <select data-key="scope" aria-label="查找范围">
              <option value="">磁盘目录</option>
              <option value="open">已打开文档</option>
              <option value="unsaved">仅未保存</option>
              <option value="monitors">监控日志</option>
            </select>
            <div class="ff-line ff-directory">
              <input type="text" id="ff-root" data-key="root" placeholder="选择或输入目录" aria-label="目录" spellcheck="false" required>
              <button type="button" data-act="current">当前目录</button>
              <button type="button" data-act="browse">浏览…</button>
            </div>
            <span class="ff-tab-hint" hidden></span>
          </div>
          <div class="ff-line">
            <label for="ff-pattern">查找</label>
            <input type="text" id="ff-pattern" data-key="pattern" placeholder="查找内容" spellcheck="false" required>
            <button data-act="run" type="submit">查找</button>
          </div>
          <div class="ff-flags">
            <label><input type="checkbox" data-key="regex">正则</label>
            <label><input type="checkbox" data-key="case">区分大小写</label>
            <label><input type="checkbox" data-key="word">整词</label>
            <label><input type="checkbox" data-key="recursive" checked>子目录</label>
            <label title="包含以点开头的子目录，始终忽略 .git、target、node_modules 和链接"><input type="checkbox" data-key="hidden">点目录</label>
            <select data-key="encoding" aria-label="文件编码"><option value="">自动识别编码</option></select>
          </div>
          <div class="ff-masks">
            <label>包含<input type="text" data-key="include" placeholder="全部文件，如 *.log;*.txt" spellcheck="false"></label>
            <label>排除<input type="text" data-key="exclude" placeholder="如 backup;*_bak.*" spellcheck="false"></label>
          </div>
          <div class="ff-limits">
            <label>结果上限<select data-key="limit">
              <option value="1000">1,000 行</option><option value="10000" selected>10,000 行</option>
              <option value="50000">50,000 行</option><option value="0">只计数</option>
            </select></label>
            <label>单文件<input type="number" placeholder="不限" min="1" step="1" max="8796093022207" data-key="size">MiB</label>
            <span title="文件名忽略大小写，带斜线的路径从所选目录开始匹配。* 和 ? 不跨目录，**/ 匹配任意层目录。">用分号分隔，支持 *、? 和 **/</span>
          </div>
        </fieldset>
      </form>
      <div class="ff-state" role="status">
        <span class="ff-status"></span><span class="ff-scanning"></span>
        <button data-act="cancel" hidden>停止</button>
      </div>
      <details hidden><summary></summary><pre></pre></details>
      <div class="ff-notice" role="status" hidden></div>
      <div class="ff-tools">
        <input type="search" data-key="narrow" placeholder="筛选路径或预览文字" aria-label="在结果中筛选" spellcheck="false">
        <span class="ff-counter"></span>
        <button data-act="prev" title="上一处（Shift+F4）" aria-label="上一处">↑</button>
        <button data-act="next" title="下一处（F4）" aria-label="下一处">↓</button>
        <button data-act="open" title="打开所选位置（Enter）">打开</button>
      </div>
      <div class="ff-body">
        <div class="ff-list" role="listbox" aria-label="查找结果" tabindex="0"></div>
        <div class="ff-empty"></div>
      </div>
      <footer>
        <span title="关闭窗口后仍可用“在文件中查找”返回">单击打开原文，Esc 保留结果</span>
        <button data-act="copy" title="复制所选路径、行列和预览（Ctrl+C）">复制所选</button>
        <button data-act="path">复制路径</button>
        <button data-act="all" title="复制筛选后的全部结果，含文件名、行列和预览">复制清单</button>
        <button data-act="draft" title="把筛选后的结果清单放入新文档">新建清单</button>
        <button data-act="extract" hidden>提取原文…</button>
        <button data-act="marks" hidden>结果行书签…</button>
        <button data-act="replace" hidden>在结果行中替换…</button>
        <button data-act="clear">清空结果</button>
      </footer>
      <div class="ff-menu" hidden>
        <button data-act="context-open">打开并定位</button>
        <button data-act="context-path">复制完整路径</button>
        <button data-act="context-copy">复制命中行预览</button>
      </div>`;
    for (const opt of ENCODINGS) {
      this.get<HTMLSelectElement>('[data-key="encoding"]').add(new Option(opt.display, opt.label));
    }
    this.results = new FindResults(
      this.get(".ff-list"), () => this.sync(), () => void this.reveal(),
      e => this.menu(e), () => void this.share("copy"), hit => this.usable(hit),
    );
    const menu = this.get(".ff-menu");
    d.addEventListener("pointerdown", e => {
      if (!menu.contains(e.target as Node)) menu.hidden = true;
    });
    d.addEventListener("click", e => {
      const action = (e.target as Element).closest<HTMLButtonElement>("button")?.dataset.act;
      if (!action) return;
      menu.hidden = true;
      switch (action.replace("context-", "")) {
        case "close": this.hide(); break;
        case "cancel": this.stop(); break;
        case "browse": void this.browse(); break;
        case "current": this.input("root").value = containingFolder(host.currentPath()); break;
        case "clear": this.clear(); break;
        case "replace": void this.replaceRows(); break;
        case "marks": void this.markRows(); break;
        case "extract": void this.extractRows(); break;
        case "prev": this.results.cycle(-1); break;
        case "next": this.results.cycle(1); break;
        case "open": void this.reveal(); break;
        case "path": case "copy": case "all": case "draft":
          void this.share(action.replace("context-", "")); break;
      }
    });
    d.oncancel = e => {
      e.preventDefault();
      if (!menu.hidden) {
        menu.hidden = true;
        this.get(".ff-list").focus();
      } else this.hide();
    };
    d.onkeydown = e => this.key(e);
    this.get<HTMLFormElement>("form").onsubmit = e => { e.preventDefault(); void this.run(); };
    if (!host.tabs) {
      const select = this.get<HTMLSelectElement>('[data-key="scope"]');
      select.length = 1;
      select.disabled = true;
    }
    this.input("scope").onchange = () => this.setScope();
    this.input("narrow").oninput = () => this.results.narrow(this.input("narrow").value);
    this.input("recursive").onchange = () => { this.input("hidden").disabled = !this.input("recursive").checked; };
    this.get("form").oninput = () => this.status();
    this.get("form").onchange = () => this.status();
    d.addEventListener("contextmenu", e => e.stopPropagation());
    this.sync();
    this.status();
  }

  private get scope(): TabScope | undefined {
    return (this.input("scope").value || undefined) as TabScope | undefined;
  }

  private usable(hit: FifHit): boolean {
    return !hit.tab || !!this.host.tabs?.current(hit.tab, hit.line);
  }

  private setScope(): void {
    const scope = this.scope;
    const tabs = this.host.tabs;
    const active = !!scope && !!tabs;
    this.get(".ff-directory").hidden = active;
    this.input("root").required = !active;
    for (const key of ["recursive", "hidden"]) this.input(key).parentElement!.hidden = active;
    this.input("encoding").hidden = active;
    const summary = this.get(".ff-tab-hint");
    summary.hidden = !active;
    if (scope && tabs) {
      const n = inScope(tabs.list(), scope).length;
      const label = scope === "monitors" ? "按各标签编码查找完整日志" : "含草稿和未保存的修改，沿用各标签编码";
      summary.textContent = `${n} 个文档 · ${label}`;
    }
    this.input("exclude").placeholder = active ? "如 *_bak.*" : "如 backup;*_bak.*";
    const hint = this.get(".ff-limits span");
    if (!hint.dataset.default) hint.dataset.default = hint.title;
    hint.title = active ? "只匹配文件名，忽略大小写。单文件上限按磁盘或编辑器 UTF-8 字节计算。" : hint.dataset.default;
    hint.textContent = active ? "按文件名筛选，用分号分隔，支持 * 和 ?" : "用分号分隔，支持 *、? 和 **/";
    this.status();
  }

  show(initial?: string, scope?: TabScope): void {
    const d = this.dialog;
    const folder = containingFolder(this.host.currentPath());
    if (!d.isConnected) document.body.append(d);
    if (!this.task && (!this.input("root").value || (initial && !scope && !this.scope))) {
      this.input("root").value = folder || this.input("root").value;
    }
    this.button("current").disabled = !folder;
    this.button("current").title = folder || "当前文档没有磁盘路径";
    if (initial && !this.task) {
      this.input("pattern").value = initial;
      this.input("regex").checked = false;
    }
    if (!this.task && scope && this.host.tabs) this.input("scope").value = scope;
    this.setScope();
    if (!d.open) d.showModal();
    this.results.refresh();
    this.results.select(this.results.position - 1);
    this.status();
    this.input("pattern").focus();
    this.input("pattern").select();
  }

  private hide(): void {
    this.stop();
    this.get(".ff-menu").hidden = true;
    this.dialog.close();
  }

  private key(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "F4") {
      e.preventDefault();
      this.results.cycle(e.shiftKey ? -1 : 1);
      this.get(".ff-list").focus();
    } else if (e.key === "ArrowDown" && (e.target === this.input("narrow") || e.target === this.input("pattern"))) {
      e.preventDefault();
      this.get(".ff-list").focus();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      this.input("narrow").focus();
      this.input("narrow").select();
    } else if (e.key === "Enter" && e.target === this.input("narrow")) {
      e.preventDefault();
      void this.reveal();
    }
  }

  private menu(e: MouseEvent): void {
    const menu = this.get(".ff-menu");
    menu.hidden = false;
    const box = this.dialog.getBoundingClientRect();
    menu.style.left = Math.max(0, Math.min(e.clientX - box.left, box.width - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(0, Math.min(e.clientY - box.top, box.height - menu.offsetHeight - 4)) + "px";
    this.button("context-open").focus({ preventScroll: true });
  }

  private async browse(): Promise<void> {
    try {
      const path = await open({ directory: true, multiple: false, defaultPath: this.input("root").value || undefined });
      if (typeof path === "string" && this.dialog.open && !this.task) {
        this.input("root").value = path;
        this.status();
        this.input("pattern").focus();
      }
    } catch (e) { this.tell(message(e), true); }
  }

  private request(): FifRequest {
    const input = this.input;
    return {
      root: this.scope ? "" : input("root").value.trim(),
      pattern: input("pattern").value,
      mode: input("regex").checked ? "regex" : "literal",
      caseSensitive: input("case").checked,
      word: input("word").checked,
      recursive: !this.scope && input("recursive").checked,
      hiddenDirs: !this.scope && input("hidden").checked && input("recursive").checked,
      include: input("include").value.trim(),
      exclude: input("exclude").value.trim(),
      encoding: this.scope ? undefined : input("encoding").value || undefined,
      maxHits: Number(input("limit").value),
      maxMib: input("size").value ? input("size").valueAsNumber : undefined,
    };
  }

  private tell(text = "", error = false): void {
    const elem = this.get(".ff-notice");
    elem.textContent = text;
    elem.hidden = !text;
    elem.classList.toggle("error", error);
  }

  private changed(): boolean {
    return !!this.last && (this.scope !== this.lastScope || JSON.stringify(this.request()) !== JSON.stringify(this.last));
  }

  private syncRowActions(): void {
    const button = this.button("replace");
    const marks = this.button("marks");
    const extract = this.button("extract");
    extract.hidden = !this.host.extract || !this.lastScope;
    button.hidden = !this.host.replace || !this.lastScope || this.lastScope === "monitors";
    marks.hidden = !this.host.marks || !this.lastScope;
    if (button.hidden && marks.hidden && extract.hidden) return;
    const changed = this.changed();
    extract.disabled = marks.disabled = button.disabled = !this.results.count || this.opening || !!this.task || changed;
    extract.title = changed ? "查找条件已改动，请重新查找" : "提取完整命中行和前后文，可复制、新建文档或另存文本";
    marks.title = changed ? "查找条件已改动，请重新查找" : "对筛选后的有效结果行批量新增或移除书签";
    button.title = changed ? "查找条件已改动，请重新查找" : "只在筛选后的可编辑结果行内预览替换，跳过只读或过期标签";
  }

  private status(): void {
    if (this.task) return;
    this.syncRowActions();
    const changed = this.changed();
    const status = this.get(".ff-status");
    status.textContent = (changed ? "条件已更改 · 上次结果  " : "") + (this.description || "就绪");
    status.title = this.last ? `${this.lastScope ? scopeNames[this.lastScope] : this.last.root}\n${this.last.pattern}\n${status.textContent}` : "";
  }

  private sync(): void {
    const r = this.results;
    this.syncRowActions();
    const empty = this.get(".ff-empty");
    empty.hidden = !!r.count;
    empty.textContent = r.total ? "当前筛选没有匹配的结果" :
      this.task ? "正在查找…" :
      !this.last ? "输入查找内容，按 Enter 开始" :
      !this.last.maxHits ? "只计数模式不保留预览，选择结果上限后可重新查找" :
      this.description.startsWith("已停止") ? "查找已停止" : "没有找到匹配行";
    for (const act of ["open", "copy", "path", "all", "draft", "prev", "next"]) {
      this.button(act).disabled = !r.count || this.opening;
    }
    const draft = r.current?.tab?.kind === "draft";
    for (const act of ["path", "context-path"]) {
      this.button(act).disabled = !r.count || this.opening || draft;
      this.button(act).title = draft ? "草稿尚无磁盘路径" : "复制完整路径";
    }
    this.button("clear").disabled = !!this.task || this.opening || !this.last;
    this.get(".ff-counter").textContent = `${count(r.position)} / ${count(r.count)}`;
  }

  private clear(): void {
    this.last = undefined;
    this.lastScope = undefined;
    this.partial = false;
    this.visited = undefined;
    this.description = "";
    this.tell();
    this.input("narrow").value = "";
    this.get("details").hidden = true;
    this.results.reset();
    this.status();
  }

  private async extractRows(): Promise<void> {
    if (this.opening || this.task || !this.host.extract || !this.results.count || !this.lastScope || !this.last || this.changed()) return;
    const cancel = this.button("cancel");
    const form = this.get<HTMLFieldSetElement>("fieldset");
    const narrow = this.input("narrow");
    const status = this.get(".ff-status");
    const info = this.get(".ff-scanning");
    this.opening = true;
    this.sync();
    try {
      const [{ chooseExtract }, { checkExtract, extractText }] = await Promise.all([
        import("./find-extract-view"), import("./find-extract"),
      ]);
      if (!this.dialog.open || this.changed() || !this.last || !this.results.count) return;
      const range = foundLines(this.results.filtered, this.last, this.partial);
      const selection = await chooseExtract(range, this.host.extract);
      if (!selection || !this.dialog.open) return;
      const { groups, layout, action } = selection;
      checkExtract(groups);
      const name = "查找结果-原文.txt";
      const path = action === "export" ? await save({ defaultPath: name }) : undefined;
      if ((action === "export" && !path) || !this.dialog.open) return;
      const task = this.task = new AbortController();
      form.disabled = narrow.disabled = true;
      cancel.disabled = cancel.hidden = false;
      cancel.focus();
      this.tell();
      const lines = count(groups.reduce((sum, g) => sum + g.range.count, 0));
      if (action === "export" && path) {
        const { streamReport } = await import("./find-report");
        const written = await streamReport(groups, layout, path, task.signal, tick => {
          const { phase, bytes, total, index } = tick;
          if (phase === "commit") {
            status.textContent = "正在写入目标文件…";
            cancel.disabled = true;
            return;
          }
          const step = phase === "verify" ? "正在核对" : "正在导出";
          const pct = total ? ` · ${Math.floor(bytes / total * 100)}%` : "";
          status.textContent = `${step} ${index + 1} / ${groups.length}${pct}`;
          info.textContent = info.title = groups[index].tab.name;
        });
        this.tell(written ? `已导出 ${lines} 行原文至 ${path}` : "已停止导出，目标文件未更改");
        return;
      }
      const text = await extractText(groups, layout, task.signal, (index, name) => {
        status.textContent = `正在提取完整原文 · ${index + 1} / ${groups.length}`;
        info.textContent = info.title = name;
      });
      if (!this.dialog.open || task.signal.aborted) return;
      checkExtract(groups);
      cancel.disabled = true;
      status.textContent = "正在输出…";
      if (action === "draft") {
        if (await this.host.create(text, name)) this.hide();
        else this.tell("未能新建文档，请重试", true);
      } else {
        await this.host.copy(text);
        this.tell(`已复制 ${groups.length} 份文档的 ${lines} 行原文`);
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") this.tell("已停止提取，未输出内容");
      else this.tell(message(e), true);
    } finally {
      this.task = undefined;
      this.opening = false;
      form.disabled = narrow.disabled = false;
      cancel.hidden = true;
      info.textContent = info.title = "";
      this.results.refresh();
      this.status();
      if (this.dialog.open) this.button("extract").focus({ preventScroll: true });
    }
  }

  private async markRows(): Promise<void> {
    if (this.opening || this.task || !this.host.marks || !this.results.count || !this.lastScope || !this.last || this.changed()) return;
    this.opening = true;
    this.sync();
    try {
      const { manageMarks } = await import("./find-result-marks");
      if (!this.dialog.open || this.changed() || !this.last || !this.results.count) return;
      const range = foundLines(this.results.filtered, this.last, this.partial);
      const result = await manageMarks(range, this.host.marks);
      if (result) this.tell(result);
    } catch (e) {
      this.tell(message(e), true);
    } finally {
      this.opening = false;
      this.results.refresh();
      if (this.dialog.open) this.button("marks").focus({ preventScroll: true });
    }
  }

  private async replaceRows(): Promise<void> {
    if (this.opening || this.task || !this.host.replace || !this.results.count || !this.last ||
        !this.lastScope || this.lastScope === "monitors" || this.changed()) return;
    this.opening = true;
    this.sync();
    try {
      const range = foundLines(this.results.filtered, this.last, this.partial);
      this.hide();
      if (!await this.host.replace(range)) {
        this.show();
        this.tell("没有可编辑且仍有效的结果行，请检查只读状态或重新查找", true);
      }
    } catch (e) {
      this.show();
      this.tell(message(e), true);
    } finally {
      this.opening = false;
      this.sync();
    }
  }

  private async share(kind: string): Promise<void> {
    if (this.opening) return;
    const h = this.results.current;
    if (!h || (kind === "path" && h.tab?.kind === "draft")) return;
    try {
      const text = kind === "path" ? h.absolute : kind === "copy" ? formatHit(h) : this.results.listing();
      if (kind === "draft") {
        if (await this.host.create(text, "查找结果.txt")) this.hide();
        else this.tell("未能新建结果清单", true);
      } else {
        const n = count(this.results.count);
        await this.host.copy(text);
        this.tell(kind === "path" ? "已复制完整路径" : kind === "copy" ? "已复制命中行预览" : `已复制 ${n} 条结果预览`);
      }
    } catch (e) { this.tell(`操作失败，${message(e)}`, true); }
  }

  async next(step: number): Promise<void> {
    if (this.opening) return;
    if (!this.results.count) {
      this.show();
      return;
    }
    const advance = this.visited === this.results.current || (step < 0 && this.results.position === 1);
    if (!this.results.seek(step, advance)) {
      this.show();
      this.tell("当前结果的原标签已关闭或内容已变化，请重新查找", true);
      return;
    }
    await this.reveal();
  }

  private async reveal(): Promise<void> {
    const hit = this.results.current;
    if (!hit || this.opening) return;
    if (!this.usable(hit)) {
      this.results.refresh();
      this.tell("原标签已关闭或内容已变化，请重新查找", true);
      return;
    }
    this.opening = true;
    this.sync();
    this.hide();
    try {
      if (await this.host.reveal(hit)) {
        this.visited = hit;
      } else {
        this.show();
        this.tell(`无法打开 ${hit.absolute}，请确认文件仍存在且可读取`, true);
      }
    } catch (e) {
      this.show();
      this.tell(message(e), true);
    } finally {
      this.opening = false;
      this.sync();
    }
  }

  private stop(): void {
    if (!this.task) return;
    this.button("cancel").disabled = true;
    this.get(".ff-status").textContent = "正在停止…";
    this.task.abort();
  }

  private summary(stats: FifStats, stopped: boolean): void {
    const details = this.get<HTMLDetailsElement>("details");
    const notes = [
      [stats.binary, "个二进制文件"], [stats.oversized, "个超限文件"],
      [stats.errors, "处读取失败"], [stats.invalidFiles, "个文件有解码异常"],
      [stats.longLines, "行超过正则 200 MiB 上限"],
    ] as const;
    const reasons = notes.filter(([n]) => n).map(([n, what]) => `${count(n)} ${what}`);
    details.hidden = !reasons.length;
    details.open = false;
    this.get("summary").textContent = reasons.join(" · ");
    this.get("pre").textContent = stats.issues.length
      ? stats.issues.join("\n") + (stats.errors + stats.longLines > stats.issues.length ? "\n仅列出前 20 项" : "")
      : this.lastScope ? "超限文档会跳过。解码异常时请在对应标签检查编码。" : "二进制及超限文件会跳过。解码异常时可指定文件编码后重试。";
    this.partial = stopped || stats.truncated || !!(stats.errors || stats.oversized || stats.longLines);
    const result = this.last?.maxHits === 0 ? stats.hits : this.results.total;
    const lead = stopped ? "已停止 · " : stats.truncated ? "达到上限，已截断 · " : "";
    const unit = this.lastScope ? "个文档" : "个文件";
    const files = stopped ? "" : `，分布在 ${count(stats.matchedFiles)} ${unit}`;
    const skipped = stats.skipped ? ` · 跳过 ${count(stats.skipped)} 个` : "";
    const source = this.lastScope ? scopeNames[this.lastScope] + " · " : "";
    this.description = `${lead}${source}命中 ${count(result)} 行${files} · 已扫 ${count(stats.files)} ${unit} · ${humanSize(stats.bytes)}${skipped}`;
  }

  private async run(): Promise<void> {
    if (this.task || this.opening) return;
    const request = this.request();
    const scope = this.scope;
    if ((!scope && !request.root) || !request.pattern) {
      this.tell(scope ? "请输入查找内容" : "请选择目录并输入查找内容", true);
      this.input(scope || request.root ? "pattern" : "root").focus();
      return;
    }
    const status = this.get(".ff-status");
    const info = this.get(".ff-scanning");
    const cancel = this.button("cancel");
    this.tell();
    const task = this.task = new AbortController();
    cancel.hidden = cancel.disabled = false;
    this.get<HTMLFieldSetElement>("fieldset").disabled = true;
    status.textContent = "正在准备查找…";
    cancel.focus();
    this.sync();
    const begin = () => {
      if (this.last === request) return;
      this.last = request;
      this.lastScope = scope;
      this.visited = undefined;
      this.description = "";
      this.get("details").hidden = true;
      this.input("narrow").value = "";
      this.results.reset();
    };
    try {
      const scan: typeof fifRun = scope && this.host.tabs
        ? (q, send, progress) => searchTabs(this.host.tabs!, scope, q, send, progress, task.signal)
        : fifRun;
      const stats = await scan(request, part => {
        if (task.signal.aborted) return;
        begin();
        this.results.append(part, request.maxHits);
      }, p => {
        if (task.signal.aborted) return;
        status.textContent = `查找中 · 命中 ${count(p.hits)} 行 · 已扫 ${count(p.files)} ${scope ? "个文档" : "个文件"} · ${humanSize(p.bytes)}`;
        info.textContent = info.title = p.path;
      }, task.signal);
      const stopped = task.signal.aborted || stats.cancelled;
      if (stopped && this.last && this.last !== request) {
        this.tell("查找已停止，保留上次结果");
        return;
      }
      begin();
      if (!stopped && request.maxHits && stats.hits !== this.results.total) throw new Error("查找结果传输不完整，请重新查找");
      this.summary(stats, stopped);
    } catch (e) {
      // Never label an incomplete transport as a successful search.
      if (this.last === request) this.clear();
      this.tell(message(e) + (this.last ? "（保留上次结果）" : ""), true);
    } finally {
      this.task = undefined;
      this.get<HTMLFieldSetElement>("fieldset").disabled = false;
      if (this.dialog.open && document.activeElement === cancel) {
        if (this.results.count) this.get(".ff-list").focus({ preventScroll: true });
        else this.input("pattern").focus();
      }
      cancel.hidden = true;
      info.textContent = info.title = "";
      this.results.refresh();
      this.status();
    }
  }
}
