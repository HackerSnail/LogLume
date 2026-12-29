// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { MonitorOverview } from "./monitor-overview";
import { AlertPresets } from "./alert-presets";
import type { MonitorEntry } from "./monitor-report";

function log(id: number, active = false): MonitorEntry {
  return { id, path: `/log/分组${id}/app.log`, active, size: 400, mode: "follow", lines: 12, encoding: "UTF-8", modified: 1234,
    alerts: { rule: { mode: "error", pattern: "", word: false, caseSensitive: false },
      rows: id === 0 ? [] : [{ text: "ERROR <img>", column: 1, mark: [0, 5], length: 5, level: "error", line: id }],
      matched: id, skipped: 0, invalid: false, scanning: false },
  };
}
function setup(logs = [log(0), log(1, true), log(2)]) {
  vi.useFakeTimers();
  const read = vi.fn(() => logs);
  const go = vi.fn(), add = vi.fn(), batch = vi.fn(() => "已更新日志");
  const start = vi.fn((_remember: boolean) => "已启用提醒");
  const prepare = vi.fn<import("./monitor-batch").PrepareAlerts>(async () => start);
  const copy = vi.fn(async (_text: string) => {});
  const save = vi.fn(async (_text: string) => "all.tsv");
  const view = new MonitorOverview({ read, go, add, batch, prepare, copy, export: save });
  view.open();
  const el = view.root;
  const btn = (name: string) => el.querySelector<HTMLButtonElement>(`[data-mo="${name}"]`)!;
  const list = el.querySelector<HTMLElement>(".mo-list")!;
  const input = el.querySelector<HTMLInputElement>("input")!;
  const filter = el.querySelector<HTMLSelectElement>(".mo-filter")!;
  const order = el.querySelector<HTMLSelectElement>(".mo-order")!;
  const set = (control: HTMLSelectElement | HTMLInputElement, value: string) => {
    control.value = value;
    control.dispatchEvent(new Event(control === input ? "input" : "change"));
  };
  const key = (target: HTMLElement, key: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
  const tick = () => vi.advanceTimersByTime(800);
  const selected = () => list.querySelector<HTMLElement>('[aria-selected="true"]');
  return { logs, read, go, add, batch, prepare, start, copy, save, view, el, btn, list, input, filter, order, set, key, tick, selected };
}

afterEach(() => {
  document.querySelector("dialog")?.dispatchEvent(new Event("cancel"));
  localStorage.clear();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("monitor overview", () => {
  it("opens from an empty workspace and disposes polling on add or close", () => {
    const { el, add, btn, read, tick } = setup([]);
    expect(el.textContent).toContain("还没有监控日志");
    for (const key of ["copy", "export", "open", "follow", "latest", "change", "alerts"]) expect(btn(key).disabled).toBe(true);
    btn("add").click();
    tick();
    expect(read).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledOnce();
    expect(el.isConnected).toBe(false);
  });

  it("preserves active identity, focus and DOM rows when counts and sort order change", () => {
    const { logs, el, list, input, order, set, tick, selected, key, go } = setup();
    expect(document.activeElement).toBe(input);
    const initial = selected()!;
    expect(el.querySelector("img")).toBeNull();
    expect(el.querySelector(".mo-detail")!.textContent).toContain("分组1");
    set(order, "hits");
    key(input, "ArrowDown");
    expect(document.activeElement).toBe(list);
    logs[1].alerts!.matched += 5;
    tick();
    expect(selected()).toBe(initial);
    expect(list.firstChild).toBe(initial);
    expect(list.getAttribute("aria-activedescendant")).toBe(initial.id);
    expect(document.activeElement).toBe(list);
    key(list, "End");
    key(list, "ArrowUp");
    expect(selected()?.dataset.id).toBe("2");
    key(list, "Home");
    key(list, "ArrowDown");
    key(list, "Enter");
    expect(go).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }), "open");
    expect(el.isConnected).toBe(false);
  });

  it("never switches actions silently to a different log when a filter match expires", () => {
    const { logs, filter, tick, set, btn, selected, list, go } = setup();
    set(filter, "hits");
    logs[1].alerts = undefined;
    tick(); tick();
    expect(selected()).toBeNull();
    expect(btn("open").disabled).toBe(true);
    btn("open").click();
    expect(go).not.toHaveBeenCalled();
    (list.firstChild as HTMLElement).click();
    btn("alerts").click();
    expect(go).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }), "alerts");
  });

  it("limits a batch to the reviewed paths and keeps manual, unmatched and unfinished logs untouched", () => {
    const { logs, batch, set, filter, btn, tick, el } = setup([log(0), log(1), log(2), log(3), log(4), log(5)]);
    logs[2].mode = "paused";
    logs[3].mode = "browse";
    logs[4].indexing = true;
    tick();
    set(filter, "hits");
    btn("batch").click();
    const dialog = document.querySelector("dialog.monitor-batch")!;
    const rows = () => Array.from(dialog.querySelectorAll<HTMLInputElement>(".mb-logs input"));
    const all = dialog.querySelector<HTMLInputElement>(".mb-toggle input")!;
    const ok = dialog.querySelector<HTMLButtonElement>('[data-mb="apply"]')!;
    expect(rows().map(input => input.checked)).toEqual([true, false, false, false, true]);
    expect(rows()[2].disabled).toBe(true);
    all.click();
    expect(ok.disabled).toBe(true);
    rows()[4].click();
    expect(all.indeterminate).toBe(true);
    logs.push(log(6));
    tick();
    expect(rows()).toHaveLength(5);
    ok.click();
    expect(batch).toHaveBeenCalledWith([expect.objectContaining({ id: 5 })], "pause");
    expect(dialog.isConnected).toBe(false);
    expect(el.querySelector(".mo-feedback")?.textContent).toContain("已更新");
    btn("batch").click();
    const next = document.querySelector("dialog.monitor-batch")!;
    set(next.querySelector("select")!, "resume");
    next.querySelector<HTMLButtonElement>('[data-mb="apply"]')!.click();
    expect(batch).toHaveBeenLastCalledWith([expect.objectContaining({ id: 2 })], "resume");
  });

  it("reviews a preset, skips configured or unavailable logs and keeps restoration opt-in", async () => {
    const logs = Array.from({ length: 7 }, (_, i) => log(i));
    for (const log of logs.slice(1)) log.alerts = undefined;
    logs[1].batchBlock = "保留面板设置";
    logs[2].problem = "missing";
    logs[3].restoring = true;
    logs[4].indexing = true;
    logs[5].mode = "browse";
    const { btn, set, prepare, start } = setup(logs);
    btn("batch").click();
    const dlg = document.querySelector(".monitor-batch")!;
    set(dlg.querySelector("select")!, "alerts");
    const ok = dlg.querySelector<HTMLButtonElement>('[data-mb="apply"]')!;
    expect(ok.disabled).toBe(true);
    set(dlg.querySelector(".mb-settings select")!, "sample-timeout");
    expect(dlg.querySelector(".mb-settings small")!.textContent).toContain("1,000");
    expect(dlg.querySelector(".mb-settings code")!.textContent).toContain("超时");
    expect(ok.textContent).toBe("启用 2 份");
    ok.click();
    expect(ok.disabled).toBe(true);
    expect(prepare.mock.calls[0][0].map(r => r.id)).toEqual([5, 6]);
    await Promise.resolve();
    expect(start).toHaveBeenCalledWith(false);
    expect(dlg.isConnected).toBe(false);
  });

  it("never starts a cancelled or replaced preset, and lets the user retry after a failed check", async () => {
    const book = new AlertPresets(localStorage);
    const preset = book.add("范围一", {
      scope: "new", rule: { mode: "literal", pattern: "<img>", word: false, caseSensitive: true },
    });
    const { btn, set, prepare, start } = setup([{ ...log(1), alerts: undefined }]);
    btn("batch").click();
    const dlg = document.querySelector(".monitor-batch")!;
    set(dlg.querySelector("select")!, "alerts");
    const input = dlg.querySelector<HTMLSelectElement>(".mb-settings select")!;
    set(input, preset.id);
    expect(dlg.querySelector("img")).toBeNull();
    expect(dlg.querySelector("code")?.textContent).toBe("<img>");
    const ok = dlg.querySelector<HTMLButtonElement>('[data-mb="apply"]')!;
    prepare.mockRejectedValueOnce(new Error("校验失败"));
    ok.click();
    await Promise.resolve();
    expect(dlg.querySelector(".mb-error")?.textContent).toBe("校验失败");
    expect(ok.disabled).toBe(false);
    ok.click();
    book.remove(preset.id);
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    expect(dlg.querySelector(".mb-error")?.textContent).toContain("已在别处更改");
    set(input, "sample-bus");
    ok.click();
    dlg.dispatchEvent(new Event("cancel"));
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
  });

  it("cancels a batch without applying changes and disallows batch edits on a frozen copy", () => {
    const { btn, view, batch } = setup();
    btn("freeze").click();
    expect(btn("batch").disabled).toBe(true);
    btn("freeze").click();
    btn("batch").click();
    document.querySelector("dialog.monitor-batch")!.dispatchEvent(new Event("cancel"));
    expect(view.root.isConnected).toBe(true);
    expect(document.querySelector("dialog.monitor-batch")).toBeNull();
    btn("batch").click();
    view.close();
    expect(document.querySelector("dialog")).toBeNull();
    expect(batch).not.toHaveBeenCalled();
  });

  it("freezes previews independently of background activity and rejects replaced hits", async () => {
    const { logs, el, btn, tick, go, read, save } = setup();
    btn("freeze").click();
    const old = logs[1].alerts!;
    old.rows = [{ ...old.rows[0], text: "replacement" }];
    tick();
    expect(read).toHaveBeenCalledOnce();
    btn("export").click();
    await Promise.resolve();
    expect(save.mock.calls[0][0]).not.toContain("replacement");
    btn("latest").click();
    expect(el.isConnected).toBe(true);
    expect(go).not.toHaveBeenCalled();
    expect(el.querySelector(".mo-feedback")?.textContent).toContain("已变化");
    btn("freeze").click();
    btn("latest").click();
    expect(go).toHaveBeenCalledWith(expect.objectContaining({ latest: old.rows[0] }), "latest");
  });

  it("rejects a different rotation even when the first changed line number is identical", () => {
    const entry = log(4);
    entry.mode = "paused";
    entry.changes = { first: 3, added: 1, bytes: 9 };
    const { btn, tick, go } = setup([entry]);
    entry.changes = { ...entry.changes };
    btn("change").click();
    expect(go).not.toHaveBeenCalled();
    tick();
    entry.changes.added++;
    btn("change").click();
    expect(go).toHaveBeenCalledWith(expect.objectContaining({ id: 4 }), "change");
  });

  it("limits copies and exports to the visible logs and reports failures without closing", async () => {
    const { el, input, btn, set, copy, save } = setup();
    set(input, "missing");
    expect(btn("export").disabled).toBe(true);
    btn("reset").click();
    set(input, "分组2");
    btn("copy").click();
    await Promise.resolve();
    expect(copy.mock.calls[0][0].split("\r\n")).toHaveLength(2);
    expect(copy.mock.calls[0][0]).toContain("/log/分组2/app.log");
    save.mockRejectedValueOnce({ zh: "不能覆盖已打开的文档" });
    btn("export").click();
    expect(btn("copy").disabled).toBe(true);
    await Promise.resolve();
    expect(el.querySelector(".mo-feedback")?.textContent).toContain("不能覆盖");
    expect(btn("copy").disabled).toBe(false);
    btn("export").click();
    await Promise.resolve();
    expect(save.mock.calls[1][0].split("\r\n")).toHaveLength(2);
    expect(el.querySelector(".mo-feedback")?.textContent).toContain("all.tsv");
    btn("close").click();
    expect(el.isConnected).toBe(false);
  });
});
