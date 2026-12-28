import type { FieldOptions, FieldReport, ParserPluginInfo, ParserStats } from "./ipc";

import type { ApplyPattern } from "./pattern-dialog";

export const REGEX_PARSER = "builtin:regex";
export const CSV_PARSER = "builtin:csv";
const builtins = [
  ["auto", "自动识别日志", "逐行识别 JSON 对象、键值对和带时间或级别的日志"],
  ["jsonl", "JSON Lines", "每行一个 JSON 对象，嵌套字段按点号展开"],
  ["logfmt", "键值对（logfmt）", '支持 key=value 和 msg="含空格的值"'],
  ["text", "时间与级别", "按行首时间、级别、来源和消息拆列"],
  ["regex", "自定义正则", "点击「正则规则」用命名组试跑样本或载入本机规则"],
] as const;
export function parserChoices(sel: HTMLSelectElement, plugins: ParserPluginInfo[], ext: string, keep?: string) {
  sel.replaceChildren(...builtins.map(([key, label]) => new Option(label, "builtin:" + key)),
    new Option("分隔符表格（CSV/TSV）", CSV_PARSER));
  for (const p of plugins) sel.add(new Option(`${p.name}（${p.columns.length} 列）`, p.id));
  const match = plugins.find(p => p.extensions.some(e => e.toLowerCase() === ext));
  const preferred = ["jsonl", "ndjson", "json"].includes(ext) ? "jsonl" :
    ["csv", "tsv"].includes(ext) ? "csv" : ext === "logfmt" ? "logfmt" : "auto";
  sel.value = keep && Array.from(sel.options).some(o => o.value === keep) ? keep : match?.id ?? "builtin:" + preferred;
}

function button(label: string, hint: string, action: () => void) {
  const b = document.createElement("button");
  b.type = "button";
  b.title = hint;
  b.textContent = label;
  b.onclick = action;
  return b;
}

/** Shared by the bounded grid and full-range export. Column names and log
 * contents are assigned as text, never interpolated into the template. */
export function fieldInputs(limit: 32 | 256): string {
  return `
      <div class="field-range">
        <label>起始行<input name="from" type="number" min="1" placeholder="1"></label>
        <label>结束行<input name="to" type="number" min="1" placeholder="末行"></label>
        <label>原文包含<input name="contains" type="search" placeholder="区分大小写，可留空"></label>
      </div>
      <div class="field-picker">
        <div>
          <label>已发现的字段<input name="filter" type="search" placeholder="查找字段名"></label>
          <div class="field-names"></div>
        </div>
        <label>字段顺序<textarea name="keys" spellcheck="false" placeholder="每行一个字段名，最多 ${limit} 列。留空时自动选列。"></textarea></label>
      </div>`;
}

export function fieldSelection(form: HTMLFormElement, initial: FieldOptions, known: string[],
  limit: 32 | 256, errorsOnly: () => boolean) {
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const keys = form.querySelector("textarea")!;
  const from = input("from"), to = input("to"), contains = input("contains");
  const filter = input("filter");
  const names = form.querySelector<HTMLElement>(".field-names")!;
  const picker = form.querySelector<HTMLElement>(".field-picker")!;
  const selected = () => keys.value.split("\n").filter(k => k.length);
  const render = () => {
    picker.hidden = errorsOnly();
    const terms = filter.value.toLowerCase();
    const active = new Set(selected());
    const choices = known.filter(k => k.toLowerCase().includes(terms)).map(k => {
      const btn = button(k, k, () => {
        if (active.has(k)) active.delete(k);
        else active.add(k);
        keys.value = Array.from(active).join("\n");
        keys.dispatchEvent(new Event("change", { bubbles: true }));
        const top = names.scrollTop;
        render();
        names.scrollTop = top;
        names.querySelectorAll("button")[choices.indexOf(btn)]?.focus({ preventScroll: true });
      });
      btn.setAttribute("aria-pressed", String(active.has(k)));
      return btn;
    });
    names.replaceChildren(...choices);
    if (!choices.length) names.textContent = known.length ? "没有匹配字段" : "解析一次后可在这里选列，也可以直接输入字段名。";
  };
  from.value = String(initial.from);
  to.value = initial.to === null ? "" : String(initial.to);
  contains.value = initial.contains;
  keys.value = initial.keys.join("\n");
  filter.oninput = keys.oninput = render;
  render();
  const read = (): FieldOptions => {
    const start = Number(from.value || "1");
    const end = to.value ? Number(to.value) : null;
    const fields = selected();
    const unknown = initial.builtin === "regex" && known.length ? fields.find(key => !known.includes(key)) : undefined;
    const encoder = new TextEncoder();
    if (!Number.isSafeInteger(start) || start < 1 || (end !== null && (!Number.isSafeInteger(end) || end < start))) {
      throw new Error("结束行不能小于起始行，请使用正整数");
    } else if (encoder.encode(contains.value).length > 4096) {
      throw new Error("原文筛选条件最多 4096 字节");
    } else if (!errorsOnly() && unknown !== undefined) {
      throw new Error(`未找到命名组「${unknown}」，请重新选列`);
    } else if (!errorsOnly() && (fields.length > limit || new Set(fields).size !== fields.length ||
        fields.some(k => !k.trim() || encoder.encode(k).length > 256 || /\p{Cc}/u.test(k)))) {
      throw new Error(`请填写最多 ${limit} 个不重复的有效字段名，每个不超过 256 字节`);
    }
    return { ...initial, from: start, to: end, contains: contains.value,
      keys: errorsOnly() ? initial.keys : fields, errorsOnly: errorsOnly() };
  };
  return { read, render, contains };
}

