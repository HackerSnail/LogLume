import type { EditorState } from "@codemirror/state";
import type { ScriptConsole, ScriptPreview, ScriptSample } from "./ipc";
import { el, errorText } from "./script-library";

interface SelectedLog { sampleSelection(pad: number, limit: number): number[] }

/** Sample whole physical records. A selection ending at the start of the next
 * line does not include that line, and a final terminator is not a record. */
export function scriptSample(
  state: Pick<EditorState, "doc" | "selection"> | undefined,
  list: SelectedLog | undefined, selected: boolean, count: number,
): ScriptSample {
  if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error("预览行数需在 1–200 之间");
  if (!state) {
    if (!selected) return { kind: "head", count };
    const indices = list?.sampleSelection(0, count);
    if (!indices?.length) throw new Error("请先选择要预览的行");
    return { kind: "selection", indices };
  }
  const { doc, selection } = state;
  const rows: [number, string][] = [];
  const encoder = new TextEncoder();
  let left = 2 * 1024 * 1024;
  let previous = 0;
  const add = (first: number, last: number) => {
    for (let n = Math.max(first, previous + 1); n <= last && rows.length < count; n++) {
      const line = doc.line(n);
      if (line.from === doc.length) break;
      if (line.length >= left) throw new Error("预览输入超过 2 MiB，请减少行数或缩小选区");
      const text = line.text;
      left -= encoder.encode(text).length + 1;
      if (left < 0) throw new Error("预览输入超过 2 MiB，请减少行数或缩小选区");
      rows.push([n, text]);
      previous = n;
    }
  };
  if (!selected) add(1, doc.lines);
  else {
    for (const { from, to, empty } of selection.ranges) {
      if (!empty) add(doc.lineAt(from).number, doc.lineAt(to - 1).number);
      if (rows.length === count) break;
    }
    if (!rows.length) throw new Error("请先选择要预览的行");
  }
  return { kind: "editor", rows };
}

export function previewText(rows: ScriptPreview["rows"]): string {
  return rows.map(({ output }) => output === null ? "" : output + "\n").join("");
}

export interface TrialOps {
  selected: boolean;
  preview: (code: string, selected: boolean, count: number, done: (result: ScriptPreview) => void) => Promise<number>;
  copy: (text: string) => Promise<void>;
  extract: (text: string) => Promise<boolean>;
  reveal: (line: number) => void;
}

function grid(result: ScriptPreview, locate: (line: number) => void): HTMLElement {
  if (!result.rows.length && !result.stats.error) {
    return el("div", "script-empty", result.stats.cancelled ? "已停止预览" : "没有可预览的记录");
  }
  const table = el("table", "script-comparison");
  const tr = table.createTHead().insertRow();
  for (const name of ["源行", "原文", "输出"]) tr.append(el("th", "", name));
  const body = table.createTBody();
  function lineButton(line: number): HTMLButtonElement {
    const button = el("button", "script-locate", String(line));
    button.title = `关闭管理器并跳到原文第 ${line} 行`;
    button.onclick = () => locate(line);
    return button;
  }
  function cell(text: string | null): HTMLElement {
    const box = el("div", "script-value", text ?? "");
    if (!text) {
      box.classList.add("script-placeholder");
      box.textContent = text === null ? "跳过" : "空行";
    }
    if (text && text.length > 120) box.tabIndex = 0;
    return box;
  }
  for (const { line, input, output } of result.rows) {
    const row = body.insertRow();
    row.className = output === null ? "skipped" : input !== output ? "changed" : "same";
    row.insertCell().append(lineButton(line));
    row.insertCell().append(cell(input));
    row.insertCell().append(cell(output));
  }
  if (result.stats.error) {
    const tr = body.insertRow();
    tr.className = "script-error";
    if (result.failedLine !== null) tr.insertCell().append(lineButton(result.failedLine));
    else tr.insertCell().textContent = "错误";
    const cell = tr.insertCell();
    cell.colSpan = 2;
    cell.textContent = result.stats.error;
  }
  return table;
}

export function scriptResults(
  opts: TrialOps,
  sourceName: string,
  notice: (text: string, error?: boolean) => void,
  close: () => Promise<boolean>,
) {
  const root = el("div", "script-results");
  const bar = el("div", "script-output-bar");
  const compare = el("button", "script-show-preview", "对照");
  const logs = el("button", "script-show-console", "控制台");
  const clear = el("button", "script-clear", "清空");
  const copy = el("button", "script-copy", "复制输出");
  const extract = el("button", "script-extract", "提取到新文档");
  const source = el("span", "script-source", sourceName);
  source.title = sourceName;
  const consoleEl = el("div", "script-console");
  consoleEl.setAttribute("role", "log");
  consoleEl.setAttribute("aria-label", "脚本控制台");
  consoleEl.tabIndex = 0;
  const table = el("div", "script-results-grid");
  table.tabIndex = 0;
  bar.append(compare, logs, source, clear, copy, extract);
  root.append(bar, consoleEl, table);
  let result: ScriptPreview | undefined;
  let pending = false;
  const toggle = (preview: boolean) => {
    root.classList.toggle("previewing", preview);
    compare.hidden = !result;
    table.hidden = copy.hidden = extract.hidden = !preview;
    clear.hidden = consoleEl.hidden = preview;
    compare.setAttribute("aria-pressed", String(preview));
    logs.setAttribute("aria-pressed", String(!preview));
    // A stopped or failed preview can display its prefix, but never pass it
    // off to the clipboard or a new document as complete output.
    copy.disabled = extract.disabled = pending || !result?.stats.written ||
      !!result.stats.error || result.stats.cancelled;
  };
  async function transfer(create: boolean): Promise<void> {
    if (!result || pending || copy.disabled) return;
    const snapshot = result;
    pending = true;
    toggle(true);
    try {
      const text = previewText(snapshot.rows);
      if (create) {
        if (!await opts.extract(text)) throw new Error("新建文档失败，预览已保留");
        if (result === snapshot) notice("预览输出已在新标签打开，关闭管理器后可编辑");
      } else {
        await opts.copy(text);
        if (result === snapshot) notice(`已复制 ${snapshot.stats.written} 条预览输出`);
      }
    } catch (e) {
      if (result === snapshot) notice(errorText(e), true);
    } finally {
      pending = false;
      toggle(!table.hidden);
    }
  }
  function clearLogs(): void {
    consoleEl.replaceChildren();
    logs.textContent = "控制台";
  }
  function append(m: ScriptConsole): void {
    consoleEl.append(el("div", `script-line script-${m.level}`, m.text));
    logs.textContent = `控制台 (${consoleEl.childElementCount})`;
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
  function reset(): void {
    result = undefined;
    table.replaceChildren();
    clearLogs();
    toggle(false);
  }
  function show(value: ScriptPreview): void {
    result = value;
    value.console.forEach(append);
    table.replaceChildren(grid(value, (line) => {
      void close().then((ok) => { if (ok) opts.reveal(line); });
    }));
    toggle(true);
    table.scrollTop = value.stats.error ? table.scrollHeight : 0;
  }
  compare.onclick = () => toggle(true);
  logs.onclick = () => toggle(false);
  clear.onclick = clearLogs;
  copy.onclick = () => void transfer(false);
  extract.onclick = () => void transfer(true);
  reset();
  return { root, append, reset, show, hasPreview: () => !!result };
}
