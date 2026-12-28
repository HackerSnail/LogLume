// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { canRegexPreview, type FrameJson } from "./ipc";
import { CAN_RULE_STORE, canExamples, openCanPattern } from "./can-regex-dialog";
import { PATTERN_STORE, RuleBook, type TrialSource } from "./pattern-rules";

vi.mock("./ipc", () => ({ canRegexPreview: vi.fn(), docLinesAt: vi.fn(), parserRegexPreview: vi.fn() }));
const mock = vi.mocked(canRegexPreview);
const frame: FrameJson = { lineNumber: 1, channel: 2, canId: 291, canIdHex: "0x123", isExtended: true,
  isRemote: false, isFd: true, brs: true, esi: false, dlc: 1, dataHex: "FE", errorFrame: false, signals: [] };
const source = (): TrialSource => ({
  id: 5, name: "text.log", cursor: 2, current: () => true, available: () => ({ lines: 3, indexing: false }),
  doc: Text.of(["first", "<b>private</b>", "0x123#FE"]),
});
const el = (name: string) => document.querySelector<HTMLInputElement>(`.pattern-dialog [name="${name}"]`)!;
const txt = (selector: string) => document.querySelector(selector)!.textContent;
const edit = (name: string, value: string) => {
  el(name).value = value;
  el(name).dispatchEvent(new Event("input"));
};

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  mock.mockReset().mockResolvedValue([{ reason: "正则未匹配", frame: null }, { frame, reason: null }]);
});
afterEach(() => {
  el("dismiss")?.click();
  vi.useRealTimers();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("CAN rule trial", () => {
  it("renders decoded frames and conflicts alongside unsaved samples and never persists the samples", async () => {
    const apply = vi.fn();
    const pattern = String.raw`(?<id>\w+)#(?<data>.*)`;
    new RuleBook(localStorage).save({ name: "same", pattern: "unrelated", ignoreCase: false });
    const fieldRules = localStorage.getItem(PATTERN_STORE);
    openCanPattern(source(), "(?i)" + pattern, "panel", apply);
    expect(el("ignoreCase").checked).toBe(true);
    expect(el("run").disabled).toBe(true);
    await vi.runAllTimersAsync();
    expect(mock).toHaveBeenCalledWith("(?i)" + pattern, ["<b>private</b>", "0x123#FE"]);
    expect(txt(".rx-state")).toContain("缺时间戳 1");
    expect(txt("tbody .rx-miss")).toContain("正则未匹配");
    expect(document.querySelector("tbody b")).toBeNull();
    expect(txt("tbody")).toContain("扩展 FD · BRS 1 ESI 0");
    edit("ruleName", "same");
    el("saveRule").click();
    const stored = localStorage.getItem(CAN_RULE_STORE)!;
    expect(JSON.parse(stored)).toEqual([{ name: "same", pattern, ignoreCase: true }]);
    expect(stored).not.toContain("private");
    expect(localStorage.getItem(PATTERN_STORE)).toBe(fieldRules);
    el("run").click();
    expect(apply).toHaveBeenCalledWith("(?i)" + pattern, false);
    openCanPattern(source(), "(?i)" + pattern, "panel", apply);
    await vi.runAllTimersAsync();
    expect(el("rules").value).toBe("r0");
    el("decode").click();
    expect(apply).toHaveBeenLastCalledWith("(?i)" + pattern, true);
  });

  it("uses the exact expression for a timing check and blocks stale applications", async () => {
    const src = source();
    const apply = vi.fn();
    const { pattern } = canExamples[0];
    mock.mockResolvedValue([{ frame: { ...frame, timestampMs: 0.30000000000000004 }, reason: null }]);
    openCanPattern(src, pattern, "timing", apply);
    await vi.runAllTimersAsync();
    expect(el("decode")).toBeNull();
    expect(txt("tbody td:nth-child(5)")).toBe("0.3");
    src.current = () => false;
    el("run").click();
    expect(txt("output")).toContain("文档已变化");
    expect(apply).not.toHaveBeenCalled();
    el("dismiss").click();
    openCanPattern(source(), pattern, "timing", apply);
    await vi.runAllTimersAsync();
    el("run").click();
    expect(apply).toHaveBeenCalledWith(pattern, false);
  });

  it("never enables a previous result while the expression is invalid", async () => {
    openCanPattern(source(), "", "panel", vi.fn());
    await vi.runAllTimersAsync();
    mock.mockRejectedValueOnce(new Error("缺少命名组 id 和 data"));
    edit("pattern", "missing");
    expect(el("run").disabled).toBe(true);
    await vi.runAllTimersAsync();
    expect(txt("output")).toContain("data");
    expect(el("saveRule").disabled).toBe(true);
    expect(el("decode").disabled).toBe(true);
    expect(document.querySelector("tbody")).toBeNull();
  });
});
