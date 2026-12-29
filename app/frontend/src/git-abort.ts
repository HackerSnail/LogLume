import type { GitAbortPlan } from "./ipc";
import { saveDecision } from "./save-dialog";

const PAGE = 50;
const groups = [
  ["remove", "删除"],
  ["restore", "恢复 HEAD"],
  ["index_only", "仅还原暂存区"],
] as const;

/** Every affected path remains reviewable. Filtering never narrows the action. */
export async function reviewAbort(plan: GitAbortPlan): Promise<boolean> {
  const root = document.createElement("div");
  root.className = "abort-review";
  const rows = groups.flatMap(([key, label]) =>
    plan[key].map(path => ({ key, label, path })),
  );
  const summary = document.createElement("div");
  summary.className = "abort-summary";
  const search = document.createElement("input");
  search.type = "search";
  search.className = "prompt-input";
  search.setAttribute("aria-label", "筛选受影响的路径");
  search.placeholder = "筛选受影响的路径";
  const category = document.createElement("select");
  category.className = "prompt-select";
  category.setAttribute("aria-label", "按还原方式筛选");
  category.append(new Option(`全部（${rows.length}）`, "all"));
  for (const [key, label] of groups) {
    const n = plan[key].length;
    if (!n) continue;
    category.append(new Option(`${label}（${n}）`, key));
    const count = document.createElement("span");
    count.dataset.effect = key;
    count.textContent = `${label} ${n} 项`;
    summary.append(count);
  }
  const filters = document.createElement("div");
  filters.className = "abort-filter";
  filters.append(search, category);
  const list = document.createElement("ul");
  list.tabIndex = 0;
  list.setAttribute("aria-label", "受影响的文件");
  const nav = document.createElement("div");
  nav.className = "abort-pages";
  const count = document.createElement("span");
  count.setAttribute("role", "status");
  const prev = document.createElement("button");
  const next = document.createElement("button");
  prev.className = next.className = "git-btn";
  prev.textContent = "上一页";
  next.textContent = "下一页";
  nav.append(count, prev, next);
  let offset = 0;
  let matches = rows;
  function page(start: number): void {
    offset = start;
    const visible = matches.slice(offset, offset + PAGE);
    list.replaceChildren();
    for (const { key, label, path } of visible) {
      const item = document.createElement("li");
      const tag = document.createElement("span");
      tag.textContent = label;
      tag.dataset.effect = key;
      const file = document.createElement("bdi");
      file.textContent = /[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path;
      item.append(tag, file);
      list.append(item);
    }
    list.scrollTop = 0;
    list.hidden = !matches.length;
    count.textContent = matches.length ? `${start + 1}–${start + visible.length} / ${matches.length} 项` : "没有匹配的路径";
    prev.hidden = next.hidden = matches.length <= PAGE;
    prev.disabled = !offset;
    next.disabled = start + PAGE >= matches.length;
  }
  function filter(): void {
    const query = search.value.trim().replaceAll("\\", "/").toLowerCase();
    matches = rows.filter(row => (category.value === "all" || category.value === row.key) &&
      (!query || row.path.toLowerCase().includes(query)));
    page(0);
  }
  search.oninput = category.onchange = filter;
  function turn(start: number, button: HTMLButtonElement): void {
    page(start);
    if (button.disabled) list.focus({ preventScroll: true });
  }
  prev.onclick = () => turn(offset - PAGE, prev);
  next.onclick = () => turn(offset + PAGE, next);
  if (rows.length) {
    root.append(summary, filters, list, nav);
    page(0);
  }
  const details = [
    rows.length ? "按路径撤销合并。恢复或删除会丢失相应文件的手工修改，包括重新暂存的内容。筛选不改变操作范围。" :
      "仅清除本次合并状态，磁盘文件不变。",
    plan.index_only.length ? "仅还原暂存区的文件会保留磁盘现状。" : "",
    plan.preserved ? `其余 ${plan.preserved} 项变更将保留。` : "",
  ].filter(Boolean).join("");
  const result = await saveDecision("git-abort", "中止合并前核对变更", details, [
    { id: "abort", label: "确认中止合并" },
    { id: "cancel", label: "取消" },
  ], "cancel", root);
  return result === "abort";
}
