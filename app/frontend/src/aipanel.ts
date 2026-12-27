//! AI section of the right inspector (NoteLume parity: one dock, one
//! conversation). The three log actions are modes of the same composer; their
//! inputs (selected lines / query conditions / scan summary) are rendered as
//! that turn's user message. Switching modes never clears the transcript.
//!
//! The panel is deliberately honest about state: disabled AI shows a guidance
//! card (never a silent no-op), every send displays how much text is about to
//! leave the machine and to which host, and stop/cancel is always reachable.
import { save } from "@tauri-apps/plugin-dialog";
import {
  aiChatCancel,
  aiChatStream,
  aiSaveText,
  ipcErrorZh,
  IpcError,
  type AiConfigView,
  type AiMessage,
  type AiStreamEvent,
} from "./ipc";
import { endpoint } from "./aiendpoint";
import { recentHistory, type AiContext } from "./aitasks";
import { showContextMenu, type CtxRow } from "./contextmenu";

/** Log-scenario actions offered by the composer's mode selector. */
export type AiScenario = "explain" | "errors" | "query";
export type AiMode = "chat" | AiScenario;

export interface AiPanelDeps {
  getConfig: () => AiConfigView | null;
  openSettings: () => void;
  /** Main owns the document and provides a cancellable local sample. */
  runScenario: (kind: AiScenario, note?: string) => void;
}

/** Neutral system prompt; log wording only when the active file is a log. */
function chatSystem(isLog: boolean): string {
  return isLog
    ? "你是 LogLume 的日志分析助手。只依据用户在本轮及历史消息里提供的日志内容回答；" +
        "不要编造日志中不存在的错误码、时间或行号。区分事实与推测，引用行号时写成 L<数字>。用中文回答。"
    : "你是 LogLume 的文件内容分析助手。只依据用户在本轮及历史消息里提供的文件内容回答；" +
        "不要编造文件中不存在的内容。区分事实与推测，引用行号时写成 L<数字>。用中文回答。";
}

