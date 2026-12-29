/** Unsaved and conflict prompts can appear while a tool is already modal.
 * A positioned div is inert under showModal(), regardless of its z-index. */
interface Choice<T extends string> {
  id: T;
  label: string;
  hint?: string;
}

export function saveDecision<T extends string>(
  className: string, heading: string, detail: string, buttons: Choice<T>[],
  initial: T, extra?: HTMLElement,
): Promise<T | "cancel"> {
  if (document.querySelector(".modal-3way")) return Promise.resolve("cancel");
  const previous = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.className = "modal-3way " + className;
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "save-decision-title");
  dialog.setAttribute("aria-describedby", (extra?.id ? extra.id + " " : "") + "save-decision-detail");
  const box = document.createElement("div");
  box.className = "modal-3way-box";
  const title = document.createElement("div");
  title.className = "modal-3way-title";
  title.id = "save-decision-title";
  title.textContent = heading;
  const message = document.createElement("div");
  message.className = "modal-3way-msg";
  message.id = "save-decision-detail";
  message.textContent = detail;
  const actions = document.createElement("div");
  actions.className = "modal-3way-actions";
  box.append(title);
  if (extra) box.append(extra);
  box.append(message, actions);
  dialog.append(box);

  return new Promise(resolve => {
    let settled = false;
    const done = (choice: T | "cancel") => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close?.();
      dialog.remove();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      resolve(choice);
    };
    const nodes = buttons.map(({ id, label, hint }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.choice = id;
      button.textContent = label;
      if (hint) button.title = hint;
      if (id === initial) {
        button.autofocus = true;
        button.classList.add("primary");
      }
      button.onclick = () => done(id);
      return button;
    });
    actions.append(...nodes);
    dialog.onkeydown = e => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        done("cancel");
      } else if (e.key === "Tab") {
        e.preventDefault();
        const fields = extra ? Array.from(extra.querySelectorAll<HTMLElement>(
          "button, input, select, textarea, [tabindex]",
        )).filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[hidden]")) : [];
        if (extra && extra.tabIndex >= 0 && !extra.hidden) fields.unshift(extra);
        const order = [...fields, ...nodes.filter(node => !node.disabled && !node.hidden)];
        if (!order.length) return;
        const i = order.indexOf(document.activeElement as HTMLElement);
        order[(i + (e.shiftKey ? -1 : 1) + order.length) % order.length].focus();
      }
    };
    dialog.oncancel = e => { e.preventDefault(); done("cancel"); };
    dialog.onclose = () => done("cancel");
    dialog.onclick = e => { if (e.target === dialog) done("cancel"); };
    document.body.append(dialog);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.open = true;
    nodes.find(node => node.autofocus)?.focus();
  });
}

export function savePath(path: string): HTMLElement {
  const file = document.createElement("div");
  file.id = "save-decision-path";
  file.dir = "auto";
  file.textContent = path;
  file.title = path;
  return file;
}

export type SaveConflictChoice = "compare" | "reload" | "copy" | "overwrite" | "cancel" | "utf8" | "locate";

export function confirmExternalConflict(
  path: string, detail: string, loss?: string, canCompare = false,
): Promise<SaveConflictChoice> {
  const buttons: Choice<SaveConflictChoice>[] = [
    { id: "copy", label: loss ? "另存为 UTF-8…" : "另存为…", hint: "保留磁盘上的文件，另存当前编辑并切换到新文件" },
  ];
  if (canCompare) buttons.unshift({
    id: "compare", label: "对比磁盘…", hint: "查看当前磁盘内容，选择要合并到编辑器的差异，暂不保存",
  });
  if (loss) {
    buttons.push({ id: "locate", label: "定位首处" }, { id: "utf8", label: "用 UTF-8 覆盖" });
  }
  buttons.push(
    { id: "reload", label: "重新加载", hint: "丢弃我的修改，载入磁盘内容" },
    { id: "overwrite", label: loss ? "写入 ? 并覆盖" : "强制覆盖", hint: "用我的修改覆盖磁盘" },
    { id: "cancel", label: "取消", hint: "返回编辑" },
  );
  return saveDecision("save-conflict", "文件已被外部修改",
    [detail, loss, "另存为可以保留两个版本。重新加载会丢弃当前编辑，覆盖会替换磁盘内容。"]
      .filter(Boolean).join("\n\n"), buttons, "cancel", savePath(path));
}

export function confirmEncodingLoss(
  path: string, encoding: string, summary: string,
): Promise<SaveConflictChoice> {
  return saveDecision<SaveConflictChoice>("save-loss", `${encoding} 无法表示部分字符`,
    `${summary}\n\nUTF-8 可保留全部文字。写入 ? 后，可在当前标签撤销。`,
    [
      { id: "locate", label: "定位首处" },
      { id: "copy", label: "另存为 UTF-8…" },
      { id: "utf8", label: "改用 UTF-8 保存" },
      { id: "overwrite", label: "仍写入 ?" },
      { id: "cancel", label: "取消" },
    ], "cancel", savePath(path));
}
