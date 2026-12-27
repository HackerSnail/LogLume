import type { ScriptEntry, ScriptSource, ScriptConsole, ScriptProgress, ScriptStats } from "./ipc";
import { scriptResults, type TrialOps } from "./script-preview";
export { scriptSample } from "./script-preview";
import { StreamJob } from "./lineinput";
import { el, errorText, scriptPrompt, SCRIPT_TEMPLATE } from "./script-library";
import "./script-ui.css";

export { SCRIPT_TEMPLATE };
export interface ScriptModalOpts extends TrialOps {
  owner?: number;
  hasDocument: () => boolean;
  defaultOutputBase: () => string;
  list: () => Promise<ScriptEntry[]>;
  read: (name: string) => Promise<ScriptSource>;
  write: (name: string, text: string, expected: string | null) => Promise<string>;
  remove: (name: string, expected: string) => Promise<void>;
  chooseTarget: (base: string) => Promise<string | null>;
  run: (args: {
    code: string;
    targetPath: string;
    onConsole: (m: ScriptConsole) => void;
    onProgress: (p: ScriptProgress) => void;
    onDone: (s: ScriptStats) => void;
  }) => Promise<number>;
  cancel: (reqId: number) => Promise<void>;
  onClose: () => void;
}
export interface ScriptModal {
  requestClose(): Promise<boolean>;
  invalidateSource(id: number): void;
}

