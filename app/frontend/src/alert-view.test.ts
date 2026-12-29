// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertPanel } from "./alert-view";
import type { AlertHost } from "./alert-model";
import type { AlertBatch, AlertHit } from "./ipc";

function hit(line: number): AlertHit {
  return { line, column: 4, length: 5, mark: [3, 8], text: "电机 ERROR <img src='bad'>", level: "error" };
}
function batch(lastLine: number, scanned: number, hits: number[]): AlertBatch {
  return { firstLine: lastLine - scanned, lastLine, scanned, matched: hits.length, skipped: 0, skippedTail: false,
    invalid: false, invalidTail: false, rows: hits.map(hit) };
}
function setup() {
  const source = { revision: 1, encoding: "UTF-8", totalLines: 3 };
  const scan = vi.fn<AlertHost["scan"]>().mockResolvedValueOnce(batch(3, 2, [1, 2]));
  const validate = vi.fn(async () => {});
  const copy = vi.fn(), jump = vi.fn(), focusLog = vi.fn(), send = vi.fn(), changed = vi.fn();
  const panel = new AlertPanel(0, {
    source: () => ({ ...source }), validate, scan, copy, jump, focusLog, export: send, changed,
  });
  const el = panel.root;
  document.body.append(el);
  const btn = (name: string) => el.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
  const scope = el.querySelector<HTMLSelectElement>(".alert-scope")!;
  const mode = el.querySelector<HTMLSelectElement>(".alert-mode")!;
  const pattern = el.querySelector<HTMLInputElement>(".alert-pattern")!;
  const list = el.querySelector<HTMLElement>(".alert-rows")!;
  const key = (target: HTMLElement, key: string, ctrlKey = false) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
  return { source, scan, validate, panel, el, btn, scope, mode, pattern, list, copy, jump, focusLog, send, key };
}

afterEach(() => { document.body.textContent = ""; });

describe("live log alerts", () => {
  it("starts from a selection, matches with the chosen flags, escapes previews and locates the exact row", async () => {
    const { panel, mode, scope, pattern, btn, list, copy, send, key, validate, jump } = setup();
    panel.show("error");
    expect(mode.value).toBe("literal");
    expect(document.activeElement).toBe(pattern);
    scope.value = "all";
    btn("case").click();
    btn("word").click();
    key(pattern, "Enter");
    await vi.waitFor(() => expect(list.children.length).toBe(2));
    expect(validate).toHaveBeenCalledWith({ mode: "literal", pattern: "error", caseSensitive: true, word: true });
    expect(list.querySelector("img")).toBeNull();
    expect(list.querySelector("mark")?.textContent).toBe("ERROR");
    expect(list.children[0].textContent).toContain("<img");
    (list.querySelector("mark") as HTMLElement).click();
    expect(jump).toHaveBeenLastCalledWith(hit(2));
    key(list, "End");
    key(list, "Enter");
    expect(jump).toHaveBeenLastCalledWith(hit(1));
    expect(list.getAttribute("aria-activedescendant")).toBe(list.children[1].id);
    key(list, "c", true);
    expect(copy.mock.calls[0][0].split("\r\n")).toHaveLength(2);
    btn("copy").click();
    btn("export").click();
    expect(copy.mock.calls[1][0].split("\r\n")).toHaveLength(3);
    expect(send).toHaveBeenCalledWith(copy.mock.calls[1][0]);
    btn("latest").click();
    expect(jump).toHaveBeenLastCalledWith(hit(2));
    panel.destroy();
  });

  it("updates hidden monitors without taking focus, retaining separate stop and clear actions", async () => {
    const { panel, source, scan, el, btn, scope, key, list, focusLog } = setup();
    scope.value = "all";
    btn("start").click();
    await vi.waitFor(() => expect(list.children.length).toBe(2));
    panel.activate(false);
    expect(el.hidden).toBe(true);
    scan.mockResolvedValueOnce(batch(5, 2, [4]));
    source.revision++;
    source.totalLines = 5;
    panel.tracker.append();
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(3));
    expect(list.children.length).toBe(2);
    panel.activate(true);
    expect(list.children.length).toBe(3);
    key(list, "Escape");
    expect(focusLog).toHaveBeenCalledOnce();
    expect(el.hidden).toBe(true);
    expect(panel.tracker.enabled).toBe(true);
    panel.activate(true);
    expect(el.hidden).toBe(true);
    panel.show();
    expect(document.activeElement).toBe(list);
    btn("clear").click();
    expect(list.hidden).toBe(true);
    expect(panel.tracker.enabled).toBe(true);
    expect(btn("copy").disabled).toBe(true);
    btn("stop").click();
    expect(panel.tracker.enabled).toBe(false);
    panel.destroy();
    expect(el.isConnected).toBe(false);
  });

  it("shows the actual active rule while a draft is invalid and offers retry after a read failure", async () => {
    const { panel, el, btn, mode, validate, scan, source } = setup();
    btn("start").click();
    await vi.waitFor(() => expect(panel.tracker.enabled).toBe(true));
    mode.value = "regex";
    mode.dispatchEvent(new Event("change"));
    validate.mockRejectedValueOnce(new Error("正则无效"));
    btn("start").click();
    await vi.waitFor(() => expect(el.textContent).toContain("正则无效"));
    expect(el.textContent).toContain("仍按原条件");
    expect(panel.tracker.rule?.mode).toBe("error");
    scan.mockReset().mockRejectedValueOnce(new Error("暂时无法读取")).mockResolvedValueOnce(batch(5, 2, [4]));
    source.revision++;
    source.totalLines = 5;
    panel.tracker.append();
    await vi.waitFor(() => expect(btn("retry").hidden).toBe(false));
    btn("retry").click();
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(1));
    expect(btn("retry").hidden).toBe(true);
    panel.destroy();
  });
});
