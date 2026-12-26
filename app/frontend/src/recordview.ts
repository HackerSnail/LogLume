import { save } from "@tauri-apps/plugin-dialog";
import { docLinePage, docSelectionExport, IpcError, type RecordPage, type RecordSelection } from "./ipc";
import { humanSize } from "./recovery";
import "./recordview.css";

function errorText(err: unknown): string {
  return err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err);
}

export function recordName(name: string, selection: RecordSelection): string {
  const first = selection.ranges[0][0] + 1;
  const last = selection.ranges[selection.ranges.length - 1][1] + 1;
  const suffix = first === last ? `-L${first}` : `-L${first}-L${last}`;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) + suffix + name.slice(dot) : name + suffix + ".log";
}

/** A cancelled range has no useful partial result. Wait for the backend to
 * confirm cancellation before closing the progress dialog. */
export async function saveRecords(selection: RecordSelection, name: string): Promise<string | null> {
  const path = await save({ defaultPath: recordName(name, selection) });
  if (!path) return null;
  const controller = new AbortController();
  const dialog = document.createElement("dialog");
  dialog.className = "record-export";
  dialog.setAttribute("aria-label", "导出选中行");
  dialog.innerHTML = `
    <strong>导出选中行</strong><span role="status">正在准备…</span>
    <progress max="100"></progress><button>取消</button>`;
  const cancel = dialog.querySelector("button")!;
  const bar = dialog.querySelector("progress")!;
  const detail = dialog.querySelector("span")!;
  const stop = () => {
    cancel.disabled = true;
    detail.textContent = "正在取消…";
    controller.abort();
  };
  cancel.onclick = stop;
  dialog.oncancel = (event) => { event.preventDefault(); stop(); };
  document.body.append(dialog);
  dialog.showModal();
  try {
    const done = await docSelectionExport(selection, path, ({ bytes, total }) => {
      bar.value = total ? bytes / total * 100 : 100;
      detail.textContent = `${humanSize(bytes)} / ${humanSize(total)}`;
    }, controller.signal);
    return done ? `已导出至 ${path}` : "已取消导出，目标文件保持原样";
  } finally {
    dialog.close();
    dialog.remove();
  }
}

/** Each page is a complete sequence of characters. Navigation never needs
 * the rest of the line in JS memory. */
