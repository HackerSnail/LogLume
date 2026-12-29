// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertPanel } from "./alert-view";
import { ALERT_PRESET_KEY, AlertPresets } from "./alert-presets";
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
  const clearPoint = vi.fn(), extract = vi.fn();
  const remember = vi.fn((_id?: string) => true);
  const panel = new AlertPanel(0, {
    clearPoint, extract, remember, presetsChanged: () => panel.presetsChanged(),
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
  return { source, scan, validate, clearPoint, extract, remember, panel, el, btn, scope, mode, pattern, list, copy, jump, focusLog, send, key };
}

afterEach(() => { document.body.textContent = ""; localStorage.clear(); });

describe("live log alerts", () => {
  it("offers extraction only for a completed prefix and passes the highlighted preview", async () => {
    const { panel, btn, key, list, extract, scan, scope } = setup();
    panel.show();
    scope.value = "all";
    expect(btn("extract").disabled).toBe(true);
    btn("start").click();
    await vi.waitFor(() => expect(list.children.length).toBe(2));
    expect(btn("extract").disabled).toBe(true);
    scan.mockResolvedValueOnce({ ...batch(3, 2, [1, 2]), prefix: {
      origin: 1, revision: 1, records: 2, size: 40, head: Array(8).fill(0), tail: null, digest: Array(32).fill(0),
    } });
    btn("stop").click();
    btn("start").click();
    await vi.waitFor(() => expect(btn("extract").disabled).toBe(false));
    key(list, "End");
    btn("extract").click();
    expect(extract).toHaveBeenCalledWith(1);
    btn("stop").click();
    expect(btn("extract").disabled).toBe(false);
    btn("clear").click();
    expect(btn("extract").disabled).toBe(true);
    panel.destroy();
  });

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

  it("locates a live overview hit without reopening the panel and ignores a stale preview", async () => {
    const { panel, btn, scope, jump, clearPoint, el } = setup();
    scope.value = "all";
    btn("start").click();
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(2));
    const row = panel.tracker.history.rows[0];
    panel.hide();
    panel.locate(row);
    expect(el.hidden).toBe(true);
    expect(jump).toHaveBeenCalledWith(row, { column: 4, length: 5, expected: "ERROR" });
    panel.tracker.clear();
    expect(clearPoint).toHaveBeenCalledOnce();
    panel.locate(row);
    expect(jump).toHaveBeenCalledOnce();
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

  it("shows a waiting job immediately and clears the indicator when a short scan starts or stops", async () => {
    const { panel, el, btn, scope, scan } = setup();
    scope.value = "all";
    let release!: (value: AlertBatch | null) => void;
    scan.mockReset().mockImplementationOnce(() => new Promise(done => { release = done; }));
    btn("start").click();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
    const [, progress, signal] = scan.mock.calls[0];
    const tick = { requestId: 1, bytes: 0, written: 0, scanned: 0, total: 123 };
    progress({ ...tick, waiting: true });
    expect(panel.tracker.progress?.waiting).toBe(true);
    expect(el.querySelector(".alert-summary")?.textContent).toContain("排队中");
    expect(el.querySelector("progress")?.hidden).toBe(true);
    progress({ ...tick, waiting: false });
    expect(el.querySelector(".alert-summary")?.textContent).toContain("监控中");
    btn("stop").click();
    expect(signal.aborted).toBe(true);
    progress({ ...tick, waiting: true });
    release(null);
    await Promise.resolve();
    expect(el.querySelector(".alert-summary")?.textContent).toContain("已停止");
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

describe("preset dialog", () => {
  const button = (name: string) => document.querySelector<HTMLButtonElement>(`[data-preset="${name}"]`)!;
  const dialog = () => document.querySelector<HTMLDialogElement>("dialog.alert-presets")!;
  const name = () => dialog().querySelector<HTMLInputElement>(".ap-name")!;
  const book = () => new AlertPresets(localStorage);

  it("saves the current controls, fills another log without resetting it and starts explicitly", async () => {
    const first = setup(), second = setup();
    first.panel.show("ECU <img>");
    first.scope.value = "recent";
    first.btn("case").click();
    first.btn("word").click();
    first.btn("presets").click();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector("img")).toBeNull();
    name().value = "设备 A";
    button("add").click();
    await vi.waitFor(() => expect(book().user.length).toBe(1));
    expect(first.scan).not.toHaveBeenCalled();
    button("close").click();
    second.btn("start").click();
    await vi.waitFor(() => expect(second.panel.tracker.enabled).toBe(true));
    second.btn("presets").click();
    expect(button("apply").textContent).toBe("应用并重置");
    button("fill").click();
    expect(second.pattern.value).toBe("ECU <img>");
    expect(second.scope.value).toBe("recent");
    expect(second.btn("word").getAttribute("aria-pressed")).toBe("true");
    expect(second.btn("case").getAttribute("aria-pressed")).toBe("true");
    expect(second.panel.tracker.rule?.mode).toBe("error");
    expect(second.el.textContent).toContain("仍按原条件");
    second.btn("presets").click();
    button("apply").click();
    await vi.waitFor(() => expect(second.panel.tracker.history.matched).toBe(2));
    expect(second.panel.tracker.rule).toEqual(book().user[0].rule);
    expect(second.scan.mock.calls[0][0].first).toBeNull();
    expect(dialog()).toBeNull();
  });

  it("requires confirmation for edits, cancels on escape and leaves running alerts alone", async () => {
    const existing = book().add("我的", { rule: { mode: "warn", pattern: "", word: false, caseSensitive: false }, scope: "all" });
    const { btn, panel } = setup();
    btn("start").click();
    await vi.waitFor(() => expect(panel.tracker.enabled).toBe(true));
    btn("presets").click();
    button("update").click();
    expect(document.activeElement).toBe(button("cancel"));
    expect(button("apply").disabled).toBe(true);
    dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(book().get(existing.id)).toEqual(existing);
    button("rename").click();
    dialog().querySelector<HTMLInputElement>("#ap-rename")!.value = "台架";
    button("confirm").click();
    expect(book().get(existing.id)?.name).toBe("台架");
    button("update").click();
    button("confirm").click();
    await vi.waitFor(() => expect(book().get(existing.id)).toBeUndefined());
    expect(book().user[0].rule.mode).toBe("error");
    button("remove").click();
    button("cancel").click();
    expect(book().user).toHaveLength(1);
    button("remove").click();
    button("confirm").click();
    expect(book().user).toHaveLength(0);
    expect(panel.tracker.enabled).toBe(true);
    panel.activate(false);
    expect(dialog()).toBeNull();
  });

  it("rejects invalid drafts and cancels pending saves when the panel closes", async () => {
    const { panel, validate, btn } = setup();
    validate.mockRejectedValueOnce({ zh: "请修正条件" });
    btn("presets").click();
    name().value = "新条件";
    button("add").click();
    await vi.waitFor(() => expect(dialog().textContent).toContain("请修正条件"));
    expect(name().value).toBe("新条件");
    let finish!: () => void;
    validate.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    button("add").click();
    expect(button("add").disabled).toBe(true);
    panel.destroy();
    finish();
    await Promise.resolve();
    expect(dialog()).toBeNull();
    expect(localStorage.getItem(ALERT_PRESET_KEY)).toBeNull();
  });

  it("preserves damaged user storage while allowing built-in examples to be filled", () => {
    localStorage.setItem(ALERT_PRESET_KEY, "broken");
    const { btn, pattern, mode, scope } = setup();
    btn("presets").click();
    expect(button("add").disabled).toBe(true);
    expect(dialog().textContent).toContain("仅可使用内置");
    const list = dialog().querySelector("select")!;
    list.value = "sample-bus";
    list.dispatchEvent(new Event("change"));
    button("fill").click();
    expect(mode.value).toBe("regex");
    expect(pattern.value).toContain("总线离线");
    expect(scope.value).toBe("recent");
    expect(localStorage.getItem(ALERT_PRESET_KEY)).toBe("broken");
  });
});

describe("per-monitor session restore", () => {
  const saveRule = () => new AlertPresets(localStorage).add("已保存", {
    rule: { mode: "regex", pattern: "ERROR|超时", caseSensitive: true, word: false }, scope: "all",
  });

  it("restores a named condition without opening the panel, stealing focus or persisting any matches", async () => {
    const item = saveRule();
    const { btn, panel, el, source, scan, validate, remember } = setup();
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    panel.restore(item.id, false);
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(2));
    expect(validate).toHaveBeenCalledWith(item.rule);
    expect(el.hidden).toBe(true);
    expect(panel.open).toBe(false);
    expect(document.activeElement).toBe(other);
    source.totalLines = 5;
    source.revision++;
    scan.mockResolvedValueOnce(batch(5, 2, [3]));
    panel.tracker.append();
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(3));
    panel.activate(true);
    expect(el.hidden).toBe(true);
    panel.show();
    expect(btn("remember").getAttribute("aria-pressed")).toBe("true");
    expect(btn("remember").title).toContain(item.name);
    expect(remember).not.toHaveBeenCalled();
    btn("clear").click();
    expect(remember).not.toHaveBeenCalled();
    btn("stop").click();
    expect(remember).toHaveBeenCalledWith(undefined);
    expect(btn("remember").hidden).toBe(true);
  });

  it("starts prevalidated presets in the background without taking focus or duplicating a scan", async () => {
    const item = saveRule();
    const { panel, btn, el, scan, validate, remember } = setup();
    panel.background(false);
    expect(panel.startBatch(item, true)).toBe(true);
    expect(panel.startBatch(item, true)).toBe(false);
    expect(el.hidden).toBe(true);
    expect(panel.open).toBe(false);
    expect(panel.rememberedPreset).toBe(item.id);
    expect(remember).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(2));
    panel.show();
    expect(btn("remember").getAttribute("aria-pressed")).toBe("true");
    btn("stop").click();
    expect(panel.startBatch(item, false)).toBe(false);
    expect(panel.tracker.history.matched).toBe(2);
  });

  it("keeps unapplied text, including a seed from a selection, when another log starts a batch", () => {
    const item = saveRule();
    const { panel, pattern } = setup();
    panel.show("manual");
    panel.hide();
    expect(panel.startBatch(item, false)).toBe(false);
    expect(pattern.value).toBe("manual");
    expect(panel.tracker.rule).toBeUndefined();
  });

  it("requires opt-in, protects a valid binding on a bad edit and removes it on a real change", async () => {
    const preset = saveRule();
    const { panel, btn, pattern, scope, validate, remember } = setup();
    await panel.tracker.start(preset.rule, preset.scope);
    expect(btn("remember").hidden).toBe(false);
    expect(btn("remember").getAttribute("aria-pressed")).toBe("false");
    expect(remember).not.toHaveBeenCalled();
    btn("remember").click();
    expect(remember).toHaveBeenLastCalledWith(preset.id);
    validate.mockRejectedValueOnce(new Error("bad regex"));
    await panel.tracker.start({ ...preset.rule, pattern: "[" }, "new");
    expect(remember).toHaveBeenCalledOnce();
    expect(btn("remember").getAttribute("aria-pressed")).toBe("true");
    pattern.value = "new";
    scope.value = "new";
    await panel.tracker.start({ ...preset.rule, pattern: "new" }, "new");
    expect(remember).toHaveBeenLastCalledWith(undefined);
    expect(btn("remember").hidden).toBe(true);
    expect(panel.tracker.enabled).toBe(true);
  });

  it("reconciles a removed preset even if a pending replacement later fails validation", async () => {
    const preset = saveRule();
    const { panel, btn, remember, validate } = setup();
    await panel.tracker.start(preset.rule, preset.scope);
    btn("remember").click();
    let fail!: (error: Error) => void;
    validate.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    const trial = panel.tracker.start({ ...preset.rule, pattern: "[" }, "new");
    new AlertPresets(localStorage).remove(preset.id);
    panel.presetsChanged();
    fail(new Error("bad regex"));
    await trial;
    expect(panel.tracker.enabled).toBe(true);
    expect(panel.tracker.rule).toEqual(preset.rule);
    expect(remember).toHaveBeenLastCalledWith(undefined);
    expect(btn("remember").hidden).toBe(true);
  });

  it("preserves a renamed binding and never silently switches to a replacement with the same name", async () => {
    const preset = saveRule();
    const { panel, btn, el, remember } = setup();
    panel.restore(preset.id, true);
    await vi.waitFor(() => expect(panel.tracker.history.matched).toBe(2));
    panel.show();
    const book = new AlertPresets(localStorage);
    book.rename(preset.id, "新名称");
    panel.presetsChanged();
    expect(btn("remember").title).toContain("新名称");
    expect(remember).not.toHaveBeenCalled();
    book.replace(preset.id, { ...preset, scope: "new" });
    panel.presetsChanged();
    expect(remember).toHaveBeenCalledWith(undefined);
    expect(el.textContent).toContain("本次提醒继续");
    expect(panel.tracker.scope).toBe("all");
    expect(panel.tracker.history.matched).toBe(2);
  });

  it("shows unavailable preset or failed rule validation and drops the reference without scanning", async () => {
    const one = setup(), two = setup();
    const item = saveRule();
    two.validate.mockRejectedValueOnce(new Error("invalid"));
    two.panel.restore(item.id, true);
    await vi.waitFor(() => expect(two.panel.bindingError).toContain("校验失败"));
    new AlertPresets(localStorage).remove(item.id);
    one.panel.restore(item.id, true);
    expect(one.panel.bindingError).toContain("预设已更新或删除");
    for (const ui of [one, two]) {
      expect(ui.remember).toHaveBeenLastCalledWith(undefined);
      expect(ui.scan).not.toHaveBeenCalled();
      expect(ui.el.hidden).toBe(true);
      ui.panel.show();
      expect(ui.el.textContent).toContain(ui.panel.bindingError);
    }
  });

  it("does not report success after a session write fails or the selected preset disappears", async () => {
    const item = saveRule();
    const { panel, btn, remember } = setup();
    await panel.tracker.start(item.rule, item.scope);
    remember.mockReturnValueOnce(false);
    btn("remember").click();
    expect(panel.bindingError).toContain("写入失败");
    expect(btn("remember").getAttribute("aria-pressed")).toBe("false");
    const book = new AlertPresets(localStorage);
    book.remove(item.id);
    btn("remember").click();
    expect(panel.bindingError).toContain("预设已变化");
    expect(remember).toHaveBeenCalledOnce();
    expect(panel.tracker.enabled).toBe(true);
  });

  it("reports a displaced session entry or failed save and clears the status on a later success", async () => {
    const { panel, btn, remember } = setup();
    panel.restore("sample-bus", true);
    await vi.waitFor(() => expect(panel.tracker.enabled).toBe(true));
    panel.sessionStatus("full");
    expect(panel.bindingError).toContain("50");
    panel.show();
    expect(btn("remember").textContent).toContain("未保存");
    panel.sessionStatus("failed");
    expect(panel.bindingError).toContain("写入失败");
    panel.sessionStatus("saved");
    expect(panel.bindingError).toBe("");
    expect(btn("remember").textContent).toContain("✓");
    expect(remember).not.toHaveBeenCalled();
    remember.mockReturnValueOnce(false);
    btn("remember").click();
    expect(panel.bindingError).toContain("已取消恢复");
    expect(btn("remember").getAttribute("aria-pressed")).toBe("false");
    panel.sessionStatus("saved");
    expect(panel.bindingError).toBe("");
    expect(panel.tracker.enabled).toBe(true);
  });

  it("lets the user detach an example without stopping its matching rule", async () => {
    const { panel, btn, remember } = setup();
    panel.restore("sample-bus", true);
    await vi.waitFor(() => expect(panel.tracker.enabled).toBe(true));
    panel.show();
    expect(btn("remember").title).toContain("CAN 总线");
    btn("remember").click();
    expect(remember).toHaveBeenCalledWith(undefined);
    expect(panel.tracker.enabled).toBe(true);
    btn("remember").click();
    expect(remember).toHaveBeenLastCalledWith("sample-bus");
  });
});
