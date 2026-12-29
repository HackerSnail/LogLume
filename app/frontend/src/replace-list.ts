import type { Text } from "@codemirror/state";
import type { Replacement } from "./replacetools";
import { changePreview } from "./replace-job";
import { VirtualScroll } from "./virtualscroll";

const HEIGHT = 38;

export class ReplaceList {
  private readonly scroll: VirtualScroll;
  private readonly slice = document.createElement("div");
  private index = 0;
  private anchor = -1;
  private changes: Replacement[] = [];
  private checks: Uint8Array = new Uint8Array();
  private count = 0;

  constructor(
    private root: HTMLElement, private doc: Text,
    private sync: () => void, private reveal: () => void,
  ) {
    const pad = document.createElement("div");
    pad.append(this.slice);
    root.append(pad);
    root.style.setProperty("--rp-row", HEIGHT + "px");
    root.onkeydown = e => this.key(e);
    root.onclick = e => {
      const target = e.target as Element;
      const item = target.closest<HTMLElement>("[data-index]");
      if (!item) return;
      this.select(Number(item.dataset.index));
      if (target.closest(".rp-check")) this.toggle(e.shiftKey);
      else if (e.detail === 2) { this.reveal(); return; }
      root.focus({ preventScroll: true });
    };
    this.scroll = new VirtualScroll(root, pad, HEIGHT, () => this.render());
  }

  get current(): Replacement | undefined { return this.changes[this.index]; }
  get selected(): number { return this.count; }
  get position(): number { return this.index; }
  get length(): number { return this.changes.length; }
  chosen(): Replacement[] { return this.changes.filter((_, i) => this.checks[i]); }

  load(changes: Replacement[], doc = this.doc, checks?: Uint8Array, index = 0): void {
    this.doc = doc;
    this.changes = changes;
    this.checks = checks ?? new Uint8Array(changes.length).fill(1);
    this.count = checks ? checks.reduce((sum, n) => sum + n, 0) : changes.length;
    this.index = Math.max(0, Math.min(index, changes.length - 1));
    this.anchor = -1;
    this.scroll.update(changes.length * HEIGHT);
    this.scroll.revealRow(this.index);
    this.render();
    this.sync();
  }

  checkAll(on: boolean): void {
    this.checks.fill(on ? 1 : 0);
    this.count = on ? this.length : 0;
    this.anchor = -1;
    this.paint();
    this.sync();
  }

  invert(): void {
    for (let i = 0; i < this.length; i++) this.checks[i] ^= 1;
    this.count = this.length - this.count;
    this.anchor = -1;
    this.paint();
    this.sync();
  }

  private toggle(extend: boolean): void {
    const anchor = extend && this.anchor >= 0 ? this.anchor : this.index;
    const next = 1 - this.checks[this.index];
    for (let i = Math.min(anchor, this.index); i <= Math.max(anchor, this.index); i++) {
      this.count += next - this.checks[i];
      this.checks[i] = next;
    }
    this.anchor = this.index;
    this.paint();
    this.sync();
  }

  private key(e: KeyboardEvent): void {
    if (e.altKey || e.isComposing || !this.current) return;
    const page = Math.max(1, Math.floor(this.scroll.height / HEIGHT) - 1);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") this.checkAll(true);
    else if (e.ctrlKey || e.metaKey) return;
    else if (e.key === " ") this.toggle(e.shiftKey);
    else if (e.key === "Enter") this.reveal();
    else if (e.key === "ArrowDown") this.select(this.index + 1);
    else if (e.key === "ArrowUp") this.select(this.index - 1);
    else if (e.key === "PageDown") this.select(this.index + page);
    else if (e.key === "PageUp") this.select(this.index - page);
    else if (e.key === "Home") this.select(0);
    else if (e.key === "End") this.select(this.length - 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  private select(index: number): void {
    this.index = Math.max(0, Math.min(index, this.length - 1));
    const top = this.scroll.top;
    this.scroll.revealRow(this.index);
    if (this.scroll.top === top) this.paint();
    else this.render();
    this.sync();
  }

  private paint(): void {
    this.root.removeAttribute("aria-activedescendant");
    for (const el of this.slice.querySelectorAll<HTMLElement>("[data-index]")) {
      const i = Number(el.dataset.index);
      el.setAttribute("aria-selected", String(!!this.checks[i]));
      el.classList.toggle("current", i === this.index);
      if (i === this.index) this.root.setAttribute("aria-activedescendant", el.id);
    }
  }

  private render(): void {
    const start = Math.max(0, Math.floor(this.scroll.top / HEIGHT) - 3);
    const end = Math.min(this.length, start + Math.ceil(this.scroll.height / HEIGHT) + 7);
    this.slice.style.transform = `translateY(${this.scroll.position(start * HEIGHT)}px)`;
    const frag = document.createDocumentFragment();
    const context = Math.max(4, Math.min(18, Math.floor((this.root.clientWidth - 132) / 50)));
    for (let i = start; i < end; i++) {
      const item = document.createElement("div");
      const cell = changePreview(this.doc, this.changes[i], 140, context);
      item.dataset.index = String(i);
      item.id = "rp-row-" + i;
      item.setAttribute("role", "option");
      item.setAttribute("aria-posinset", String(i + 1));
      item.setAttribute("aria-setsize", String(this.length));
      item.innerHTML = '<span class="rp-check" aria-hidden="true"></span><b></b><code></code><code></code>';
      item.children[1].textContent = `${cell.line}:${cell.column}`;
      for (const [j, text] of [cell.removed, cell.added].entries()) {
        const mark = document.createElement("mark");
        mark.textContent = text || (j ? "删除" : "插入");
        mark.classList.toggle("empty", !text);
        const code = item.children[2 + j];
        code.append(cell.before, mark, cell.after);
        code.setAttribute("title", code.textContent ?? "");
      }
      frag.append(item);
    }
    this.slice.replaceChildren(frag);
    this.paint();
  }

  destroy(): void { this.scroll.destroy(); }
}