export function showRecord(selection: RecordSelection, name: string): void {
  if (document.querySelector(".record-view[open]")) return;
  const dialog = document.createElement("dialog");
  dialog.className = "record-view";
  dialog.setAttribute("aria-labelledby", "record-title");
  dialog.innerHTML = `
    <header>
      <strong id="record-title"></strong><span class="record-file"></span><span class="record-size"></span>
      <button class="record-close" title="关闭（Esc）" aria-label="关闭">×</button>
    </header>
    <div class="record-tools">
      <input type="search" placeholder="在本页查找" aria-label="在本页查找" spellcheck="false">
      <button class="record-prev-match" title="上一个匹配（Shift+Enter）" aria-label="上一个匹配">↑</button>
      <button class="record-next-match" title="下一个匹配（Enter）" aria-label="下一个匹配">↓</button>
      <span class="record-count" role="status"></span>
      <label><input type="checkbox" checked>自动换行</label>
      <button class="record-copy" disabled>复制本页</button>
      <button class="record-save" title="保留原始编码、BOM 和行尾">导出完整行</button>
    </div>
    <div class="record-notice" role="status" hidden></div>
    <pre tabindex="0" aria-label="本页内容"></pre>
    <footer>
      <span class="record-bytes"></span>
      <div class="record-pages" hidden>
        <button data-step="first" title="首页（Ctrl+Home）">首页</button>
        <button data-step="prev" title="上一页（Alt+左键）">上一页</button>
        <form><input type="number" min="1" step="1" value="1" aria-label="页码" required><span></span>
          <button type="submit">跳转</button></form>
        <button data-step="next" title="下一页（Alt+右键）">下一页</button>
        <button data-step="last" title="末页（Ctrl+End）">末页</button>
      </div>
      <button class="record-retry" hidden>重试</button>
    </footer>`;
  const find = <T extends Element = HTMLElement>(selector: string): T => dialog.querySelector<T>(selector)!;
  const button = (selector: string) => find<HTMLButtonElement>(selector);
  const content = find<HTMLPreElement>("pre");
  const notice = find(".record-notice");
  const field = find<HTMLInputElement>("input[type=number]");
  const search = find<HTMLInputElement>("input[type=search]");
  const count = find(".record-count");
  const pages = find(".record-pages");
  const copy = button(".record-copy");
  const retry = button(".record-retry");
  const wrap = find<HTMLInputElement>("input[type=checkbox]");
  const previousFocus = document.activeElement;
  let generation = 0;
  let current: RecordPage | undefined;
  let match = -1;
  let matches: number[] = [];

  find("strong").textContent = `第 ${(selection.ranges[0][0] + 1).toLocaleString()} 行`;
  find(".record-file").textContent = name;
  find(".record-file").title = name;
  const tell = (message: string, error = false) => {
    notice.hidden = !message;
    notice.textContent = message;
    notice.classList.toggle("error", error);
  };

  // Only wrap the active match, even when a single character repeats 65k times.
  function showMatch(delta = 0): void {
    const text = current?.text ?? "";
    const needle = search.value;
    if (!delta) {
      match = -1;
      matches = [];
      if (needle) {
        for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
          matches.push(i);
        }
      }
    }
    for (const b of dialog.querySelectorAll<HTMLButtonElement>(".record-tools button[aria-label]")) {
      b.disabled = !matches.length;
    }
    if (!matches.length) {
      count.textContent = needle ? "未找到" : "";
      content.textContent = text;
      return;
    }
    match = (match + (delta || 1) + matches.length) % matches.length;
    count.textContent = `${match + 1} / ${matches.length}`;
    const start = matches[match];
    const mark = document.createElement("mark");
    mark.textContent = needle;
    content.replaceChildren(text.slice(0, start), mark, text.slice(start + needle.length));
    mark.scrollIntoView({ block: "center", inline: "nearest" });
  }

  async function load(page: number): Promise<void> {
    const id = ++generation;
    copy.disabled = true;
    retry.hidden = true;
    tell("");
    content.setAttribute("aria-busy", "true");
    content.classList.remove("failed");
    find(".record-bytes").textContent = "正在读取…";
    try {
      const part = await docLinePage(selection, page);
      if (!dialog.open || id !== generation) return;
      current = part;
      field.value = String(part.page + 1);
      field.max = String(part.pages);
      find("form span").textContent = `/ ${part.pages.toLocaleString()}`;
      pages.hidden = part.pages === 1;
      button('[data-step="first"]').disabled = button('[data-step="prev"]').disabled = part.page === 0;
      button('[data-step="last"]').disabled = button('[data-step="next"]').disabled = part.page === part.pages - 1;
      find(".record-size").textContent = `${selection.encoding} · ${humanSize(part.length)}`;
      find(".record-size").title = `行正文共 ${part.length.toLocaleString()} 字节，不含 BOM 和换行符`;
      find(".record-bytes").textContent = part.length
        ? `行内第 ${(part.start + 1).toLocaleString()}–${part.end.toLocaleString()} 字节`
        : "空行";
      find(".record-bytes").title = `在文件中的起始偏移 ${part.fileOffset.toLocaleString()} 字节（从 0 开始）`;
      copy.disabled = !part.text;
      if (part.invalidCount) tell(`本页有 ${part.invalidCount} 处无效编码，导出完整行会保留原字节。`, true);
      content.scrollTop = content.scrollLeft = 0;
      showMatch();
    } catch (err) {
      if (!dialog.open || id !== generation) return;
      current = undefined;
      content.classList.add("failed");
      showMatch();
      tell(errorText(err), true);
      find(".record-bytes").textContent = "本页读取失败";
      retry.hidden = false;
      retry.onclick = () => void load(page);
      pages.hidden = true;
    } finally {
      if (id === generation) content.removeAttribute("aria-busy");
    }
  }

  function step(action: string): void {
    if (!current) return;
    const { page, pages } = current;
    const next = action === "first" ? 0 : action === "last" ? pages - 1 : page + (action === "prev" ? -1 : 1);
    if (next >= 0 && next < pages && next !== page) void load(next);
  }

  search.oninput = () => showMatch();
  search.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      showMatch(e.shiftKey ? -1 : 1);
    }
  };
  button(".record-prev-match").onclick = () => showMatch(-1);
  button(".record-next-match").onclick = () => showMatch(1);
  wrap.onchange = () => content.classList.toggle("nowrap", !wrap.checked);
  copy.onclick = async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(current.text);
      tell("已复制本页");
    } catch { tell("剪贴板不可用，未复制本页", true); }
  };
  button(".record-save").onclick = async () => {
    try {
      const message = await saveRecords(selection, name);
      if (message) tell(message);
    } catch (err) { tell(errorText(err), true); }
  };
  for (const b of dialog.querySelectorAll<HTMLButtonElement>("[data-step]")) {
    b.onclick = () => step(b.dataset.step!);
  }
  find<HTMLFormElement>("form").onsubmit = (e) => {
    e.preventDefault();
    if (field.checkValidity()) void load(field.valueAsNumber - 1);
  };
  dialog.onkeydown = (e) => {
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      search.focus();
      search.select();
    } else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      step(e.key === "ArrowLeft" ? "prev" : "next");
    } else if (mod && (e.key === "Home" || e.key === "End") && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      step(e.key === "Home" ? "first" : "last");
    }
  };
  button(".record-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    ++generation;
    dialog.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
  };
  document.body.append(dialog);
  dialog.showModal();
  content.focus();
  void load(0);
}
