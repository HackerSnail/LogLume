//! Keyboard-shortcut settings modal (spec §5, M3 子项目 C). Owns the DOM and
//! the recording state machine; persistence is delegated to the caller through
//! `onSet`/`onResetAll` so this module never talks to IPC directly.
import { DEFAULT_BINDINGS, eventToAccel, validate, type ActionId } from "./keymap";
import { isIMEEvent } from "./shell";

export interface KeymapModalOpts {
  actions: { id: ActionId; title: string }[];
  bindings: Partial<Record<ActionId, string>>;
  /** Persist one binding and return the freshly merged table. */
  onSet: (id: ActionId, accel: string | null) => Promise<Partial<Record<ActionId, string>>>;
  /** Reset everything and return the freshly merged table. */
  onResetAll: () => Promise<Partial<Record<ActionId, string>>>;
  /** Saved macros + current bindings (Plan 41); absent → no macro section. */
  macros?: { name: string; accel: string }[];
  /** Persist one macro binding (null = unbind) and return the fresh table. */
  onMacroSet?: (name: string, accel: string | null) => Promise<Record<string, string>>;
  onClose: (changed: boolean) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

interface Entry { id?: ActionId; macro?: string; title: string }

export function openKeymapModal(opts: KeymapModalOpts): void {
  let local = { ...opts.bindings };
  let macroLocal = Object.fromEntries((opts.macros ?? []).map(m => [m.name, m.accel]));
  const entries: Entry[] = [...opts.actions, ...(opts.macros ?? []).map(m => ({ macro: m.name, title: "宏 · " + m.name }))];
  const binding = (item: Entry) => item.id ? local[item.id] ?? "" : macroLocal[item.macro!] ?? "";
  const original = (item: Entry) => item.id ? DEFAULT_BINDINGS[item.id] ?? "" : "";
  const errors = new Map<Entry, string>();
  let changed = false, saving = false, closed = false;
  let recording: Entry | undefined;
  let listening = false, exact = "";
  const previous = document.activeElement;
  const overlay = el("div", "keymap-modal keymap-settings");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "快捷键设置");
  const box = el("div", "keymap-box");
  const title = el("div", "keymap-title", "快捷键设置");
  const count = el("span", "keymap-count");
  count.setAttribute("role", "status");
  title.append(count);
  const tools = el("div", "keymap-tools");
  const search = el("input", "keymap-search");
  search.type = "search";
  search.placeholder = "搜索动作、宏、按键或配置名";
  search.setAttribute("aria-label", search.placeholder);
  const filter = el("select", "keymap-filter");
  filter.setAttribute("aria-label", "筛选快捷键");
  for (const [value, text] of [["all", "全部"], ["bound", "已绑定"], ["empty", "未绑定"], ["changed", "与默认不同"], ["macro", "宏"]]) {
    filter.append(new Option(text, value));
  }
  const lookup = el("button", "keymap-lookup");
  lookup.title = "按下一组快捷键，查找已设置的动作或宏";
  tools.append(search, filter, lookup);
  const note = el("div", "keymap-note",
    "点「录制」后按 Ctrl / Alt 组合键或 F1–F24。F3 和 Ctrl+F 为固定按键。Esc 取消录制或清空筛选。");
  const rows = el("div", "keymap-rows");
  const status = el("div", "keymap-status");
  status.setAttribute("role", "status");
  const foot = el("div", "keymap-foot");
  const resetAll = el("button", "keymap-reset-all", "恢复全部动作默认键");
  const confirm = el("button", "keymap-confirm", "确认恢复");
  const cancel = el("button", "keymap-cancel", "取消");
  const closeBtn = el("button", "keymap-close", "关闭");
  confirm.hidden = cancel.hidden = true;
  foot.append(resetAll, cancel, confirm, closeBtn);
  const appRoot = document.getElementById("app");
  const wasInert = appRoot?.hasAttribute("inert");

