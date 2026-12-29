import { isPattern, sameRule, type AlertScope } from "./alert-model";
import type { AlertRule } from "./ipc";

export const ALERT_PRESET_KEY = "lumelog.alert-presets.v1";
export const MAX_ALERT_PRESETS = 32;
export const modes: Record<AlertRule["mode"], string> = {
  error: "错误及以上", warn: "告警及以上", fatal: "仅致命",
  literal: "关键词", regex: "正则",
};
export const scopes: Record<AlertScope, string> = {
  new: "仅新增", recent: "含末尾 1,000 行", all: "含已有全文",
};

export interface AlertSettings { rule: AlertRule; scope: AlertScope }
export interface AlertPreset extends AlertSettings { id: string; name: string }

const sample = (id: string, name: string, pattern: string): AlertPreset => ({
  id, name, scope: "recent", rule: { mode: "regex", pattern, word: false, caseSensitive: false },
});
export const alertExamples: readonly AlertPreset[] = [
  sample("sample-timeout", "通信超时", String.raw`\b(?:time[ _-]?out|timed[ _-]?out)\b|超时`),
  sample("sample-bus", "CAN 总线离线", String.raw`\bbus[ _-]?off\b|总线离线|总线关闭`),
  sample("sample-restart", "看门狗和复位", String.raw`\b(?:watchdog|wdt|reset)\b|看门狗|复位`),
];

export function sameSettings(a: AlertSettings, b: AlertSettings): boolean {
  return a.scope === b.scope && sameRule(a.rule, b.rule);
}

export function describeSettings({ rule, scope }: AlertSettings): string {
  return [modes[rule.mode], rule.caseSensitive ? "区分大小写" : "", rule.word ? "全词" : "", scopes[scope]]
    .filter(Boolean).join(" · ");
}

export function presetName(value: string): string {
  const name = value.trim().normalize();
  if (!name || Array.from(name).length > 48 || /\p{Cc}/u.test(name)) {
    throw new Error("请填写 1 至 48 个字符的预设名称，不能含控制字符");
  }
  return name;
}

const invalid = () => new Error("本机提醒预设格式有误，已保留原有数据");
const keyOf = (name: string) => name.normalize().toLowerCase();
const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const utf8 = new TextEncoder();

/** Project onto the allowed fields. No paths, preview rows, revision,
 * hidden pattern from another mode or text selection belongs in storage. */
function settings(input: AlertSettings): AlertSettings {
  const { rule, scope } = input;
  if (!rule || typeof rule.mode !== "string" || !has(modes, rule.mode) ||
      typeof scope !== "string" || !has(scopes, scope)) throw invalid();
  const { mode, pattern, caseSensitive, word } = rule;
  if (!isPattern(mode)) return { scope, rule: { mode, pattern: "", caseSensitive: false, word: false } };
  if (typeof pattern !== "string" || !pattern || /[\r\n]/.test(pattern) || utf8.encode(pattern).length > 8192 ||
      typeof caseSensitive !== "boolean" || typeof word !== "boolean") {
    throw new Error("请检查关键词或正则，限单行 8,192 个 UTF-8 字节");
  }
  return { scope, rule: { mode, pattern, caseSensitive, word } };
}

function parse(data: string | null): AlertPreset[] {
  if (data === null) return [];
  try {
    const values: unknown = JSON.parse(data);
    if (!Array.isArray(values) || values.length > MAX_ALERT_PRESETS) throw invalid();
    const names = new Set(alertExamples.map(p => keyOf(p.name)));
    const ids = new Set<string>();
    return values.map((raw: AlertPreset) => {
      if (!raw || typeof raw.name !== "string" || typeof raw.id !== "string" ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(raw.id) || ids.has(raw.id)) throw invalid();
      const name = presetName(raw.name);
      if (names.has(keyOf(name))) throw invalid();
      names.add(keyOf(name));
      ids.add(raw.id);
      return { id: raw.id, name, ...settings(raw) };
    });
  } catch {
    throw invalid();
  }
}

type Store = Pick<Storage, "getItem" | "setItem">;

export class AlertPresets {
  private version: string | null;
  private items: AlertPreset[];

  constructor(private storage: Store) {
    this.version = storage.getItem(ALERT_PRESET_KEY);
    this.items = parse(this.version);
  }

  get user(): readonly AlertPreset[] { return this.items; }

  get(id: string): AlertPreset | undefined {
    return this.items.find(item => item.id === id) ?? alertExamples.find(item => item.id === id);
  }

  assertCurrent(): void {
    if (this.storage.getItem(ALERT_PRESET_KEY) !== this.version) {
      throw new Error("提醒预设已在别处更改，请重新打开预设窗口");
    }
  }

  add(name: string, input: AlertSettings): AlertPreset {
    if (this.items.length >= MAX_ALERT_PRESETS) throw new Error("本机最多保存 32 条提醒预设，请先删除不再使用的预设");
    const preset = { id: crypto.randomUUID(), name: this.unique(name), ...settings(input) };
    this.write([preset, ...this.items]);
    return preset;
  }

  rename(id: string, name: string): AlertPreset {
    const preset = { ...this.editable(id), name: this.unique(name, id) };
    this.write(this.items.map(item => item.id === id ? preset : item));
    return preset;
  }

  replace(id: string, input: AlertSettings): AlertPreset {
    // A changed rule must not be silently substituted for a previously saved reference.
    const preset = { name: this.editable(id).name, id: crypto.randomUUID(), ...settings(input) };
    this.write(this.items.map(item => item.id === id ? preset : item));
    return preset;
  }

  remove(id: string): void {
    this.editable(id);
    this.write(this.items.filter(item => item.id !== id));
  }

  private editable(id: string): AlertPreset {
    const preset = this.items.find(item => item.id === id);
    if (!preset) throw new Error("只能修改自己保存的提醒预设");
    return preset;
  }

  private unique(raw: string, except?: string): string {
    const name = presetName(raw);
    if ([...this.items, ...alertExamples].some(p => p.id !== except && keyOf(p.name) === keyOf(name))) {
      throw new Error("此名称已存在，请换一个名称或选择已有预设更新");
    }
    return name;
  }

  private write(next: AlertPreset[]): void {
    this.assertCurrent();
    const data = JSON.stringify(next);
    try { this.storage.setItem(ALERT_PRESET_KEY, data); }
    catch { throw new Error("保存提醒预设失败，请检查本机存储空间"); }
    this.version = data;
    this.items = next;
  }
}
