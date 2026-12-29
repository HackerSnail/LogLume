import { alertExamples, AlertPresets, describeSettings, sameSettings, type AlertPreset, type AlertSettings } from "./alert-presets";
import { alertError } from "./alert-model";
import type { AlertRule } from "./ipc";
import "./alert-preset-dialog.css";

interface PresetDialogHost {
  validate(rule: AlertRule): Promise<void>;
  load(preset: AlertPreset, start: boolean): void;
  saved(): void;
  closed(): void;
}

type Action = "add" | "update" | "rename" | "remove";

export class AlertPresetDialog {
  readonly root = document.createElement("dialog");
  private readonly list: HTMLSelectElement;
  private readonly input: HTMLInputElement;
  private readonly feedback: HTMLElement;
  private readonly confirm: HTMLElement;
  private readonly selection: HTMLElement;
  private book?: AlertPresets;
  private busy = false;
  private disposed = false;
  private action?: Action;

  constructor(private current: AlertSettings, active: boolean, private host: PresetDialogHost) {
    const root = this.root;
    root.className = "alert-presets";
    root.setAttribute("aria-label", "提醒预设");
    root.innerHTML = `
      <header>
        <strong>提醒预设</strong>
        <button data-preset="close" title="关闭 (Esc)" aria-label="关闭预设">×</button>
      </header>
      <div class="ap-current">
        <div><strong>面板当前条件</strong><span></span></div>
        <code dir="auto" hidden></code>
        <form>
          <input class="ap-name" aria-label="新预设名称" placeholder="新预设名称" autocomplete="off" spellcheck="false">
          <button data-preset="add" type="submit">保存为新预设</button>
        </form>
        <small>仅在本机保存名称、条件和起始范围。关键词和正则会以明文保存。</small>
      </div>
      <div class="ap-browser">
        <select aria-label="已保存及内置的提醒预设" size="8"></select>
        <div class="ap-selection">
          <strong dir="auto"></strong>
          <span></span>
          <code dir="auto" hidden></code>
          <div class="ap-manage">
            <button data-preset="rename">重命名</button>
            <button data-preset="update">更新为当前条件</button>
            <button data-preset="remove">删除</button>
          </div>
          <small hidden>内置示例，可填入面板修改后另存。</small>
        </div>
      </div>
      <div class="ap-confirm" hidden>
        <label for="ap-rename"></label>
        <input id="ap-rename" aria-label="更改预设名称" autocomplete="off" spellcheck="false" hidden>
        <button data-preset="cancel">取消</button>
        <button data-preset="confirm"></button>
      </div>
      <div class="ap-feedback" role="status"></div>
      <footer>
        <button data-preset="fill" title="只填入面板，暂时保留已有提醒">仅填入</button>
        <button data-preset="apply" class="ap-primary"></button>
      </footer>`;
    this.list = root.querySelector("select")!;
    this.input = root.querySelector(".ap-name")!;
    this.feedback = root.querySelector(".ap-feedback")!;
    this.confirm = root.querySelector(".ap-confirm")!;
    this.selection = root.querySelector(".ap-selection")!;
    this.describe(root.querySelector(".ap-current")!, current);
    this.button("apply").textContent = active ? "应用并重置" : "开始提醒";
    this.button("close").onclick = () => this.close();
    root.querySelector("form")!.onsubmit = event => {
      event.preventDefault();
      void this.commit("add");
    };
    for (const action of ["rename", "update", "remove"] as const) {
      this.button(action).onclick = () => this.ask(action);
    }
    this.button("cancel").onclick = () => this.cancel();
    this.button("confirm").onclick = () => { if (this.action) void this.commit(this.action); };
    this.rename.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        void this.commit("rename");
      }
    };
    this.button("fill").onclick = () => this.load(false);
    this.button("apply").onclick = () => this.load(true);
    this.list.onchange = () => this.preview();
    this.list.ondblclick = () => this.load(false);
    this.list.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        this.load(false);
      }
    };
    root.oncancel = event => {
      event.preventDefault();
      if (this.action && !this.busy) this.cancel();
      else this.close();
    };
    root.onclose = () => this.close();
  }

  private button(name: string): HTMLButtonElement {
    return this.root.querySelector(`[data-preset="${name}"]`)!;
  }

  private get rename(): HTMLInputElement { return this.confirm.querySelector("input")!; }

  open(): void {
    let error: unknown;
    try { this.book = new AlertPresets(localStorage); }
    catch (e) { error = e; }
    this.render();
    if (!this.book) this.message(alertError(error) + "，仅可使用内置示例", true);
    document.body.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.setAttribute("open", "");
    if (this.book && !this.book.user.length) this.input.focus();
    else this.list.focus();
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.root.open) this.root.close?.();
    this.root.remove();
    this.host.closed();
  }

  private describe(el: HTMLElement, input: AlertSettings): void {
    el.querySelector("span")!.textContent = describeSettings(input);
    const code = el.querySelector("code")!;
    code.textContent = input.rule.pattern;
    code.hidden = !input.rule.pattern;
  }

  private get selected(): AlertPreset | undefined {
    const id = this.list.value;
    return this.book?.get(id) ?? alertExamples.find(p => p.id === id);
  }

  private render(id?: string): void {
    this.list.replaceChildren();
    const user = this.book?.user ?? [];
    const addGroup = (label: string, choices: readonly AlertPreset[]) => {
      if (!choices.length) return;
      const group = document.createElement("optgroup");
      group.label = label;
      for (const item of choices) {
        const option = new Option(item.name, item.id);
        option.title = item.name;
        group.append(option);
      }
      this.list.append(group);
    };
    addGroup("我的预设", user);
    addGroup("内置示例", alertExamples);
    this.list.value = id ?? [...user, ...alertExamples].find(p => sameSettings(p, this.current))?.id ??
      user[0]?.id ?? alertExamples[0].id;
    this.preview();
  }

  private preview(): void {
    this.action = undefined;
    this.confirm.hidden = true;
    const preset = this.selected;
    if (!preset) return;
    this.selection.querySelector("strong")!.textContent = preset.name;
    this.describe(this.selection, preset);
    const builtin = alertExamples.includes(preset);
    this.selection.querySelector<HTMLElement>(".ap-manage")!.hidden = builtin;
    this.selection.querySelector("small")!.hidden = !builtin;
    if (this.book) this.message("");
    this.controls();
  }

  private controls(): void {
    const locked = this.busy || !!this.action;
    this.input.disabled = this.button("add").disabled = locked || !this.book;
    this.list.disabled = locked;
    this.rename.disabled = this.busy;
    this.button("confirm").disabled = this.button("cancel").disabled = this.busy;
    for (const name of ["rename", "remove", "fill", "apply"]) this.button(name).disabled = locked || !this.selected;
    this.button("update").disabled = locked || !this.selected || sameSettings(this.selected, this.current);
  }

  private ask(action: Exclude<Action, "add">): void {
    const preset = this.selected;
    if (!preset || this.busy || !this.book) return;
    this.action = action;
    this.confirm.hidden = false;
    this.rename.hidden = action !== "rename";
    this.rename.value = preset.name;
    const label = this.confirm.querySelector("label")!;
    label.textContent = action === "rename" ? "新名称" : action === "update"
      ? `将“${preset.name}”替换为面板当前条件？正在运行的提醒保持原条件，已关联的标签将取消随会话恢复。`
      : `删除预设“${preset.name}”？正在运行的提醒将继续，已关联的标签将取消随会话恢复。`;
    this.button("confirm").textContent = action === "remove" ? "确认删除" : action === "update" ? "确认更新" : "确认更名";
    this.button("confirm").classList.toggle("ap-danger", action === "remove");
    this.controls();
    this.message("");
    if (action === "rename") {
      this.rename.focus();
      this.rename.select();
    } else this.button("cancel").focus();
  }

  private cancel(): void {
    const previous = this.action;
    this.preview();
    if (previous) this.button(previous).focus();
  }

  private message(text: string, failed = false): void {
    this.feedback.textContent = text;
    this.feedback.classList.toggle("ap-error", failed);
  }

  private async commit(action: Action): Promise<void> {
    if (this.disposed || this.busy || !this.book || (action === "add" ? !!this.action : this.action !== action)) return;
    const selected = this.selected;
    if (!selected) return;
    this.busy = true;
    this.controls();
    try {
      if (action === "add" || action === "update") {
        this.message("正在检查条件…");
        await this.host.validate(this.current.rule);
        if (this.disposed) return;
      }
      if (action === "remove") {
        this.book.remove(selected.id);
        this.render();
        this.message(`已删除“${selected.name}”`);
      } else {
        const item = action === "rename" ? this.book.rename(selected.id, this.rename.value)
          : action === "update" ? this.book.replace(selected.id, this.current)
          : this.book.add(this.input.value, this.current);
        if (action === "add") this.input.value = "";
        this.render(item.id);
        this.message(`已保存“${item.name}”`);
      }
      this.host.saved();
    } catch (error) {
      this.message(alertError(error), true);
    } finally {
      this.busy = false;
      if (!this.disposed) {
        this.controls();
        if (this.feedback.classList.contains("ap-error") && action === "add") this.input.focus();
        else if (this.action === "rename") this.rename.focus();
        else if (this.action) this.button("cancel").focus();
        else this.list.focus();
      }
    }
  }

  private load(start: boolean): void {
    const item = this.selected;
    if (this.disposed || !item || this.action || this.busy) return;
    try {
      this.book?.assertCurrent();
      this.close();
      this.host.load(item, start);
    } catch (error) {
      this.message(alertError(error), true);
    }
  }
}
