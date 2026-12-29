import { button, el, errorMessage, renderDetail } from "./dbc-detail";
import {
  checkText, entryFilter, entryText, localEntries, messageId, readChecks, readSignals, reason, typeLabel,
  type Catalog, type Category, type CheckCategory, type DbcValue, type Entry, type FrameDefinition, type Mode,
} from "./dbc-model";
import type { CanFilter } from "./canfilter";
import "./dbc-browser.css";
import { TrialDialog } from "./dbc-trial";
import type { Sample } from "./dbc-trial-model";

export interface DbcHost {
  catalog: Catalog;
  target?: FrameDefinition;
  sample?: Sample;
  reference?: Sample;
  active: boolean;
  binary: boolean;
  current(): boolean;
  filter(filter: CanFilter): void;
  jump(line: number): void;
  reload(): void;
  release(): void;
  closed(): void;
}

const template = `
  <header>
    <h2 id="dbc-title">DBC 浏览器</h2>
    <div class="dbc-name"></div>
    <button data-act="path" title="复制 DBC 文件完整路径">复制路径</button>
    <button data-act="reload" title="从磁盘重新导入，成功后清空旧的报文解码结果">重新载入</button>
    <button data-act="close" title="关闭（Esc）" aria-label="关闭 DBC 浏览器">×</button>
  </header>
  <div class="dbc-about"></div>
  <div class="dbc-tabs" role="group" aria-label="浏览内容">
    <button data-act="messages"></button><button data-act="signals"></button>
    <button data-act="warnings"></button>
    <button data-act="checks" title="按导入快照检查位冲突、复用和数值范围，不改变解码结果">结构检查</button>
    <button data-act="scope" hidden></button>
  </div>
  <div class="dbc-tools">
    <input type="search" aria-label="查找 DBC 定义或告警" autocomplete="off" spellcheck="false">
    <select hidden class="dbc-signal-category" aria-label="信号分类">
      <option value="all">全部信号</option>
      <option value="mux">复用信号</option>
      <option value="enum">有枚举</option>
      <option value="float">浮点信号</option>
      <option value="overrun">超出报文长度</option>
    </select>
    <select hidden class="dbc-check-category" aria-label="检查分类">
      <option value="all">全部问题</option>
      <option value="identity">重复 ID 与名称</option>
      <option value="layout">长度与位冲突</option>
      <option value="mux">复用条件</option>
      <option value="value">数值与枚举</option>
    </select>
  </div>
  <div class="dbc-body">
    <section class="dbc-results">
      <div role="listbox" aria-label="DBC 检索结果" tabindex="0" class="dbc-list"></div>
      <div class="dbc-pages">
        <span class="dbc-count"></span>
        <button data-act="prev" title="上一页（Page Up）" aria-label="上一页">‹</button>
        <input class="dbc-page" inputmode="numeric" aria-label="页码，按回车跳转">
        <span class="dbc-total"></span>
        <button data-act="next" title="下一页（Page Down）" aria-label="下一页">›</button>
      </div>
    </section>
    <section class="dbc-detail" aria-label="定义详情"></section>
  </div>
  <footer>
    <button data-act="remove" title="移除当前 DBC 并清空旧的报文解码结果，不修改磁盘文件">移除 DBC</button>
    <small role="status"></small>
    <button data-act="all" hidden>复制筛选告警</button>
    <button data-act="copy">复制条目</button>
    <button data-act="trial" title="输入载荷字节，按所选报文定义离线试解码">离线试算</button>
    <button data-act="inspect">查看信号</button>
    <button data-act="filter" class="dbc-primary" title="用当前定义的 ID、帧格式和可选的信号定义替换报文筛选">筛选报文</button>
  </footer>`;

const hints = {
  messages: "查 ID、报文名、发送节点或标准 / 扩展",
  signals: "查 ID、报文、信号名、单位、收发节点、枚举文本或原始值",
  warnings: "查行号、原因或导入时的原文",
  checks: "查 ID、报文、信号、关联行、问题或代码",
};
const PAGE = 60;
const MAX_CLIPBOARD = 16 * 1024 * 1024;

