// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ParserFields, parserChoices } from "./parser-fields";
import type { ParserStats } from "./ipc";

const stats: ParserStats = {
  rows: 2, lines: 4, skipped: 2, truncatedCells: 0, cancelled: false, error: null,
  fields: { from: 1, nextLine: 7, keys: ["id", "ecu.rpm", "<input>"], moreKeys: false,
    malformed: 1, firstError: 3, firstReason: "格式错误" },
};
function setup() {
  const run = vi.fn();
  const state = new ParserFields(run);
  state.select("builtin:jsonl");
  document.body.append(...state.controls);
  const warn = vi.fn();
  state.complete(stats,warn);
  const [setup, errors, prev, next] = state.controls;
  return { state, run, warn, setup, errors, prev, next };
}
afterEach(() => document.body.replaceChildren());

describe("built-in log parsers", () => {
  it("retains explicit selections and gives matching plugin extensions priority", () => {
    const sel = document.createElement("select");
    const plugin = { id: "builtin-csv", name: "External", source: "1", version: "2",
      extensions: ["CSV"], columns: [{ key: "id", label: "Id" }] };
    for (const [file,expectId] of [["csv","csv"],["tsv","csv"],["jsonl","jsonl"],["ndjson","jsonl"],["txt","auto"]]) {
      parserChoices(sel, [], file);
      expect(sel.value).toBe("builtin:" + expectId);
    }
    parserChoices(sel,[plugin],"csv");
    expect(sel.value).toBe("builtin-csv");
    parserChoices(sel,[plugin],"csv","builtin:csv");
    expect(sel.value).toBe("builtin:csv");
    parserChoices(sel,[],"log","no-longer-installed");
    expect(sel.value).toBe("builtin:auto");
  });

  it("pages only by original row and resets the request on source change", () => {
    const { state, run, next, prev, errors, warn } = setup();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("第 3 行"));
    next.click();
    expect(state.request?.from).toBe(7);
    expect(state.request?.prior).toEqual(["id", "ecu.rpm", "<input>"]);
    state.setBusy(true);
    prev.click();
    expect(run).toHaveBeenCalledOnce();
    state.setBusy(false);
    prev.click();
    expect(state.request?.from).toBe(1);
    state.complete(stats, warn);
    errors.click();
    expect(state.request?.errorsOnly).toBe(true);
    expect(errors.textContent).toBe("返回结果");
    state.select("builtin:auto");
    expect(state.request).toMatchObject({ keys: [], errorsOnly: false, from: 1 });
    expect(next.hidden && prev.hidden && errors.hidden).toBe(true);
    state.select("other");
    expect(state.request).toBeUndefined();
    expect(state.controls.every(b => b.hidden)).toBe(true);
  });

  it("edits columns in click order, validates duplicate keys and ignores a stale dialog", () => {
    const { setup: open, state, run } = setup();
    open.click();
    const form = document.querySelector("form")!;
    const buttons = form.querySelectorAll<HTMLButtonElement>(".field-names button");
    expect(buttons[2].textContent).toBe("<input>");
    expect(buttons[2].children).toHaveLength(0);
    buttons[1].click();
    form.querySelector<HTMLButtonElement>(".field-names button")!.click();
    const keys = form.querySelector("textarea")!;
    expect(keys.value).toBe("ecu.rpm\nid");
    keys.value += "\nid";
    form.requestSubmit();
    expect(form.querySelector("output")?.textContent).toContain("不重复");
    expect(run).not.toHaveBeenCalled();
    keys.value = "ecu.rpm\nid";
    form.querySelector<HTMLInputElement>("input[name=from]")!.value = "27";
    form.requestSubmit();
    expect(state.request).toMatchObject({ from: 27, keys: ["ecu.rpm","id"] });
    expect(run).toHaveBeenCalledOnce();
    open.click();
    state.select("builtin:text");
    document.querySelector("form")!.requestSubmit();
    expect(run).toHaveBeenCalledOnce();
    expect(state.request?.keys).toEqual([]);
  });

  it("limits error inspection to its page and restores previous/next navigation", () => {
    const { state, errors, next, prev, warn } = setup();
    next.click();
    state.complete({ ...stats, lines: 12, fields: { ...stats.fields!, from: 7, nextLine: 13 } }, warn);
    errors.click();
    expect(state.request).toMatchObject({ from: 7, to: 12, errorsOnly: true });
    expect(prev.hidden).toBe(true);
    state.complete({ ...stats, lines: 12, fields: { ...stats.fields!, from: 7, nextLine: null } }, warn);
    errors.click();
    expect(state.request).toMatchObject({ from: 7, to: null, errorsOnly: false });
    expect(prev.hidden).toBe(false);
    prev.click();
    expect(state.request?.from).toBe(1);
  });

  it("exports the original range from later pages and temporary error inspection", () => {
    const all = vi.fn(), run = vi.fn();
    const state = new ParserFields(run, undefined, all);
    const [settings, errors, , next, , full] = state.controls;
    state.select("builtin:jsonl");
    document.body.append(...state.controls);
    settings.click();
    const form = document.querySelector("form")!;
    form.querySelector<HTMLInputElement>("[name=from]")!.value = "3";
    form.querySelector<HTMLInputElement>("[name=to]")!.value = "44";
    form.requestSubmit();
    state.complete(stats, vi.fn());
    next.click();
    state.complete({ ...stats, fields: { ...stats.fields!, from: 7, nextLine: 12 } }, vi.fn());
    full.click();
    expect(all.mock.calls[0][0]).toMatchObject({ from: 3, to: 44, prior: [], keys: [], errorsOnly: false });
    errors.click();
    expect(state.request).toMatchObject({ from: 7, to: 11 });
    full.click();
    expect(all.mock.calls[1][0]).toMatchObject({ from: 3, to: 44, prior: [], errorsOnly: true });
    state.setBusy(true);
    full.click();
    expect(all).toHaveBeenCalledTimes(2);
    state.setBusy(false);
    for (const key of ["builtin:csv", "external", "builtin:regex"]) {
      state.select(key);
      expect(full.hidden).toBe(true);
    }
    state.select("builtin:text");
    expect(full.hidden).toBe(false);
  });

  it("applies only the active custom rule and checks column names before parsing", () => {
    const edit = vi.fn(), run = vi.fn();
    const state = new ParserFields(run,edit);
    state.select("builtin:regex");
    state.openPattern();
    expect(edit).toHaveBeenCalledOnce();
    const pattern = "(?<x>.*)";
    edit.mock.calls[0][1](pattern,true,["x"],true,() => true);
    const form = document.querySelector("form")!;
    form.querySelector("textarea")!.value = "unknown";
    form.requestSubmit();
    expect(form.querySelector("output")?.textContent).toContain("未找到命名组");
    expect(run).not.toHaveBeenCalled();
    form.querySelector("textarea")!.value = "x";
    form.requestSubmit();
    expect(state.request).toMatchObject({ builtin: "regex", keys: ["x"], pattern, ignoreCase: true });
    expect(run).toHaveBeenCalledOnce();
    state.openPattern();
    state.select("builtin:jsonl");
    edit.mock.calls[1][1]("(?<other>.)",false,["other"],false,() => true);
    expect(run).toHaveBeenCalledOnce();
    expect(state.request?.pattern).toBeUndefined();
    state.select("builtin:regex");
    expect(state.request).toMatchObject({ keys: [], pattern, ignoreCase: true });
  });
});
