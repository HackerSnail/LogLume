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
  if (document.querySelector(".unsaved-prompt")) return Promise.resolve("cancel");
  const previous = document.activeElement;
  const many = paths.length > 1;
  const overlay = document.createElement("div");
  overlay.className = "modal-3way unsaved-prompt";
  overlay.setAttribute("role", "alertdialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "unsaved-title");
  overlay.setAttribute("aria-describedby", "unsaved-files");
  const body = document.createElement("div");
  body.className = "modal-3way-box";
  const title = document.createElement("div");
  title.className = "modal-3way-title";
  title.id = "unsaved-title";
  title.textContent = many ? `关闭前保存这 ${paths.length} 个文档吗？` : "关闭前保存更改吗？";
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
  const warning = document.createElement("div");
  warning.className = "modal-3way-msg";
  warning.textContent = "选择不保存将丢弃这些修改及其恢复副本。";
  const actions = document.createElement("div");
  actions.className = "modal-3way-actions";
  body.append(title, files, warning, actions);
  overlay.append(body);

  return new Promise((resolve) => {
    const done = (choice: CloseChoice) => {
      overlay.remove();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      resolve(choice);
    };
    const button = (choice: CloseChoice, label: string): HTMLButtonElement => {
      const el = document.createElement("button");
      el.type = "button";
      el.dataset.choice = choice;
      el.textContent = label;
      el.addEventListener("click", () => done(choice));
      return el;
    };
    const save = button("save", many ? "全部保存" : "保存");
    save.className = "primary";
    const discard = button("discard", many ? "全部不保存" : "不保存");
    const cancel = button("cancel", "取消");
    const buttons = [discard, cancel, save];
    actions.append(...buttons);
    overlay.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        done("cancel");
      } else if (event.key === "Tab") {
        event.preventDefault();
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
      }
    });
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done("cancel"); });
    document.body.append(overlay);
    save.focus();
  });
}
