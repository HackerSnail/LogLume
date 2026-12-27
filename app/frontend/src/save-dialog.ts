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
        const i = nodes.indexOf(document.activeElement as HTMLButtonElement);
        nodes[(i + (e.shiftKey ? -1 : 1) + nodes.length) % nodes.length].focus();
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

export function confirmExternalConflict(path: string, detail: string): Promise<"reload" | "overwrite" | "cancel"> {
  return saveDecision("save-conflict", "文件已被外部修改",
    `${detail}\n\n重新加载会丢弃当前编辑。强制覆盖会用你的版本替换磁盘内容。`,
    [
      { id: "reload", label: "重新加载", hint: "丢弃我的修改，载入磁盘内容" },
      { id: "overwrite", label: "强制覆盖", hint: "用我的修改覆盖磁盘" },
      { id: "cancel", label: "取消", hint: "返回编辑" },
    ], "cancel", savePath(path));
}
