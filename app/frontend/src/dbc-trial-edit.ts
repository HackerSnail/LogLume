import type { DbcValue } from "./dbc-model";
import { button, el, enumTable, errorMessage } from "./dbc-detail";
import { hexByte, previewEdit, trialInput, trialPresets, type InputMode, type TrialPreview, type TrialRow } from "./dbc-trial-model";

const template = `
  <div class="dt-bar">
    <select aria-label="信号输入方式">
      <option value="physical">物理值</option>
      <option value="raw">原始值</option>
      <option value="bits">位模式 HEX</option>
    </select>
    <input type="text" aria-label="信号目标值" autocomplete="off" spellcheck="false">
    <button data-edit="preview">预览</button>
    <button data-edit="apply" class="dbc-primary" disabled>应用到试算</button>
    <button data-edit="cancel">取消</button>
  </div>
  <div class="dt-bar dt-presets">
    <button data-edit="values" aria-expanded="false" hidden></button>
    <span class="dt-bar"></span>
  </div>
  <div class="dt-values"></div>
  <div class="dt-preview" role="status"></div>`;

interface Host {
  dbcId: number;
  current(): boolean;
  apply(data: number[]): void;
  cancel(): void;
}

export class TrialEditor {
  private ticket = 0;
  private row?: TrialRow;
  private data: number[] = [];
  private result?: TrialPreview;
  private mode: HTMLSelectElement;
  private value: HTMLInputElement;
  private output: HTMLElement;
  private values: HTMLButtonElement;
  private list: HTMLElement;
  private presets: HTMLElement;
  private preview: HTMLButtonElement;
  private apply: HTMLButtonElement;

  constructor(private root: HTMLElement, private host: Host) {
    root.innerHTML = template;
    this.mode = root.querySelector("select")!;
    this.value = root.querySelector("input")!;
    this.output = root.querySelector(".dt-preview")!;
    this.preview = root.querySelector("[data-edit=preview]")!;
    this.apply = root.querySelector("[data-edit=apply]")!;
    this.values = root.querySelector("[data-edit=values]")!;
    this.list = root.querySelector(".dt-values")!;
    this.presets = root.querySelector(".dt-presets span")!;
    this.values.onclick = () => this.toggleValues();
    this.mode.onchange = () => this.populate();
    this.value.oninput = () => { this.hideValues(); this.reset(); };
    this.value.onkeydown = e => {
      if (e.isComposing || e.key !== "Enter") return;
      e.preventDefault();
      void this.run();
    };
    this.preview.onclick = () => {
      this.value.focus({ preventScroll: true });
      void this.run();
    };
    this.apply.onclick = () => {
      if (!this.result || !this.host.current()) return;
      const data = this.result.data;
      this.close();
      this.host.apply(data);
    };
    root.querySelector<HTMLButtonElement>("[data-edit=cancel]")!.onclick = () => {
      this.close();
      this.host.cancel();
    };
  }

  open(row: TrialRow, data: number[]) {
    const v = row.value;
    if (!v) return;
    this.row = row;
    this.data = data;
    this.root.hidden = false;
    const physical = v.physical !== null && !!row.signal.factor && (!v.rawExact || !!v.floatType);
    this.mode.value = physical ? "physical" : v.floatType && !Number.isFinite(Number(v.rawFloat)) ? "bits" : "raw";
    this.mode.options[0].disabled = !row.signal.factor;
    this.values.hidden = !row.signal.enumCount;
    this.populate();
  }

  close() {
    if (this.root.hidden) return false;
    ++this.ticket;
    this.hideValues();
    this.row = this.result = undefined;
    this.root.hidden = true;
    return true;
  }

  private hideValues() {
    this.values.setAttribute("aria-expanded", "false");
    this.list.replaceChildren();
    this.values.textContent = `选枚举 (${this.row?.signal.enumCount.toLocaleString() ?? 0})`;
  }

