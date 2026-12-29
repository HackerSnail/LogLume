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
  const clearPoint = vi.fn();
  const panel = new AlertPanel(0, {
    clearPoint,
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
  return { source, scan, validate, clearPoint, panel, el, btn, scope, mode, pattern, list, copy, jump, focusLog, send, key };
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
    expect(jump).toHaveBeenLastCalledWith(hit(2), { column: 4, length: 5, expected: "ERROR" });
    key(list, "End");
    key(list, "Enter");
    expect(jump).toHaveBeenLastCalledWith(hit(1), { column: 4, length: 5, expected: "ERROR" });
    expect(list.getAttribute("aria-activedescendant")).toBe(list.children[1].id);
    key(list, "c", true);
    expect(copy.mock.calls[0][0].split("\r\n")).toHaveLength(2);
    btn("copy").click();
    btn("export").click();
    expect(copy.mock.calls[1][0].split("\r\n")).toHaveLength(3);
    expect(send).toHaveBeenCalledWith(copy.mock.calls[1][0]);
    btn("latest").click();
    expect(jump).toHaveBeenLastCalledWith(hit(2), { column: 4, length: 5, expected: "ERROR" });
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

describe("live alert locations", () => {
  async function tail() {
    const ui = setup();
    ui.scope.value = "all";
    ui.scan.mockReset().mockResolvedValueOnce({ ...batch(3, 3, [2, 3]), firstLine: 1 });
    ui.btn("start").click();
    await vi.waitFor(() => expect(ui.list.children.length).toBe(2));
    ui.btn("latest").click();
    const point = ui.jump.mock.calls[0][1];
    expect(point).toEqual({ column: 4, length: 5, expected: "ERROR" });
    return { ...ui, point };
  }

  it("clears only its own point if an anchored tail match goes away in a hidden panel", async () => {
    const { panel, scan, source, clearPoint, point } = await tail();
    panel.activate(false);
    source.revision++;
    scan.mockResolvedValueOnce({ ...batch(3, 1, []), firstLine: 3 });
    panel.tracker.append();
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(1));
    expect(clearPoint).toHaveBeenCalledOnce();
    expect(clearPoint.mock.calls[0][0]).toBe(point);
    panel.destroy();
    expect(clearPoint).toHaveBeenCalledOnce();
  });

  it("keeps a confirmed match until clear even when the preview text grows", async () => {
    const { panel, scan, source, clearPoint, point } = await tail();
    source.revision++;
    source.totalLines++;
    scan.mockResolvedValueOnce({ ...batch(4, 1, [3]), rows: [{ ...hit(3), text: hit(3).text + " more" }] });
    panel.tracker.append();
    await vi.waitFor(() => expect(panel.tracker.history.first).toBe(4));
    expect(clearPoint).not.toHaveBeenCalled();
    panel.tracker.clear();
    expect(clearPoint.mock.calls[0][0]).toBe(point);
  });

  it("preserves stopped previews but avoids stale highlights on an updated last line", async () => {
    const { panel, scan, el, btn, list, jump, source, clearPoint, point } = await tail();
    btn("stop").click();
    expect(clearPoint).not.toHaveBeenCalled();
    source.revision++;
    panel.tracker.append();
    expect(clearPoint.mock.calls[0][0]).toBe(point);
    expect(el.textContent).toContain("停止后末行已更新");
    expect(scan).toHaveBeenCalledOnce();
    btn("latest").click();
    expect(jump).toHaveBeenLastCalledWith(hit(3));
    (list.children[1] as HTMLElement).click();
    expect(jump).toHaveBeenLastCalledWith(hit(2), { column: 4, length: 5, expected: "ERROR" });
    btn("clear").click();
    expect(el.textContent).not.toContain("停止后");
  });
});

describe("preview updates while following a busy writer", () => {
  async function active() {
    const ui = setup();
    ui.scope.value = "all";
    ui.btn("start").click();
    await vi.waitFor(() => expect(ui.list.children.length).toBe(2));
    return ui;
  }

  it("leaves completed nodes attached and preserves focus, scroll and the selected source line", async () => {
    const { list, scan, source, panel, jump, key } = await active();
    const [second, first] = Array.from(list.children);
    list.focus();
    const mutations = new MutationObserver(() => {});
    mutations.observe(list, { childList: true });
    source.totalLines = 7;
    source.revision++;
    scan.mockResolvedValueOnce(batch(7, 4, [3, 5, 6]));
    panel.tracker.append();
    await Promise.resolve();
    expect(Array.from(list.children).slice(-2)).toEqual([second, first]);
    expect(list.children[3]).toBe(second);
    expect(list.children[4]).toBe(first);
    expect(list.scrollTop).toBe(3 * 26);
    expect(document.activeElement).toBe(list);
    expect(list.getAttribute("aria-activedescendant")).toBe(second.id);
    expect(list.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
    const changes = mutations.takeRecords();
    expect(changes.flatMap(c => Array.from(c.removedNodes))).toHaveLength(0);
    expect(changes.flatMap(c => Array.from(c.addedNodes))).toHaveLength(3);
    mutations.disconnect();
    key(list, "Enter");
    expect(jump.mock.calls[0][0].line).toBe(2);
    (first.querySelector("code") as HTMLElement).click();
    expect(jump.mock.calls[1][0].line).toBe(1);
  });

  it("does not repeatedly announce a short scan with no new hits", async () => {
    const { panel, el, scan, source } = await active();
    const status = el.querySelector(".alert-summary")!;
    const before = status.firstChild;
    source.totalLines++;
    source.revision++;
    scan.mockResolvedValueOnce(batch(4, 1, []));
    panel.tracker.append();
    expect(status.firstChild).toBe(before);
    await vi.waitFor(() => expect(panel.tracker.scanning).toBe(false));
    expect(status.firstChild).toBe(before);
    scan.mockImplementationOnce(async (_, progress) => {
      progress({ bytes: 200, total: 1024 * 1024, requestId: 1, scanned: 0, written: 0 });
      return batch(6, 2, [4]);
    });
    source.totalLines = 6;
    source.revision++;
    panel.tracker.append();
    expect(status.textContent).toContain("扫描中");
    expect(el.querySelector("progress")?.hidden).toBe(false);
    await vi.waitFor(() => expect(status.textContent).toContain("监控中"));
    expect(el.querySelector("progress")?.hidden).toBe(true);
    expect(status.textContent).toContain("命中 3 行");
  });

  it("evicts only changed rows and restores the oldest completed hit when a tail disappears", async () => {
    const { list, scan, source, panel, key, jump } = await active();
    const first = list.children[0];
    source.totalLines = 201;
    source.revision++;
    const newer = Array.from({ length: 199 }, (_, k) => k + 3);
    scan.mockResolvedValueOnce({ ...batch(201, 199, newer), firstLine: 3 });
    panel.tracker.append();
    await vi.waitFor(() => expect(list.children.length).toBe(200));
    expect(list.children[199]).toBe(first);
    expect(list.firstElementChild?.getAttribute("data-line")).toBe("201");
    const stable = list.children[1];
    source.revision++;
    scan.mockResolvedValueOnce({ ...batch(201, 1, []), firstLine: 201 });
    panel.tracker.append();
    await vi.waitFor(() => expect(list.firstElementChild).toBe(stable));
    expect(list.children[198]).toBe(first);
    expect(list.children[199].getAttribute("data-line")).toBe("1");
    expect(list.children).toHaveLength(200);
    key(list, "End");
    key(list, "Enter");
    expect(jump.mock.calls[0][0].line).toBe(1);
    panel.tracker.clear();
    expect(document.activeElement).toBe(panel.root.querySelector(".alert-mode"));
    expect(list.hasAttribute("aria-activedescendant")).toBe(false);
  });
});
