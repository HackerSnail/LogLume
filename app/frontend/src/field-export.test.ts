// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import { fieldExportFinish, fieldExportPrepare, IpcError, revealInFolder,
  type FieldOptions, type PreparedFields } from "./ipc";
import { openFieldExport } from "./field-export";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("./ipc", async importOriginal => ({
  ...await importOriginal<typeof import("./ipc")>(),
  fieldExportPrepare: vi.fn(), fieldExportFinish: vi.fn(), revealInFolder: vi.fn(),
}));

const prepared: PreparedFields = {
  id: 0, scanned: 80, rows: 50, parsed: 50, columns: 2, moreKeys: false,
  blank: 1, invalid: 2, malformed: 4, firstError: [9, "未匹配"],
};
const field = (name: string) => document.querySelector<HTMLInputElement>(`.field-export [name=${name}]`)!;
const text = (selector: string) => document.querySelector(".field-export " + selector)!.textContent!;
const change = (name: string, value: string) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("change", { bubbles: true }));
};
const initial: FieldOptions = { builtin: "jsonl", from: 7, to: 80, contains: "id", keys: ["id"], errorsOnly: false };
const prepare = vi.mocked(fieldExportPrepare);
const finish = vi.mocked(fieldExportFinish);

function open(options = initial) {
  const source = {
    docId: 16, name: "<a>.txt", label: "JSONL", closed: vi.fn(), current: vi.fn(() => true),
    input: vi.fn(() => ({ revision: 27, encoding: "utf8", text: "current" })),
  };
  const dialog = openFieldExport(source, options, ["id", "tag", "<b>"]);
  return { source, dialog };
}
function deferred() {
  let resolve!: (summary: PreparedFields) => void;
  prepare.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  return () => resolve(prepared);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(save).mockResolvedValue("results.csv");
  prepare.mockResolvedValue(prepared);
  finish.mockResolvedValue(undefined);
  vi.mocked(revealInFolder).mockResolvedValue(undefined);
});
afterEach(() => document.body.replaceChildren());

describe("full-range field export", () => {
  it("sends only the new selection and can separately export all bad rows", async () => {
    const { source } = open();
    expect(document.querySelector(".field-export :is(a,b)")).toBeNull();
    expect(source.input).not.toHaveBeenCalled();
    change("format","tsv");
    change("keys","tag\nid");
    field("start").click();
    await vi.waitFor(() => expect(field("start").disabled).toBe(false));
    expect(prepare.mock.calls[0][0]).toEqual({ docId: 16, input: source.input.mock.results[0].value,
      options: { ...initial, keys: ["tag", "id"] }, target: "results.csv", format: "tsv", strict: false });
    expect(finish).toHaveBeenCalledWith(0,true);
    expect(text(".fe-state")).toContain("第 9 行");
    expect(text(".fe-state")).toContain("编码异常 2 行");
    field("reveal").click();
    expect(revealInFolder).toHaveBeenCalledWith("results.csv");
    expect(field("rejected").hidden).toBe(false);
    field("rejected").click();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(2));
    expect(prepare.mock.calls[1][0].options).toEqual({ ...initial, errorsOnly: true, keys: [] });
    expect(field("rejected").hidden).toBe(true);
    field("reasonOnly").click();
    field("start").click();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(3));
    expect(prepare.mock.calls[2][0].options.keys).toEqual(["reason"]);
    expect(initial.keys).toEqual(["id"]);
    field("dismiss").click();
    expect(source.closed).toHaveBeenCalledOnce();
  });

  it("validates names, range and count before asking for a path, accepts more than 32 columns", async () => {
    const { source } = open();
    change("to", "6");
    field("start").click();
    expect(text("output")).toContain("起始行");
    change("to", "");
    const names = Array.from({ length: 257 }, (_,i) => `col${i}`);
    change("keys", names.join("\n"));
    field("start").click();
    expect(text("output")).toContain("256");
    expect(save).not.toHaveBeenCalled();
    change("keys", names.slice(0, 256).join("\n"));
    vi.mocked(save).mockResolvedValueOnce(null);
    field("start").click();
    await vi.waitFor(() => expect(field("start").disabled).toBe(false));
    expect(save).toHaveBeenCalledOnce();
    expect(source.input).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("stops even if prepare returns after the last progress event", async () => {
    open();
    const done = deferred();
    field("start").click();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    const [, progress, signal] = prepare.mock.calls[0];
    progress({ requestId: 0, bytes: 20, total: 100, scanned: 7, written: 0, discovering: true });
    expect(text(".fe-state")).toContain("发现字段");
    document.querySelector("dialog")!.dispatchEvent(new KeyboardEvent("keydown",{ key:"Escape" }));
    expect(signal.aborted).toBe(true);
    done();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(0,false));
    expect(finish).toHaveBeenCalledOnce();
    expect(text(".fe-state")).toContain("已停止");
  });

  it("discards a completed stage if the original buffer changed", async () => {
    const { source } = open();
    const done = deferred();
    field("start").click();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    source.current.mockReturnValue(false);
    done();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(0,false));
    expect(text("output")).toContain("已变化");
    expect(field("start").disabled).toBe(true);
  });

  it("rejects a stale native picker result and cannot restart a stale dialog", async () => {
    const { source, dialog } = open();
    field("start").click();
    dialog.invalidate();
    await vi.waitFor(() => expect(field("dismiss").textContent).toBe("关闭"));
    expect(prepare).not.toHaveBeenCalled();
    expect(source.input).not.toHaveBeenCalled();
    expect(field("start").disabled).toBe(true);
    expect(text("output")).toContain("已变化");
  });

  it("reports strict failures and waits for final destination checks before reporting success", async () => {
    open();
    change("policy", "strict");
    prepare.mockRejectedValueOnce(new IpcError({ code: "invalid_argument", message: "第 9 行有误" }));
    field("start").click();
    await vi.waitFor(() => expect(text("output")).toContain("第 9 行"));
    expect(prepare.mock.calls[0][0].strict).toBe(true);
    expect(finish).not.toHaveBeenCalled();
    let reject!: (err: Error) => void;
    finish.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    field("start").click();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    expect(field("dismiss").disabled).toBe(true);
    expect(text(".fe-state")).not.toContain("已导出");
    reject(new IpcError({ code: "conflict", message: "目标已变化" }));
    await vi.waitFor(() => expect(text("output")).toContain("目标已变化"));
    expect(field("reveal").hidden).toBe(true);
    expect(field("start").disabled).toBe(false);
  });
});