function placeholders(isLog: boolean): Record<AiMode, string> {
  return {
    chat: isLog
      ? "询问这段日志…（Enter 发送，Shift+Enter 换行）"
      : "询问当前内容…（Enter 发送，Shift+Enter 换行）",
    explain: isLog
      ? "解释选中的日志行…（可补充要求，Enter 预览）"
      : "解释选中的内容…（可补充要求，Enter 预览）",
    errors: "归纳错误模式…（可补充要求，Enter 预览）",
    query: "总结当前查询结果…（可补充要求，Enter 预览）",
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function errText(err: unknown): string {
  if (err instanceof IpcError) return err.zh;
  return String(err);
}

export class AiPanel {
  readonly root: HTMLElement;
  private readonly bodyEl: HTMLElement;
  private readonly logEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly noticeEl: HTMLElement;
  private readonly badgeEl: HTMLElement;
  private readonly emptyEl: HTMLElement;
  private readonly emptyTitle: HTMLElement;
  private readonly emptyBody: HTMLElement;
  private readonly inputEl: HTMLTextAreaElement;
  private readonly modeEl: HTMLSelectElement;
  private readonly modeOpts = new Map<AiMode, HTMLOptionElement>();
  private readonly modelEl: HTMLButtonElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;
  private readonly foldBtn: HTMLButtonElement;
  /** Whether the active document is a log (drives copy + action gating). */
  private docIsLog = true;
  /** Conversation history as user/assistant turns (system prompts are per turn). */
  private history: AiMessage[] = [];
  private route?: string;
  private generation = 0;
  private active: {
    reqId: number;
    generation: number;
    raw: string;
    pending: string;
    thinking: string;
    textEl: HTMLElement;
    reasonEl: HTMLElement;
    cancelled: boolean;
    userTurn: AiMessage | null;
  } | null = null;
  private frame?: number;
  private seq = 0;
  private busy = false;
  private preparation?: { owner: number; ctl: AbortController };
  private expanded = true;
  /** Transient status line ("正在扫描…"); cleared when a turn starts/ends. */
  private note = "";

  constructor(private readonly deps: AiPanelDeps) {
    this.root = el("section", "ai-panel");
    this.root.id = "ai-panel";

    const head = el("div", "ai-head");
    this.foldBtn = el("button", "ai-fold", "▾");
    this.foldBtn.type = "button";
    this.foldBtn.title = "折叠 / 展开 AI";
    this.foldBtn.setAttribute("aria-expanded", "true");
    this.foldBtn.addEventListener("click", () => this.setExpanded(!this.expanded));
    const mark = el("span", "ai-mark", "✦");
    mark.setAttribute("aria-hidden", "true");
    const title = el("span", "ai-title", "AI");
    this.badgeEl = el("span", "ai-badge", "未启用");
    const spacer = el("span", "ai-spacer");
    const newBtn = el("button", "ai-icon", "+");
    newBtn.type = "button";
    newBtn.title = "新对话（清空当前上下文）";
    newBtn.setAttribute("aria-label", "新对话");
    newBtn.addEventListener("click", () => this.newChat());
    const settingsBtn = el("button", "ai-icon", "⚙");
    settingsBtn.type = "button";
    settingsBtn.title = "AI 设置…";
    settingsBtn.setAttribute("aria-label", "AI 设置");
    settingsBtn.addEventListener("click", () => this.deps.openSettings());
    head.append(mark, title, this.badgeEl, newBtn, settingsBtn, spacer, this.foldBtn);

    this.statusEl = el("div", "ai-status", "");
    this.noticeEl = el("div", "ai-notice", "");
    this.logEl = el("div", "ai-log");
    this.emptyEl = el("div", "ai-empty");
    this.emptyTitle = el("div", "ai-empty-title", "针对当前日志提问");
    this.emptyBody = el(
      "div",
      "ai-empty-body",
      "解释选中行、归纳错误模式、总结查询结果，都是这条对话里的动作：文件片段会在发送前显示预览。",
    );
    const goSettings = el("button", "ai-primary", "前往 AI 设置…");
    goSettings.type = "button";
    goSettings.addEventListener("click", () => this.deps.openSettings());
    this.emptyEl.append(this.emptyTitle, this.emptyBody, goSettings);
    this.logEl.append(this.emptyEl);
    // Right-click a message: copy that turn / the whole transcript / save a reply.
    // The composer textarea keeps its native menu.
    this.logEl.addEventListener("contextmenu", (e) => {
      const bubble = (e.target as Element | null)?.closest(".ai-msg") as HTMLElement | null;
      if (!bubble) return;
      e.preventDefault();
      e.stopPropagation();
      const text = (bubble.querySelector(".ai-text")?.textContent ?? bubble.textContent ?? "").trim();
      const whole = [...this.logEl.querySelectorAll(".ai-text")]
        .map((n) => n.textContent ?? "")
        .filter((t) => t.trim())
        .join("\n\n");
      const rows: CtxRow[] = [
        { label: "复制此条内容", disabled: !text, run: () => this.copy(text, "此条内容") },
        { label: "复制整段对话", disabled: !whole, run: () => this.copy(whole, "整段对话") },
      ];
      if (bubble.classList.contains("ai-msg-assistant") && text) {
        rows.push("sep", { label: "另存为 .md…", run: () => void this.saveReply(text) });
      }
      showContextMenu(e.clientX, e.clientY, rows, "AI 消息");
    });

    const compose = el("div", "ai-compose");
    this.inputEl = el("textarea", "ai-input-box");
    this.inputEl.rows = 3;
    this.inputEl.placeholder = placeholders(this.docIsLog).chat;
    this.inputEl.addEventListener("input", () => this.refresh());
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey) return;
      if (e.isComposing || e.keyCode === 229) return; // IME candidate window
      e.preventDefault();
      this.sendAction();
    });

    const bar = el("div", "ai-bar");
    this.modeEl = el("select", "ai-mode");
    this.modeEl.title = "选择本轮动作";
    for (const [value, label] of [
      ["chat", "对话"],
      ["explain", "解释选中行"],
      ["errors", "归纳错误模式"],
      ["query", "总结查询结果"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      this.modeOpts.set(value, opt);
      this.modeEl.append(opt);
    }
    this.modeEl.addEventListener("change", () => {
      this.syncPlaceholder();
      this.refresh();
    });
    this.modelEl = el("button", "ai-model", "未配置");
    this.modelEl.type = "button";
    this.modelEl.title = "AI 设置…";
    this.modelEl.addEventListener("click", () => this.deps.openSettings());

    this.stopBtn = el("button", "ai-stop", "■");
    this.stopBtn.type = "button";
    this.stopBtn.title = "停止";
    this.stopBtn.setAttribute("aria-label", "停止");
    this.stopBtn.hidden = true;
    this.stopBtn.addEventListener("click", () => void this.cancel());
    this.sendBtn = el("button", "ai-send", "↑");
    this.sendBtn.type = "button";
    this.sendBtn.title = "发送（Enter）";
    this.sendBtn.addEventListener("click", () => this.sendAction());
    const barSpacer = el("span", "ai-spacer");
    bar.append(this.modeEl, this.modelEl, barSpacer, this.stopBtn, this.sendBtn);
    compose.append(this.inputEl, bar);

    this.bodyEl = el("div", "ai-body");
    this.bodyEl.append(this.statusEl, this.noticeEl, this.logEl, compose);
    this.root.append(head, this.bodyEl);

    this.refresh();
  }

  /** Re-render copy/actions for the active document kind (log vs other file). */
  setDocKind(isLog: boolean): void {
    if (this.docIsLog === isLog) return;
    this.docIsLog = isLog;
    this.emptyTitle.textContent = isLog ? "针对当前日志提问" : "针对当前文件提问";
    this.emptyBody.textContent = isLog
      ? "解释选中行、归纳错误模式、总结查询结果，都是这条对话里的动作：文件片段会在发送前显示预览。"
      : "解释选中内容，或直接在下方输入问题发送。归纳错误模式与查询总结仅适用于日志，已禁用。";
    const explain = this.modeOpts.get("explain");
    if (explain) explain.textContent = isLog ? "解释选中行" : "解释选中内容";
    for (const mode of ["errors", "query"] as const) {
      const opt = this.modeOpts.get(mode);
      if (opt) opt.disabled = !isLog;
    }
    if (!isLog && (this.modeEl.value === "errors" || this.modeEl.value === "query")) {
      this.modeEl.value = "chat";
    }
    this.syncPlaceholder();
    this.refresh();
  }

  private syncPlaceholder(): void {
    const text = placeholders(this.docIsLog);
    this.inputEl.placeholder = text[this.modeEl.value as AiMode] ?? text.chat;
  }

  get isExpanded(): boolean {
    return this.expanded;
  }

  /** A local read or review also owns the composer until it ends. */
  get isBusy(): boolean {
    return this.busy;
  }

  /** Expand/collapse the section body (the header stays reachable). */
  setExpanded(on: boolean): void {
    this.expanded = on;
    this.root.classList.toggle("ai-collapsed", !on);
    this.foldBtn.textContent = on ? "▾" : "▸";
    this.foldBtn.setAttribute("aria-expanded", String(on));
    if (on) this.inputEl.focus();
  }

  focusInput(): void {
    this.setExpanded(true);
    this.inputEl.focus();
  }

  /** Transient line above the transcript (e.g. "正在扫描错误行…"). */
  setStatus(text: string): void {
    this.note = text;
    this.syncStatus();
  }

  /** Re-read the config (after the settings modal saves) / UI state. */
  refresh(): void {
    const cfg = this.deps.getConfig();
    const enabled = cfg?.enabled === true;
    const route = enabled ? endpoint(cfg.baseUrl) : "";
    if (this.route !== undefined && route !== this.route) {
      this.generation++;
      if (this.history.length || this.active) {
        this.logEl.append(el("div", "ai-msg", "接口已更换或停用，后续消息不会附带此前的对话。"));
      }
      this.history = [];
      this.noticeEl.textContent = "";
    }
    this.route = route;
    this.badgeEl.textContent = enabled ? cfg?.model || "已启用" : "未启用";
    this.badgeEl.classList.toggle("on", enabled);
    this.badgeEl.title = enabled ? cfg?.baseUrl ?? "" : "";
    this.modelEl.textContent = enabled ? cfg?.model || "已配置" : "未配置";
    this.modelEl.title = enabled ? `${cfg?.model ?? ""} · ${cfg?.baseUrl ?? ""}` : "AI 设置…";
    this.emptyEl.hidden = enabled || this.history.length > 0;
    this.inputEl.disabled = !enabled || this.busy;
    this.modeEl.disabled = !enabled || this.busy;
    this.sendBtn.disabled =
      !enabled || this.busy || (this.modeEl.value === "chat" && this.inputEl.value.trim() === "");
    this.stopBtn.hidden = !this.busy;
    this.sendBtn.title = this.modeEl.value === "chat" ? "发送（Enter）" : "预览发送内容（Enter）";
    this.syncStatus();
  }

  private syncStatus(): void {
    const enabled = this.deps.getConfig()?.enabled === true;
    this.statusEl.textContent = this.active
      ? this.active.cancelled ? "正在停止…" : "正在回复…"
      : this.note
        ? this.note
        : enabled
          ? ""
          : "AI 未启用（默认关闭）。请先在设置中开启并配置，之后才会联网。";
  }

  /** Show a locally detected blocker in the transcript (never a silent no-op). */
  reportBlocked(message: string): void {
    this.setStatus(message);
    if (this.deps.getConfig()?.enabled !== true) {
      this.emptyEl.hidden = false;
      return;
    }
    this.emptyEl.hidden = true;
    const bubble = el("div", "ai-msg ai-msg-error", message);
    this.logEl.append(bubble);
    this.scroll();
  }

  /** Clear the conversation explicitly (the header's "+"). */
  newChat(): void {
    if (this.busy) return;
    this.history = [];
    for (const child of [...this.logEl.children]) {
      if (child !== this.emptyEl) child.remove();
    }
    this.note = "";
    this.noticeEl.textContent = "";
    this.refresh();
    this.inputEl.focus();
  }

  /** A change of tab, editor revision or settings invalidates an outstanding
   * file read and any review dialog. No stale request can reach start(). */
  cancelPreparation(reason: string, owner?: number): void {
    const pending = this.preparation;
    if (!pending || owner !== undefined && owner !== pending.owner) return;
    this.preparation = undefined;
    pending.ctl.abort();
    this.busy = false;
    this.note = reason;
    this.refresh();
  }

  async prepareScenario(
    owner: number,
    make: (signal: AbortSignal, status: (text: string) => void) => Promise<AiContext>,
    valid: () => boolean,
    submittedNote?: string,
  ): Promise<void> {
    const cfg = this.deps.getConfig();
    if (this.busy || !cfg?.enabled) return;
    const pending = this.preparation = { owner, ctl: new AbortController() };
    const signal = pending.ctl.signal;
    const current = () => this.preparation === pending && !signal.aborted;
    const ready = () => {
      if (!current()) return false;
      const now = this.deps.getConfig();
      if (valid() && now?.enabled && cfg.baseUrl === now.baseUrl && cfg.model === now.model) return true;
      this.cancelPreparation("文档、选区、查询或 AI 设置已变化，未发送");
      return false;
    };
    this.busy = true;
    this.note = "正在本机准备样例…";
    this.noticeEl.textContent = "";
    this.refresh();
    try {
      const ctx = await make(signal, text => { if (current()) this.setStatus(text); });
      if (!ready()) return;
      const { reviewExcerpt } = await import("./aipreview");
      if (!ready()) return;
      this.setStatus("正在预览，尚未发送");
      const review = await reviewExcerpt(ctx, this.history, cfg, signal);
      if (!ready()) return;
      if (!review) { this.cancelPreparation("已取消，未发送"); return; }
      this.preparation = undefined;
      this.busy = false;
      const [sys, user] = review.context.messages;
      if (submittedNote && this.inputEl.value.trim() === submittedNote) this.inputEl.value = "";
      this.start([sys, ...review.history, user], review.context.label, user);
    } catch (e) {
      if (!current()) return;
      this.cancelPreparation("");
      this.reportBlocked(e instanceof IpcError ? e.zh : e instanceof Error ? e.message : String(e));
    }
  }

  private sendAction(): void {
    const mode = this.modeEl.value as AiMode;
    if (mode === "chat") {
      void this.sendChat();
      return;
    }
    if (this.busy) return;
    if (this.deps.getConfig()?.enabled !== true) {
      this.refresh();
      return;
    }
    const note = this.inputEl.value.trim();
    this.note = "";
    this.deps.runScenario(mode, note || undefined);
  }

  private async sendChat(): Promise<void> {
    const text = this.inputEl.value.trim();
    if (!text || this.busy) return;
    const cfg = this.deps.getConfig();
    if (!cfg?.enabled) {
      this.refresh();
      return;
    }
    const userTurn: AiMessage = { role: "user", content: text };
    const system: AiMessage = { role: "system", content: chatSystem(this.docIsLog) };
    try {
      const prior = recentHistory([system, userTurn], this.history);
      const label = `约 ${text.length} 字符` +
        (this.history.length ? ` · 附带 ${prior.length}/${this.history.length} 条历史` : "");
      this.inputEl.value = "";
      this.start([system, ...prior, userTurn], label, userTurn);
    } catch (e) {
      this.reportBlocked(e instanceof Error ? e.message : String(e));
    }
  }

  private start(request: AiMessage[], label: string, userTurn: AiMessage | null): void {
    const cfg = this.deps.getConfig();
    if (!cfg?.enabled || this.busy) {
      this.refresh();
      return;
    }
    this.note = "";
    // Show the actual turn input (scenario excerpts included) as the user bubble.
    if (userTurn) this.pushBubble("user", userTurn.content);

    const bubble = el("div", "ai-msg ai-msg-assistant");
    const reasonEl = el("pre", "ai-reason");
    const reasonBox = el("details", "ai-reason-box");
    reasonBox.append(el("summary", "", "推理过程"), reasonEl);
    reasonBox.hidden = true;
    const textEl = el("div", "ai-text", "");
    const tools = el("div", "ai-msg-tools");
    bubble.append(reasonBox, textEl, tools);
    this.logEl.append(bubble);
    this.scroll();

    const reqId = ++this.seq;
    this.active = {
      reqId, generation: this.generation, raw: "", pending: "", thinking: "",
      textEl, reasonEl, cancelled: false, userTurn,
    };
    this.busy = true;
    this.noticeEl.textContent = `将发送：${label} → ${hostOf(cfg.baseUrl)}`;
    this.refresh();
    textEl.textContent = "…";

    const destination = { baseUrl: cfg.baseUrl, model: cfg.model };
    void aiChatStream({ reqId, destination, messages: request }, (ev) => this.onEvent(ev)).catch((err) => {
      if (!this.active || this.active.reqId !== reqId) return;
      if (this.active.cancelled) this.finish();
      else this.fail(errText(err));
    });
  }

  private async cancel(): Promise<void> {
    if (this.preparation) { this.cancelPreparation("已停止取样，未发送"); return; }
    const a = this.active;
    if (!a) return;
    a.cancelled = true;
    this.stopBtn.disabled = true;
    this.syncStatus();
    try {
      // When cancellation beats Rust registration, ready retries below.
      await aiChatCancel(a.reqId);
    } catch (err) {
      if (this.active !== a) return;
      a.cancelled = false;
      this.stopBtn.disabled = false;
      this.statusEl.textContent = errText(err);
    }
  }

  private onEvent(ev: AiStreamEvent): void {
    const a = this.active;
    if (!a || ev.reqId !== a.reqId) return;
    if (ev.kind === "ready") {
      if (a.cancelled) void this.cancel();
    } else if (ev.kind === "error" || ev.kind === "done") {
      if (ev.kind === "error" && !a.cancelled) this.fail(ipcErrorZh(ev.code ?? "ai_http", ev.error));
      else this.finish();
    } else if (!a.cancelled && ev.delta) {
      if (ev.kind === "chunk") a.pending += ev.delta;
      else a.thinking += ev.delta;
      if (this.frame === undefined) this.frame = requestAnimationFrame(() => this.flushReply());
    }
  }

  /** Append only new text once per frame. Let readers stay scrolled up. */
  private flushReply(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    const a = this.active;
    if (!a || (!a.thinking && !a.pending)) return;
    const log = this.logEl;
    const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    if (a.thinking) {
      const box = a.reasonEl.parentElement;
      if (box) box.hidden = false;
      a.reasonEl.append(a.thinking);
      a.thinking = "";
    }
    if (a.pending) {
      if (!a.raw) a.textEl.textContent = "";
      a.textEl.append(a.pending);
      a.raw += a.pending;
      a.pending = "";
    }
    if (follow) this.scroll();
  }

  private commitTurn(): void {
    const a = this.active;
    if (!a) return;
    if (a.userTurn && a.generation === this.generation) this.history.push(a.userTurn);
    a.userTurn = null;
  }

  private fail(message: string): void {
    const a = this.active;
    if (!a) return;
    this.flushReply();
    // Keep a partial answer usable, but never add it to future requests.
    const err = el("div", "ai-msg-error", message);
    a.textEl.parentElement?.append(err);
    if (a.raw.trim() === "") a.textEl.textContent = "";
    else this.addReplyTools(a.textEl.parentElement as HTMLElement, a.raw);
    this.stopActive();
    this.statusEl.textContent = message;
  }

  private finish(): void {
    const a = this.active;
    if (!a) return;
    this.flushReply();
    if (a.raw.trim() === "") {
      a.textEl.textContent = a.cancelled ? "（已停止）" : "（没有返回正文）";
    } else {
      if (!a.cancelled && a.generation === this.generation) {
        this.commitTurn();
        this.history.push({ role: "assistant", content: a.raw });
      }
      this.addReplyTools(a.textEl.parentElement as HTMLElement, a.raw);
      if (a.cancelled) a.textEl.after(el("div", "ai-status", "已停止，仅保留收到的部分"));
    }
    this.stopActive();
  }

  private stopActive(): void {
    this.active = null;
    this.busy = false;
    this.stopBtn.disabled = false;
    this.note = "";
    this.refresh();
  }

  private addReplyTools(host: HTMLElement, raw: string): void {
    const tools = host.querySelector(".ai-msg-tools");
    if (!tools) return;
    tools.textContent = "";
    const copy = el("button", "ai-ghost", "复制");
    copy.type = "button";
    copy.addEventListener("click", () => {
      void navigator.clipboard
        .writeText(raw)
        .then(() => {
          copy.textContent = "已复制";
        })
        .catch(() => {
          this.note = "复制失败（剪贴板不可用）";
          this.syncStatus();
        });
    });
    const saveBtn = el("button", "ai-ghost", "另存为 .md…");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => void this.saveReply(raw));
    tools.append(copy, saveBtn);
  }

  private copy(text: string, what: string): void {
    void navigator.clipboard.writeText(text).then(
      () => {
        this.note = `已复制${what}`;
        this.syncStatus();
      },
      () => {
        this.note = "复制失败（剪贴板不可用）";
        this.syncStatus();
      },
    );
  }

  private async saveReply(raw: string): Promise<void> {
    try {
      const path = await save({
        defaultPath: "ai-reply.md",
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (!path) return;
      await aiSaveText(path, raw);
      this.note = `已保存：${path}`;
      this.syncStatus();
    } catch (err) {
      this.note = errText(err);
      this.syncStatus();
    }
  }

  private pushBubble(role: "user" | "assistant", text: string): HTMLElement {
    const bubble = el("div", `ai-msg ai-msg-${role}`);
    bubble.append(el("div", "ai-text", text));
    this.logEl.append(bubble);
    this.scroll();
    return bubble;
  }

  private scroll(): void {
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }
}
