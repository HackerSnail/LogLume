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
});
