import { el, errorMessage } from "./dbc-detail";
import { formula, messageId, typeLabel, type Catalog } from "./dbc-model";
import { candumpText, parsePayload, payloadText, readTrial, collectTrialTsv, trialTsv, TRIAL_COPY_LIMIT,
  TrialHistory, type Sample, type TrialPage, type TrialQuery } from "./dbc-trial-model";
import { comparisonSummary, renderReadings } from "./dbc-trial-compare";
import { TrialBytes } from "./dbc-trial-bits";
import { TrialEditor } from "./dbc-trial-edit";
import { floatBits } from "./canseries";
import "./dbc-trial.css";

interface TrialHost {
  catalog: Catalog;
  message: number;
  position?: number;
  sample?: Sample;
  reference?: Sample;
  binary: boolean;
  drafts: Map<number, string>;
  current(): boolean;
  closed(): void;
  definition(position: number): void;
}

const template = `
<header>
  <h2 id="trial-heading">离线试算</h2>
  <div class="dbc-name"></div>
  <button data-act="close" aria-label="关闭试算" title="关闭（Esc）">×</button>
</header>
<div class="dt-input">
  <div class="dt-bar">
    <label for="trial-input">载荷 HEX</label>
    <small class="dt-origin"></small>
    <button data-act="undo" title="撤销上次载荷修改（载荷框内 Ctrl+Z）">撤销</button>
    <button data-act="redo" title="重新应用已撤销的载荷修改（载荷框内 Ctrl+Y）">重做</button>
    <button data-act="reset">恢复原帧</button>
    <button data-act="zero" title="按声明长度生成全零载荷">全零</button>
    <button data-act="pad" title="保留已有字节，在末尾补零至报文声明长度">补齐</button>
    <button data-act="copy">复制 HEX</button>
    <button data-act="frame" title="复制一条无时间戳的 candump 数据帧">复制 candump</button>
  </div>
  <textarea id="trial-input" rows="2" autocomplete="off" spellcheck="false" placeholder="粘贴 01 0A FF 或 010AFF，留空为 0 字节"></textarea>
  <div class="dt-payload"></div>
</div>
<div class="dbc-tools">
  <input type="search" aria-label="查找试算信号" placeholder="查信号、单位或 #序号" maxlength="240" autocomplete="off">
  <select aria-label="试算信号状态">
    <option value="all">全部信号</option>
    <option value="active">已解码</option>
    <option value="inactive">复用未激活</option>
    <option value="short">载荷不足</option>
    <optgroup label="信号对照">
      <option value="changed">仅看变化</option>
      <option value="compared">对照全部</option>
      <option value="modified">值变化</option>
      <option value="gained">新增读数</option>
      <option value="lost">缺失读数</option>
      <option value="status">原因变化</option>
    </optgroup>
  </select>
  <button data-act="compare" aria-pressed="false" title="与原帧或逐位对照中指定的基准比较">信号对照</button>
  <button data-act="prev" aria-label="试算上一页">‹</button>
  <span class="dt-page"></span>
  <button data-act="next" aria-label="试算下一页">›</button>
</div>
<div class="dt-comparison" role="status" hidden></div>
<div class="dt-scroller" tabindex="0" role="grid" aria-label="信号试算结果">
  <table>
    <thead><tr><th>序号</th><th>信号</th><th>复用</th><th>原始值</th><th>物理值</th><th>单位</th><th>枚举</th><th>状态</th></tr></thead>
    <tbody></tbody>
  </table>
  <div class="dt-empty"></div>
</div>
<div class="dt-selected"></div>
<div class="dt-editor" hidden></div>
<footer>
  <small role="status"></small>
  <button data-act="edit" title="通过物理值、原始值或十六进制位模式更新试算副本">修改信号…</button>
  <button data-act="rows" title="按当前筛选复制本页信号和载荷为 TSV">复制本页</button>
  <button data-act="allRows" title="按当前筛选跨页复制全部匹配信号，最多 16 MiB" hidden>复制全部匹配</button>
  <button data-act="definition" class="dbc-primary">查看定义</button>
</footer>`;