export class DbcBrowser {
  private readonly root = el("dialog", "dbc-browser");
  private readonly search: HTMLInputElement;
  private readonly category: HTMLSelectElement;
  private readonly checkCategory: HTMLSelectElement;
  private checkCount = -1;
  private checkSelection = 0;
  private readonly page: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly detail: HTMLElement;
  private readonly status: HTMLElement;
  private readonly queries: Record<Mode, string> = { messages: "", signals: "", warnings: "", checks: "" };
  private readonly offsets: Record<Mode, number> = { messages: 0, signals: 0, warnings: 0, checks: 0 };
  private mode: Mode = "messages";
  private scope?: number;
  private local: Entry[] = [];
  private rows: Entry[] = [];
  private chosen = -1;
  private limit = PAGE;
  private total = 0;
  private ticket = 0;
  private timer = 0;
  private closed = false;
  private removeUntil = 0;
  private removeTimer = 0;
  private trial?: TrialDialog;
  private drafts = new Map<number, string>();

  constructor(private readonly host: DbcHost) {
    this.root.setAttribute("aria-labelledby", "dbc-title");
    this.root.innerHTML = template;
    const { name, path, info } = host.catalog;
    const identity = this.get(".dbc-name");
    identity.textContent = name;
    identity.title = path;
    this.search = this.get(".dbc-tools input");
    this.page = this.get(".dbc-page");
    this.category = this.get(".dbc-signal-category");
    this.checkCategory = this.get(".dbc-check-category");
    this.list = this.get(".dbc-list");
    this.detail = this.get(".dbc-detail");
    this.status = this.get("footer small");
    const count = info.messages.reduce((sum, m) => sum + m.signalCount, 0);
    const about = this.get(".dbc-about");
    about.textContent = [info.version && "版本 " + info.version, info.nodeCount + " 个节点",
      !host.active && "没有可用报文，未替换当前 DBC",
      host.binary && "打开 DBC 原文将离开 BLF 视图"].filter(Boolean).join(" · ");
    this.action("close", () => this.close());
    this.action("path", () => void this.copy(path, "已复制 DBC 路径"));
    this.action("reload", () => this.leave(() => host.reload()));
    this.action("remove", () => this.remove()).hidden = !host.active;
    this.action("copy", () => { if (this.entry) void this.copy(entryText(this.entry), "已复制所选条目"); });
    this.action("all", () => void (this.mode === "checks" ? this.copyChecks() : this.copyWarnings()));
    this.action("filter", () => this.filter()).hidden = true;
    this.action("inspect", () => this.inspect());
    this.action("trial", () => this.openTrial());
    this.action("prev", () => this.flip(-1));
    this.action("next", () => this.flip(1));
    this.action("scope", () => this.show("signals"));
    this.action("messages", () => this.show("messages")).textContent = `报文 ${info.messages.length.toLocaleString()}`;
    this.action("signals", () => this.show("signals")).textContent = `信号 ${count.toLocaleString()}`;
    this.action("warnings", () => this.show("warnings")).textContent = `导入告警 ${info.errors.length.toLocaleString()}`;
    this.btn("warnings").classList.toggle("has-warnings", !!info.errors.length);
    this.action("checks", () => this.show("checks")).disabled = !info.messages.length;
    this.search.oninput = () => {
      if (this.scope === undefined) this.queries[this.mode] = this.search.value;
      this.load(0, true);
    };
    this.category.onchange = this.checkCategory.onchange = () => this.load(0);
    this.page.onkeydown = e => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      const page = Number(this.page.value);
      if (Number.isSafeInteger(page) && page > 0 && page <= Math.ceil(this.total / this.limit)) {
        this.load((page - 1) * this.limit);
        this.list.focus();
      } else this.paging();
    };
    this.page.onblur = () => this.paging();
    this.root.onkeydown = e => this.key(e);
    this.root.oncancel = e => { e.preventDefault(); this.close(); };
    this.root.onclose = () => this.close();
    document.body.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.open = true;
    const target = host.target;
    if (target?.position !== undefined) this.show("signals", target.message, target.position);
    else if (target) {
      this.show("messages", undefined, target.message);
      if (host.sample && host.reference) this.openTrial();
    } else this.show(info.errors.length ? "warnings" : "messages");
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }
  private btn(name: string) { return this.get<HTMLButtonElement>(`[data-act="${name}"]`); }
  private action(name: string, run: () => void) {
    const b = this.btn(name);
    b.onclick = run;
    return b;
  }
  private get entry(): Entry | undefined { return this.rows[this.chosen]; }
  private get offset() { return this.offsets[this.mode]; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.trial?.close();
    this.drafts.clear();
    ++this.ticket;
    clearTimeout(this.timer);
    clearTimeout(this.removeTimer);
    this.root.close?.();
    this.root.remove();
    this.host.closed();
  }

  private leave(fn: () => void): void {
    if (this.closed) return;
    const current = this.host.current();
    this.close();
    if (current) fn();
  }

  private remove(): void {
    if (this.removeUntil > performance.now()) return this.leave(this.host.release);
    this.status.textContent = "将清空已解码的报文，保留源文件。再次点击确认。";
    this.btn("remove").textContent = "确认移除";
    this.removeUntil = performance.now() + 5000;
    clearTimeout(this.removeTimer);
    this.removeTimer = window.setTimeout(() => {
      this.btn("remove").textContent = "移除 DBC";
      if (this.status.textContent?.startsWith("将清空")) this.status.textContent = "";
    }, 5000);
  }

  private show(mode: Mode, scope?: number, position?: number): void {
    const changeScope = this.scope !== scope && mode === "signals";
    this.mode = mode;
    this.scope = scope;
    for (const tab of ["messages", "signals", "warnings", "checks"]) {
      this.btn(tab).setAttribute("aria-pressed", String(mode === tab));
    }
    this.search.value = scope === undefined ? this.queries[mode] : "";
    this.search.placeholder = hints[mode];
    this.category.hidden = mode !== "signals";
    this.checkCategory.hidden = mode !== "checks";
    const chip = this.btn("scope");
    chip.hidden = scope === undefined;
    if (scope !== undefined) {
      const m = this.host.catalog.info.messages[scope];
      chip.textContent = `${m.name}  ×`;
      chip.title = messageId(m) + " · 点击查看全部报文的信号";
      this.category.value = "all";
    }
    if (position !== undefined) this.load(Math.floor(position / PAGE) * PAGE, false, position % PAGE);
    else this.load(changeScope ? 0 : this.offset, false, mode === "checks" ? this.checkSelection : 0);
    this.search.focus({ preventScroll: true });
    this.search.select();
  }

  private load(offset: number, debounce = false, select = 0): void {
    const ticket = ++this.ticket;
    clearTimeout(this.timer);
    this.offsets[this.mode] = offset;
    this.rows = this.local = [];
    this.chosen = -1;
    this.total = 0;
    this.status.textContent = "";
    this.list.removeAttribute("aria-activedescendant");
    this.list.setAttribute("aria-busy", "true");
    this.list.replaceChildren(el("div", "dbc-note", this.mode === "checks" ? "正在检查声明…" : "正在查找…"));
    this.detail.replaceChildren();
    this.actions();
    this.paging();
    if (debounce) this.timer = window.setTimeout(() => void this.fetch(ticket, offset, select), 140);
    else void this.fetch(ticket, offset, select);
  }

  private checkQuery(offset: number) {
    return { offset, category: this.checkCategory.value as CheckCategory, text: this.search.value };
  }

  private async fetch(ticket: number, offset: number, select: number): Promise<void> {
    const info = this.host.catalog.info;
    try {
      if (this.mode === "signals") {
        const page = await readSignals(info.dbcId, {
          message: this.scope, text: this.search.value, category: this.category.value as Category, offset,
        });
        if (ticket !== this.ticket) return;
        if (!this.host.current()) return this.close();
        this.rows = page.rows.map(signal => ({ type: "signals", signal, msg: info.messages[signal.message] }));
        this.total = page.count;
        this.limit = page.limit;
      } else if (this.mode === "checks") {
        const page = await readChecks(info.dbcId, this.checkQuery(offset));
        if (ticket !== this.ticket) return;
        if (!this.host.current()) return this.close();
        this.checkCount = page.total;
        this.btn("checks").textContent = `结构检查 ${page.total.toLocaleString()}`;
        this.btn("checks").classList.toggle("has-warnings", !!page.total);
        this.rows = page.rows.map(issue => ({ type: "checks", issue, msg: info.messages[issue.message] }));
        this.total = page.count;
        this.limit = page.limit;
      } else {
        this.local = localEntries(info, this.mode, this.search.value);
        this.limit = PAGE;
        this.total = this.local.length;
        this.rows = this.local.slice(offset, offset + this.limit);
      }
      if (offset && offset >= this.total) return this.load(0);
      this.paging();
      this.renderRows(select);
    } catch (err) {
      if (ticket !== this.ticket) return;
      this.list.replaceChildren(el("div", "dbc-note warn", errorMessage(err)),
        button("重试", "重新读取当前页", () => this.load(offset, false, select)));
    } finally {
      if (ticket === this.ticket) this.list.setAttribute("aria-busy", "false");
    }
  }

  private paging(): void {
    const n = Math.ceil(this.total / this.limit);
    this.btn("prev").disabled = !n || !this.offset;
    this.btn("next").disabled = this.offset + this.limit >= this.total;
    this.page.disabled = n <= 1;
    this.page.value = n ? String(1 + Math.floor(this.offset / this.limit)) : "0";
    this.get(".dbc-total").textContent = "/ " + n.toLocaleString();
    this.get(".dbc-count").textContent = `共 ${this.total.toLocaleString()} 条`;
  }

  private flip(n: number): void {
    const offset = this.offset + n * this.limit;
    if (offset >= 0 && offset < this.total) this.load(offset);
  }

  private renderRows(select = 0): void {
    const frag = document.createDocumentFragment();
    if (!this.rows.length) {
      const empty = this.mode === "warnings" && !this.host.catalog.info.errors.length
        ? "本次导入没有告警" : this.mode === "checks" && this.checkCount === 0
          ? "已检查导入的报文和信号，未发现结构问题。" : "没有匹配项，请调整搜索或分类";
      if (this.mode === "checks" && this.checkCount === 0) {
        const remaining = this.host.catalog.info.errors.length;
        const note = remaining ? "另有 " + remaining + " 条导入告警，请在「导入告警」中核对已跳过的声明。" :
          "检查包含重复 ID 和名称、载荷长度、位重叠、简单复用、声明范围、缩放比例和枚举代码。";
        this.detail.append(el("p", remaining ? "dbc-note warn" : "dbc-note", note));
      }
      frag.append(el("div", "dbc-note", empty));
    }
    this.rows.forEach((entry, i) => {
      const row = el("div", "dbc-row");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.setAttribute("aria-posinset", String(this.offset + i + 1));
      row.setAttribute("aria-setsize", String(this.total));
      row.id = "dbc-option-" + i;
      if (entry.type === "messages") {
        const m = entry.msg;
        row.append(el("b", "", m.name), el("small", "", m.signalCount + " 信号"),
          el("span", "", [messageId(m), m.transmitter, m.dlc + " B"].filter(Boolean).join(" · ")));
      } else if (entry.type === "signals") {
        const s = entry.signal;
        row.append(el("b", "", s.name), el("small", "", [s.mux, typeLabel(s), s.unit].filter(Boolean).join(" · ")),
          el("span", "", messageId(entry.msg) + " · " + entry.msg.name));
        row.classList.toggle("overrun", s.requiredBytes > entry.msg.dlc);
      } else if (entry.type === "checks") {
        const r = entry.issue;
        row.append(el("b", "", r.title), el("small", "", `第 ${r.line} 行`),
          el("span", "", [messageId(entry.msg), entry.msg.name, r.signal].filter(Boolean).join(" · ")));
        row.title = r.detail;
      } else {
        row.append(el("b", "", reason(entry.warning)), el("small", "", `第 ${entry.warning.line} 行`),
          el("span", "", entry.warning.context.slice(0, 256)));
      }
      row.onclick = () => { this.list.focus({ preventScroll: true }); this.select(i); };
      row.ondblclick = () => this.inspect();
      frag.append(row);
    });
    this.list.replaceChildren(frag);
    this.list.scrollTop = 0;
    if (this.rows.length) this.select(Math.min(select, this.rows.length - 1));
    else this.actions();
  }

  private select(i: number): void {
    if (i === this.chosen || !this.rows[i]) return;
    this.list.children[this.chosen]?.setAttribute("aria-selected", "false");
    this.chosen = i;
    const row = this.list.children[i] as HTMLElement;
    row.setAttribute("aria-selected", "true");
    this.list.setAttribute("aria-activedescendant", row.id);
    if (this.mode === "checks") this.checkSelection = i;
    if (document.activeElement === this.list || i > 0) row.scrollIntoView?.({ block: "nearest" });
    const entry = this.rows[i];
    renderDetail(this.detail, entry, {
      dbcId: this.host.catalog.info.dbcId,
      jump: line => this.leave(() => this.host.jump(line)),
      filter: value => { if (this.entry === entry) this.filter(value); },
      copy: text => void this.copy(text, "已复制枚举代码"),
      definition: (message, position) => { if (this.entry === entry) this.show("signals", message, position); },
    });
    this.actions();
  }

  private actions(): void {
    const row = this.entry;
    const warnings = this.mode === "warnings" || this.mode === "checks";
    this.btn("all").textContent = this.mode === "checks" ? "复制检查结果" : "复制筛选告警";
    this.btn("all").title = "复制当前筛选下的全部页";
    this.btn("copy").disabled = !row;
    this.btn("trial").hidden = warnings;
    this.btn("trial").disabled = !row;
    this.btn("all").hidden = !warnings || !row;
    this.btn("inspect").textContent = this.mode === "messages" ? "查看信号" : "定位原文";
    this.btn("inspect").disabled = !row || row.type === "messages" && !row.msg.signalCount;
    this.btn("filter").hidden = warnings || !this.host.active;
    this.btn("filter").disabled = !row;
    this.btn("filter").textContent = this.mode === "messages" ? "按 ID 筛选报文" : "按信号定义筛选";
  }

  private openTrial(): void {
    const row = this.entry;
    if (!row || this.trial || !this.host.current() || row.type === "warnings" || row.type === "checks") return;
    const signal = row.type === "signals" ? row.signal : undefined;
    const message = row.type === "messages" ? row.index : row.signal.message;
    this.trial = new TrialDialog({
      catalog: this.host.catalog, message, position: signal?.position, drafts: this.drafts, binary: this.host.binary,
      sample: this.host.target?.message === message ? this.host.sample : undefined,
      reference: this.host.target?.message === message ? this.host.reference : undefined,
      current: () => !this.closed && this.host.current(),
      closed: () => { this.trial = undefined; },
      definition: position => this.show("signals", message, position),
    });
  }

  private inspect(): void {
    const row = this.entry;
    if (!row) return;
    if (row.type === "messages") {
      if (row.msg.signalCount) this.show("signals", row.index);
      return;
    }
    const line = row.type === "signals" ? row.signal.line : row.type === "checks" ? row.issue.line : row.warning.line;
    this.leave(() => this.host.jump(line));
  }

  private filter(value?: DbcValue): void {
    const row = this.entry;
    if (!this.host.active || !row || row.type === "warnings" || row.type === "checks") return;
    const filter = entryFilter(row, value);
    const target = this.host.target;
    // When the source omitted the extended flag, a DBC-only format filter
    // would immediately hide the frame that led to this definition.
    if (target && this.host.catalog.info.messages[target.message] === row.msg) filter.extended = target.actualExtended;
    this.leave(() => this.host.filter(filter));
  }

  private async copy(text: string, success: string): Promise<void> {
    if (text.length > MAX_CLIPBOARD || new TextEncoder().encode(text).length > MAX_CLIPBOARD) {
      this.status.textContent = "内容超过 16 MiB，请缩小范围";
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      this.status.textContent = success;
    } catch { this.status.textContent = "剪贴板不可用"; }
  }

  private async copyChecks(): Promise<void> {
    if (this.mode !== "checks" || !this.total) return;
    const ticket = this.ticket;
    this.status.textContent = "正在生成检查报告…";
    try {
      const report = await checkText(this.host.catalog.info.dbcId, this.checkQuery(0));
      if (ticket === this.ticket && this.host.current()) {
        await this.copy(report, `已复制 ${this.total.toLocaleString()} 条检查结果`);
      }
    } catch (err) {
      if (ticket === this.ticket) this.status.textContent = errorMessage(err);
    }
  }

  private async copyWarnings(): Promise<void> {
    if (this.mode !== "warnings" || !this.local.length) return;
    const lines = ["行号\t原因\t诊断\t原文"];
    let size = 0;
    for (const entry of this.local) {
      const line = entryText(entry);
      size += line.length + 1;
      if (size > MAX_CLIPBOARD) {
        this.status.textContent = "内容超过 16 MiB，请缩小范围";
        return;
      }
      lines.push(line);
    }
    await this.copy(lines.join("\n"), `已复制 ${this.local.length.toLocaleString()} 条告警`);
  }

  private key(e: KeyboardEvent): void {
    if (e.isComposing || e.altKey) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      this.search.focus();
      this.search.select();
      return;
    }
    if (e.ctrlKey || e.metaKey || (e.target !== this.list && e.target !== this.search)) return;
    const list = e.target === this.list;
    switch (e.key) {
      case "ArrowDown": case "ArrowUp":
        this.list.focus();
        if (list) this.select(this.chosen + (e.key === "ArrowDown" ? 1 : -1));
        break;
      case "PageDown": this.flip(1); break;
      case "PageUp": this.flip(-1); break;
      case "Home": if (!list) return; this.select(0); break;
      case "End": if (!list) return; this.select(this.rows.length - 1); break;
      case "Enter":
        if (list) this.inspect();
        else this.list.focus();
        break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }
}