  private toggleValues() {
    const row = this.row;
    if (!row || !this.host.current()) return;
    if (this.list.childElementCount) return this.hideValues();
    this.reset();
    this.values.setAttribute("aria-expanded", "true");
    this.values.textContent = "收起枚举";
    const table = enumTable(row.signal, this.host.dbcId, v => {
      const cell = button("", "带入此原始值并预览", () => {
        if (this.row !== row || !cell.isConnected || !this.host.current()) return;
        this.mode.value = "raw";
        this.populate(v.raw);
        void this.run(v);
      }, "dt-code");
      cell.append(el("b", "", v.raw), el("span", "", v.label || "（空文本）"));
      if (v.reachable === false) {
        cell.disabled = true;
        cell.title = "信号无法精确表示该代码";
        cell.append(el("small", "warn", "不可表示"));
      }
      return cell;
    }, () => this.reveal());
    this.list.append(table);
    table.querySelector("input")!.focus();
    this.reveal();
  }

  dismissValues() {
    if (!this.list.childElementCount) return false;
    this.hideValues();
    this.values.focus();
    return true;
  }

  private populate(text?: string) {
    if (!this.row) return;
    this.hideValues();
    const mode = this.mode.value as InputMode;
    this.value.value = text ?? trialInput(this.row, mode);
    const options = trialPresets(this.row.signal, mode);
    this.presets.replaceChildren(...options.map(([name, value]) => {
      const label = mode === "physical" ? `${name} ${value}` : name;
      return button(label, `预览 ${value}`, () => {
        this.populate(value);
        void this.run();
      });
    }));
    this.reset();
    this.value.focus();
    this.value.select();
    this.reveal();
  }

  reveal() {
    if (!this.root.hidden && this.root.contains(document.activeElement)) {
      this.root.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  private reset() {
    ++this.ticket;
    this.result = undefined;
    this.output.scrollTop = 0;
    this.apply.disabled = true;
    this.preview.disabled = false;
    this.output.classList.remove("warn");
    this.output.textContent = this.mode.value === "bits" ? "输入无符号十六进制位模式，支持 0x 前缀。" :
      this.mode.value === "raw" ? "输入缩放前的十进制数，整数信号支持完整 64 位。" :
      "输入目标物理值，整数信号取最接近的原始值。请核对回读结果。";
  }

  private async run(chosen?: DbcValue) {
    const row = this.row;
    if (!row || this.preview.disabled || !this.host.current()) return;
    this.hideValues();
    this.reset();
    const ticket = this.ticket;
    this.preview.disabled = true;
    this.output.textContent = "正在试算…";
    try {
      const result = await previewEdit(this.host.dbcId, {
        message: row.signal.message, position: row.signal.position, data: this.data,
        mode: this.mode.value as InputMode, text: this.value.value,
      });
      if (ticket !== this.ticket || !this.host.current()) return;
      const changed = result.data.flatMap((b, i) => b === this.data[i] ? [] :
        [`字节 ${i}　${hexByte(this.data[i])} → ${hexByte(b)}`]);
      const v = result.value;
      const raw = v.rawFloat ?? v.rawExact ?? String(v.raw);
      const code = v.floatType ? v.enumCode : raw;
      if (chosen && (code !== chosen.raw || v.enumText !== chosen.label)) {
        throw new Error("回读的枚举代码或文本与所选项不符，请核对定义");
      }
      const physical = v.physical == null ? "无效" : Object.is(v.physical, -0) ? "-0" : String(v.physical);
      const summary = [`回读原始值 ${raw}`, result.bits, `物理值 ${physical} ${v.unit}`.trimEnd(),
        v.enumText === "" ? "空枚举文本" : v.enumText].filter(Boolean).join(" · ");
      this.output.replaceChildren(el("div", "", summary),
        el("div", "dt-changed", changed.length ? changed.join("　") : "载荷无变化"));
      if (v.rawExact && !v.floatType) {
        this.output.append(el("div", "warn", "物理值按双精度计算，完整整数见原始值"));
      }
      if (result.affected) this.output.append(el("div", "warn",
        `另有 ${result.affected} 个信号受影响　${result.examples.join("、")}${result.affected > result.examples.length ? " 等" : ""}`));
      for (const warning of result.warnings) this.output.append(el("div", "warn", warning));
      if (changed.length) {
        this.result = result;
        this.apply.disabled = false;
      }
    } catch (err) {
      if (ticket !== this.ticket) return;
      this.output.textContent = errorMessage(err);
      this.output.classList.add("warn");
    } finally {
      if (ticket === this.ticket) {
        this.preview.disabled = false;
        this.reveal();
      }
    }
  }
}
