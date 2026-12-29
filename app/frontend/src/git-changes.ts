import type { GitChanges, GitFileChange } from "./ipc";

export interface ChangeFilter { text: string; category: string; page: number }

const PAGE = 60;

function includes(change: GitFileChange, group: string): boolean {
  switch (group) {
    case "staged": return change.staged;
    case "partial": return change.staged && !!change.worktree;
    case "working": return !!change.worktree || (!change.staged && change.kind !== "conflicted");
    case "untracked": return change.worktree === "untracked" || change.kind === "untracked";
    case "conflict": return change.kind === "conflicted";
    default: return true;
  }
}

/** Keep the composer independent from this purely visual filter. */
export function changeList(
  changes: GitChanges,
  filter: ChangeFilter,
  renderRow: (change: GitFileChange) => HTMLElement,
): HTMLElement {
  const list = document.createElement("div");
  list.className = "git-list";
  if (!changes.total) {
    const empty = document.createElement("div");
    empty.className = "git-empty-inline";
    empty.textContent = "没有改动";
    list.append(empty);
    return list;
  }
  const tools = document.createElement("div");
  tools.className = "git-change-filter";
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "筛选路径";
  search.setAttribute("aria-label", "筛选变更路径");
  search.value = filter.text;
  const group = document.createElement("select");
  group.setAttribute("aria-label", "筛选变更状态");
  for (const [value, label] of [
    ["all", "全部"], ["staged", "已暂存"], ["working", "未暂存"],
    ["partial", "部分暂存"], ["untracked", "未跟踪"], ["conflict", "冲突"],
  ]) group.append(new Option(label, value));
  group.value = filter.category;
  tools.append(search, group);
  list.append(tools);
  if (changes.total > changes.rows.length) {
    const note = document.createElement("div");
    note.className = "git-preview-notice";
    note.textContent = `有 ${changes.total - changes.rows.length} 项超出列表容量或路径无法显示，请在 Git 客户端核对。`;
    list.append(note);
  }

  const nav = document.createElement("div");
  nav.className = "git-change-pages";
  const info = document.createElement("span");
  info.setAttribute("role", "status");
  const rows = document.createElement("div");
  const page = document.createElement("input");
  page.setAttribute("aria-label", "变更页码，回车跳转");
  page.inputMode = "numeric";
  const total = document.createElement("span");
  const move = (step: number, title: string) => {
    const button = document.createElement("button");
    button.className = "git-btn";
    button.textContent = step > 0 ? "›" : "‹";
    button.title = title;
    button.setAttribute("aria-label", title);
    button.onclick = () => render(filter.page + step);
    return button;
  };
  const prev = move(-1, "上一页变更");
  const next = move(1, "下一页变更");
  nav.append(info, prev, page, total, next);
  list.append(nav, rows);
  let matches: GitFileChange[];
  const render = (index: number) => {
    const pages = Math.ceil(matches.length / PAGE);
    filter.page = Math.max(0, Math.min(index, pages - 1));
    nav.hidden = !filter.text && filter.category === "all" && pages <= 1;
    info.textContent = `${matches.length.toLocaleString()} 项`;
    for (const e of [prev, page, total, next]) e.hidden = pages <= 1;
    page.value = String(filter.page + 1);
    total.textContent = "/ " + pages.toLocaleString();
    prev.disabled = !filter.page;
    next.disabled = filter.page + 1 >= pages;
    rows.replaceChildren(...matches.slice(filter.page * PAGE, (filter.page + 1) * PAGE).map(renderRow));
    if (!matches.length) {
      const reset = document.createElement("button");
      reset.className = "git-btn";
      reset.textContent = "无匹配，清除筛选";
      reset.onclick = clear;
      rows.append(reset);
    }
  };
  const apply = (index = 0) => {
    filter.text = search.value;
    filter.category = group.value;
    const terms = filter.text.toLowerCase().replaceAll("\\", "/").trim().split(/\s+/).filter(Boolean);
    matches = changes.rows.filter(c => {
      if (!includes(c, group.value)) return false;
      if (!terms.length) return true;
      const path = c.path.toLowerCase();
      return terms.every(t => path.includes(t));
    });
    render(index);
  };
  const clear = () => {
    search.value = "";
    group.value = "all";
    apply();
    search.focus();
  };
  page.onkeydown = e => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    const value = Number(page.value);
    render(Number.isSafeInteger(value) && value > 0 && value <= Math.ceil(matches.length / PAGE) ? value - 1 : filter.page);
  };
  page.onblur = () => { page.value = String(filter.page + 1); };
  search.oninput = group.onchange = () => apply();
  search.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      clear();
    } else if (e.key === "Enter") {
      e.preventDefault();
      rows.querySelector<HTMLButtonElement>(".git-path")?.click();
    }
  };
  apply(filter.page);
  return list;
}
