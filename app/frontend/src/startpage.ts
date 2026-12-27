import { documentTitle, isDraft } from "./drafts";
import { isIMEEvent } from "./shell";
import { historyKey } from "./session";
import type { RecentEntry } from "./ipc";
import type { TabInfo } from "./tabs";
import "./startpage.css";

export type FileChoice = RecentEntry & { docId?: number };
export type PathAction = "pin" | "unpin" | "copy" | "reveal" | "remove";

export interface StartOptions {
  icon(id: string): SVGSVGElement;
  shortcut(id: string): string;
  run(id: string): void;
  open(item: FileChoice): Promise<boolean>;
  change(action: PathAction, path: string): Promise<string>;
  clear(): Promise<string>;
  refocus(): void;
  lastClosed?(): string | undefined;
}

/** Keep an already open document in tab order, even if it's also pinned.
 * Draft keys are private and shouldn't appear in either labels or search. */
export function fileChoices(tabs: readonly TabInfo[], catalog: readonly RecentEntry[], filter: string): FileChoice[] {
  const rest = new Map(catalog.map(item => [historyKey(item.path), item]));
  const entries: FileChoice[] = tabs.map(tab => {
    const key = historyKey(tab.path);
    const history = rest.get(key);
    rest.delete(key);
    return { pinned: false, recent: false, ...history, ...tab };
  });
  entries.push(...rest.values());
  const normal = (text: string) => text.replaceAll("\\", "/").toLowerCase();
  const tokens = normal(filter).trim().split(/\s+/);
  return entries.filter(({ path }) => {
    const text = normal(documentTitle(path));
    return tokens.every(t => text.includes(t));
  });
}

function button(id: string, label: string, run: () => void): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.dataset.action = id;
  el.title = label;
  el.setAttribute("aria-label", label);
  el.onclick = run;
  return el;
}

