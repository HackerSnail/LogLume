// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALERT_PRESET_KEY, AlertPresets, MAX_ALERT_PRESETS, alertExamples, describeSettings, presetName, sameSettings,
  type AlertSettings } from "./alert-presets";

const input: AlertSettings = {
  rule: { mode: "regex", pattern: "电机|ECU", caseSensitive: true, word: true }, scope: "all",
};
const stored = () => localStorage.getItem(ALERT_PRESET_KEY)!;
beforeEach(() => { localStorage.clear(); });

describe("local log alert presets", () => {
  it("stores only the named condition and starting scope after an explicit save", () => {
    const book = new AlertPresets(localStorage);
    expect(book.user).toEqual([]);
    expect(stored()).toBeNull();
    const draft = { ...input, path: "secret.log", rows: ["private"], rule: { ...input.rule, selection: "raw" } };
    const first = book.add(" 设备𠮷  ", draft);
    draft.rule.pattern = "new value";
    const second = book.add("告警", { ...input, rule: { ...draft.rule, mode: "warn" } });
    expect(JSON.parse(stored())).toEqual([
      { id: second.id, name: "告警", rule: { mode: "warn", pattern: "", caseSensitive: false, word: false }, scope: "all" },
      { id: first.id, name: "设备𠮷", ...input },
    ]);
    const fresh = new AlertPresets(localStorage);
    expect(fresh.get(first.id)).toEqual(first);
    expect(describeSettings(first)).toContain("区分大小写 · 全词");
    expect(describeSettings(second)).toBe("告警及以上 · 含已有全文");
    expect(sameSettings(first, second)).toBe(false);
  });

  it("keeps rename references, invalidates replaced references and separates deletion from editing", () => {
    const book = new AlertPresets(localStorage);
    const item = book.add("ECU", input);
    const renamed = book.rename(item.id, "ECU 07");
    expect(item.id).toBe(renamed.id);
    const updated = book.replace(item.id, { ...input, scope: "new" });
    expect(book.user).toEqual([updated]);
    expect(updated.name).toBe("ECU 07");
    expect(book.get(item.id)).toBeUndefined();
    expect(sameSettings(updated, input)).toBe(false);
    book.remove(updated.id);
    expect(stored()).toBe("[]");
  });

  it("rejects duplicates, control characters and attempts to overwrite examples", () => {
    const book = new AlertPresets(localStorage);
    book.add("Écu", input);
    const preset = book.add("other", input);
    for (const name of ["", "  ", "a\nb", "𠮷".repeat(49), " E\u0301cu ", alertExamples[0].name]) {
      expect(() => book.add(name, input)).toThrow();
      expect(() => book.rename(preset.id, name)).toThrow();
    }
    expect(presetName("𠮷".repeat(48))).toHaveLength(96);
    const data = stored();
    for (const example of alertExamples) {
      expect(book.get(example.id)).toBe(example);
      expect(() => book.remove(example.id)).toThrow();
      expect(() => book.replace(example.id, input)).toThrow();
      expect(() => book.rename(example.id, "覆盖")).toThrow();
    }
    expect(data).toBe(stored());
  });

  it("fails closed on malformed data without changing existing storage", () => {
    const item = new AlertPresets(localStorage).add("saved", input);
    for (const data of ["not json", "{}", "[null]", JSON.stringify([item, item]),
      ...[{ id: "abc" }, { name: 4 }, { name: "通信超时" }, { scope: "constructor" },
        { rule: { ...input.rule, mode: "__proto__" } }, { rule: { ...input.rule, caseSensitive: 1 } },
        { rule: { ...input.rule, pattern: "two\nlines" } }, { rule: { ...input.rule, pattern: "字".repeat(2731) } },
      ].map(update => JSON.stringify([{ ...item, ...update }]))]) {
      localStorage.setItem(ALERT_PRESET_KEY, data);
      expect(() => new AlertPresets(localStorage)).toThrow("保留");
      expect(stored()).toBe(data);
    }
  });

  it("blocks stale writes, handles quota failures and limits the number of entries", () => {
    const older = new AlertPresets(localStorage);
    const book = new AlertPresets(localStorage);
    for (let i = 0; i < MAX_ALERT_PRESETS; i++) book.add("P" + i, input);
    expect(() => book.add("full", input)).toThrow("32");
    expect(() => older.add("stale", input)).toThrow("别处");
    expect(older.user).toEqual([]);
    const full = new AlertPresets({ getItem: stored, setItem: vi.fn(() => { throw new Error("quota"); }) });
    expect(() => full.remove(book.user[0].id)).toThrow("存储空间");
    expect(full.user).toEqual(book.user);
    expect(new AlertPresets(localStorage).user).toEqual(book.user);
  });
});
