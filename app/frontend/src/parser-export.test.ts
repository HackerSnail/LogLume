import { beforeEach, describe, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import { call } from "./ipc";
import { exportBatches, exportParser } from "./parser-export";
import type { ParserResult } from "./parser-results";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("./ipc", () => ({ call: vi.fn() }));
const send = vi.mocked(call);
const source = { docId: 7, revision: 42, name: "drive.asc" };
const data = (length = 5): ParserResult => ({
  rows: Array.from({ length }, (_, i) => ({ line: i + 3, cells: [String(i)] })),
  columns: [{ label: "电流", key: "current" }], markedCount: 0, marked: new Uint8Array(length),
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(save).mockResolvedValue("metrics.csv");
  send.mockResolvedValue(undefined).mockResolvedValueOnce(400);
});

describe("streaming parser export", () => {
  it("bounds count and text per batch, including large cells", () => {
    expect([...exportBatches(data(4097))].map(r => r.length)).toEqual([2048,2048,1]);
    const many = data(301);
    for (const r of many.rows) r.cells[0] = "温".repeat(4096);
    expect([...exportBatches(many)].map(r => r.length)).toEqual([128,128,45]);
  });

  it("pads sparse rows with columns discovered later without modifying the grid", () => {
    const sparse = data(2);
    sparse.columns = [...sparse.columns, { key: "late", label: "末尾字段" }];
    sparse.rows[1].cells.push("val");
    expect([...exportBatches(sparse)][0]).toEqual([
      { line: 3, cells: ["0", ""] }, { line: 4, cells: ["1", "val"] },
    ]);
    expect(sparse.rows[0].cells).toEqual(["0"]);
  });

  it("checks delivery before requesting publication in display order", async () => {
    const controller = new AbortController();
    const rows = data(4500);
    send.mockResolvedValueOnce(2048).mockResolvedValueOnce(4096).mockResolvedValueOnce(4500).mockResolvedValueOnce(4500);
    const progress = vi.fn();
    await expect(exportParser(rows,source,"csv",controller.signal,progress)).resolves.toEqual(4500);
    expect(send.mock.calls[0]).toEqual(["parser_export_begin", { request: {
      source: { kind: "document", docId: 7, revision: 42 }, target: "metrics.csv", count: 4500, format: "csv", columns: rows.columns,
    } }]);
    expect(send.mock.calls[3]).toEqual(["parser_export_rows",{ id:400,offset:4096,rows:rows.rows.slice(4096) }]);
    expect(send.mock.calls[4]).toEqual(["parser_export_finish",{ id: 400 }]);
    expect(progress.mock.calls).toEqual([[2048,false],[4096,false],[4500,false],[4500,true]]);
  });

  it("sends only checked rows and never publishes after an incomplete acknowledgment", async () => {
    const rows = data(5);
    rows.order = new Uint32Array([3,2,0]);
    rows.marked[0] = rows.marked[3] = 1;
    rows.markedCount = 2;
    send.mockResolvedValueOnce(1);
    await expect(exportParser(rows,source,"jsonl",new AbortController().signal,vi.fn())).rejects.toThrow("不完整");
    expect(send.mock.calls[1]).toEqual(["parser_export_rows",{ id:400,offset:0,rows:[rows.rows[3],rows.rows[0]] }]);
    expect(send.mock.calls[2]).toEqual(["parser_export_abort",{ id:400 }]);
  });

  it("drops staged data on cancellation, including after the last batch", async () => {
    const controller = new AbortController();
    send.mockResolvedValueOnce(5);
    await expect(exportParser(data(),source,"tsv",controller.signal,() => controller.abort())).rejects.toMatchObject({ name:"AbortError" });
    expect(send.mock.calls[2]).toEqual(["parser_export_abort",{ id: 400 }]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("doesn't stage a file on native dialog cancellation", async () => {
    vi.mocked(save).mockResolvedValueOnce(null);
    expect(await exportParser(data(),source,"csv",new AbortController().signal,vi.fn())).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
