import { BOOKMARKS_PER_DOC_MAX } from "./bookmarks-store";
import type { FoundLines } from "./find-lines";
import { tabLabel } from "./findtabs";
import type { FifTab } from "./ipc";
import { saveDecision } from "./save-dialog";

export interface MarkSource {
  current(line: number): boolean;
  read(): number[];
  /** Joining bookmarked lines can leave several anchors on one line. */
  anchors(): number;
  set(lines: number[]): void;
  save?(lines: number[]): boolean;
}
export type LookupMarks = (tab: FifTab) => MarkSource | undefined;

interface MarkGroup {
  title: string;
  source?: MarkSource;
  before: number[];
  lines: number[];
  skipped: number;
  add: number[];
  remove: number[];
  overflow: boolean;
}

export function reviewMarks(range: FoundLines, lookup: LookupMarks): MarkGroup[] {
  return range.groups.map(({ tab, lines }) => {
    const source = lookup(tab);
    const before = source?.read() ?? [];
    const existing = new Set(before);
    const valid = lines.filter(n => source?.current(n));
    const add = valid.filter(n => !existing.has(n));
    const remove = valid.filter(n => existing.has(n));
    return {
      title: tabLabel(tab), source, before, lines: valid, skipped: lines.length - valid.length,
      add, remove, overflow: (source?.anchors() ?? 0) + add.length > BOOKMARKS_PER_DOC_MAX,
    };
  });
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((n, i) => n === b[i]);
type Mode = "add" | "remove";

function verify(group: MarkGroup, mode: Mode): MarkSource {
  const { title, source, before, lines, add } = group;
  if (!source || !group[mode].length || !lines.every(n => source.current(n)) || !same(source.read(), before)) {
    throw new Error(`${title} 的内容或书签已变化，请重新核对`);
  }
  if (mode === "add" && source.anchors() + add.length > BOOKMARKS_PER_DOC_MAX) {
    throw new Error(`${title} 将超过 ${BOOKMARKS_PER_DOC_MAX} 条书签，请缩小筛选范围`);
  }
  return source;
}

export function applyMarks(groups: MarkGroup[], mode: Mode): string {
  if (!groups.length) throw new Error("请先选择文档");
  const prepared = groups.map(group => {
    const source = verify(group, mode);
    const removals = new Set(group.remove);
    const after = mode === "add" ? [...group.before, ...group.add].sort((a, b) => a - b) :
      group.before.filter(n => !removals.has(n));
    return { group, source, after };
  });
  const attempted: typeof prepared = [];
  try {
    for (const item of prepared) {
      verify(item.group, mode);
      attempted.push(item);
      item.source.set(item.after);
      if (!same(item.source.read(), item.after)) throw new Error(`未能更新 ${item.group.title} 的书签`);
    }
  } catch (error) {
    const failed: string[] = [];
    for (const { source, group, after } of attempted.reverse()) {
      try {
        if (same(source.read(), group.before)) continue;
        if (same(source.read(), after)) source.set(group.before);
        if (same(source.read(), group.before)) continue;
      } catch { /* Report any document that could not be restored. */ }
      failed.push(group.title);
    }
    if (failed.length) throw new Error("书签操作中断，请核对 " + failed.join("、"));
    throw error;
  }
  let changed = 0, temporary = 0, unsaved = 0;
  for (const { group, source, after } of prepared) {
    changed += group[mode].length;
    if (!source.save) { unsaved++; continue; }
    try { if (!source.save(after)) temporary++; }
    catch { temporary++; }
  }
  const result = [`已在 ${groups.length} 份文档${mode === "add" ? "新增" : "移除"} ${changed.toLocaleString()} 条书签`];
  if (unsaved) result.push(`${unsaved} 份未保存文档的书签随文件保存`);
  if (temporary) result.push(`${temporary} 份文档的书签未能持久保存`);
  return result.join(" · ");
}

export async function manageMarks(range: FoundLines, lookup: LookupMarks): Promise<string | undefined> {
  const groups = reviewMarks(range, lookup);
  const panel = document.createElement("div");
  panel.id = "ff-marks";
  panel.innerHTML = `
    <div class="fm-tools">
      <select aria-label="书签操作">
        <option value="add">添加缺少的书签</option>
        <option value="remove">移除已有的书签</option>
      </select>
      <label><input type="checkbox" name="all">全部可选文档</label>
    </div>
    <div class="fm-list" role="group" aria-label="结果行书签" tabindex="0"></div>
    <div class="fm-summary" role="status"></div>`;
  const list = panel.querySelector<HTMLElement>(".fm-list")!;
  const summary = panel.querySelector<HTMLElement>(".fm-summary")!;
  const select = panel.querySelector("select")!;
  const all = panel.querySelector<HTMLInputElement>("input")!;
  const rows = groups.map(group => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.setAttribute("aria-label", group.title);
    const title = document.createElement("bdi");
    title.textContent = group.title;
    const info = document.createElement("span");
    label.append(box, title, info);
    list.append(label);
    return { group, box, info };
  });
  const detail = (range.partial ? "上次查找不完整，仅处理已列出的行。" : "") +
    `只改筛选结果中的有效行，保留其他书签。每份文档最多 ${BOOKMARKS_PER_DOC_MAX} 条。`;
  const pending = saveDecision("ff-mark-dialog", `管理 ${range.count.toLocaleString()} 行查找结果的书签`, detail,
    [{ id: "cancel", label: "取消" }, { id: "apply", label: "确认新增" }], "cancel", panel);
  const submit = panel.closest("dialog")?.querySelector<HTMLButtonElement>("[data-choice=apply]");
  if (!submit) return;
  const mode = () => select.value as Mode;
  const selected = () => rows.filter(row => row.box.checked && !row.box.disabled).map(row => row.group);
  const sync = () => {
    const checked = selected();
    const action = mode() === "add" ? "新增" : "移除";
    const eligible = rows.filter(r => !r.box.disabled).length;
    all.disabled = !eligible;
    all.checked = !!eligible && checked.length === eligible;
    all.indeterminate = !!checked.length && !all.checked;
    submit.disabled = !checked.length;
    submit.textContent = "确认" + action;
    const changes = checked.reduce((n, g) => n + g[mode()].length, 0);
    summary.textContent = `已选 ${checked.length} 份文档 · 将${action} ${changes.toLocaleString()} 条书签`;
  };
  const draw = () => {
    for (const { group: g, box, info } of rows) {
      const overflow = mode() === "add" && g.overflow;
      box.disabled = !g[mode()].length || overflow;
      box.checked = !box.disabled && mode() === "add";
      const parts: string[] = [];
      if (g.lines.length) {
        parts.push(`已有 ${g.remove.length} 行`, `缺少 ${g.add.length} 行`);
        if (overflow) parts.push("超过书签上限，请缩小筛选");
        if (!g.source?.save) parts.push("未保存文档");
      }
      if (g.skipped) parts.push(`跳过 ${g.skipped.toLocaleString()} 行，已过期、忙碌或待索引`);
      info.textContent = parts.join(" · ");
    }
    sync();
  };
  for (const row of rows) row.box.onchange = sync;
  all.onchange = () => {
    for (const row of rows) if (!row.box.disabled) row.box.checked = all.checked;
    sync();
  };
  select.onchange = draw;
  draw();
  if (await pending !== "apply") return;
  return applyMarks(selected(), mode());
}
