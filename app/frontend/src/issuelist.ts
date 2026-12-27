import type { IssueGroup } from "./ipc";
import { labels } from "./issuemodel";
import { VirtualScroll } from "./virtualscroll";

const HEIGHT = 48;

export class IssueList {
  private readonly scroll: VirtualScroll;
  private readonly slice = document.createElement("div");
  private index = -1;
  private lastHeight = 0;
  private rows: IssueGroup[] = [];

  constructor(
    private root: HTMLElement,
    private selected: () => void,
    reveal: (line: number) => void,
    copy: () => void,
  ) {
    const pad = document.createElement("div");
    pad.append(this.slice);
    root.append(pad);
    root.style.setProperty("--issue-row", HEIGHT + "px");
    root.onclick = event => {
      const target = (event.target as Element).closest<HTMLElement>("[data-row]");
      if (!target) return;
      this.select(Number(target.dataset.row));
      if (this.current) reveal(this.current.first);
      root.focus({ preventScroll: true });
    };
    root.onkeydown = event => {
      const g = this.current;
      if (!g || event.isComposing || event.altKey) return;
      if (event.ctrlKey || event.metaKey) {
        if (event.key.toLowerCase() !== "c") return;
        copy();
      } else {
        const page = Math.max(1, Math.floor(this.scroll.height / HEIGHT) - 1);
        switch (event.key) {
          case "Home": this.select(0); break;
          case "End": this.select(this.rows.length - 1); break;
          case "ArrowUp": this.select(this.index - 1); break;
          case "ArrowDown": this.select(this.index + 1); break;
          case "PageUp": this.select(this.index - page); break;
          case "PageDown": this.select(this.index + page); break;
          case "Enter": reveal(event.shiftKey ? g.last : g.first); break;
          default: return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
    };
    this.scroll = new VirtualScroll(root, pad, HEIGHT, moved => {
      // A narrower dock can wrap the toolbar. Keep a previously visible
      // selection in view without jumping back after a deliberate scroll.
      const y = this.index * HEIGHT;
      if (!moved && this.scroll.height < this.lastHeight && y >= this.scroll.top &&
          y + HEIGHT <= this.scroll.top + this.lastHeight + 1) this.keepVisible();
      this.render();
    });
  }

  get current(): IssueGroup | undefined { return this.rows[this.index]; }

  update(rows: IssueGroup[]): void {
    const previous = this.current;
    this.rows = rows;
    const max = rows.reduce((n, row) => Math.max(n, row.count), 0);
    this.root.style.setProperty("--issue-count", Math.max(5, max.toLocaleString().length + 3) + "ch");
    this.index = rows.length ? Math.max(0, previous ? rows.indexOf(previous) : 0) : -1;
    this.refresh();
    this.select(this.index);
  }

  refresh(): void {
    this.scroll.update(this.rows.length * HEIGHT);
    this.render();
  }

  private select(index: number): void {
    this.index = Math.min(this.rows.length - 1, Math.max(0, index));
    this.keepVisible();
    this.render();
    this.selected();
  }

  private keepVisible(): void {
    const y = Math.max(0, this.index * HEIGHT);
    const viewport = this.scroll.height;
    if (!viewport || y < this.scroll.top) this.scroll.scrollTo(y);
    else if (y + HEIGHT > this.scroll.top + viewport) this.scroll.scrollTo(y + HEIGHT - viewport);
  }

  private render(): void {
    if (this.scroll.height > 0) this.lastHeight = this.scroll.height;
    const start = Math.max(0, Math.floor(this.scroll.top / HEIGHT) - 2);
    const end = Math.min(this.rows.length, start + Math.ceil(this.scroll.height / HEIGHT) + 5);
    this.slice.style.transform = `translateY(${this.scroll.position(start * HEIGHT)}px)`;
    this.root.removeAttribute("aria-activedescendant");
    const items = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const g = this.rows[i];
      const el = document.createElement("div");
      el.id = "issue-row-" + i;
      el.dataset.row = String(i);
      el.dataset.level = g.level;
      el.setAttribute("role", "option");
      el.setAttribute("aria-selected", String(i === this.index));
      el.setAttribute("aria-posinset", String(i + 1));
      el.setAttribute("aria-setsize", String(this.rows.length));
      if (i === this.index) this.root.setAttribute("aria-activedescendant", el.id);
      el.innerHTML = "<b></b><strong></strong><code></code><small></small>";
      el.children[0].textContent = labels[g.level];
      el.children[1].textContent = "× " + g.count.toLocaleString();
      el.children[2].textContent = g.sample;
      const first = `第 ${g.first} 行${g.firstTime ? " · " + g.firstTime : ""}`;
      const last = g.first === g.last ? "" : `   →   第 ${g.last} 行${g.lastTime ? " · " + g.lastTime : ""}`;
      el.children[3].textContent = first + last + (g.clipped ? "   ·   示例已截短" : "");
      el.title = labels[g.level] + " × " + g.count.toLocaleString() + "\n" + g.sample + "\n" + el.children[3].textContent;
      items.append(el);
    }
    this.slice.replaceChildren(items);
  }

  destroy(): void { this.scroll.destroy(); }
}