export class TrialDialog {
  private root = el("dialog", "dbc-browser dbc-trial");
  private input: HTMLTextAreaElement;
  private editor: TrialEditor;
  private history: TrialHistory;
  private bytes: TrialBytes;
  private search: HTMLInputElement;
  private category: HTMLSelectElement;
  private scroller: HTMLElement;
  private data: number[] = [];
  private page?: TrialPage;
  private query?: TrialQuery;
  private collecting?: object;
  private get comparing() { return !!this.category.selectedOptions[0]?.closest("optgroup"); }
  private selected = -1;
  private resize?: ResizeObserver;
  private closed = false;
  private version = 0;
  private timer = 0;
  private get msg() { return this.host.catalog.info.messages[this.host.message]; }

  constructor(private host: TrialHost) {
    const { sample, reference, drafts, message, position } = host;
    this.root.setAttribute("aria-labelledby", "trial-heading");
    this.root.innerHTML = template;
    this.input = this.get("textarea");
    this.search = this.get(".dbc-tools input");
    this.category = this.get(".dbc-tools select");
    this.scroller = this.get(".dt-scroller");
    this.get(".dbc-name").textContent = [this.msg.name, messageId(this.msg), host.catalog.name].join(" · ");
    this.get(".dt-origin").textContent = (sample
      ? `取自 CAN${sample.channel} · 第 ${sample.lineNumber} ${host.binary ? "帧" : "行"}`
      : "手动输入") + " · 仅本次试算";
    const original = sample ? payloadText(parsePayload(sample.dataHex)) : "";
    const zero = () => payloadText(Array<number>(Math.min(this.msg.dlc, 64)).fill(0));
    this.input.value = drafts.get(message) ?? (sample ? original : zero());
    this.history = new TrialHistory(this.input.value);
    const base = parsePayload(reference?.dataHex ?? (sample ? original : this.input.value));
    const label = reference ? `CAN${reference.channel} 第 ${reference.lineNumber} ${host.binary ? "帧" : "行"}` : sample ? "原帧" : "打开时";
    if (reference) {
      this.category.value = "changed";
      this.button("reset").textContent = "恢复 B 帧";
      this.get(".dt-origin").textContent = "B · " + this.get(".dt-origin").textContent;
    }
    this.bytes = new TrialBytes(this.get(".dt-payload"), base, reference ? "A · " + label : label, {
      apply: data => { if (host.current()) this.replace(payloadText(data), false); },
      copy: text => void this.copy(text, "字节差异"),
      pinned: () => { if (this.comparing) this.refresh(0); },
    });
    this.button("undo").onclick = () => this.replace(this.history.step(false));
    this.button("redo").onclick = () => this.replace(this.history.step(true));
    this.editor = new TrialEditor(this.get(".dt-editor"), {
      dbcId: host.catalog.info.dbcId,
      current: () => !this.closed && host.current(),
      apply: data => this.replace(payloadText(data)),
      cancel: () => this.button("edit").focus({ preventScroll: true }),
    });
    this.button("edit").onclick = () => {
      const row = this.page?.rows[this.selected];
      if (row && host.current()) this.editor.open(row, this.data);
    };
    this.button("reset").hidden = !sample;
    this.button("reset").onclick = () => this.replace(original);
    this.button("zero").disabled = this.msg.dlc > 64;
    this.button("zero").onclick = () => this.replace(zero());
    this.button("pad").onclick = () => this.replace(payloadText([...this.data,
      ...Array<number>(this.msg.dlc - this.data.length).fill(0)]));
    this.button("copy").onclick = () => void this.copy(payloadText(this.data, ""), "HEX");
    this.button("frame").onclick = () => void this.copy(candumpText(this.msg, this.data, sample), "candump 数据帧");
    this.button("compare").onclick = () => {
      this.category.value = this.comparing ? "all" : "changed";
      this.refresh(0);
    };
    this.button("allRows").onclick = () => void this.copyAll();
    this.button("rows").onclick = () => {
      if (this.page) void this.copy(trialTsv(this.msg, this.data, this.page.rows, this.query?.baseline), `本页 ${this.page.rows.length} 个信号`);
    };
    this.button("definition").onclick = () => this.inspect();
    this.button("prev").onclick = () => this.flip(-1);
    this.button("next").onclick = () => this.flip(1);
    this.button("close").onclick = () => this.close();
    this.input.oninput = () => {
      this.history.record(this.input.value, true);
      this.refresh(this.offset, true);
    };
    this.input.onblur = () => this.history.finish();
    const undoKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key !== "z" && (key !== "y" || e.shiftKey)) return;
      e.preventDefault();
      const redo = key === "y" || e.shiftKey;
      if (redo ? this.history.canRedo : this.history.canUndo) {
        this.replace(this.history.step(redo), e.target === this.input);
      }
    };
    this.get(".dt-payload").onkeydown = undoKey;
    this.input.onkeydown = e => {
      if (e.isComposing || e.altKey) return;
      if (e.ctrlKey || e.metaKey) return undoKey(e);
      if (e.key !== "Enter" || e.shiftKey) return;
      e.preventDefault();
      this.refresh(this.offset);
    };
    this.search.oninput = () => this.refresh(0, true);
    this.category.onchange = () => this.refresh(0);
    this.scroller.onkeydown = e => this.key(e);
    this.root.oncancel = e => {
      e.preventDefault();
      if (this.editor.dismissValues()) return;
      if (this.editor.close()) this.button("edit").focus();
      else if (!this.bytes.collapse()) this.close();
    };
    this.root.onclose = () => this.close();
    this.root.onkeydown = e => e.stopPropagation();
    document.body.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.open = true;
    if (typeof ResizeObserver === "function") {
      this.resize = new ResizeObserver(() => {
        this.reveal();
        this.editor.reveal();
        this.bytes.reveal();
      });
      this.resize.observe(this.scroller);
      this.resize.observe(this.root);
    }
    this.input.focus({ preventScroll: true });
    this.input.select();
    this.preferred = position;
    this.refresh(Math.floor((position ?? 0) / 60) * 60);
  }

  private offset = 0;
  private preferred?: number;
  private get<T extends HTMLElement = HTMLElement>(q: string): T { return this.root.querySelector<T>(q)!; }
  private button(name: string) { return this.get<HTMLButtonElement>(`[data-act="${name}"]`); }
  private tell(message: string, warn = false) {
    const note = this.get("footer small");
    note.textContent = message;
    note.classList.toggle("warn", warn);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.resize?.disconnect();
    this.editor.close();
    ++this.version;
    clearTimeout(this.timer);
    this.root.close?.();
    this.root.remove();
    this.host.closed();
  }

  private replace(text: string, focus = true) {
    this.history.record(text);
    this.input.value = text;
    this.refresh(this.offset);
    if (focus) {
      this.input.focus();
      this.input.select();
    }
  }

  private refresh(offset: number, wait = false) {
    const ticket = ++this.version;
    this.editor.close();
    this.button("undo").disabled = !this.history.canUndo;
    this.button("redo").disabled = !this.history.canRedo;
    clearTimeout(this.timer);
    this.offset = offset;
    this.selected = -1;
    this.page = undefined;
    this.query = undefined;
    this.cancelCollection();
    this.button("allRows").hidden = true;
    this.button("compare").setAttribute("aria-pressed", String(this.comparing));
    this.get(".dt-comparison").hidden = true;
    this.get("tbody").replaceChildren();
    this.get(".dt-page").textContent = this.get(".dt-selected").textContent = "";
    this.get(".dt-empty").textContent = "";
    this.scroller.removeAttribute("aria-activedescendant");
    this.scroller.setAttribute("aria-busy", "false");
    this.tell("选中信号可查看对应字节，双击或按 Enter 查看定义");
    for (const key of ["copy", "frame", "pad", "edit", "rows", "definition", "prev", "next"]) this.button(key).disabled = true;
    const stats = this.get(".dt-stats");
    stats.classList.remove("warn");
    try {
      this.data = parsePayload(this.input.value);
      this.input.removeAttribute("aria-invalid");
    } catch (e) {
      this.data = [];
      this.bytes.invalid();
      this.input.setAttribute("aria-invalid", "true");
      stats.textContent = errorMessage(e);
      stats.classList.add("warn");
      this.tell("修正载荷后自动重算");
      return;
    }
    this.host.drafts.set(this.host.message, payloadText(this.data));
    this.button("copy").disabled = !this.data.length;
    this.button("frame").disabled = false;
    this.button("pad").disabled = this.data.length >= this.msg.dlc || this.msg.dlc > 64;
    const size = `载荷 ${this.data.length} 字节 · 声明 ${this.msg.dlc} 字节`;
    stats.textContent = size + " · 正在试算…";
    this.bytes.update(this.data);
    this.scroller.setAttribute("aria-busy", "true");
    const query: TrialQuery = {
      message: this.host.message, data: this.data, offset, text: this.search.value,
      category: this.category.value as TrialQuery["category"],
    };
    if (this.comparing) query.baseline = this.bytes.baseline;
    const fetch = async () => {
      try {
        const page = await readTrial(this.host.catalog.info.dbcId, query);
        if (ticket !== this.version) return;
        if (!this.host.current()) return this.close();
        if (offset && offset >= page.count) return this.refresh(0);
        this.page = page;
        this.query = query;
        const { active, inactive, short } = page.counts;
        stats.textContent = size + ` · 已解码 ${active} · 复用未激活 ${inactive} · 载荷不足 ${short}`;
        this.render(page);
      } catch (e) {
        if (ticket !== this.version) return;
        stats.textContent = size;
        this.tell(errorMessage(e), true);
        this.get(".dt-empty").textContent = "读取失败，在载荷框按 Enter 重试";
      } finally {
        if (ticket === this.version) this.scroller.setAttribute("aria-busy", "false");
      }
    };
    if (wait) this.timer = window.setTimeout(() => void fetch(), 120);
    else void fetch();
  }

  private render(page: TrialPage) {
    const { rows, offset, count, limit } = page;
    this.button("prev").disabled = !offset;
    this.button("next").disabled = offset + limit >= count;
    this.button("rows").disabled = !rows.length;
    this.button("allRows").hidden = count <= limit;
    if (page.differences) {
      const summary = this.get(".dt-comparison");
      summary.textContent = comparisonSummary(page.differences, this.bytes.label);
      summary.title = `基准 HEX　${payloadText(this.query?.baseline ?? []) || "0 字节"}`;
      summary.hidden = false;
    }
    this.get(".dt-page").textContent = count ? `${offset + 1}–${offset + rows.length} / ${count}` : "0 项";
    this.get(".dt-empty").textContent = !rows.length ? (this.msg.signalCount ? "没有匹配的信号" : "这条报文没有信号定义") : "";
    if (!rows.length && page.differences && !this.search.value.trim() && this.category.value === "changed") {
      this.get(".dt-empty").textContent = "与基准相比，信号读数和可用状态没有变化";
    }
    const body = this.get("tbody");
    rows.forEach((row, i) => {
      const tr = el("tr");
      tr.id = "trial-row-" + i;
      tr.setAttribute("aria-selected", "false");
      tr.setAttribute("aria-rowindex", String(offset + i + 2));
      tr.classList.toggle("dt-unavailable", !row.value);
      tr.onclick = () => { this.scroller.focus({ preventScroll: true }); this.select(i); };
      tr.ondblclick = () => { this.select(i); this.inspect(); };
      renderReadings(tr, row);
      body.append(tr);
    });
    this.scroller.setAttribute("aria-rowcount", String(count + 1));
    this.scroller.scrollTop = 0;
    const at = rows.findIndex(r => r.signal.position === this.preferred);
    if (rows.length) this.select(Math.max(0, at), false);
  }

  private select(i: number, follow = true) {
    const row = this.page?.rows[i];
    if (!row || i === this.selected) return;
    const body = this.get("tbody");
    body.children[this.selected]?.setAttribute("aria-selected", "false");
    this.selected = i;
    this.preferred = row.signal.position;
    const item = body.children[i];
    item.setAttribute("aria-selected", "true");
    this.scroller.setAttribute("aria-activedescendant", item.id);
    this.button("definition").disabled = false;
    this.editor.close();
    const { signal: s, value: v, issue } = row;
    const edit = this.button("edit");
    edit.disabled = !v;
    edit.title = issue ?? "通过物理值、原始值或十六进制位模式更新试算副本";
    const bits = floatBits(v ?? undefined);
    const line = this.get(".dt-selected");
    const parts = [s.littleEndian ? "Intel" : "Motorola", typeLabel(s), `起始位 ${s.startBit} · ${s.length} 位`, formula(s), bits, issue];
    if (v?.rawExact && !v.floatType) parts.push("物理值按双精度计算，完整整数见原始值");
    line.replaceChildren(el("b", "", `#${s.position + 1} ${s.name}`), "　" + parts.filter(Boolean).join(" · "));
    this.bytes.highlight(s, follow);
    this.reveal();
  }

  private reveal() {
    const item = this.get("tbody").children[this.selected];
    if (!item || this.closed) return;
    const area = this.scroller.getBoundingClientRect();
    const top = area.top + this.get("thead").getBoundingClientRect().height;
    const bottom = area.top + this.scroller.clientHeight;
    const rect = item.getBoundingClientRect();
    if (rect.top < top || rect.height > bottom - top) this.scroller.scrollTop += rect.top - top;
    else if (rect.bottom > bottom) this.scroller.scrollTop += rect.bottom - bottom;
  }

  private key(e: KeyboardEvent) {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || !this.page) return;
    switch (e.key) {
      case "ArrowUp": this.select(this.selected - 1); break;
      case "ArrowDown": this.select(this.selected + 1); break;
      case "Home": this.select(0); break;
      case "End": this.select(this.page.rows.length - 1); break;
      case "PageUp": this.flip(-1); break;
      case "PageDown": this.flip(1); break;
      case "Enter": this.inspect(); break;
      default: return;
    }
    e.preventDefault();
  }

  private flip(dir: number) {
    if (!this.page) return;
    const offset = this.page.offset + dir * this.page.limit;
    if (offset >= 0 && offset < this.page.count) {
      this.scroller.focus({ preventScroll: true });
      this.refresh(offset);
    }
  }

  private inspect() {
    const row = this.page?.rows[this.selected];
    if (!row || !this.host.current()) return;
    this.close();
    this.host.definition(row.signal.position);
  }

  private cancelCollection() {
    this.collecting = undefined;
    this.button("allRows").textContent = "复制全部匹配";
  }

  private async copyAll() {
    const page = this.page, query = this.query;
    if (!page || !query || !this.host.current() || this.closed) return;
    const btn = this.button("allRows");
    if (this.collecting) {
      this.cancelCollection();
      this.tell("已取消复制");
      return;
    }
    const job = this.collecting = {};
    const current = () => this.collecting === job && !this.closed && this.host.current();
    btn.textContent = "取消复制";
    this.tell("正在读取全部匹配信号…");
    try {
      const text = await collectTrialTsv(this.host.catalog.info.dbcId, this.msg, query, page.count, current,
        n => this.tell(`已读取 ${n} / ${page.count} 个信号`));
      if (text === undefined || !current()) return;
      this.cancelCollection();
      await this.copy(text, `全部 ${page.count} 个匹配信号`);
    } catch (e) {
      if (current()) this.tell(errorMessage(e), true);
    } finally {
      if (this.collecting === job) this.cancelCollection();
    }
  }

  private async copy(text: string, what: string) {
    this.cancelCollection();
    const ticket = this.version;
    if (!this.host.current() || this.closed) return;
    if (text.length > TRIAL_COPY_LIMIT || new TextEncoder().encode(text).length > TRIAL_COPY_LIMIT) {
      return this.tell("内容超过 16 MiB，请缩小筛选范围", true);
    }
    try {
      await navigator.clipboard.writeText(text);
      if (ticket === this.version) this.tell("已复制" + what);
    } catch {
      if (ticket === this.version) this.tell("剪贴板不可用", true);
    }
  }
}
