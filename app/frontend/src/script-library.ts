/** Starter scripts use the same QuickJS onLine contract as user code. */
export const SCRIPT_TEMPLATE = "function onLine(line, ctx) {\n  return line;\n}\n";
export const SCRIPT_TEMPLATES = [
  { title: "原样输出", code: SCRIPT_TEMPLATE },
  { title: "去掉空行和行尾空格", code: String.raw`function onLine(line) {
  return line.trim() ? line.trimEnd() : null;
}
` },
  { title: "保留错误和告警", code: String.raw`function onLine(line) {
  return /\b(?:ERROR|FATAL|WARN(?:ING)?|EXCEPTION)\b|错误|异常|告警/i.test(line)
    ? line : null;
}
` },
  { title: "添加原始行号", code: String.raw`function onLine(line, ctx) {
  return ctx.lineNumber + "\t" + line;
}
` },
  { title: "去掉连续重复行", code: String.raw`let previous;
function onLine(line) {
  if (line === previous) return null;
  previous = line;
  return line;
}
` },
  { title: "提取 JSONL 的 message 字段", code: String.raw`function onLine(line, ctx) {
  try {
    const item = JSON.parse(line);
    return item?.message == null ? null : String(item.message);
  } catch {
    console.warn("跳过非 JSON 行", ctx.lineNumber);
    return null;
  }
}
` },
];

export function scriptName(raw: string): string {
  const stem = raw.trim().replace(/\.js$/i, "");
  if (!stem || stem.length > 64) throw new Error("名字主体需 1–64 个字符");
  if (!/^[A-Za-z0-9_-]+$/.test(stem)) throw new Error("仅允许英文字母、数字、下划线与连字符");
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) throw new Error("请避开系统保留的设备名");
  return stem + ".js";
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, className: string, text = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keep the editor, its selection and native undo stack mounted while asking.
 * A failed create stays in this form so the name can be corrected in place. */
export function scriptPrompt(
  host: HTMLElement,
  question: string,
  options: {
    primary: string;
    discard?: string;
    name?: string;
    templates?: boolean;
    submit?: (name: string, code: string) => Promise<void>;
    destructive?: boolean;
  },
): Promise<"ok" | "cancel" | "discard"> {
  const previous = document.activeElement;
  const overlay = el("div", "script-prompt");
  const form = el("form", "script-prompt-box");
  const title = el("strong", "script-prompt-title", question);
  title.id = "script-question";
  form.setAttribute("role", "alertdialog");
  form.setAttribute("aria-modal", "true");
  form.setAttribute("aria-labelledby", title.id);
  form.append(title);
  const template = el("select", "script-template");
  template.setAttribute("aria-label", "脚本模板");
  if (options.templates) {
    SCRIPT_TEMPLATES.forEach((source, i) => template.add(new Option(source.title, String(i))));
    form.append(template);
  }
  const input = el("input", "script-new-name");
  if (options.name !== undefined) {
    input.placeholder = "脚本名，自动补 .js";
    input.setAttribute("aria-label", "脚本名");
    input.value = options.name;
    input.spellcheck = false;
    input.autocomplete = "off";
    form.append(input, el("small", "", "1–64 个英文字母、数字、下划线或连字符"));
  }
  const warning = el("div", "script-error");
  warning.setAttribute("role", "alert");
  const actions = el("div", "script-prompt-actions");
  const discard = el("button", "script-discard", options.discard);
  discard.type = "button";
  const cancel = el("button", "script-back", "取消");
  cancel.type = "button";
  const ok = el("button", "script-accept btn btn-primary", options.primary);
  ok.type = "submit";
  if (options.discard) actions.append(discard);
  actions.append(cancel, ok);
  form.append(warning, actions);
  overlay.append(form);
  host.inert = true;
  host.after(overlay);

  return new Promise((resolve) => {
    let pending = false;
    const done = (choice: "ok" | "cancel" | "discard") => {
      if (pending || !overlay.isConnected) return;
      overlay.remove();
      host.inert = false;
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
      resolve(choice);
    };
    discard.onclick = () => done("discard");
    cancel.onclick = () => done("cancel");
    overlay.onmousedown = (e) => { if (e.target === overlay) done("cancel"); };
    overlay.onkeydown = (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        done("cancel");
      }
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (pending) return;
      if (!options.submit) return done("ok");
      pending = true;
      input.disabled = template.disabled = ok.disabled = cancel.disabled = true;
      void Promise.resolve().then(() => options.submit!(
        scriptName(input.value), SCRIPT_TEMPLATES[Number(template.value)].code,
      )).then(() => {
        pending = false;
        done("ok");
      }).catch((error) => {
        pending = false;
        input.disabled = template.disabled = ok.disabled = cancel.disabled = false;
        warning.textContent = errorText(error);
        input.select();
        input.focus();
      });
    };
    if (input.isConnected) {
      input.focus();
      input.select();
    } else {
      (options.destructive ? cancel : ok).focus();
    }
  });
}
