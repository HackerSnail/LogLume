import type { BookmarkRow } from "./bookmark-model";
import { VirtualScroll } from "./virtualscroll";
import { markedPreview } from "./marked-preview";

const ROW = 34;

export class BookmarkList {
  private rows: BookmarkRow[] = [];
  private index = 0;
  private readonly scroll: VirtualScroll;
  private readonly slice = document.createElement("div");

  constructor(
    private root: HTMLElement,
    private selected: Set<number>,
    private change: () => void,
    private jump: (line: number) => void,
  ) {
    const pad = document.createElement("div");
    pad.append(this.slice);
    root.append(pad);
    root.style.setProperty("--bm-height", ROW + "px");
    root.addEventListener("keydown", e => this.key(e), true);
    root.onclick = event => {
      const target = event.target as Element;
      const item = target.closest<HTMLElement>("[data-idx]");
      if (!item) return;
      this.select(Number(item.dataset.idx));
      if (target.closest(".bm-check")) this.toggle();
      else if (target.closest(".bm-goto") || event.detail === 2) {
        this.jump(this.current!.line);
        return;
      }
      root.focus({ preventScroll: true });
    };
    this.scroll = new VirtualScroll(root, pad, ROW, () => this.render());
  }

  get current(): BookmarkRow | undefined { return this.rows[this.index]; }

  update(rows: BookmarkRow[], near?: number): void {
    const line = near ?? this.current?.line ?? 1;
    this.rows = rows;
    this.scroll.update(rows.length * ROW);
    const next = rows.findIndex(r => r.line >= line);
    this.select(next === -1 ? rows.length - 1 : next);
    this.render();
  }

  private select(index: number): void {
    this.index = Math.max(0, Math.min(this.rows.length - 1, index));
    this.scroll.revealRow(this.index);
    this.paintChecked();
  }

  private toggle(): void {
    const item = this.current;
    if (!item) return;
    if (!this.selected.delete(item.line)) this.selected.add(item.line);
    this.paintChecked();
    this.change();
  }

  paintChecked(): void {
    this.root.removeAttribute("aria-activedescendant");
    for (const el of this.slice.querySelectorAll<HTMLElement>("[data-idx]")) {
      const i = Number(el.dataset.idx);
      el.setAttribute("aria-selected", String(this.selected.has(this.rows[i]?.line)));
      el.classList.toggle("current", i === this.index);
      if (i === this.index) this.root.setAttribute("aria-activedescendant", el.id);
    }
  }

  key(e: KeyboardEvent): void {
    if (e.isComposing || e.altKey || !this.current) return;
    const inList = e.target === this.root;
    const page = Math.max(1, Math.floor(this.scroll.height / ROW) - 1);
    if (inList && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      for (const row of this.rows) this.selected.add(row.line);
      this.paintChecked();
      this.change();
    } else if (e.ctrlKey || e.metaKey) return;
    else if (inList && e.key === " ") this.toggle();
    else if (e.key === "Enter") this.jump(this.current.line);
    else if (e.key === "ArrowDown") this.select(this.index + 1);
    else if (e.key === "ArrowUp") this.select(this.index - 1);
    else if (e.key === "PageDown") this.select(this.index + page);
    else if (e.key === "PageUp") this.select(this.index - page);
    else if (inList && e.key === "Home") this.select(0);
    else if (inList && e.key === "End") this.select(this.rows.length - 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
    this.render();
  }

  private render(): void {
    const start = Math.max(0, Math.floor(this.scroll.top / ROW) - 3);
    const end = Math.min(this.rows.length, start + Math.ceil(this.scroll.height / ROW) + 7);
    this.slice.style.transform = `translateY(${this.scroll.position(start * ROW)}px)`;
    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const row = this.rows[i];
      const item = document.createElement("div");
      item.id = "bm-row-" + row.line;
      item.dataset.idx = String(i);
      item.dataset.line = String(row.line);
      item.setAttribute("role", "option");
      item.setAttribute("aria-posinset", String(i + 1));
      item.setAttribute("aria-setsize", String(this.rows.length));
      item.innerHTML = '<span class="bm-check" aria-hidden="true"></span><b></b><code dir="auto"></code><span class="bm-goto" aria-hidden="true" title="跳转到原文">↵</span>';
      item.children[1].textContent = String(row.line);
      const text = row.sample === undefined ? "等待索引…" : row.sample === "" ? "（空行）" :
        row.sample + (row.clipped ? "…" : "");
      if (row.mark && row.sample !== undefined) {
        markedPreview(item.children[2], row.sample, row.mark);
        if (!row.sample) item.children[2].append(text);
      } else item.children[2].textContent = text;
      item.children[2].setAttribute("title", text);
      item.classList.toggle("faint", !row.sample);
      frag.append(item);
    }
    this.slice.replaceChildren(frag);
    this.paintChecked();
  }

  destroy(): void { this.scroll.destroy(); }
}
