import { saveDecision } from "./save-dialog";

// Logical keys are for recovery only. A draft has neither a filesystem path
// nor a recent/session entry until a successful Save As.
export function isDraft(path: string): boolean {
  return path.startsWith("untitled://");
}

export function draftKey(name: string, id: string = crypto.randomUUID()): string {
  const clean = name.split(/[\\/]/).pop()?.trim().replace(/[<>:"|?*\x00-\x1f]/g, "_");
  return `untitled://${id}/${clean || "未命名.txt"}`;
}

export function documentTitle(path: string): string {
  return isDraft(path) ? (path.split("/").pop() + "（尚未保存）") : path;
}

export function nextDraftName(paths: readonly string[]): string {
  const used = new Set(paths.map((p) => p.split(/[\\/]/).pop()));
  let n = 1;
  while (used.has(`未命名-${n}.txt`)) n++;
  return `未命名-${n}.txt`;
}

export type CloseChoice = "save" | "discard" | "cancel";

/** A single choice covers a fixed list of documents. No document is closed
 * before Save As, encoding and conflict prompts have finished successfully. */
export function confirmUnsaved(paths: readonly string[]): Promise<CloseChoice> {
  if (paths.length === 0) return Promise.resolve("discard");
  const many = paths.length > 1;
  const files = document.createElement("ul");
  files.id = "unsaved-files";
  for (const path of paths) {
    const item = document.createElement("li");
    const name = document.createElement("strong");
    name.textContent = path.split(/[\\/]/).pop() ?? path;
    const location = document.createElement("span");
    location.textContent = isDraft(path) ? "尚未保存到磁盘" : path;
    location.title = location.textContent;
    item.append(name, location);
    files.append(item);
  }
  return saveDecision("unsaved-prompt", many ? `关闭前保存这 ${paths.length} 个文档吗？` : "关闭前保存更改吗？",
    "选择不保存将丢弃这些修改及其恢复副本。", [
      { id: "discard", label: many ? "全部不保存" : "不保存" },
      { id: "cancel", label: "取消" },
      { id: "save", label: many ? "全部保存" : "保存" },
    ], "save", files);
}
