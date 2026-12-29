import { extractGroups, planExtract, type ExtractPlan, type Layout, type LookupSource } from "./find-extract";
import type { FoundLines } from "./find-lines";
import { saveDecision } from "./save-dialog";

interface Selection {
  groups: ExtractPlan[];
  layout: Layout;
  action: "copy" | "draft" | "export";
}

export async function chooseExtract(range: FoundLines, lookup: LookupSource): Promise<Selection | undefined> {
  const panel = document.createElement("div");
  panel.id = "ff-extract";
  panel.innerHTML = `
    <div class="fm-tools">
      <label>前<input type="number" name="before" min="0" max="1000" value="0" required>行</label>
      <label>后<input type="number" name="after" min="0" max="1000" value="0" required>行</label>
      <label><input type="checkbox" name="numbered" checked>原行号</label>
      <select aria-label="文档标题">
        <option value="name">文件名和标签号</option>
        <option value="path">完整路径</option>
        <option value="none">不加标题</option>
      </select>
    </div>
    <div class="fm-tools">
      <label><input type="checkbox" name="all">全部可用文档</label>
      <span>重叠的前后文会自动合并</span>
    </div>
    <div class="fm-list" role="group" aria-label="提取完整原文" tabindex="0"></div>
    <div class="fm-summary" role="status"></div>`;
  const list = panel.querySelector<HTMLElement>(".fm-list")!;
  const summary = panel.querySelector<HTMLElement>(".fm-summary")!;
  const field = (key: string) => panel.querySelector<HTMLInputElement>(`[name=${key}]`)!;
  const all = field("all");
  const rows = extractGroups(range, lookup).map(group => {
    const row = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.disabled = !group.source;
    box.checked = !box.disabled;
    box.setAttribute("aria-label", group.title);
    const title = document.createElement("bdi");
    title.textContent = group.title;
    const info = document.createElement("span");
    row.append(box, title, info);
    list.append(row);
    return { group, info, box };
  });
  const detail = (range.partial ? "查找未完成或已截断，仅包含已列出的结果行。" : "") +
    "统一使用 UTF-8 和 LF 换行，监控日志截至查找时。复制和新建文档合计限 16 MiB，另存文本可分块导出更大结果。";
  const pending = saveDecision("ff-mark-dialog", `提取 ${range.count.toLocaleString()} 行查找结果及前后文`, detail,
    [{ id: "cancel", label: "取消" }, { id: "copy", label: "复制" }, { id: "draft", label: "新建文档" },
      { id: "export", label: "另存文本…" }], "cancel", panel);
  const dialog = panel.closest("dialog");
  if (!dialog) return;
  const actions = dialog.querySelectorAll<HTMLButtonElement>("[data-choice]:not([data-choice=cancel])");
  let groups: ExtractPlan[] = [];
  const sync = () => {
    const before = field("before").valueAsNumber;
    const after = field("after").valueAsNumber;
    const plans: ExtractPlan[] = [];
    let checked = 0, eligible = 0, matches = 0, lines = 0;
    let error = "";
    for (const { group, box, info } of rows) {
      const available = group.source?.current();
      box.disabled = !available;
      if (!available) box.checked = false;
      const parts = [`命中 ${group.lines.length.toLocaleString()} 行`];
      if (!available) parts.push("跳过，标签已变化、关闭或待索引");
      else {
        eligible++;
        if (box.checked) checked++;
        if (group.tab.kind === "monitor" && group.tab.prefix) parts.push("监控快照");
        try {
          const plan = planExtract(group, before, after);
          parts.push(`含前后文 ${plan.range.count.toLocaleString()} 行`);
          if (box.checked) {
            plans.push(plan);
            matches += group.lines.length;
            lines += plan.range.count;
          }
        } catch (e) { if (box.checked) error = e instanceof Error ? e.message : String(e); }
      }
      info.textContent = parts.join(" · ");
    }
    all.disabled = !eligible;
    all.checked = !!eligible && checked === eligible;
    all.indeterminate = !!checked && checked < eligible;
    groups = error ? [] : plans;
    for (const action of actions) action.disabled = !groups.length;
    summary.classList.toggle("error", !!error);
    summary.textContent = error || `已选 ${checked} 份文档 · 命中 ${matches.toLocaleString()} 行 · 共提取 ${lines.toLocaleString()} 行`;
  };
  all.onchange = () => {
    for (const { box } of rows) if (!box.disabled) box.checked = all.checked;
    sync();
  };
  for (const { box } of rows) box.onchange = sync;
  for (const key of ["before", "after"]) field(key).oninput = sync;
  sync();
  const action = await pending;
  if (action === "cancel" || !groups.length) return;
  const headings = panel.querySelector("select")!.value as Layout["headings"];
  return { action, groups, layout: { headings, numbered: field("numbered").checked } };
}
