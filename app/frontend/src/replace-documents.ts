import { saveDecision } from "./save-dialog";
import type { DocumentPlan, HistoryReview, ReplaceTarget, ReviewedDocument } from "./replace-batch";

interface Item {
  root: HTMLElement;
  toggle: HTMLInputElement;
  count: HTMLElement;
}

/** Before preview the checkboxes choose files. Afterwards they control
 * the reviewed edits in that file. Each file keeps its own row checks. */
export class ReplaceDocuments {
  readonly picked = new Set<number>();
  plans?: DocumentPlan[];
  active?: DocumentPlan;
  private readonly all: HTMLInputElement;
  private readonly dirty: HTMLButtonElement;
  private readonly again: HTMLButtonElement;
  private readonly files: HTMLElement;
  private readonly items = new Map<number, Item>();

  constructor(readonly root: HTMLElement, readonly targets: ReplaceTarget[],
    private change: () => void, private select: (p: DocumentPlan) => void, reset: () => void, previous?: ReadonlySet<number>) {
    root.innerHTML = `
      <div class="rp-files-tools">
        <label><input type="checkbox" name="files">全部文档</label>
        <button data-act="dirty" title="只勾选草稿和有未保存修改的文档">仅未保存</button>
        <button data-act="again" title="重新获取可编辑文档，保留已有文档的选择">刷新</button>
      </div>
      <div class="rp-docs" aria-label="可编辑文档" role="group"></div>`;
    this.all = root.querySelector("input")!;
    this.dirty = root.querySelector("[data-act=dirty]")!;
    this.again = root.querySelector("[data-act=again]")!;
    this.files = root.querySelector(".rp-docs")!;
    this.again.onclick = reset;
    this.dirty.disabled = !targets.some(t => t.dirty);
    this.dirty.onclick = () => {
      this.picked.clear();
      for (const t of targets) if (t.dirty) this.picked.add(t.id);
      this.draw();
      this.change();
    };
    this.all.onchange = () => {
      const on = this.all.checked;
      if (this.plans) {
        for (const p of this.plans) this.check(p, on);
        if (this.active) this.select(this.active);
      } else {
        this.picked.clear();
        if (on) for (const t of targets) this.picked.add(t.id);
      }
      this.refresh();
      this.change();
    };
    for (const t of targets) if (!previous || previous.has(t.id)) this.picked.add(t.id);
    this.draw();
  }

  get selection(): ReplaceTarget[] { return this.targets.filter(t => this.picked.has(t.id)); }

  reset(): void {
    if (!this.plans) return;
    this.plans = this.active = undefined;
    this.draw();
  }

  review(plans: DocumentPlan[]): void {
    this.plans = plans;
    this.active = plans.find(p => p.selected > 0) ?? plans[0];
    this.draw();
    this.select(this.active);
    this.items.get(this.active.target.id)?.root.scrollIntoView?.({ block: "nearest" });
  }

  private check(plan: DocumentPlan, on: boolean): void {
    plan.checks.fill(on ? 1 : 0);
    plan.selected = on ? plan.checks.length : 0;
  }

  private draw(): void {
    this.dirty.hidden = !!this.plans;
    this.again.textContent = this.plans ? "重选文档" : "刷新";
    this.all.setAttribute("aria-label", this.plans ? "勾选所有文档的全部改动" : "选择所有可编辑文档");
    this.items.clear();
    const frag = document.createDocumentFragment();
    const targets = this.plans?.map(p => p.target) ?? this.targets;
    targets.forEach((target, i) => {
      const plan = this.plans?.[i];
      const root = document.createElement("div");
      root.className = "rp-doc";
      root.dataset.id = String(target.id);
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.setAttribute("aria-label", (plan ? "勾选全部改动 " : "选择 ") + target.title);
      const name = document.createElement("button");
      name.type = "button";
      name.title = target.title;
      name.setAttribute("aria-label", (plan ? "核对 " : "选择 ") + target.title);
      const title = document.createElement("strong");
      title.textContent = (target.dirty ? "● " : "") + target.name;
      const path = document.createElement("bdi");
      path.textContent = target.title;
      name.append(title, path);
      const count = document.createElement("span");
      if (target.lines) count.textContent = target.lines.length.toLocaleString() + " 行";
      name.onclick = () => {
        if (plan) {
          this.active = plan;
          this.select(plan);
        } else toggle.click();
      };
      toggle.onchange = () => {
        if (plan) {
          this.check(plan, toggle.checked);
          if (plan === this.active) this.select(plan);
        } else if (toggle.checked) this.picked.add(target.id);
        else this.picked.delete(target.id);
        this.refresh();
        this.change();
      };
      root.append(toggle, name, count);
      this.items.set(target.id, { root, toggle, count });
      frag.append(root);
    });
    this.files.replaceChildren(frag);
    this.refresh();
  }