  function close() {
    if (closed || saving) return;
    closed = true;
    overlay.remove();
    if (!wasInert) appRoot?.removeAttribute("inert");
    document.removeEventListener("keydown", onCapture, true);
    opts.onClose(changed);
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  }

  function endConfirmation() {
    if (!confirm.hidden) status.textContent = "";
    resetAll.hidden = false;
    confirm.hidden = cancel.hidden = true;
  }

  function setSaving(on: boolean) {
    saving = on;
    box.setAttribute("aria-busy", String(on));
    closeBtn.disabled = resetAll.disabled = lookup.disabled = on;
    rows.inert = on;
    status.textContent = on ? "正在保存…" : "";
  }

  function conflict(self: Entry, accel: string): string {
    const owner = entries.find(item => item !== self && binding(item) === accel);
    return owner ? `已绑定给《${owner.title}》` : "";
  }

  async function apply(item: Entry, accel: string | null) {
    if (saving) return;
    endConfirmation();
    recording = undefined;
    listening = false;
    const target = accel ?? original(item);
    const message = target && conflict(item, target);
    if (message) {
      errors.set(item, message);
      render(item);
      return;
    }
    setSaving(true);
    let success = false;
    try {
      if (item.id) local = { ...await opts.onSet(item.id, accel) };
      else if (opts.onMacroSet) macroLocal = { ...await opts.onMacroSet(item.macro!, accel) };
      else throw new Error("无法写入宏快捷键");
      success = changed = true;
      errors.delete(item);
    } catch {
      errors.set(item, "保存失败，请重试");
    } finally {
      setSaving(false);
    }
    if (success) status.textContent = item.title + " · " + (binding(item) || "未绑定");
    render(item);
  }

  function render(focus?: Entry) {
    lookup.setAttribute("aria-pressed", String(listening));
    lookup.textContent = listening ? "请按键…" : "按键查找";
    const tokens = search.value.trim().toLowerCase().split(/\s+/);
    const visible = entries.filter(item => {
      const accel = binding(item);
      if (filter.value === "macro" && item.id || filter.value === "bound" && !accel ||
          filter.value === "empty" && accel || filter.value === "changed" && accel === original(item)) return false;
      if (exact) return accel === exact;
      const text = [item.title, item.id, accel].join(" ").toLowerCase();
      return tokens.every(token => text.includes(token));
    });
    count.textContent = `${visible.length} / ${entries.length}`;
    const content = document.createDocumentFragment();
    let next: HTMLButtonElement | undefined;
    let macroHeading = false;
    for (const item of visible) {
      if (!item.id && !macroHeading) {
        content.append(el("div", "keymap-section", "宏"));
        macroHeading = true;
      }
      const accel = binding(item);
      const row = el("div", "keymap-row");
      if (item.id) row.dataset.action = item.id;
      else row.dataset.macro = item.macro!;
      const name = el("span", "keymap-name", item.title);
      const acc = el("span", "keymap-accel", accel || "未绑定");
      if (item.id) name.title = item.id + " · 默认 " + (original(item) || "未绑定");
      if (accel !== original(item)) row.classList.add("keymap-modified");
      // Restored or hand-edited configuration may already shadow a macro.
      const shadow = !item.id && accel && entries.find(other => other.id && binding(other) === accel);
      const err = el("span", "keymap-error", errors.get(item) ?? (shadow ? "按键由《" + shadow.title + "》优先使用" : ""));
      const rec = el("button", "keymap-record", recording === item ? "按键中…" : "录制");
      rec.setAttribute("aria-label", "录制 " + item.title);
      rec.setAttribute("aria-pressed", String(recording === item));
      if (item === focus) next = rec;
      rec.onclick = () => {
        if (saving) return;
        endConfirmation();
        status.textContent = "";
        listening = false;
        recording = recording === item ? undefined : item;
        errors.delete(item);
        render(item);
      };
      const clear = el("button", "keymap-clear", "清除");
      clear.setAttribute("aria-label", "清除 " + item.title);
      clear.disabled = !accel;
      clear.onclick = () => void apply(item, "");
      row.append(name, acc, rec, clear);
      if (item.id) {
        const def = el("button", "keymap-default", "默认");
        def.title = "恢复默认 " + (original(item) || "未绑定");
        def.setAttribute("aria-label", "恢复默认 " + item.title);
        def.onclick = () => void apply(item, null);
        row.append(def);
      }
      if (err.textContent) row.append(err);
      content.append(row);
    }
    if (!visible.length) {
      const why = exact ? validate(exact) : undefined;
      const empty = exact && filter.value === "all"
        ? exact + (why && !why.ok ? " · " + why.reason : " 未分配给可设置的动作或宏")
        : filter.value === "macro" && !opts.macros?.length ? "还没有已保存的宏" : "没有匹配项";
      content.append(el("div", "keymap-empty", empty));
    }
    rows.replaceChildren(content);
    if (focus) (next ?? search).focus();
  }

