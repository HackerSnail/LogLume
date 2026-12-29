import { open, save } from "@tauri-apps/plugin-dialog";
import type { CanFilter } from "./canfilter";
import { IpcError, revealInFolder, type LineInput } from "./ipc";
import { CAN_REGEX_TITLE } from "./can-regex";
import { fillScope, layout, readForm } from "./can-timing-form";
import { FieldError, timing, type Progress, type Query, type TimingSource } from "./can-timing-model";
import { number } from "./can-timing-grid";
import { TimingReport } from "./can-timing-report";
import type { ReportHost } from "./can-report-pages";
import { SignalReport } from "./can-signal-report";
import { defaultSummary, signalReport, type Definition, type SignalQuery } from "./can-signal-report-model";
import type { Catalog } from "./dbc-model";
import "./can-timing.css";

interface DocumentSource {
  id: number;
  name: string;
  kind: string;
  regex: string;
  selection?: string;
  trial?: import("./pattern-rules").TrialSource;
  filter: CanFilter;
  current(): boolean;
  input(): LineInput;
  reveal(line: number): void;
}
interface Host {
  catalog?: Catalog;
  doc?: DocumentSource;
  blf?: { path: string; filter: CanFilter };
  closed(): void;
}
const message = (e: unknown) => e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e);
const basename = (path: string) => path.split(/[\\/]/).pop() || "CAN";
const changed = "原文已变化，请重新打开 CAN 检查";
const release = (id: number) => { void timing.close(id).catch(() => {}); };

export class TimingDialog {
  private readonly root = document.createElement("dialog");
  private readonly form: HTMLFormElement;
  private readonly panel: HTMLElement;
  private readonly back = document.createElement("div");
  private report?: TimingReport | SignalReport;
  private closing = false;
  get signals(): boolean { return !!this.host.catalog; }
  private get firstField(): string { return this.signals ? "ids" : "lower"; }
  private task?: AbortController;
  private publishing = false;
  private closed = false;
  private saved?: string;
  private path?: string;
  private format: string;
  private usingBlf = false;
  private stale = false;
  private focus?: HTMLElement;

  constructor(private readonly host: Host) {
    this.root.className = "ct-dialog";
    this.root.setAttribute("aria-labelledby", "ct-title");
    this.root.innerHTML = layout(this.signals);
    if (host.catalog) {
      this.root.classList.add("ct-signals");
      const { info, path, name } = host.catalog;
      const db = this.el(".ct-catalog");
      db.textContent = `DBC · ${name} · ${number(info.messages.length)} 个报文` +
        (info.errors.length ? ` · ${number(info.errors.length)} 处导入告警` : "");
      db.title = path;
      db.classList.toggle("ct-anomaly", info.errors.length > 0);
    }
    this.form = this.el("form");
    this.panel = this.el(".ct-report");
    this.path = host.blf?.path;
    this.format = host.doc?.kind ?? "candump";
    this.field("regex").value = host.doc?.regex ?? "";
    this.field("regex").title = CAN_REGEX_TITLE;
    this.back.className = "ct-return";
    const closeTitle = this.signals ? "关闭越界报告" : "关闭周期报告";
    this.back.innerHTML = `<button></button><button aria-label="${closeTitle}" title="${closeTitle}">×</button>`;
    this.back.hidden = true;
    this.back.querySelector("button")!.onclick = () => this.resume();
    this.back.querySelectorAll("button")[1].onclick = () => this.close();
    this.action("settings", () => this.showForm());
    this.action("back", () => this.showReport());
    this.action("blf", () => void this.pick());
    this.action("doc", () => this.source(false));
    this.button("trial").hidden = !host.doc?.trial;
    this.action("trial", () => void this.trial());
    this.action("clear", () => {
      fillScope(this.form, {});
      this.field("upper").value = this.field("lower").value = "";
      this.form.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
      this.feedback("");
      this.error(this.stale && !this.blf ? changed : "");
    });
    this.action("selection", () => { this.field("range").value = host.doc?.selection ?? ""; });
    this.action("close", () => this.close());
    this.action("stop", () => this.stop());
    this.action("folder", () => {
      if (this.saved) void revealInFolder(this.saved).catch(e => this.error(message(e)));
    });
    this.field("format").onchange = () => {
      const value = this.field("format").value;
      if (value === "blf" && !this.path) {
        this.field("format").value = this.format;
        void this.pick();
      } else {
        if (value !== "blf") this.format = value;
        this.source(value === "blf", (value === "blf") !== this.usingBlf);
      }
    };
    this.form.onsubmit = e => { e.preventDefault(); this.start(); };
    this.form.oninput = () => {
      this.error(this.stale && !this.blf ? changed : "");
      this.form.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
    };
    this.root.addEventListener("cancel", e => { e.preventDefault(); this.close(); });
    this.root.addEventListener("keydown", e => {
      if (e.isComposing || this.task) return;
      if (!this.form.hidden && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        this.start();
      } else if (!this.panel.hidden && (e.key === "PageDown" || e.key === "PageUp") &&
          !(e.target instanceof HTMLSelectElement)) {
        e.preventDefault();
        this.report?.step(e.key === "PageUp");
      }
    });
    document.body.append(this.root, this.back);
    this.source(!!this.path || !host.doc);
    this.root.showModal();
    if (!host.doc && !this.path) this.button("blf").focus();
    else this.field(this.firstField).focus();
  }