function configure(initial: FieldOptions, known: string[], apply: (next: FieldOptions) => void) {
  const dialog = document.createElement("dialog");
  dialog.className = "field-options";
  dialog.setAttribute("aria-labelledby", "field-heading");
  dialog.innerHTML = `
    <form>
      <h2 id="field-heading">解析范围与字段</h2>
      <label class="field-errors"><input name="errors" type="checkbox">只看未识别行及原因</label>
      ${fieldInputs(32)}
      <small>单批最多 20 万行、64 MiB 单元格文本。超过 4096 字符的值会截短。</small>
      <output role="alert"></output>
      <footer><button type="button" name="resetFields">恢复默认</button>
        <button type="button" name="dismiss">取消</button><button class="primary">开始解析</button></footer>
    </form>`;
  const form = dialog.querySelector("form")!;
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const error = form.querySelector("output")!;
  const errors = input("errors");
  errors.checked = initial.errorsOnly;
  const { read, render, contains } = fieldSelection(form, initial, known, 32, () => errors.checked);
  errors.onchange = render;
  const close = () => {
    if (dialog.open) dialog.close?.();
    dialog.remove();
  };
  form.onsubmit = e => {
    e.preventDefault();
    let next: FieldOptions;
    try { next = read(); }
    catch (err) { error.textContent = (err as Error).message; return; }
    close();
    apply(next);
  };
  input("resetFields").onclick = () => { form.reset(); error.textContent = ""; render(); };
  input("dismiss").onclick = close;
  dialog.onclose = close;
  dialog.onkeydown = e => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); close(); }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
  };
  document.body.append(dialog);
  if (dialog.showModal) dialog.showModal();
  else dialog.open = true;
  contains.focus();
}

export class ParserFields {
  private options?: FieldOptions;
  private report?: FieldReport;
  private starts: number[] = [];
  private known: string[] = [];
  private beforeErrors?: { options: FieldOptions; starts: number[] };
  private revision = 0;
  private busy = false;
  private lastRule?: Pick<FieldOptions, "pattern" | "ignoreCase">;
  private rule = button("正则规则…", "按命名组拆列，试跑并保存本机规则", () => this.openPattern());
  private settings = button("选列与范围…", "选择字段、查看未识别行或限制原文与行号", () => {
    const revision = this.revision;
    if (this.options?.builtin === "regex" && !this.options.pattern) { this.openPattern(); return; }
    if (this.options) configure(this.options, this.known, next => {
      if (revision !== this.revision) return;
      this.beforeErrors = undefined;
      this.options = { ...next, prior: [] };
      this.starts = [];
      this.run();
    });
  });
  private failed = button("未识别", "仅显示本批未识别行及原因，再按一次返回解析结果", () => {
    const o = this.options;
    if (!o) return;
    if (o.errorsOnly) {
      this.options = this.beforeErrors?.options ?? { ...o, from: this.starts[0] ?? o.from, errorsOnly: false };
      this.starts = this.beforeErrors?.starts ?? [];
      this.beforeErrors = undefined;
    } else {
      // The displayed count is for this page. Do not scan later pages
      // or discard the return path when inspecting a sparse set of errors.
      this.beforeErrors = { options: o, starts: this.starts };
      this.options = { ...o, errorsOnly: true, to: this.report?.nextLine ? this.report.nextLine - 1 : o.to };
      this.starts = [];
    }
    this.update();
    this.run();
  });
  private previous = button("上一批", "返回前一批原始行", () => {
    const start = this.starts.pop();
    if (start && this.options) {
      this.options = { ...this.options, from: start };
      this.run();
    }
  });
  private next = button("下一批", "从下一条未显示的记录开始解析", () => {
    if (this.report?.nextLine && this.options) {
      this.starts.push(this.options.from);
      this.options = { ...this.options, from: this.report.nextLine };
      this.run();
    }
  });
  private full = button("全量导出…", "按原文顺序导出完整字段，可跨批次并单独导出未识别行", () => {
    const o = this.options;
    if (!o || this.busy) return;
    const original = this.beforeErrors?.options ?? o;
    const starts = this.beforeErrors?.starts ?? this.starts;
    this.exportAll?.({ ...original, from: starts[0] ?? original.from, prior: [], errorsOnly: o.errorsOnly }, this.known);
  });
  readonly controls = [this.settings, this.failed, this.previous, this.next, this.rule, this.full];

