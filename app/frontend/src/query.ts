// Pure query validation, local presets and editor row extraction.
import type { FilterCondition, QuerySpec, TimeFormat } from "./ipc";
import type { Text } from "@codemirror/state";
import type { RowIndex } from "./queryindex";

function validLine(value: string): boolean {
  return /^[0-9]+$/.test(value) && Number(value) > 0 && Number(value) <= 0xffff_ffff;
}

export interface QueryForm {
  conditions: FilterCondition[];
  matchAny: boolean;
  caseSensitive: boolean;
  hideNon: boolean;
  highlight: boolean;
  before: string;
  after: string;
  fromLine: string;
  toLine: string;
  format: "none" | TimeFormat;
  extract: string;
  since: string;
  until: string;
  keepUntimed: boolean;
}

export function blankForm(): QueryForm {
  return {
    conditions: [{ mode: "include", kind: "literal", text: "" }],
    matchAny: false, caseSensitive: false, hideNon: true, highlight: true,
    before: "0", after: "0", fromLine: "", toLine: "",
    format: "none", extract: "", since: "", until: "", keepUntimed: false,
  };
}

export function hasScope(form: QueryForm): boolean {
  return !!(form.fromLine || form.toLine || form.format !== "none");
}

/** View options are intentionally independent of scan options. They update
 * existing hits immediately, with no second pass over the file. */
export function querySpec(form: QueryForm, allowEmpty = false): QuerySpec {
  const count = (value: string) => {
    if (!value.trim()) return 0;
    if (!/^\d+$/.test(value) || Number(value) > 10_000) throw new Error("前后文须为 0 到 10000 之间的整数");
    return Number(value);
  };
  const line = (s: string): number | undefined => {
    const v = s.trim();
    if (!v) return undefined;
    if (!validLine(v)) throw new Error("行号须为 1 到 4294967295 之间的整数");
    return Number(v);
  };
  const lineFrom = line(form.fromLine);
  const lineTo = line(form.toLine);
  if (lineFrom !== undefined && lineTo !== undefined && lineFrom > lineTo) {
    throw new Error("起始行号不能大于结束行号");
  }
  // Whitespace is meaningful in fixed-column logs and regexes.
  const conditions = form.conditions.filter((c) => c.text !== "");
  const time = form.format === "none" ? undefined : {
    format: form.format, extractPattern: form.extract.trim() ? form.extract : "",
    from: form.since.trim() || undefined, to: form.until.trim() || undefined,
    keepWhenNoTs: form.keepUntimed,
  };
  if (!allowEmpty && !conditions.length && !time && !lineFrom && !lineTo) {
    throw new Error("请输入查询条件或限定时间、行号范围");
  }
  return { conditions, matchAny: form.matchAny, caseSensitive: form.caseSensitive,
    before: count(form.before), after: count(form.after), lineFrom, lineTo, time };
}

export interface QueryPreset {
  name: string;
  form: QueryForm;
}

function preset(name: string, text: string, context: number): QueryPreset {
  return {
    name, form: { ...blankForm(), before: String(context), after: String(context),
      conditions: [{ mode: "include", kind: "regex", text }] },
  };
}

export const BUILTIN_QUERIES: QueryPreset[] = [
  preset("错误与异常", String.raw`\b(?:err(?:or)?s?|fatal|exception|panic|fail(?:ed|ure)?)\b|错误|故障|异常|失败`, 2),
  preset("超时与断连", String.raw`\b(?:time[ -]?out|timed out|disconnect(?:ed)?|offline|lost connection)\b|超时|断连|掉线|失联`, 3),
  preset("CAN 总线故障", String.raw`\b(?:bus[ _-]?off|error[ _-]?frame|can[ _-]?err(?:or)?|error[ _-]?passive)\b|总线关闭|错误帧`, 3),
  preset("复位与重启", String.raw`\b(?:reset|reboot|watchdog|wdt|brown[ -]?out|bootloader)\b|重启|复位|看门狗`, 4),
  preset("忽略调试输出", String.raw`\b(?:debug|trace)\b`, 0),
];
BUILTIN_QUERIES[4].form.conditions[0].mode = "exclude";

/** Only presets explicitly saved by name are stored. Never save raw logs,
 * the document path, job state or transient search history. */
export function parsePresets(value: string | null): QueryPreset[] {
  let entries: unknown;
  try { entries = JSON.parse(value ?? "[]"); } catch { return []; }
  if (!Array.isArray(entries)) return [];
  const presets: QueryPreset[] = [];
  const defaults = blankForm();
  for (const entry of entries) {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim() ||
        !entry.form || presets.some((p) => p.name === entry.name)) continue;
    const f = entry.form;
    if (!Array.isArray(f.conditions) || !f.conditions.length ||
        f.conditions.some((c: FilterCondition) => !c || !["include", "exclude"].includes(c.mode) ||
          !["literal", "regex"].includes(c.kind) || typeof c.text !== "string") ||
        !["none", "iso", "clock", "epoch_s", "epoch_ms"].includes(f.format)) continue;
    const keys = Object.keys(defaults) as (keyof QueryForm)[];
    if (keys.some((k) => typeof f[k] !== typeof defaults[k])) continue;
    const form = Object.fromEntries(keys.map((k) => [k, f[k]])) as unknown as QueryForm;
    form.conditions = form.conditions.map(({ mode, kind, text }) => ({ mode, kind, text }));
    try { querySpec(form); } catch { continue; }
    presets.push({ name: entry.name, form });
  }
  return presets;
}

/** Copy actual CodeMirror text, including changes that are not on disk.
 * Avoid allocating a list of all visible row numbers or slicing a huge line. */
export function editorRows(doc: Text, rows: RowIndex, limit = 16 * 1024 * 1024): string {
  const encoder = new TextEncoder();
  const tooLarge = () => new Error("所选文本超过 16 MiB，请缩小范围或导出结果");
  if (rows.length > limit + 1) throw tooLarge();
  const parts: string[] = [];
  let remaining = limit;
  const ranges = rows.ranges();
  if (!ranges) throw new Error("结果超过 10 万个分散区间，请缩小范围或导出结果");
  for (const [first, last] of ranges) {
    const from = doc.line(first + 1).from;
    const to = doc.line(last + 1).to;
    if (parts.length) remaining--;
    if (to - from > remaining) throw tooLarge();
    const text = doc.sliceString(from, to);
    remaining -= encoder.encode(text).length;
    if (remaining < 0) throw tooLarge();
    parts.push(text);
  }
  return parts.join("\n");
}