  private el<T extends HTMLElement = HTMLElement>(s: string) { return this.root.querySelector<T>(s)!; }
  private field(name: string) { return this.el<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`); }
  private button(name: string) { return this.el<HTMLButtonElement>(`[data-action="${name}"]`); }
  private action(name: string, run: () => void) { this.button(name).onclick = run; }
  private get blf() { return this.field("format").value === "blf"; }
  private get current() { return !this.stale && !!this.host.doc?.current(); }

  private label(name: string, title = name): void {
    const el = this.el(".ct-source");
    el.textContent = name;
    el.title = title;
  }

  private source(blf: boolean, reset = true): void {
    const { doc } = this.host;
    this.usingBlf = blf;
    this.field("format").value = blf ? "blf" : this.format;
    this.field("format").disabled = !doc || this.stale;
    this.button("doc").hidden = !blf || !doc || this.stale;
    this.button("selection").hidden = blf || !doc?.selection;
    this.el(".ct-range-name").textContent = blf ? "帧序号" : "原文行号";
    this.el(".ct-pattern").hidden = blf || this.format !== "regex";
    this.label(blf ? this.path ? basename(this.path) : "请先选择 BLF 文件" : doc!.name, blf ? this.path : undefined);
    if (reset) {
      const selected = this.host.blf;
      const filter = blf ? selected?.path === this.path ? selected?.filter : undefined : doc?.filter;
      fillScope(this.form, filter ?? {});
      this.form.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
    }
    this.button("start").disabled = blf ? !this.path : !this.current;
    this.error(this.stale && !blf ? changed : "");
    this.feedback("");
  }

  private async trial(): Promise<void> {
    const trial = this.host.doc?.trial;
    if (!trial || !this.current || this.task) return;
    try {
      const { openCanPattern } = await import("./can-regex-dialog");
      if (this.closed || !this.root.open || this.task || this.form.hidden || this.blf ||
          this.format !== "regex" || !this.current || document.querySelector(".pattern-dialog")) return;
      const field = this.field("regex");
      openCanPattern(trial, field.value, this.signals ? "limits" : "timing", value => {
        if (!this.current || this.closed) return;
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
      });
    } catch (e) { this.error(message(e)); }
  }

  private async pick(): Promise<void> {
    if (this.task) return;
    try {
      const path = await open({ multiple: false, filters: [{ name: "Vector BLF", extensions: ["blf"] }] });
      if (this.closed || !path || typeof path !== "string") return;
      this.path = path;
      this.source(true);
      this.field(this.firstField).focus();
    } catch (e) { this.error(message(e)); }
  }

  private showForm(): void {
    this.form.hidden = false;
    this.panel.hidden = true;
    this.root.classList.remove("has-report");
    this.button("settings").hidden = true;
    this.button("back").hidden = !this.report;
    this.source(this.blf, false);
    this.field(this.firstField).focus();
  }

  private showReport(): void {
    if (!this.report) return;
    this.form.hidden = true;
    this.panel.hidden = false;
    this.root.classList.add("has-report");
    this.button("settings").hidden = false;
    this.label(this.report.name);
    this.error("");
    this.feedback("");
  }

  private error(text: string): void {
    this.el(".ct-error").textContent = text;
    if (text) this.root.scrollTop = this.root.scrollHeight;
  }

  private feedback(text: string): void {
    this.el(".ct-feedback").hidden = !text;
    this.el('[role="status"]').textContent = text;
    this.button("folder").hidden = !this.saved || !text || !!this.task;
  }

  private stop(): void {
    if (!this.task || this.publishing) return;
    this.task.abort();
    this.feedback("正在停止…");
    this.button("stop").disabled = true;
  }

  private busy(busy: boolean): void {
    this.el<HTMLFieldSetElement>("fieldset").disabled = busy;
    this.panel.inert = busy;
    this.button("settings").disabled = busy;
    this.button("close").disabled = this.publishing;
    this.button("stop").hidden = !busy || this.publishing;
    this.button("stop").disabled = false;
    this.el("progress").hidden = !busy;
    this.root.setAttribute("aria-busy", String(busy));
  }

  private async run(label: string, work: (progress: Progress, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.task || this.closed) return;
    const focus = document.activeElement;
    const { signal } = this.task = new AbortController();
    this.saved = undefined;
    this.error("");
    this.busy(true);
    this.feedback(label + "…");
    const bar = this.el<HTMLProgressElement>("progress");
    bar.removeAttribute("value");
    const progress: Progress = p => {
      if (signal.aborted || this.closed || !p.done) return;
      if (p.total) {
        bar.max = p.total;
        bar.value = p.done;
      }
      this.feedback(p.total ? `${label} · ${number(p.done)} / ${number(p.total)} · 匹配 ${number(p.matched)}`
        : `已解码 ${number(p.done)} 帧 · 选中 ${number(p.matched)} 帧`);
    };
    try {
      await work(progress, signal);
      if (!this.saved) this.feedback("");
    } catch (e) {
      if (!signal.aborted) {
        if (e instanceof IpcError && e.payload.code === "conflict" && e.message.includes("CAN 报告")) {
          this.discard();
          this.showForm();
        }
        this.error(message(e));
      }
      this.feedback("");
    } finally {
      this.publishing = false;
      this.task = undefined;
      this.busy(false);
      if (signal.aborted) this.feedback(label.startsWith("导出") ? "导出已停止，未写入目标文件" : "操作已停止");
      if (this.saved) this.button("folder").hidden = false;
      if (this.closing) this.close();
      if (this.closed) return;
      if (this.form.hidden && this.panel.contains(focus) && focus instanceof HTMLElement && focus.isConnected) {
        focus.focus({ preventScroll: true });
      } else if (this.form.hidden) this.el(".ct-grid").focus({ preventScroll: true });
      else if (this.stale && !this.blf) this.error(changed);
      else if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
    }
  }

  private start(): void {
    if (this.task || this.form.hidden) return;
    let source: TimingSource;
    let options;
    const blf = this.blf;
    const doc = this.host.doc;
    try {
      options = readForm(this.form, this.host.catalog?.info.dbcId);
      if (blf) {
        if (!this.path) throw new Error("请先选择 BLF 文件");
        source = { kind: "blf", path: this.path };
      } else {
        if (!doc || !this.current) throw new Error(changed);
        source = { kind: "document", docId: doc.id, input: doc.input(), sourceKind: this.format,
          regex: this.format === "regex" ? this.field("regex").value : undefined };
      }
    } catch (e) {
      this.error(message(e));
      if (e instanceof FieldError) {
        const field = this.field(e.field);
        field.setAttribute("aria-invalid", "true");
        field.focus();
      }
      return;
    }
    const name = blf ? basename(this.path!) : doc!.name;
    const lower = this.field("lower").value.trim();
    const upper = this.field("upper").value.trim();
    const value = (key: string) => this.field(key).value.trim();
    const limits = this.signals ? [this.host.catalog!.name,
      lower || upper ? `${lower || "−∞"} … ${upper || "∞"}` : "DBC 范围",
      value("signal"), value("position") && "#" + value("position"),
      value("minFrames") && `至少 ${value("minFrames")} 帧`,
      value("minSpan") && `跨度 ≥ ${value("minSpan")} ms`,
      value("maxGap") && `间隔 ≤ ${value("maxGap")} ms`,
    ].filter(Boolean).join(" · ") : lower || upper ? `${lower || "0"} – ${upper || "∞"} ms` : "不限制间隔";
    const filters = ["ids", "channel", "extended", "frameKind", "range"].flatMap((key, i) => {
      const el = this.field(key);
      if (!el.value.trim()) return [];
      return [el instanceof HTMLSelectElement ? el.selectedOptions[0].text :
        ["ID ", "CAN", "", "", blf ? "帧 " : "行 "][i] + el.value.trim()];
    });
    const conditions = [blf ? "BLF" : this.format, limits, ...filters].join(" · ");
    // Returning to an existing report after editing criteria must not transfer
    // the new source, regex, or line range into a single-signal recheck.
    const narrow = this.makeRecheck(source.kind === "blf" ? source.path : undefined);
    this.discard();
    const host: ReportHost = {
      run: (label, task) => void this.run(label, task),
      reveal: line => this.reveal(line),
      error: text => this.error(text),
      copy: text => void this.copy(text),
      save: (query, count) => this.save(query, count),
    };
    void this.run("扫描报文", async (progress, signal) => {
      let sessionId: number | undefined;
      try {
        if ("limits" in options) {
          const info = await signalReport.start(source, options, progress, signal);
          sessionId = info.sessionId;
          if (signal.aborted || this.closed) return;
          const page = await signalReport.page(sessionId, defaultSummary, 0, progress, signal);
          if (signal.aborted || this.closed) return;
          const report = new SignalReport(this.panel, host, info, name, blf, conditions, narrow);
          report.show(page);
          this.report = report;
        } else {
          const info = await timing.start(source, options, progress, signal);
          sessionId = info.sessionId;
          if (signal.aborted || this.closed) return;
          const page = await timing.page(sessionId, { view: "series", sort: "key" }, 0, progress, signal);
          if (signal.aborted || this.closed) return;
          const report = new TimingReport(this.panel, host, info, name, blf, conditions);
          report.show(page);
          this.report = report;
        }
        this.showReport();
      } finally {
        if (sessionId !== undefined && this.report?.info.sessionId !== sessionId) release(sessionId);
      }
    });
  }

  // Keep only the controls and path here. Capturing TimingSource in this
  // callback would keep a potentially large, unsaved text snapshot alive.
  private makeRecheck(path?: string): (field: Definition) => void {
    const form = new FormData(this.form);
    const format = this.format;
    return field => this.narrow(field, form, format, path);
  }

  private narrow(field: Definition, form: FormData, format: string, path?: string): void {
    if (this.task || !this.report) return;
    if (path) this.path = path;
    else this.format = format;
    this.source(!!path, false);
    form.forEach((value, key) => { if (typeof value === "string") this.field(key).value = value; });
    this.field("ids").value = "0x" + field.key.id.toString(16).toUpperCase();
    this.field("channel").value = String(field.key.channel);
    this.field("extended").value = field.key.extended ? "extended" : "standard";
    this.field("frameKind").value = field.key.kind;
    // A clipped label is for display only. Position still selects the full declaration.
    this.field("signal").value = field.signal.endsWith("…") ? "" : field.signal;
    this.field("position").value = String(field.position);
    this.form.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
    this.showForm();
    this.field("lower").focus();
  }

  private async copy(text: string): Promise<void> {
    try {
      this.saved = undefined;
      await navigator.clipboard.writeText(text);
      this.feedback(this.report?.blf ? "已复制本页，含表头和完整帧号" : "已复制本页，含表头和完整行号");
    } catch (e) { this.error("复制失败，" + message(e)); }
  }

  private save(query: Query | SignalQuery, count: number): void {
    const report = this.report;
    if (!report || !count) return;
    const sessionId = report.info.sessionId;
    const label = { series: "周期汇总", events: "周期异常", signals: "信号汇总", runs: "越界明细" }[query.view];
    void this.run("导出 " + number(count) + " 项", async (progress, signal) => {
      const path = await save({ defaultPath: `${report.name}-${label}.csv`,
        filters: [{ name: "CSV", extensions: ["csv"] }] });
      if (!path || signal.aborted) return;
      const result = await timing.prepare(sessionId, query, path, progress, signal);
      if (signal.aborted || report !== this.report || (!report.blf && !this.current) || count !== result.written) {
        await timing.finish(sessionId, result.id, false);
        if (!signal.aborted) throw new Error("报告内容变化，未保存文件，请重新检查");
        return;
      }
      this.publishing = true;
      this.busy(true);
      this.feedback("正在保存…");
      await timing.finish(sessionId, result.id, true);
      this.saved = path;
      this.feedback(`已导出 ${number(result.written)} 项 · ${basename(path)}`);
    });
  }

  private reveal(line: number): void {
    if (this.task || !this.report || this.report.blf) return;
    if (!this.current) { this.error(changed); return; }
    this.focus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    this.root.close();
    this.back.hidden = false;
    this.back.querySelector("button")!.textContent = `返回${this.signals ? "越界" : "周期"}报告 · 第 ${number(this.report.page)} 页`;
    this.host.doc!.reveal(line);
  }

  resume(): void {
    if (this.closed || this.root.open || document.querySelector("dialog[open]")) return;
    if (!this.current) { this.close(); return; }
    this.back.hidden = true;
    const grid = this.el(".ct-grid");
    const top = grid.scrollTop, left = grid.scrollLeft;
    this.root.showModal();
    this.focus?.focus({ preventScroll: true });
    grid.scrollTop = top;
    grid.scrollLeft = left;
  }

  activate(id: number): void {
    if (!this.root.open && id !== this.host.doc?.id) this.close();
    else if (id !== this.host.doc?.id && this.host.doc) this.invalidate(this.host.doc.id);
  }

  invalidate(id: number): void {
    if (id !== this.host.doc?.id || this.closed) return;
    this.stale = true;
    if (!this.root.open) { this.close(); return; }
    if (this.report && !this.report.blf) this.discard();
    if (this.form.hidden && this.report?.blf) {
      if (!this.blf) this.source(true);
      return;
    }
    if (!this.blf || this.form.hidden) {
      this.stop();
      this.showForm();
      this.error(changed);
    } else this.source(true, false);
  }

  private discard(): void {
    if (this.report) release(this.report.info.sessionId);
    this.report = undefined;
    this.button("back").hidden = true;
  }

  /** Host-driven replacement also closes a scan that is still winding down. */
  dismiss(): void {
    this.closing = true;
    this.close();
  }

  private close(): void {
    if (this.closed) return;
    if (this.task) { this.stop(); return; }
    this.closed = true;
    this.discard();
    if (this.root.open) this.root.close();
    this.root.remove();
    this.back.remove();
    this.host.closed();
  }
}