  refresh(): { files: number; selected: number; total: number } {
    let selected = 0, total = 0, files = 0;
    if (this.plans) {
      for (const p of this.plans) {
        const { toggle, count, root } = this.items.get(p.target.id)!;
        const n = p.checks.length;
        toggle.disabled = !n;
        toggle.checked = n > 0 && p.selected === n;
        toggle.indeterminate = p.selected > 0 && p.selected < n;
        root.classList.toggle("current", p === this.active);
        root.querySelector("button")!.setAttribute("aria-pressed", String(p === this.active));
        const text = n ? `${p.selected}/${n}` : "无改动";
        if (count.textContent !== text) count.textContent = text;
        selected += p.selected;
        total += n;
        if (p.selected) files++;
      }
    } else {
      for (const [id, item] of this.items) item.toggle.checked = this.picked.has(id);
      selected = files = this.picked.size;
      total = this.targets.length;
    }
    this.all.checked = !!total && selected === total;
    this.all.indeterminate = !!selected && selected < total;
    this.all.disabled = !total;
    return { selected, total, files };
  }
}

interface ReviewRow { title: string; count?: number; reason?: string }

function confirmationList(rows: ReviewRow[]): HTMLElement {
  const files = document.createElement("ul");
  files.id = "rp-confirm-files";
  files.tabIndex = 0;
  for (const { title, count, reason } of rows) {
    const row = document.createElement("li");
    const name = document.createElement("bdi");
    name.textContent = title;
    const total = document.createElement("strong");
    if (reason) row.className = "skipped";
    total.textContent = reason ? "跳过 · " + reason : count!.toLocaleString() + " 处";
    row.append(name, total);
    files.append(row);
  }
  return files;
}

export function confirmBatch(items: ReviewedDocument[]): Promise<"apply" | "cancel"> {
  const files = confirmationList(items.map(({ target, changes }) => ({ title: target.title, count: changes.length })));
  const count = items.reduce((n, { changes }) => n + changes.length, 0);
  return saveDecision("rp-confirm", `替换 ${items.length} 份文档中的 ${count.toLocaleString()} 处？`,
    "更改仅应用到编辑器。各标签可单独撤销，保存时才写入文件。",
    [{ id: "cancel", label: "返回核对" }, { id: "apply", label: "确认替换" }], "cancel", files);
}

export function confirmHistory({ direction, items, skipped }: HistoryReview): Promise<"apply" | "cancel"> {
  const action = direction === "undo" ? "撤销" : "重做";
  const count = items.reduce((n, item) => n + item.entry.count, 0);
  const files = confirmationList([
    ...items.map(({ target, entry }) => ({ title: target.title, count: entry.count })), ...skipped,
  ]);
  if (!items.length) return saveDecision("rp-confirm", `没有可${action}的多文档替换`,
    "只处理下一条编辑记录与上次多文档替换相符的标签。", [{ id: "cancel", label: "关闭" }], "cancel", files);
  const note = skipped.length ? `将跳过 ${skipped.length} 份文档。` : "";
  return saveDecision("rp-confirm", `${action} ${items.length} 份文档中的 ${count.toLocaleString()} 处替换？`,
    note + "仅修改编辑器。已保存的文件需要再次保存才会写入磁盘。",
    [{ id: "cancel", label: "取消" }, { id: "apply", label: `确认${action}` }], "cancel", files);
}
