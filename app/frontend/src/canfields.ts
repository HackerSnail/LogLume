import { parseCanFilter, type CanFilter } from "./canfilter";

type Field = HTMLInputElement | HTMLSelectElement;

/** Keep an invalid draft separate from the last valid view, so exporting
 * never silently broadens a mistyped query. */
export class CanFilterBar {
  readonly element = document.createElement("div");
  private readonly fields = new Map<string, Field>();
  private readonly extra = document.createElement("div");
  private readonly more = document.createElement("button");
  private readonly error = document.createElement("span");

  constructor(private readonly apply: (filter: CanFilter) => void) {
    const row = document.createElement("div");
    this.element.className = "can-filter-form";
    row.className = "can-filter";
    this.extra.className = "can-filter can-extra";
    this.extra.id = "can-extra";
    this.extra.hidden = true;
    this.more.type = "button";
    this.more.setAttribute("aria-controls", this.extra.id);
    this.more.setAttribute("aria-expanded", "false");
    this.more.textContent = "更多筛选";
    this.more.addEventListener("click", () => this.showExtra(this.extra.hidden));
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "清除过滤";
    clear.addEventListener("click", () => { this.restore({}); this.apply({}); });
    const id = document.createElement("span");
    id.className = "can-field-group";
    id.append("ID", this.input("idFrom", "起始 ID", "十进制 / 0x"), "–", this.input("idTo", "结束 ID", "止"));
    row.append(id, this.input("channel", "通道", "通道"), this.select("frameKind", "帧类型", [
      ["", "全部帧"], ["classic", "普通 CAN"], ["fd", "CAN FD"], ["remote", "远程请求"], ["error", "错误帧"],
    ]), this.more, clear);
    const signal = document.createElement("span");
    signal.className = "can-field-group";
    signal.append(this.input("signalName", "信号名称", "信号名称"),
      this.select("signalOp", "信号比较方式", [">", "<", ">=", "<=", "=="].map((s) => [s, s])),
      this.input("signalValue", "信号值", "值"));
    const time = document.createElement("span");
    time.className = "can-field-group";
    time.append("时间 (ms)", this.input("timeFromMs", "起始时间（毫秒）", "起"), "–",
      this.input("timeToMs", "结束时间（毫秒）", "止"));
    this.extra.append(
      this.select("extended", "ID 格式", [["", "全部 ID"], ["standard", "标准帧"], ["extended", "扩展帧"]]),
      this.input("dataHex", "包含数据字节", "数据 DE AD"), this.input("msgName", "消息名称", "消息名称"),
      signal, time,
    );
    this.error.className = "can-filter-error";
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;
    this.element.append(row, this.extra, this.error);
    this.element.addEventListener("change", () => this.commit());
    this.element.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing || !(event.target instanceof HTMLInputElement)) return;
      event.preventDefault();
      this.commit(true);
    });
  }

  private field<T extends Field>(el: T, key: string, label: string): T {
    el.name = key;
    el.title = label;
    el.setAttribute("aria-label", label);
    this.fields.set(key, el);
    return el;
  }

  private input(key: string, label: string, placeholder: string): HTMLInputElement {
    const el = this.field(document.createElement("input"), key, label);
    el.type = "text";
    el.autocomplete = "off";
    el.spellcheck = false;
    el.placeholder = placeholder;
    return el;
  }

  private select(key: string, label: string, options: [string, string][]): HTMLSelectElement {
    const el = this.field(document.createElement("select"), key, label);
    for (const [value, text] of options) el.add(new Option(text, value));
    return el;
  }

  private showExtra(visible: boolean): void {
    this.extra.hidden = !visible;
    this.more.setAttribute("aria-expanded", String(visible));
  }

  private updateState(): void {
    const active = Array.from(this.fields.values()).some((el) =>
      this.extra.contains(el) && el.name !== "signalOp" && el.value.trim() !== "");
    this.more.classList.toggle("has-filter", active);
    this.more.textContent = active ? "更多筛选 · 已选" : "更多筛选";
    this.error.hidden = true;
    this.error.textContent = "";
    for (const el of this.fields.values()) el.removeAttribute("aria-invalid");
  }

  commit(focusError = false): boolean {
    const values: Record<string, string> = {};
    for (const [key, el] of this.fields) values[key] = el.value;
    const result = parseCanFilter(values);
    this.updateState();
    if ("filter" in result) {
      this.apply(result.filter);
      return true;
    }
    const el = this.fields.get(result.field)!;
    el.setAttribute("aria-invalid", "true");
    if (this.extra.contains(el)) this.showExtra(true);
    this.error.textContent = result.message;
    this.error.hidden = false;
    if (focusError) el.focus();
    this.element.scrollTop = this.element.scrollHeight;
    return false;
  }

  restore(f: CanFilter = {}): void {
    for (const [key, el] of this.fields) {
      const value = f[key as keyof CanFilter];
      if (key === "signalOp") el.value = f.signalOp ?? ">";
      else if (value === undefined) el.value = "";
      else if (key === "extended") el.value = value ? "extended" : "standard";
      else if (key === "idFrom" || key === "idTo") el.value = "0x" + Number(value).toString(16).toUpperCase();
      else el.value = String(value);
    }
    this.updateState();
  }
}