  constructor(private run: () => void, private edit?: (initial: FieldOptions, apply: ApplyPattern) => void,
    private exportAll?: (initial: FieldOptions, known: string[]) => void) {
    this.update();
  }

  openPattern(): void {
    if (this.busy || this.options?.builtin !== "regex") return;
    const previous = this.options;
    const revision = this.revision;
    const initial = { ...previous, from: this.starts[0] ?? previous.from };
    this.edit?.(initial, (pattern, ignoreCase, known, choose, finish) => {
      if (this.revision !== revision || this.options !== previous || this.busy) return;
      const changed = pattern !== initial.pattern;
      const updated = {
        ...initial, pattern, ignoreCase, prior: [],
        keys: changed ? initial.keys.filter(k => known.includes(k)) : initial.keys,
      };
      const commit = (next: FieldOptions) => {
        if (this.revision !== revision || this.options !== previous || this.busy) return;
        if (!finish()) return;
        this.beforeErrors = undefined;
        this.options = next;
        this.lastRule = { pattern, ignoreCase };
        this.known = known;
        this.starts = [];
        this.run();
      };
      if (choose) configure(updated, known, commit);
      else commit(updated);
    });
  }
  get request() { return this.options; }

  select(id: string) {
    const builtin = builtins.find(([key]) => id === "builtin:" + key);
    this.options = builtin ? { builtin: builtin[0], from: 1, to: null, contains: "", errorsOnly: false, keys: [] } : undefined;
    if (this.options?.builtin === "regex" && this.lastRule) Object.assign(this.options, this.lastRule);
    this.beforeErrors = undefined;
    this.report = undefined;
    this.starts = [];
    this.known = [];
    this.revision++;
    this.update();
    return builtin?.[2];
  }

  setBusy(busy: boolean) {
    this.busy = busy;
    if (busy) this.report = undefined;
    this.update();
  }

  private update() {
    const o = this.options;
    const s = this.report;
    this.rule.hidden = o?.builtin !== "regex";
    this.failed.title = o?.errorsOnly ? "返回解析结果" : "仅显示本批未识别行及原因";
    this.rule.title = o?.pattern ?? "按命名组拆列，试跑并保存本机规则";
    this.settings.hidden = !o || (o.builtin === "regex" && !o.pattern);
    this.full.hidden = !this.exportAll || this.settings.hidden;
    this.settings.textContent = o?.keys.length ? `${o.keys.length} 列与范围…` : "选列与范围…";
    this.settings.classList.toggle("has-filter", !!o && (!!o.keys.length || !!o.contains || o.from !== 1 || o.to !== null));
    this.failed.hidden = !o || (!o.errorsOnly && !s?.malformed);
    this.failed.textContent = o?.errorsOnly ? "返回结果" : `未识别 ${s?.malformed ?? 0}`;
    this.previous.hidden = !this.starts.length;
    this.next.hidden = !s?.nextLine;
    for (const control of this.controls) control.disabled = this.busy;
  }

  complete(stats: ParserStats, warning: (text: string) => void): string | undefined {
    const s = stats.fields;
    const o = this.options;
    if (!o || !s) return;
    this.report = s;
    this.known = s.keys;
    if (!o.keys.length && !o.errorsOnly) this.options = { ...o, prior: s.keys.slice(0, 32) };
    this.update();
    if (s.firstError && !o.errorsOnly) warning(`第 ${s.firstError} 行未识别，${s.firstReason}。点击「未识别」查看原文。`);
    if (!o.errorsOnly && !o.keys.length && s.keys.length > 32) {
      warning(`发现 ${s.moreKeys ? "超过 " : ""}${s.keys.length} 个字段，仅显示前 32 列，可在「选列与范围」中指定。`);
    }
    if (!o.errorsOnly && !s.moreKeys) {
      const missing = o.keys.filter(key => !s.keys.includes(key));
      if (missing.length) warning("本批未找到字段 " + missing.join("、"));
    }
    if (s.nextLine) warning(`已达到本批显示上限。复制和「导出本批」仅含本批，跨批次请用「全量导出」。点击「下一批」从第 ${s.nextLine} 行继续。`);
    const range = s.from <= stats.lines ? `第 ${s.from}–${stats.lines} 行` : "范围内没有原始行";
    return (o.errorsOnly ? `未识别 ${stats.rows} 行` : `已解析 ${stats.rows} 行 · 跳过 ${stats.skipped} 行`) +
      ` · ${range}` + (s.nextLine ? " · 还有下一批" : "");
  }
}
