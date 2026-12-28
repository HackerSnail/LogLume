import { parserRegexPreview, type FieldOptions, type PatternTrial } from "./ipc";
import { examples as fieldExamples, PATTERN_STORE, RuleBook, readTrial, trialLines, type TrialSource, type Rule } from "./pattern-rules";
import { isIMEEvent } from "./shell";
import "./pattern-dialog.css";

export type ApplyPattern = (pattern: string, ignoreCase: boolean, keys: string[], configure: boolean,
  finish: () => boolean) => void;
const template = `
  <form>
    <header><h2 id="rx-heading"></h2><span class="rx-file"></span></header>
    <section class="rx-rules">
      <select name="rules" aria-label="选择示例或已保存规则"></select>
      <input name="ruleName" placeholder="规则名称" aria-label="规则名称" maxlength="48" autocomplete="off">
      <button type="button" name="saveRule" title="仅在本机保存名称、正则和大小写设置">保存规则</button>
      <button type="button" name="deleteRule" disabled>删除</button>
    </section>
    <div class="rx-notice" role="status"></div>
    <section>
      <header><label for="rx-pattern">正则表达式</label>
        <label><input type="checkbox" name="ignoreCase">正则忽略大小写</label></header>
      <textarea name="pattern" id="rx-pattern" rows="2" spellcheck="false" autocomplete="off" aria-describedby="rx-tip"></textarea>
      <small id="rx-tip"></small>
    </section>
    <section class="rx-preview">
      <header>
        <strong>试跑样本</strong>
        <select name="source" aria-label="取样方式">
          <option value="head">从文档开头</option>
          <option value="cursor">从当前行</option>
          <option value="manual">手动输入</option>
          <option value="example">示例样本</option>
        </select>
        <span class="rx-state" role="status"></span>
      </header>
      <textarea name="sample" aria-label="试跑文本" placeholder="粘贴最多 12 行样本，样本不会保存" spellcheck="false" rows="3" hidden></textarea>
      <div class="rx-table" tabindex="0" aria-label="试跑结果"></div>
    </section>
    <output role="alert"></output>
    <footer>
      <small class="rx-range"></small>
      <button type="button" class="rx-alternate"></button>
      <button type="button" name="dismiss">取消</button>
      <button class="primary" name="run"></button>
    </footer>
  </form>`;

function paint(host: HTMLElement, data: PatternTrial, rows: string[], start: number): void {
  const table = document.createElement("table");
  const add = (row: HTMLTableRowElement, value: string, header = false) => {
    const cell = document.createElement(header ? "th" : "td");
    cell.textContent = value;
    cell.title = value;
    row.append(cell);
    return cell;
  };
  const head = table.createTHead().insertRow();
  for (const label of [start ? "行号" : "样本", "原文", ...data.keys.slice(0, 32)]) add(head, label, true);
  const body = table.createTBody();
  data.rows.forEach(({ reason, cells }, i) => {
    const tr = body.insertRow();
    add(tr, String((start || 1) + i));
    add(tr, rows[i]);
    if (reason) {
      tr.className = "rx-miss";
      add(tr, reason).colSpan = Math.min(data.keys.length, 32);
    } else for (const text of cells) add(tr, text);
  });
  host.replaceChildren(table);
}

function describe(e: unknown) {
  if (e instanceof Error && "zh" in e && typeof e.zh === "string") return e.zh;
  return e instanceof Error ? e.message : String(e);
}

export function openPatternDialog(source: TrialSource, initial: FieldOptions, apply: ApplyPattern): void {
  const range = initial.from === 1 && !initial.to ? "全文" : `第 ${initial.from}–${initial.to ?? "末"} 行`;
  const fields = (initial.contains ? " · 有原文筛选" : "") + (initial.errorsOnly ? " · 仅未识别" : "");
  openRuleDialog(source, initial, apply, {
    title: "正则解析为表格", store: PATTERN_STORE, examples: fieldExamples, preview: parserRegexPreview,
    hint: "每行取首个匹配，每个命名组生成一列，如 (?<rpm>[0-9]+)。使用 Rust 正则，不支持前后断言和反向引用。",
    footer: `解析${range}${fields}，试跑样本不会保存`, action: "解析文档",
    alternate: { name: "columns", label: "选列与范围…" },
  });
}

interface DialogMode {
  title: string;
  store: string;
  examples: (Rule & { sample: string })[];
  preview(pattern: string, ignoreCase: boolean, rows: string[]): Promise<PatternTrial>;
  summary?(result: PatternTrial): string;
  hint: string;
  footer: string;
  action: string;
  alternate?: { name: string; label: string };
}

