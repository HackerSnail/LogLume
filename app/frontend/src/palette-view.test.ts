// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openCommandList } from "./palette-view";
import { type Command, filterCommands } from "./palette";

const field = () => document.querySelector<HTMLInputElement>(".palette-input")!;
const active = () => document.querySelector<HTMLElement>(".palette-row.sel")!;
function type(query: string) {
  field().value = query;
  field().dispatchEvent(new Event("input"));
}
function key(key: string, options: KeyboardEventInit = {}) {
  return !field().dispatchEvent(new KeyboardEvent("keydown", { key, ...options, cancelable: true, bubbles: true }));
}

afterEach(() => {
  if (field()) key("Escape");
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("command list", () => {
  it("ranks titles over incidental hint matches and searches shortcuts and normalized paths", () => {
    const item = (title: string, hint: string): Command => ({ id: title, title, hint, run: vi.fn() });
    const a = item("最近：can.log", "D:\\台架\\旧\\can.log");
    const b = item("最近：can.log", "D:\\台架\\新\\can.log");
    const c = item("新建文件", "Ctrl+N");
    expect(filterCommands(" 台架/新 ", [a, b, c])).toEqual([b]);
    expect(filterCommands("新", [a, b, c])).toEqual([c, b]);
    expect(filterCommands("ctrl+n", [a, b, c])).toEqual([c]);
  });

  it("renders a bounded page, keeps keyboard focus and selection and resets the scroll after filtering", () => {
    const run = vi.fn();
    const commands = Array.from({ length: 5000 }, (_, i) =>
      ({ title: "func " + i, hint: "行 " + (i + 1), id: String(i), run: () => run(i) }));
    const oldFocus = document.createElement("button");
    document.body.append(oldFocus);
    oldFocus.focus();
    openCommandList("函数", commands, "symbols");
    expect(field().getAttribute("aria-controls")).toBe("symbols-options");
    expect(field().getAttribute("role")).toBe("combobox");
    expect(active().getAttribute("aria-setsize")).toBe("5000");
    expect(key("End")).toBe(false);
    expect(key("ArrowUp", { isComposing: true })).toBe(false);
    expect(key("ArrowUp")).toBe(true);
    expect(active().getAttribute("aria-posinset")).toBe("5000");
    expect(active().getAttribute("aria-selected")).toBe("true");
    expect(active().id).toBe(field().getAttribute("aria-activedescendant"));
    expect(document.querySelectorAll(".palette-row").length).toBeLessThanOrEqual(15);
    key("ArrowDown");
    expect(active().dataset.index).toBe("0");
    key("PageDown");
    expect(Number(active().dataset.index)).toBeGreaterThan(1);
    key("PageUp");
    expect(active().dataset.index).toBe("0");
    key("End", { ctrlKey: true });
    expect(active().dataset.index).toBe("4999");
    type("func 4800");
    expect(active().dataset.index).toBe("0");
    expect(active().title).toContain("func 4800");
    expect(key("Tab")).toBe(true);
    openCommandList("another", [], "other");
    expect(document.querySelectorAll(".palette-overlay")).toHaveLength(1);
    expect(document.activeElement).toBe(field());
    key("Enter");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(4800);
    expect(document.activeElement).toBe(oldFocus);
  });

  it("handles no matches and mouse actions without losing the keyboard target on hover", () => {
    const run = vi.fn();
    openCommandList("选择", [
      { id: "1", title: "<abc>", run: () => run(1) },
      { id: "2", title: "def", run: () => run(2) },
    ], "palette");
    type("none");
    expect(field().getAttribute("aria-expanded")).toBe("false");
    expect(field().hasAttribute("aria-activedescendant")).toBe(false);
    expect(document.querySelector(".palette-count")?.textContent).toContain("无匹配");
    key("Enter");
    expect(run).not.toHaveBeenCalled();
    type("");
    const second = document.querySelectorAll<HTMLElement>(".palette-title")[1];
    second.dispatchEvent(new MouseEvent("mouseenter"));
    expect(active().textContent).toBe("<abc>");
    second.click();
    expect(run).toHaveBeenCalledWith(2);
    expect(field()).toBeNull();
  });

  it("preserves untrimmed macro inputs and closes before opening the next prompt", () => {
    const onFreeText = vi.fn();
    openCommandList("选择", [{
      id: "1", title: "命名", run: () => openCommandList("名称", [], "macro", { onFreeText }),
    }], "palette");
    key("Enter");
    expect(field().getAttribute("role")).toBeNull();
    expect(document.querySelector(".palette-count")?.textContent).toBe("");
    type(" ");
    key("Enter");
    expect(onFreeText).not.toHaveBeenCalled();
    type(" demo ");
    key("Enter", { keyCode: 229 });
    expect(onFreeText).not.toHaveBeenCalled();
    key("Enter");
    expect(onFreeText).toHaveBeenCalledWith(" demo ");
    expect(field()).toBeNull();
  });
});
