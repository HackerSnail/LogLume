// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { openPatternDialog, type ApplyPattern } from "./pattern-dialog";
import { parserRegexPreview, type FieldOptions, type PatternTrial } from "./ipc";
import { PATTERN_STORE, type TrialSource } from "./pattern-rules";

vi.mock("./ipc", () => ({ parserRegexPreview: vi.fn(), docLinesAt: vi.fn() }));
const field = <T extends HTMLElement = HTMLInputElement>(name: string) =>
  document.querySelector<T>(`.pattern-dialog [name=${name}]`)!;
const get = (selector: string) => document.querySelector<HTMLElement>(".pattern-dialog " + selector)!;
const edit = (name: string, value: string) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("input"));
};
const select = (name: string, value: string) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("change"));
};
const options: FieldOptions = { builtin: "regex", keys: [], contains: "", from: 1, to: null, errorsOnly: false };
const mockTrial = vi.mocked(parserRegexPreview);
const result: PatternTrial = { keys: ["id"], rows: [{ cells: ["0007"], reason: null }, { cells: [], reason: "未匹配" }] };
const source = (): TrialSource => ({
  id: 12, cursor: 2, name: "测试.log", current: () => true, available: () => ({ lines: 3, indexing: false }),
  doc: Text.of(["first", "<input value=bad>", "other"]),
});
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  mockTrial.mockReset().mockResolvedValue(result);
});
afterEach(() => {
  document.querySelector<HTMLButtonElement>(".pattern-dialog [name=dismiss]")?.click();
  vi.useRealTimers();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("local pattern dialog", () => {
  it("uses current physical lines, treats samples as text and applies only after a successful trial", async () => {
    const apply = vi.fn<ApplyPattern>((_pattern, _ignore, _keys, _choose, finish) => { finish(); });
    openPatternDialog(source(), options, apply);
    expect(field("run").disabled).toBe(true);
    await vi.runAllTimersAsync();
    expect(mockTrial).toHaveBeenCalledWith(field("pattern").value, false, ["<input value=bad>", "other"]);
    expect(get(".rx-table").querySelector("input")).toBeNull();
    expect(get("tbody td").textContent).toBe("2");
    expect(get(".rx-state").textContent).toContain("1/2");
    mockTrial.mockRejectedValueOnce(new Error("无效的正则"));
    edit("pattern", "(?<");
    await vi.runAllTimersAsync();
    expect(field("saveRule").disabled).toBe(true);
    expect(get("output").textContent).toContain("无效");
    field("run").click();
    expect(apply).not.toHaveBeenCalled();
    edit("pattern", "(?<id>.*)");
    field("ignoreCase").click();
    await vi.runAllTimersAsync();
    field("columns").click();
    expect(apply).toHaveBeenCalledWith("(?<id>.*)", true, ["id"], true, expect.any(Function));
    expect(document.querySelector(".pattern-dialog")).toBeNull();
  });

  it("ignores earlier trials, including a late rejection and a closed dialog", async () => {
    let late!: (error: Error) => void;
    mockTrial.mockImplementationOnce(() => new Promise((_, reject) => { late = reject; }));
    const apply = vi.fn();
    openPatternDialog(source(),options,apply);
    await vi.runAllTimersAsync();
    edit("pattern","(?<id>new)");
    await vi.runAllTimersAsync();
    late(new Error("late"));
    await vi.runAllTimersAsync();
    expect(get("output").textContent).toBe("");
    expect(field("run").disabled).toBe(false);
    edit("pattern","again");
    get("form").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.runAllTimersAsync();
    expect(mockTrial).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
  });

  it("requires new confirmation after edits, omits sample data and protects the source revision", async () => {
    const src = source();
    const apply = vi.fn();
    openPatternDialog(src, options, apply);
    select("source","manual");
    edit("sample","private sample\nanother row");
    await vi.runAllTimersAsync();
    edit("ruleName","自定义 <b>");
    field("saveRule").click();
    const saved = localStorage.getItem(PATTERN_STORE)!;
    expect(saved).not.toContain("private sample");
    expect(field("rules").querySelector("b")).toBeNull();
    edit("pattern","(?<id>abc)");
    await vi.runAllTimersAsync();
    field("saveRule").click();
    expect(field("saveRule").textContent).toBe("确认覆盖");
    expect(localStorage.getItem(PATTERN_STORE)).toBe(saved);
    edit("ruleName","另一条");
    expect(field("saveRule").textContent).toBe("保存规则");
    select("rules","r0");
    await vi.runAllTimersAsync();
    field("deleteRule").click();
    expect(localStorage.getItem(PATTERN_STORE)).toBe(saved);
    field("deleteRule").click();
    expect(localStorage.getItem(PATTERN_STORE)).toBe("[]");
    src.current = () => false;
    field("run").click();
    expect(get("output").textContent).toContain("文档已变化");
    expect(apply).not.toHaveBeenCalled();
  });

  it("does not silently run with an oversized manual sample", async () => {
    openPatternDialog(source(),options,vi.fn());
    select("source","manual");
    edit("sample","v\n".repeat(13));
    edit("pattern","(?<id>new)");
    await vi.runAllTimersAsync();
    expect(mockTrial).not.toHaveBeenCalled();
    expect(field("run").disabled).toBe(true);
    expect(get("output").textContent).toContain("12");
    select("source","example");
    await vi.runAllTimersAsync();
    expect(field("run").disabled).toBe(false);
  });
});