/** Trial, local rule management and stale-sample protection are shared.
 * Each log format supplies its own Rust preview, examples and storage key. */
export function openRuleDialog(source: TrialSource, initial: Pick<FieldOptions, "pattern" | "ignoreCase">,
  apply: ApplyPattern, mode: DialogMode): void {
  const { examples } = mode;
  const dialog = document.createElement("dialog");
  dialog.className = "pattern-dialog";
  dialog.setAttribute("aria-labelledby", "rx-heading");
  dialog.innerHTML = template;
  const form = dialog.querySelector("form")!;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => form.querySelector<T>(selector)!;
  const input = (name: string) => get<HTMLInputElement>(`[name=${name}]`);
  const button = (name: string) => get<HTMLButtonElement>(`button[name=${name}]`);
  const pattern = get<HTMLTextAreaElement>("[name=pattern]");
  const name = input("ruleName"), ignore = input("ignoreCase");
  const selector = get<HTMLSelectElement>("[name=rules]");
  const scope = get<HTMLSelectElement>("[name=source]");
  const sample = get<HTMLTextAreaElement>("[name=sample]");
  const save = button("saveRule"), del = button("deleteRule");
  const status = get(".rx-state"), notice = get(".rx-notice"), grid = get(".rx-table"), error = get("output");
  const run = button("run"), alternate = get<HTMLButtonElement>(".rx-alternate");
  get("#rx-heading").textContent = mode.title;
  get("#rx-tip").textContent = mode.hint;
  get(".rx-range").textContent = mode.footer;
  run.textContent = mode.action;
  run.title = mode.action + "（Ctrl+Enter）";
  alternate.hidden = !mode.alternate;
  if (mode.alternate) {
    alternate.name = mode.alternate.name;
    alternate.textContent = mode.alternate.label;
  }
  const file = get(".rx-file");
  file.textContent = file.title = source.name;
  scope.options[1].textContent = `从当前行（${source.cursor}）`;
  if (source.cursor > 1) scope.value = "cursor";

  let book: RuleBook | undefined;
  try { book = new RuleBook(localStorage, mode.store); }
  catch { notice.textContent = "无法读取本机规则，本次仍可试跑和解析"; }
  let approved: PatternTrial | undefined;
  let example = 0;
  let confirm: "save" | "delete" | undefined;
  let sampleId = 0, ticket = 0;
  let sampleIssue = "";
  let reading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rows: string[] = [];
  let first = 0;

  const listed = () => book?.rules.find(r => r.name === name.value.trim());
  const refresh = (selected = "") => {
    selector.replaceChildren(new Option("自定义规则", ""));
    const group = (label: string, rules: Rule[], prefix: string) => {
      if (!rules.length) return;
      const opts = document.createElement("optgroup");
      opts.label = label;
      rules.forEach((r, i) => opts.append(new Option(r.name, prefix + i)));
      selector.append(opts);
    };
    group("本机规则", book?.rules ?? [], "r");
    group("内置示例", examples, "e");
    selector.value = selected;
  };
  const buttons = () => {
    save.disabled = !book || !approved;
    del.disabled = !listed();
    save.textContent = confirm === "save" ? "确认覆盖" : "保存规则";
    del.textContent = confirm === "delete" ? "确认删除" : "删除";
    run.disabled = alternate.disabled = !approved;
  };
  const disarm = () => {
    confirm = undefined;
    if (book) notice.textContent = "";
    buttons();
  };
  const close = () => {
    clearTimeout(timer);
    sampleId++;
    ticket++;
    if (dialog.open) dialog.close?.();
    dialog.remove();
  };
  const validate = (delay = 0) => {
    const request = ++ticket;
    clearTimeout(timer);
    approved = undefined;
    error.textContent = "";
    grid.replaceChildren();
    disarm();
    if (reading) return;
    if (sampleIssue && scope.value === "manual") {
      error.textContent = sampleIssue;
      status.textContent = "请调整样本";
      return;
    }
    if (!pattern.value) { status.textContent = "请填写正则表达式"; return; }
    status.textContent = "正在试跑…";
    timer = setTimeout(async () => {
      try {
        const result = await mode.preview(pattern.value, ignore.checked, rows);
        if (ticket !== request) return;
        approved = result;
        const count = result.rows.filter(r => !r.reason).length;
        const cap = result.keys.length > 32 ? "，仅预览前 32 列" : "";
        status.textContent = mode.summary?.(result) ?? `命中 ${count}/${rows.length} 行 · ${result.keys.length} 列${cap}`;
        if (rows.length) paint(grid, result, rows, first);
        else grid.textContent = sampleIssue || "样本为空，仍可使用此规则解析文档";
      } catch (e) {
        if (ticket !== request) return;
        status.textContent = "未通过";
        error.textContent = describe(e);
      }
      buttons();
    }, delay);
  };
  const read = async () => {
    const id = ++sampleId;
    ticket++;
    clearTimeout(timer);
    approved = undefined;
    disarm();
    sample.hidden = scope.value !== "manual";
    grid.replaceChildren();
    error.textContent = "";
    status.textContent = "正在取样…";
    rows = [];
    first = 0;
    sampleIssue = "";
    reading = true;
    try {
      if (scope.value === "manual") rows = trialLines(sample.value);
      else if (scope.value === "example") rows = trialLines(examples[example].sample);
      else {
        const start = scope.value === "cursor" ? source.cursor : 1;
        const batch = await readTrial(source, start);
        if (id !== sampleId) return;
        first = start;
        rows = batch;
      }
      reading = false;
      validate(sample.hidden ? 0 : 220);
    } catch (e) {
      if (id !== sampleId) return;
      // A sample may be unavailable while the full file is being indexed.
      // The expression can still be checked independently of the sample.
      reading = false;
      sampleIssue = describe(e);
      validate();
    }
  };
  const use = (rule: Rule, label: string) => {
    pattern.value = rule.pattern;
    ignore.checked = rule.ignoreCase;
    name.value = label;
    void read();
  };

  selector.onchange = () => {
    const key = selector.value;
    if (!key) { use({ name: "", pattern: "", ignoreCase: false }, ""); return; }
    const i = Number(key.slice(1));
    if (key.startsWith("e")) {
      example = i;
      use(examples[i], "");
    } else {
      const rule = book!.rules[i];
      use(rule, rule.name);
    }
  };
  name.oninput = disarm;
  pattern.oninput = ignore.onchange = () => {
    selector.value = "";
    validate(220);
  };
  scope.onchange = () => { void read(); if (!sample.hidden) sample.focus(); };
  sample.oninput = () => void read();

  save.onclick = () => {
    if (!book || !approved) return;
    if (listed() && confirm !== "save") {
      confirm = "save";
      notice.textContent = `再次点击将覆盖本机规则「${name.value.trim()}」`;
      buttons();
      return;
    }
    try {
      book.save({ name: name.value.trim(), pattern: pattern.value, ignoreCase: ignore.checked });
      refresh("r0");
      disarm();
      notice.textContent = "已在本机保存规则，未保存样本";
    } catch (e) { notice.textContent = describe(e); }
  };
  del.onclick = () => {
    if (!book || !listed()) return;
    if (confirm !== "delete") {
      confirm = "delete";
      notice.textContent = `再次点击将删除本机规则「${name.value.trim()}」`;
      buttons();
      return;
    }
    try {
      book.remove(name.value.trim());
      refresh();
      disarm();
      notice.textContent = "已删除规则，可继续编辑当前表达式";
    } catch (e) { notice.textContent = describe(e); }
  };

  const valid = () => {
    if (!source.current()) { error.textContent = "文档已变化，请关闭后重新取样"; return false; }
    return dialog.open;
  };
  const submit = (configure: boolean) => {
    if (!approved || !valid()) return;
    // Nested dialogs can defer finishing so a cancelled action keeps the sample.
    apply(pattern.value, ignore.checked, approved.keys, configure, () => {
      if (!valid()) return false;
      close();
      return true;
    });
  };
  form.onsubmit = e => { e.preventDefault(); submit(false); };
  alternate.onclick = () => submit(true);
  button("dismiss").onclick = close;
  dialog.onclose = close;
  dialog.onkeydown = e => {
    e.stopPropagation();
    if (isIMEEvent(e)) return;
    if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(false); }
    else if (e.key === "Enter" && e.target === name) { e.preventDefault(); save.click(); }
  };
  document.body.append(dialog);
  if (dialog.showModal) dialog.showModal();
  else dialog.open = true;
  const equal = (r: Rule) => r.pattern === initial.pattern && r.ignoreCase === !!initial.ignoreCase;
  const saved = book?.rules.findIndex(equal) ?? -1;
  example = Math.max(0, examples.findIndex(equal));
  if (book && saved >= 0) {
    refresh("r" + saved);
    use(book.rules[saved], book.rules[saved].name);
  } else if (initial.pattern) {
    refresh(equal(examples[example]) ? "e" + example : "");
    use({ name: "", pattern: initial.pattern, ignoreCase: !!initial.ignoreCase }, "");
  } else {
    refresh("e0");
    use(examples[0], "");
  }
  pattern.focus();
  pattern.select();
}
