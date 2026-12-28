import { save } from "@tauri-apps/plugin-dialog";
import { fieldExportFinish, fieldExportPrepare, IpcError, revealInFolder,
  type FieldExportRequest, type FieldOptions, type LineInput, type PreparedFields } from "./ipc";
import { fieldInputs, fieldSelection } from "./parser-fields";
import "./field-export.css";

interface Source {
  docId: number;
  name: string;
  label: string;
  current(): boolean;
  input(): LineInput;
  closed(): void;
}

const changed = "源文档或解析规则已变化，请关闭窗口后重新导出";
const cancelled = "已停止全量导出，未写入目标文件";
const number = (n: number) => n.toLocaleString("zh-CN");

function explain(err: unknown): string {
  if (err instanceof IpcError) return err.payload.code === "cancelled" ? cancelled : err.zh;
  return err instanceof Error ? err.message : String(err);
}

function summary(r: PreparedFields, rejected: boolean): string {
  const columns = r.moreKeys ? "超过 256 个字段" : `${r.columns} 个字段`;
  const bad = r.malformed ? ` · ${rejected ? "已识别" : "跳过未识别"} ${number(rejected ? r.parsed : r.malformed)} 行` : "";
  const blank = r.blank ? ` · 空行 ${number(r.blank)}` : "";
  const decode = r.invalid ? ` · 编码异常 ${number(r.invalid)} 行` : "";
  const first = r.firstError ? `\n首个未识别行在第 ${number(r.firstError[0])} 行，${r.firstError[1]}` : "";
  return `已导出 ${number(r.rows)} 行 · ${columns}${bad}${blank}${decode}${first}`;
}