export function openScriptModal(opts: ScriptModalOpts): ScriptModal {
  let scripts: ScriptEntry[] = [];
  let current: { name: string; version: string; encoding: string } | null = null;
  let saved = SCRIPT_TEMPLATE;
  let busy = false;
  let job: StreamJob | null = null;
  let refreshId = 0;
  let sourceVersion = 0;
  const appRoot = document.getElementById("app");
  const previous = document.activeElement;
  const overlay = el("div", "script-modal");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", "脚本管理器");
  overlay.setAttribute("aria-modal", "true");
  const box = el("div", "script-box");
  const head = el("div", "script-head");
  const currentName = el("strong", "script-current");
  const closeBtn = el("button", "script-close", "关闭");
  closeBtn.title = "关闭脚本管理器 (Esc)";
  head.append(el("span", "script-title", "脚本管理器"), currentName, closeBtn);

  const body = el("div", "script-body");
  const side = el("div", "script-side");
  const bar = el("div", "script-library");
  const count = el("strong", "script-count");
  const refreshBtn = el("button", "script-refresh", "刷新");
  const newBtn = el("button", "script-new", "新建");
  newBtn.title = "从模板新建脚本 (Ctrl+N)";
  bar.append(count, refreshBtn, newBtn);
  const filter = el("input", "script-filter");
  filter.type = "search";
  filter.placeholder = "筛选脚本";
  filter.setAttribute("aria-label", filter.placeholder);
  const list = el("div", "script-list");
  side.append(bar, filter, list);

  const main = el("div", "script-main");
  const toolbar = el("div", "script-toolbar");
  const saveBtn = el("button", "script-save", "保存");
  saveBtn.title = "保存 (Ctrl+S)";
  const copyBtn = el("button", "script-save-as", "另存为");
  copyBtn.title = "另存为 UTF-8 副本 (Ctrl+Shift+S)";
  const reloadBtn = el("button", "script-reload", "重新加载");
  const delBtn = el("button", "script-delete", "删除");
  const runBtn = el("button", "script-run btn btn-primary", "导出全文…");
  runBtn.title = "在当前文档上运行编辑中的代码 (Ctrl+Enter)";
  const cancelBtn = el("button", "script-cancel", "停止");
  const scope = el("select", "script-scope");
  scope.setAttribute("aria-label", "预览范围");
  scope.add(new Option("文件开头", "head"));
  const selection = new Option("选中行", "selection");
  selection.disabled = !opts.selected;
  scope.add(selection);
  scope.value = opts.selected ? "selection" : "head";
  scope.title = "试跑只处理样本，选中行保留原行号，运行并导出始终处理全文";
  const limit = el("input", "script-limit");
  limit.type = "number";
  limit.min = "1";
  limit.max = "200";
  limit.value = "20";
  limit.title = "最多预览行数 (1–200)";
  limit.setAttribute("aria-label", limit.title);
  const trial = el("button", "script-trial", "预览");
  trial.title = "试跑样本，查看原文和输出 (Ctrl+Shift+Enter)";
  const sample = el("div", "script-sample");
  sample.append(scope, limit, el("span", "", "行"), trial);
  toolbar.append(saveBtn, copyBtn, reloadBtn, delBtn, sample, runBtn, cancelBtn);
  const editor = el("textarea", "script-editor");
  editor.value = saved;
  editor.spellcheck = false;
  editor.wrap = "off";
  editor.autocomplete = "off";
  editor.setAttribute("aria-label", "QuickJS 脚本代码");
  const hint = el("div", "script-hint", "onLine(line, ctx)  返回字符串写出，返回 null 跳过。ctx.lineNumber 从 1 开始。");
  const results = scriptResults(opts, opts.hasDocument() ? opts.defaultOutputBase() : "未打开文档", notice, requestClose);
  const appendConsole = results.append;
  const status = el("div", "script-status");
  status.setAttribute("role", "status");
  main.append(toolbar, editor, hint, results.root, status);
  body.append(side, main);
  box.append(head, body);
  overlay.append(box);

  function notice(message: string, error = false): void {
    status.textContent = message;
    status.classList.toggle("script-error", error);
    status.title = message;
  }

  function dirty(): boolean { return editor.value !== saved; }
  function updateTitle(): void {
    currentName.textContent = (current?.name ?? "未命名") + (dirty() ? " · 未保存" : "");
    currentName.title = current?.encoding ?? "UTF-8";
    currentName.classList.toggle("dirty", dirty());
  }

  function controls(): void {
    const locked = busy || !!job;
    editor.readOnly = locked;
    saveBtn.disabled = copyBtn.disabled = newBtn.disabled = refreshBtn.disabled = locked;
    reloadBtn.disabled = delBtn.disabled = locked || !current;
    trial.disabled = scope.disabled = limit.disabled = runBtn.disabled = locked;
    runBtn.hidden = !!job;
    cancelBtn.hidden = !job;
    cancelBtn.disabled = !!job?.stopped;
    list.inert = locked;
    updateTitle();
    if (overlay.isConnected && !box.inert && document.activeElement === document.body) {
      if (job && !job.stopped) cancelBtn.focus();
      else if (!locked) editor.focus();
    }
  }

  // Serialize all transitions, including the OS file picker. A read response can
  // never replace a newer selection or overwrite edits made while switching.
  async function action(work: () => Promise<boolean | void>): Promise<boolean> {
    if (busy || !overlay.isConnected) return false;
    if (job) {
      notice("脚本运行中，请先停止或等待完成");
      return false;
    }
    busy = true;
    controls();
    try {
      return (await work()) !== false;
    } catch (error) {
      notice(errorText(error), true);
      return false;
    } finally {
      busy = false;
      controls();
    }
  }

  function renderList(): void {
    const text = filter.value.trim().toLowerCase();
    const visible = scripts.filter((s) => s.name.toLowerCase().includes(text));
    count.textContent = `脚本库 · ${visible.length}`;
    list.replaceChildren();
    if (!visible.length) {
      list.append(el("div", "script-empty", text ? "没有匹配的脚本" : "可以直接编辑右侧代码，或从模板新建。"));
    }
    for (const s of visible) {
      const row = el("button", "script-row");
      row.dataset.name = s.name;
      if (s.name === current?.name) {
        row.classList.add("active");
        row.setAttribute("aria-current", "true");
      }
      const size = s.sizeBytes < 1024 ? `${s.sizeBytes} B` : `${(s.sizeBytes / 1024).toFixed(1)} KiB`;
      row.append(el("span", "script-name", s.name), el("span", "script-meta", size));
      row.title = `${s.name}\n${new Date(s.modifiedMs).toLocaleString()}`;
      row.onclick = () => {
        if (s.name === current?.name) { editor.focus(); return; }
        void action(async () => {
          if (await leave()) await load(s.name);
        });
      };
      list.append(row);
    }
  }

  async function refresh(): Promise<void> {
    const id = ++refreshId;
    try {
      const entries = await opts.list();
      if (id !== refreshId || !overlay.isConnected) return;
      scripts = entries;
      renderList();
      list.querySelector(".active")?.scrollIntoView?.({ block: "nearest" });
    } catch (e) {
      if (id === refreshId) notice(`脚本列表加载失败，${errorText(e)}`, true);
    }
  }

  function replaceCode(code: string): void {
    editor.value = code;
    saved = editor.value;
    editor.setSelectionRange(0, 0);
    editor.scrollTop = editor.scrollLeft = 0;
    results.reset();
    editor.focus();
    updateTitle();
  }

  async function load(name: string): Promise<void> {
    const { text, version, encoding } = await opts.read(name);
    current = { name, version, encoding };
    replaceCode(text);
    renderList();
    notice(`${name} · ${encoding}`);
  }

  function checkSize(code: string): void {
    if (code.length > 1048576 || new TextEncoder().encode(code).length > 1048576) {
      throw new Error("脚本超过 1 MiB，请精简后再试");
    }
  }

  async function create(fromTemplate: boolean): Promise<boolean> {
    const choice = await scriptPrompt(box, fromTemplate ? "从模板新建脚本" : "另存为 UTF-8 脚本", {
      primary: fromTemplate ? "新建" : "保存",
      templates: fromTemplate,
      name: !fromTemplate && current ? current.name.slice(0, -3).slice(0, 59) + "-copy" : "",
      submit: async (name, template) => {
        const code = fromTemplate ? template : editor.value;
        checkSize(code);
        const version = await opts.write(name, code, null);
        current = { name, version, encoding: "UTF-8" };
        if (fromTemplate) replaceCode(code);
        saved = code;
        filter.value = "";
        notice(fromTemplate ? `已创建 ${name}` : `已另存为 ${name}`);
      },
    });
    if (choice !== "ok") return false;
    await refresh();
    editor.focus();
    return true;
  }

  async function save(): Promise<boolean> {
    if (!current) return create(false);
    const code = editor.value;
    checkSize(code);
    current.version = await opts.write(current.name, code, current.version);
    saved = code;
    notice(`已保存 ${current.name} · ${current.encoding}`);
    await refresh();
    return true;
  }

  async function leave(): Promise<boolean> {
    if (!dirty()) return true;
    const choice = await scriptPrompt(box, `保存对“${current?.name ?? "未命名脚本"}”的修改吗？`, {
      primary: "保存", discard: "不保存",
    });
    return choice === "discard" || (choice === "ok" && await save());
  }

  async function requestClose(): Promise<boolean> {
    return action(async () => {
      if (!await leave()) return false;
      overlay.remove();
      appRoot?.removeAttribute("inert");
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      opts.onClose();
    });
  }

  async function run(preview = false): Promise<void> {
    if (!opts.hasDocument()) {
      notice("请先打开一个文档再运行脚本", true);
      return;
    }
    checkSize(editor.value);
    const count = limit.valueAsNumber;
    if (preview && (!Number.isInteger(count) || count < 1 || count > 200)) {
      limit.focus();
      throw new Error("预览行数需在 1–200 之间");
    }
    const target = preview ? null : await opts.chooseTarget(opts.defaultOutputBase());
    if (!preview && !target) return;
    results.reset();
    const version = sourceVersion;
    const active = new StreamJob(opts.owner ?? 0, opts.cancel);
    job = active;
    controls();
    notice(preview ? "正在预览…" : "运行中…");
    const finish = () => {
      active.finish();
      if (job === active) job = null;
      controls();
    };
    // Release the picker lock immediately. A Stop before invoke has returned
    // its id must still reach this task and cannot affect a later run.
    try {
      const result = target === null ? opts.preview(editor.value, scope.value === "selection", count, (value) => {
        if (job !== active) return;
        finish();
        if (version !== sourceVersion) {
          notice("文档已变化，请重新预览", true);
          return;
        }
        results.show(value);
        const s = value.stats;
        const info = [`试跑 ${s.scanned} 行`, `写出 ${s.written}`, `跳过 ${s.dropped}`];
        if (scope.value === "selection") info.push("仅运行选中行");
        if (s.cancelled) info.push("已取消");
        if (s.truncatedConsole) info.push("控制台已截断");
        if (s.error) info.push(s.error);
        notice(info.join(" · "), !!s.error);
      }) : opts.run({
        code: editor.value, targetPath: target,
        onConsole: (m) => { if (job === active) appendConsole(m); },
        onProgress: (p) => {
          if (job === active && !active.stopped) notice(`运行中… 已读 ${p.scanned} 行，写出 ${p.written} 行`);
        },
        onDone: (s) => {
          if (job !== active) return;
          finish();
          const bits = [`扫描 ${s.scanned}`, `写出 ${s.written}`, `跳过 ${s.dropped}`];
          if (s.cancelled) bits.push("已取消");
          if (s.truncatedConsole) bits.push("控制台已截断");
          if (s.error) bits.push("运行失败");
          notice(bits.join(" · "), !!s.error);
          if (s.outputMessage) appendConsole({ level: "info", text: s.outputMessage });
          if (s.error) appendConsole({ level: "error", text: s.error });
          else if (!s.cancelled) appendConsole({ level: "info", text: `已导出到 ${target}` });
        },
      });
      void result.then((id) => active.bind(id)).catch((e) => {
        if (job !== active) return;
        finish();
        notice(errorText(e), true);
      });
    } catch (e) {
      finish();
      throw e;
    }
  }

  filter.oninput = renderList;
  filter.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") list.querySelector<HTMLButtonElement>("button")?.click();
    if (e.key === "ArrowDown") list.querySelector<HTMLButtonElement>("button")?.focus();
    if (e.key === "Escape" && filter.value) {
      e.stopPropagation();
      e.preventDefault();
      filter.value = "";
      renderList();
    }
  };
  list.onkeydown = (e) => {
    if (!(e.target instanceof HTMLButtonElement)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? e.target.nextElementSibling : e.target.previousElementSibling;
      if (next instanceof HTMLElement) next.focus();
      else if (e.key === "ArrowUp") filter.focus();
    }
  };
  refreshBtn.onclick = () => void action(refresh);
  newBtn.onclick = () => void action(async () => { if (await leave()) await create(true); });
  saveBtn.onclick = () => void action(save);
  copyBtn.onclick = () => void action(() => create(false));
  reloadBtn.onclick = () => void action(async () => {
    if (!current) return;
    if (dirty() && await scriptPrompt(box, "放弃编辑中的更改并重新加载磁盘版本吗？", {
      primary: "重新加载", destructive: true,
    }) !== "ok") return;
    await load(current.name);
    await refresh();
  });
  delBtn.onclick = () => void action(async () => {
    if (!current) return;
    const suffix = dirty() ? "并丢弃未保存的修改" : "";
    if (await scriptPrompt(box, `删除“${current.name}”${suffix}吗？`, {
      primary: "删除", destructive: true,
    }) !== "ok") return;
    await opts.remove(current.name, current.version);
    current = null;
    replaceCode(SCRIPT_TEMPLATE);
    notice("已删除");
    await refresh();
  });
  runBtn.onclick = () => void action(run);
  trial.onclick = () => void action(() => run(true));
  cancelBtn.onclick = () => {
    job?.stop();
    controls();
    notice("停止中…");
  };
  function invalidate(): void {
    if (!results.hasPreview()) return;
    results.reset();
    notice("代码或范围已变更，请重新预览");
  }
  scope.onchange = limit.oninput = invalidate;
  editor.oninput = () => { updateTitle(); invalidate(); };
  editor.onkeydown = (e) => {
    if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !editor.readOnly) {
      e.preventDefault();
      editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
      updateTitle();
      invalidate();
    }
  };
  overlay.onkeydown = (e) => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    const key = e.key.toLowerCase();
    if (key === "escape") {
      e.preventDefault();
      void requestClose();
    } else if (mod && ["s", "n", "enter"].includes(key)) {
      e.preventDefault();
      if (e.repeat) return;
      if (key === "s") (e.shiftKey ? copyBtn : saveBtn).click();
      if (key === "n") newBtn.click();
      if (key === "enter") (e.shiftKey ? trial : runBtn).click();
    }
  };
  closeBtn.onclick = () => void requestClose();
  overlay.onmousedown = (e) => { if (e.target === overlay) void requestClose(); };
  document.body.append(overlay);
  appRoot?.setAttribute("inert", "");
  controls();
  notice("Ctrl+S 保存 · Ctrl+Shift+Enter 预览 · Ctrl+Enter 导出全文");
  editor.focus();
  void refresh();
  return {
    requestClose,
    invalidateSource(id) {
      if (id !== opts.owner) return;
      sourceVersion++;
      if (results.hasPreview()) {
        results.reset();
        notice("文档已变化，请重新预览");
      }
    },
  };
}