function textNode(tag: string, className: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

const actions = [
  ["open", "打开文件", "i-open"],
  ["new", "新建文档", "i-plus"],
  ["fif", "在文件中查找", "i-search"],
  ["csv-view", "分隔符表格", "i-table"],
  ["ocr-image", "图片转文字", "i-target"],
  ["palette", "全部命令", "i-menu"],
] as const;

/** A single file list moves between the empty workspace and Ctrl+P.
 * Avoids two focus targets and two lists of private paths in the page. */
export class StartPage {
  readonly root = document.createElement("section");
  private readonly panel = document.createElement("div");
  private readonly input = document.createElement("input");
  private readonly hint = document.createElement("kbd");
  private readonly count = document.createElement("span");
  private readonly heading = document.createElement("h2");
  private readonly result = document.createElement("div");
  private readonly note = document.createElement("div");
  private readonly clearButton: HTMLButtonElement;
  private readonly reopen: HTMLButtonElement;
  private readonly shortcuts = new Map<string, HTMLElement>();
  private readonly failures = new Set<string>();
  private dialog?: HTMLDialogElement;
  private catalog: readonly RecentEntry[] = [];
  private tabs: readonly TabInfo[] = [];
  private shown: FileChoice[] = [];
  private selected = 0;
  private expanded?: string;
  private working = false;

  constructor(private readonly opts: StartOptions) {
    this.root.className = "start-page";
    this.root.setAttribute("aria-label", "开始");
    const frame = document.createElement("div");
    frame.className = "start-frame";
    const launch = document.createElement("div");
    launch.className = "start-launch";
    for (const [id, label, icon] of actions) {
      const b = button(id, label, () => opts.run(id));
      b.append(opts.icon(icon), label);
      const key = document.createElement("kbd");
      this.shortcuts.set(id, key);
      b.append(key);
      launch.append(b);
    }
    const caption = textNode("div", "start-caption", "也可以将文件拖入窗口，支持多选");
    this.reopen = button("reopen", "重新打开关闭的标签", () => opts.run("reopen"));
    this.reopen.className = "start-reopen";
    const reopenKey = document.createElement("kbd");
    this.shortcuts.set("reopen", reopenKey);
    this.reopen.append(opts.icon("i-undo"), "重新打开", textNode("span", "", ""), reopenKey);
    frame.append(launch, caption, this.reopen, this.panel);
    this.root.append(frame);
    this.panel.className = "start-files";
    const header = document.createElement("header");
    const clear = this.clearButton = button("clear", "清空最近文件记录，保留固定项", () => {
      void this.task(() => opts.clear());
    });
    clear.textContent = "清空记录";
    this.count.setAttribute("role", "status");
    const close = button("dismiss", "关闭快速打开", () => this.dialog?.close());
    close.append(opts.icon("i-close"));
    header.append(this.heading, this.count, clear, close);
    const filter = document.createElement("label");
    filter.className = "start-filter";
    this.input.type = "search";
    this.input.setAttribute("aria-controls", "start-matches");
    this.input.autocomplete = "off";
    this.input.spellcheck = false;
    this.input.placeholder = "搜索文件名或路径";
    this.input.setAttribute("aria-label", "搜索文件名或路径");
    this.input.oninput = () => {
      this.expanded = undefined;
      this.message("");
      this.render();
    };
    this.input.onkeydown = e => this.navigate(e);
    filter.append(opts.icon("i-search"), this.input, this.hint);
    this.note.className = "start-note";
    this.note.setAttribute("role", "status");
    this.result.className = "start-results";
    this.result.id = "start-matches";
    this.result.setAttribute("aria-label", "匹配的文件");
    this.panel.append(header, filter, this.note, this.result);
    this.panel.addEventListener("keydown", e => {
      if (isIMEEvent(e) || e.key !== "Escape" || e.defaultPrevented) return;
      if (this.expanded !== undefined) {
        this.expanded = undefined;
        this.render(this.selectedPath());
        this.input.focus();
      } else if (this.input.value) {
        this.reset();
        this.input.focus();
      } else if (this.dialog) this.dialog.close();
      else this.input.blur();
      e.preventDefault();
      e.stopPropagation();
    });
    this.updateShortcuts();
    this.reset();
  }

  updateShortcuts(): void {
    for (const [id, kbd] of this.shortcuts) {
      const value = this.opts.shortcut(id);
      kbd.textContent = value;
      kbd.parentElement!.title = [kbd.parentElement!.getAttribute("aria-label"), value].filter(Boolean).join(" · ");
    }
    this.hint.textContent = this.opts.shortcut("quick-open");
  }

  update(catalog: readonly RecentEntry[], tabs: readonly TabInfo[]): void {
    const active = this.selectedPath();
    this.catalog = catalog;
    this.tabs = tabs;
    const hidden = tabs.length > 0;
    if (this.root.hidden !== hidden) {
      this.root.hidden = hidden;
      if (!this.dialog) this.reset();
    }
    if (!hidden || this.dialog) this.render(active);
    else this.result.replaceChildren();
  }

  quickOpen(): void {
    if (this.root.hidden && !this.dialog) {
      const popup = this.dialog = document.createElement("dialog");
      popup.className = "quick-files";
      popup.setAttribute("aria-label", "快速打开");
      popup.append(this.panel);
      document.body.append(popup);
      popup.onclose = () => {
        if (this.dialog !== popup) return;
        this.dialog = undefined;
        this.root.querySelector(".start-frame")!.append(this.panel);
        popup.remove();
        this.reset();
        if (this.root.hidden) this.result.replaceChildren();
      };
      this.reset();
      popup.showModal();
    }
    this.input.focus();
    this.input.select();
  }

  private reset(): void {
    this.input.value = "";
    this.expanded = undefined;
    this.message("");
    this.render();
  }

  private message(text: string, failed = false): void {
    this.note.hidden = !text;
    this.note.textContent = text;
    this.note.classList.toggle("is-error", failed);
  }

  private selectedPath(): string | undefined {
    return this.shown[this.selected]?.path;
  }

  private async task(run: () => Promise<string>): Promise<void> {
    if (this.working) return;
    this.working = true;
    this.panel.setAttribute("aria-busy", "true");
    this.message("");
    try {
      const status = await run();
      if (this.dialog || !this.root.hidden) this.message(status);
    } catch (err) {
      this.message(String((err as { zh?: string })?.zh ?? (err instanceof Error ? err.message : err)), true);
    } finally {
      this.working = false;
      this.panel.removeAttribute("aria-busy");
    }
  }

  private choose(item: FileChoice): void {
    void this.task(async () => {
      const popup = this.dialog;
      if (!await this.opts.open(item)) {
        this.failures.add(item.path);
        this.render(item.path);
        this.input.focus();
        throw new Error("无法打开文件，请检查路径和访问权限。可在更多操作中移除记录。");
      }
      this.failures.delete(item.path);
      if (popup?.open) {
        popup.close();
        this.opts.refocus();
      }
      return "";
    });
  }

  private navigate(e: KeyboardEvent): void {
    if (isIMEEvent(e) || !this.shown.length || e.altKey || e.ctrlKey || e.metaKey) return;
    const n = this.shown.length;
    if (e.key === "Enter") this.choose(this.shown[this.selected]);
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      this.selected = (this.selected + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
      this.mark(true);
    } else if (e.key === "F10" && e.shiftKey) {
      this.toggle(this.shown[this.selected]);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  private mark(scroll = false): void {
    const rows = this.result.querySelectorAll<HTMLElement>(".start-row");
    rows.forEach((row, i) => row.classList.toggle("is-current", i === this.selected));
    const active = rows[this.selected];
    if (!active) {
      this.input.removeAttribute("aria-activedescendant");
      return;
    }
    this.input.setAttribute("aria-activedescendant", "start-choice-" + this.selected);
    if (scroll) active.scrollIntoView?.({ block: "nearest" });
  }

  private toggle(item: FileChoice): void {
    if (isDraft(item.path)) return;
    this.expanded = this.expanded === item.path ? undefined : item.path;
    this.render(item.path);
    const active = this.result.querySelector<HTMLElement>(".is-current")!;
    active.querySelector<HTMLButtonElement>(this.expanded ? ".start-options button" : "[data-action=more]")?.focus();
    active.scrollIntoView?.({ block: "nearest" });
  }

  private row(item: FileChoice, i: number): HTMLElement {
    const { path, pinned, recent, docId } = item;
    const draft = isDraft(path);
    const offset = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
    const filename = path.slice(offset);
    const parent = draft ? "尚未保存" : path.slice(0, offset);
    const row = document.createElement("div");
    row.className = "start-row";
    const pick = button("choose", documentTitle(path), () => this.choose(item));
    pick.id = "start-choice-" + i;
    const info = document.createElement("span");
    info.className = "start-info";
    const name = textNode("span", "start-name", filename);
    const dir = textNode("span", "start-parent", "");
    dir.append(textNode("bdi", "", parent));
    info.append(name, dir);
    pick.append(this.opts.icon("i-doc"), info);
    if (this.failures.has(path) && docId === undefined) pick.append(textNode("span", "start-failed", "无法打开"));
    row.append(pick);
    if (draft) return row;
    const act = (action: PathAction, label: string) => button(action, label, () => {
      void this.task(async () => {
        const status = await this.opts.change(action, path);
        if (action === "remove") this.failures.delete(path);
        this.expanded = undefined;
        this.render(path);
        if (this.panel.isConnected && (!this.root.hidden || this.dialog)) this.input.focus();
        this.mark(true);
        return status;
      });
    });
    const pin = pinned ? act("unpin", "取消固定") : act("pin", "固定文件");
    pin.append(this.opts.icon("i-bookmark"));
    pin.setAttribute("aria-pressed", String(pinned));
    pin.setAttribute("aria-label", pin.title + " " + filename);
    const more = button("more", "更多操作", () => this.toggle(item));
    more.textContent = "…";
    more.setAttribute("aria-label", "更多操作 " + filename);
    more.setAttribute("aria-expanded", String(this.expanded === path));
    row.append(pin, more);
    row.oncontextmenu = e => {
      e.preventDefault();
      e.stopPropagation();
      this.toggle(item);
    };
    if (this.expanded === path) {
      const options = document.createElement("div");
      options.className = "start-options";
      const add = (action: PathAction, title: string, icon: string) => {
        const node = act(action, title);
        node.append(this.opts.icon(icon), title);
        options.append(node);
      };
      add("copy", "复制路径", "i-copy");
      add("reveal", "在文件夹中显示", "i-external");
      if (recent) add("remove", "移除记录", "i-close");
      row.append(options);
    }
    return row;
  }

  private render(keep?: string): void {
    const closed = this.opts.lastClosed?.();
    this.reopen.hidden = !closed;
    this.reopen.querySelector("span")!.textContent = closed?.split(/[\\/]/).pop() ?? "";
    this.reopen.title = closed ?? "";
    this.reopen.setAttribute("aria-label", closed ? "重新打开 " + closed : "重新打开关闭的标签");
    const hasHistory = !!closed || this.catalog.some(entry => entry.recent);
    this.heading.textContent = this.dialog ? "快速打开" : "最近文件";
    this.clearButton.hidden = !hasHistory;
    this.shown = fileChoices(this.dialog ? this.tabs : [], this.catalog, this.input.value);
    this.selected = Math.max(0, this.shown.findIndex(i => i.path === keep));
    this.count.textContent = this.shown.length ? String(this.shown.length) : "";
    const content = document.createDocumentFragment();
    let section = "";
    this.shown.forEach((item, i) => {
      const group = item.docId !== undefined ? "已打开" : item.pinned ? "已固定" : "最近打开";
      if (section !== group && (this.dialog || item.pinned || section)) {
        content.append(textNode("div", "start-group", group));
      }
      section = group;
      content.append(this.row(item, i));
    });
    if (!this.shown.length) {
      content.append(textNode("p", "start-empty", this.input.value.trim()
        ? "没有匹配的文件，请尝试其他名称或路径"
        : "打开过的文件会显示在这里，可固定常用文件。"));
    }
    this.result.replaceChildren(content);
    if (!keep) this.result.scrollTop = 0;
    this.mark();
  }
}
