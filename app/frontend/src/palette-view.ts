import { type Command, filterCommands } from "./palette";
import { isIMEEvent } from "./shell";
import { VirtualScroll } from "./virtualscroll";

const ROW_HEIGHT = 32;
const PAGE_ROWS = 10;

export interface CommandResults {
  length: number;
  get(index: number): Command | undefined;
  note?: string;
}

/** Compute a large result set cooperatively. Only visible choices need
 * command objects, hints or callbacks. */
export type CommandSearch = (
  query: string, signal: AbortSignal, report: (text: string) => void,
) => Promise<CommandResults>;

const empty: CommandResults = { length: 0, get: () => undefined };

interface ListOptions {
  search?: CommandSearch;
  onFreeText?: (text: string) => void;
}

/** Commands, symbols, jump history and macro prompts share one modal.
 * The input holds keyboard focus even when the result list is scrolled. */
export function openCommandList(
  placeholder: string,
  commands: readonly Command[],
  domId: string,
  opts?: ListOptions,
): void {
  const existing = document.querySelector(".palette-overlay");
  if (existing) {
    existing.querySelector("input")?.focus();
    return;
  }
  const previous = document.activeElement;
  const prompt = !!opts?.onFreeText && !commands.length;
  const dialog = document.createElement("dialog");
  dialog.className = "palette-overlay";
  dialog.id = domId;
  dialog.setAttribute("aria-label", placeholder);
  dialog.innerHTML = `
    <div class="palette-box">
      <input class="palette-input" type="text" autocomplete="off" spellcheck="false">
      <div class="palette-list" role="listbox" tabindex="-1"><div class="palette-spacer"></div></div>
      <div class="palette-foot">
        <span class="palette-guide"></span>
        <span class="palette-count" role="status"></span>
      </div>
    </div>`;
  const input = dialog.querySelector("input")!;
  const list = dialog.querySelector<HTMLElement>(".palette-list")!;
  const spacer = dialog.querySelector<HTMLElement>(".palette-spacer")!;
  const count = dialog.querySelector<HTMLElement>(".palette-count")!;
  const guide = dialog.querySelector<HTMLElement>(".palette-guide")!;
  const help = prompt ? "Enter 确定 · Esc 取消" : "↑ ↓ 选择 · PgUp / PgDn 翻页 · Enter 确定 · Esc 取消";
  input.placeholder = placeholder;
  input.autofocus = true;
  input.setAttribute("aria-label", placeholder);
  list.id = domId + "-options";
  list.setAttribute("aria-label", "可选结果");
  if (!prompt) {
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", list.id);
  }

  let view = empty;
  let search: AbortController | undefined;
  let selected = 0;
  let first = -1;
  let last = -1;
  let closed = false;
  const scroll = new VirtualScroll(list, spacer, ROW_HEIGHT, () => {
    if (closed || !view.length) return;
    // Keep Enter tied to a visible option after using the scrollbar.
    const top = Math.ceil(scroll.top / ROW_HEIGHT);
    const bottom = Math.floor((scroll.top + height()) / ROW_HEIGHT) - 1;
    selected = Math.min(view.length - 1, Math.max(top, Math.min(bottom, selected)));
    paint();
  });
  const height = () => scroll.height || PAGE_ROWS * ROW_HEIGHT;
  const optionId = (i: number) => domId + "-option-" + i;

  function option(i: number): HTMLElement {
    const item = view.get(i)!;
    const row = document.createElement("div");
    row.className = "palette-row";
    row.id = optionId(i);
    row.dataset.index = String(i);
    row.setAttribute("role", "option");
    row.setAttribute("aria-setsize", String(view.length));
    row.setAttribute("aria-posinset", String(i + 1));
    row.setAttribute("aria-selected", "false");
    row.title = item.title + (item.hint ? "\n" + item.hint : "");
    const title = document.createElement("span");
    title.className = "palette-title";
    title.textContent = item.title;
    row.append(title);
    if (item.hint) {
      const hint = document.createElement("span");
      hint.className = "palette-hint";
      hint.textContent = item.hint;
      row.append(hint);
    }
    return row;
  }

  function paint(): void {
    if (closed) return;
    const top = scroll.top;
    const start = Math.max(0, Math.floor(top / ROW_HEIGHT) - 2);
    const end = Math.min(view.length, Math.ceil((top + height()) / ROW_HEIGHT) + 2);
    if (first !== start || last !== end) {
      first = start;
      last = end;
      const rows = document.createDocumentFragment();
      for (let i = first; i < last; i++) rows.append(option(i));
      spacer.replaceChildren(rows);
    }
    for (let i = first; i < last; i++) {
      const row = spacer.children[i - first] as HTMLElement;
      row.style.top = scroll.position(i * ROW_HEIGHT) + "px";
      row.classList.toggle("sel", selected === i);
      row.setAttribute("aria-selected", String(selected === i));
    }
    if (view.length) input.setAttribute("aria-activedescendant", optionId(selected));
    else input.removeAttribute("aria-activedescendant");
    const active = view.get(selected);
    const detail = view.note ?? active?.detail ?? help;
    guide.textContent = detail;
    guide.title = detail;
    count.textContent = prompt ? "" : active ? `${selected + 1} / ${view.length}` : "无匹配结果";
  }

  function show(results: CommandResults): void {
    view = results;
    first = last = -1;
    selected = 0;
    list.hidden = !view.length;
    if (!prompt) input.setAttribute("aria-expanded", String(!!view.length));
    list.style.height = Math.min(PAGE_ROWS, view.length) * ROW_HEIGHT + "px";
    scroll.update(view.length * ROW_HEIGHT);
    scroll.scrollTo(0);
    if (view.length) scroll.revealRow(0);
    paint();
  }

  function reset(): void {
    if (!opts?.search) {
      const items = filterCommands(input.value, commands);
      show({ length: items.length, get: i => items[i] });
      return;
    }
    search?.abort();
    const { signal } = search = new AbortController();
    show(empty);
    input.setAttribute("aria-busy", "true");
    const report = (text: string) => {
      if (!signal.aborted) count.textContent = text;
    };
    report("正在搜索…");
    void opts.search(input.value, signal, report).then(results => {
      if (signal.aborted) return;
      input.removeAttribute("aria-busy");
      show(results);
    }, error => {
      if (signal.aborted) return;
      input.removeAttribute("aria-busy");
      count.textContent = "搜索失败";
      guide.textContent = guide.title = error instanceof Error ? error.message : String(error);
    });
  }

  function close(): void {
    if (closed) return;
    closed = true;
    search?.abort();
    scroll.destroy();
    if (dialog.open) dialog.close?.();
    dialog.remove();
    if (previous instanceof HTMLElement && previous.isConnected && !previous.closest("[hidden]")) {
      previous.focus({ preventScroll: true });
    }
  }

  function run(i: number): void {
    const command = view.get(i);
    if (closed || !command) return;
    close();
    command.run();
  }

  input.addEventListener("input", reset);
  dialog.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || isIMEEvent(e)) return;
    const accel = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") close();
    else if (e.key === "Tab") input.focus();
    else if (e.key === "Enter") {
      if (view.length) run(selected);
      else if (opts?.onFreeText && input.value.trim()) {
        const text = input.value;
        close();
        opts.onFreeText(text);
      }
    } else if (view.length && !e.altKey && !e.shiftKey &&
        (accel ? ["Home", "End"] : ["ArrowDown", "ArrowUp", "PageDown", "PageUp"]).includes(e.key)) {
      const page = Math.max(1, Math.floor(height() / ROW_HEIGHT) - 1);
      switch (e.key) {
        case "Home": selected = 0; break;
        case "End": selected = view.length - 1; break;
        case "ArrowDown": selected = (selected + 1) % view.length; break;
        case "ArrowUp": selected = (selected + view.length - 1) % view.length; break;
        case "PageDown": selected = Math.min(view.length - 1, selected + page); break;
        case "PageUp": selected = Math.max(0, selected - page); break;
      }
      scroll.revealRow(selected);
      paint();
    } else if (!accel || !["p", "s", "o", "g", "f", "n", "w", "h"].includes(e.key.toLowerCase())) return;
    e.preventDefault();
    e.stopPropagation();
  });
  // A stationary pointer over a newly scrolled row must not change the
  // keyboard selection. Only an actual click commits a pointer choice.
  spacer.addEventListener("mousedown", e => e.preventDefault());
  spacer.addEventListener("click", (e) => {
    const row = (e.target as Element).closest<HTMLElement>(".palette-row");
    if (row && spacer.contains(row)) run(Number(row.dataset.index));
  });
  dialog.addEventListener("mousedown", (e) => {
    if (e.target === dialog) { e.preventDefault(); close(); }
  });
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  dialog.addEventListener("close", close);
  (document.getElementById("app") ?? document.body).append(dialog);
  if (dialog.showModal) dialog.showModal();
  else dialog.setAttribute("open", "");
  reset();
  input.focus();
}