  function refilter() {
    endConfirmation();
    recording = undefined;
    listening = false;
    if (!saving) status.textContent = "";
    rows.scrollTop = 0;
    render();
  }

  function onCapture(e: KeyboardEvent) {
    if (isIMEEvent(e)) return;
    if (!recording && !listening) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (saving) return;
        if (!confirm.hidden) {
          endConfirmation();
          resetAll.focus();
        } else if (search.value || filter.value !== "all") {
          search.value = exact = "";
          filter.value = "all";
          refilter();
          search.focus();
        } else close();
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        search.select();
        search.focus();
      } else if (e.key === "Enter" && e.target === search) {
        e.preventDefault();
        rows.querySelector<HTMLButtonElement>(".keymap-record")?.focus();
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (e.key === "Escape") {
      const item = recording;
      recording = undefined;
      listening = false;
      if (item) errors.delete(item);
      render(item);
      return;
    }
    const accel = eventToAccel(e);
    if (!accel) return;
    if (listening) {
      search.value = exact = accel;
      filter.value = "all";
      refilter();
      search.focus();
      search.select();
      return;
    }
    const item = recording!;
    const ok = validate(accel);
    const error = ok.ok ? conflict(item, accel) : ok.reason;
    if (error) {
      errors.set(item, error);
      render(item);
    } else void apply(item, accel);
  }

  search.oninput = () => { exact = ""; refilter(); };
  filter.onchange = refilter;
  search.onfocus = filter.onfocus = () => { if (listening || recording) refilter(); };
  lookup.onclick = () => {
    endConfirmation();
    recording = undefined;
    status.textContent = "";
    listening = !listening;
    render();
  };
  resetAll.onclick = () => {
    recording = undefined;
    listening = false;
    render();
    status.textContent = "恢复所有动作的默认键，包括未显示的动作。保留宏绑定，同键时动作优先。";
    resetAll.hidden = true;
    confirm.hidden = cancel.hidden = false;
    cancel.focus();
  };
  cancel.onclick = () => { endConfirmation(); resetAll.focus(); };
  confirm.onclick = async () => {
    if (saving || confirm.hidden) return;
    endConfirmation();
    setSaving(true);
    let result = "恢复默认失败，请重试";
    try {
      local = { ...await opts.onResetAll() };
      errors.clear();
      changed = true;
      result = "已恢复所有动作的默认快捷键";
    } catch {
      // Keep displaying the previous bindings if the configuration write fails.
    } finally {
      setSaving(false);
      status.textContent = result;
      render();
      resetAll.focus();
    }
  };
  closeBtn.onclick = close;
  overlay.onmousedown = e => { if (e.target === overlay) close(); };
  box.append(title, tools, note, rows, status, foot);
  overlay.append(box);
  document.body.append(overlay);
  appRoot?.setAttribute("inert", "");
  document.addEventListener("keydown", onCapture, true);
  render();
  search.focus();
}