export function openFieldExport(source: Source, initial: FieldOptions, known: string[]) {
  const dialog = document.createElement("dialog");
  dialog.className = "field-options field-export";
  dialog.setAttribute("aria-labelledby", "field-export-title");
  dialog.innerHTML = `
    <form>
      <header><h2 id="field-export-title">全量导出</h2><strong></strong></header>
      <small class="fe-scope">按原文顺序跨批次导出完整字段，附原始行号。表格筛选、排序和勾选只用于「导出本批」。</small>
      <fieldset>
        <div class="fe-settings">
          <label>文件格式<select name="format">
            <option value="csv">CSV</option><option value="tsv">TSV</option><option value="jsonl">JSONL</option>
          </select></label>
          <label>未识别行<select name="policy">
            <option value="skip">跳过，完成后报告数量</option>
            <option value="strict">严格模式，遇到首个异常即停止</option>
            <option value="errors">仅导出未识别行和原因</option>
          </select></label>
        </div>
        ${fieldInputs(256)}
        <label class="field-errors"><input type="checkbox" name="reasonOnly">只保留原始行号和原因，省略原文</label>
        <small class="fe-note"></small>
      </fieldset>
      <progress hidden aria-label="全量导出进度"></progress>
      <div role="status" class="fe-state"></div>
      <output role="alert"></output>
      <footer>
        <button type="button" name="resetFields">恢复默认</button>
        <button type="button" name="reveal" hidden>所在文件夹</button>
        <button type="button" name="rejected" hidden>导出未识别行…</button>
        <button type="button" name="dismiss">关闭</button>
        <button class="primary" name="start">选择路径…</button>
      </footer>
    </form>`;
  const form = dialog.querySelector("form")!;
  const fieldset = form.querySelector("fieldset")!;
  const control = <T extends HTMLElement>(name: string) => form.elements.namedItem(name) as T;
  const button = (name: string) => control<HTMLButtonElement>(name);
  const format = control<HTMLSelectElement>("format");
  const policy = control<HTMLSelectElement>("policy");
  const reasonOnly = control<HTMLInputElement>("reasonOnly");
  const note = form.querySelector<HTMLElement>(".fe-note")!;
  const state = form.querySelector<HTMLElement>(".fe-state")!;
  const error = form.querySelector("output")!;
  const meter = form.querySelector("progress")!;
  const heading = form.querySelector("strong")!;
  heading.textContent = source.label + " · " + source.name;
  heading.title = initial.pattern ?? heading.textContent;
  policy.value = initial.errorsOnly ? "errors" : "skip";
  const errorsOnly = () => policy.value === "errors";
  const { read, render, contains } = fieldSelection(form, initial, known, 256, errorsOnly);
  let task: AbortController | undefined;
  let publishing = false, invalid = false, closed = false;
  let saved: string | undefined;
  const describe = () => {
    reasonOnly.parentElement!.hidden = !errorsOnly();
    const all = !form.querySelector("textarea")!.value.split("\n").some(Boolean);
    const mode = errorsOnly() ? (reasonOnly.checked ? "不导出异常原文。" : "异常原文保留空白，编码错误显示替换字符。") :
      initial.builtin === "regex" ? "按命名组提取。" :
      format.value !== "jsonl" && all ? "先发现全部字段，再写入文件。超过 256 列请指定字段或选 JSONL。" : "";
    note.textContent = mode + (format.value === "jsonl" ? "JSONL 保留原始字符串。" : "对可能被表格软件识别为公式的文本加单引号。");
  };
  const refresh = () => { render(); describe(); };
  const showStatus = () => { dialog.scrollTop = dialog.scrollHeight; };
  const busy = () => {
    fieldset.disabled = !!task || invalid;
    button("start").disabled = button("resetFields").disabled = button("rejected").disabled = fieldset.disabled;
    button("dismiss").disabled = publishing || !!task?.signal.aborted;
    button("dismiss").textContent = publishing ? "正在保存" : task?.signal.aborted ? "正在停止" : task ? "停止" : "关闭";
    button("start").hidden = !!task;
    button("resetFields").hidden = !!task;
    button("reveal").hidden = !saved || !!task;
    if (task) button("rejected").hidden = true;
  };
  const stop = () => {
    if (!task || publishing) return;
    task.abort();
    state.textContent = "正在停止…";
    busy();
  };
  const invalidate = () => {
    invalid = true;
    stop();
    if (!publishing) error.textContent = changed;
    busy();
    showStatus();
  };
  const current = () => {
    if (!closed && !invalid && source.current()) return true;
    invalidate();
    return false;
  };
  const close = () => {
    if (closed) return;
    if (task) { stop(); return; }
    closed = true;
    if (dialog.open) dialog.close?.();
    dialog.remove();
    source.closed();
  };
  const run = async () => {
    if (task || !current()) return;
    error.textContent = "";
    let options: FieldOptions;
    try { options = read(); }
    catch (err) { error.textContent = explain(err); showStatus(); return; }
    if (options.errorsOnly) options.keys = reasonOnly.checked ? ["reason"] : [];
    const kind = format.value as FieldExportRequest["format"];
    const strict = policy.value === "strict";
    saved = undefined;
    task = new AbortController();
    const { signal } = task;
    busy();
    state.textContent = "选择导出位置…";
    button("dismiss").focus();
    try {
      const suffix = options.errorsOnly ? "未识别行" : "全量解析";
      const target = await save({ defaultPath: `${source.name}-${suffix}.${kind}`,
        filters: [{ name: kind.toUpperCase(), extensions: [kind] }] });
      if (!target) { state.textContent = ""; return; }
      if (!current() || signal.aborted) { state.textContent = cancelled; return; }
      state.textContent = "正在读取源文档…";
      meter.removeAttribute("value");
      meter.hidden = false;
      showStatus();
      const result = await fieldExportPrepare({
        docId: source.docId, input: source.input(), options, target, format: kind, strict,
      }, p => {
        if (signal.aborted || !current()) return;
        const phase = p.discovering ? "正在发现字段" : `已写入 ${number(p.written)} 行`;
        state.textContent = `${phase} · 已扫描至第 ${number(p.scanned)} 行`;
        if (options.to !== null) {
          meter.max = options.to;
          meter.value = p.scanned;
        } else if (p.total) {
          meter.max = p.total;
          meter.value = p.bytes;
        }
      }, signal);
      // Even if the last tick and the Stop button cross in transit, no
      // destination can be replaced until this webview acknowledges it.
      if (!current() || signal.aborted) {
        await fieldExportFinish(result.id, false);
        state.textContent = cancelled;
        return;
      }
      publishing = true;
      busy();
      state.textContent = "正在核对并保存文件…";
      await fieldExportFinish(result.id, true);
      saved = target;
      state.textContent = summary(result, options.errorsOnly) + "\n" + target;
      button("rejected").hidden = options.errorsOnly || !result.malformed;
    } catch (err) {
      state.textContent = "";
      error.textContent = invalid && !publishing ? changed : signal.aborted ? cancelled : explain(err);
    } finally {
      task = undefined;
      publishing = false;
      meter.hidden = true;
      busy();
      if (!dialog.open) close();
      else {
        button("dismiss").focus({ preventScroll: true });
        if (state.textContent || error.textContent) showStatus();
      }
    }
  };
  const resetStatus = () => {
    if (task || invalid) return;
    state.textContent = error.textContent = "";
    saved = undefined;
    button("reveal").hidden = button("rejected").hidden = true;
  };
  form.oninput = form.onchange = e => {
    resetStatus();
    if (e.target === policy && e.type === "change") refresh();
    else if (e.target === format || e.target === reasonOnly || e.target === form.querySelector("textarea")) describe();
  };
  button("reveal").onclick = () => {
    if (saved) void revealInFolder(saved).catch(err => { error.textContent = explain(err); showStatus(); });
  };
  button("rejected").onclick = () => {
    policy.value = "errors";
    resetStatus();
    refresh();
    void run();
  };
  button("resetFields").onclick = () => { form.reset(); resetStatus(); refresh(); };
  button("dismiss").onclick = close;
  form.onsubmit = e => { e.preventDefault(); void run(); };
  dialog.oncancel = e => { e.preventDefault(); close(); };
  dialog.onclose = close;
  dialog.onkeydown = e => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); close(); }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
  };
  refresh();
  busy();
  document.body.append(dialog);
  if (dialog.showModal) dialog.showModal();
  else dialog.open = true;
  contains.focus();
  return { docId: source.docId, invalidate };
}
