import { beforeEach, describe, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import { call, type FrameJson } from "./ipc";
import { CanViewIndex } from "./canseries";
import { readCounter, scanCounter } from "./can-counter";
import { counterColumns, exportCounter } from "./can-counter-export";
import { scanLimits } from "./can-limits";
import { excursionColumns, excursionPageText, excursionRow, excursionText, exportExcursions } from "./can-limit-export";
import { collectGroup, readValues, timeDelta } from "./can-trace-data";
import { exportTrace, traceColumns, traceRows, traceText, type TraceRange } from "./can-trace-export";

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("./ipc", () => ({ call: vi.fn() }));
const send = vi.mocked(call);
const signal = new AbortController().signal;
const file = { name: "CAN.blf", source: { kind: "blf" as const, path: "/logs/CAN.blf" } };

function frame(n: number): FrameJson {
  return {
    lineNumber: n * 2 + 3, channel: 1, timestampMs: n + .375, canId: 0x123, canIdHex: "0x123",
    dlc: 2, dataHex: "CAFE", isRemote: false, isFd: false, errorFrame: false, signals: [],
  };
}

async function range(frames: FrameJson[], key: string): Promise<TraceRange> {
  const index = new CanViewIndex({});
  index.appendFrom(frames);
  const group = await collectGroup({ index, count: frames.length, lastIndex: frames.length - 1, selected: 0 }, signal);
  const field = group.channels.find(c => c.key === key)!;
  const values = await readValues(group, field, signal);
  return { group, field, values, span: { lo: 0, hi: frames.length - 1 } };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(save).mockResolvedValue("/logs/chart.csv");
  send.mockResolvedValue(undefined).mockResolvedValueOnce(300);
});

describe("CAN trace exports", () => {
  it("keeps missing samples and exact IEEE bits with a reference outside the interval", async () => {
    const s = { name: "X", unit: "V", physical: 7, raw: 0, dbcIndex: 5 };
    const data = await range([{ ...frame(0), signals: [s] }, frame(1),
      { ...frame(2), signals: [{ ...s, raw: 18442240474082181120, rawExact: "18442240474082181120",
        physical: null, floatType: "f64", rawFloat: "-inf" }] },
      { ...frame(3), signals: [{ ...s, physical: 9, raw: 2 ** 64, rawExact: "18446744073709551615", enumText: "MAX" }] },
    ], "s5");
    data.span = { lo: 1, hi: 3 };
    data.pin = 0;
    const rows = [...traceRows(data)];
    expect(rows.map(r => r.line)).toEqual([5, 7, 9]);
    expect(rows.every(r => r.cells.length === traceColumns(data).length)).toBe(true);
    expect(rows[0].cells.slice(9)).toEqual(["", "V", "缺少信号", "6", "", "", "", "1", "1", ""]);
    expect(rows[1].cells.slice(9)).toEqual(["", "V", "-inf", "6", "-inf", "0xFFF0000000000000", "", "1", "2", ""]);
    expect(rows[2].cells.slice(9)).toEqual(["9", "V", "", "6", "18446744073709551615", "", "MAX", "1", "3", "2"]);
  });

  it("distinguishes missing codes, mapped empty labels and signals without a table", async () => {
    const s = { name: "State", unit: "", raw: 1, physical: 42 };
    const data = await range([
      { ...frame(0), signals: [{ ...s, enumText: "" }] },
      { ...frame(1), signals: [{ ...s, enumMissing: true }] },
      { ...frame(2), signals: [s] },
    ], "s0");
    const status = traceColumns(data).findIndex(c => c.key === "status");
    expect([...traceRows(data)].map(row => row.cells[status])).toEqual(["枚举空文本", "枚举未定义", ""]);
  });

  it("joins paired signals by frame offset and preserves sparse definitions and independent gaps", async () => {
    const t = { name: "Temp", unit: "°C", physical: -4, raw: 1, dbcIndex: 0 };
    const b = { name: "Temp", unit: "=V", physical: 8, raw: 2, dbcIndex: 3 };
    const data = await range([
      { ...frame(0), signals: [t, b] },
      { ...frame(1), signals: [{ ...b, raw: 2 ** 64, rawExact: "18446744073709551615", physical: 17, enumText: "Max" }] },
      { ...frame(2), signals: [{ ...t, physical: 3 }] },
      { ...frame(3), signals: [t, { ...b, physical: null, floatType: "f32", raw: 0x7f800000, rawFloat: "inf" }] },
    ], "s0");
    const field = data.group.channels.find(c => c.key === "s3")!;
    data.compare = { field, values: await readValues(data.group, field, signal) };
    data.pin = 0;
    data.span = { lo: 1, hi: 3 };
    const columns = traceColumns(data);
    expect(new Set(columns.map(c => c.key)).size).toBe(columns.length);
    const rows = [...traceRows(data)].map(r => {
      expect(r.cells.length).toBe(columns.length);
      return Object.fromEntries(columns.map(({ key }, i) => [key, r.cells[i]]));
    });
    expect(rows[0]).toMatchObject({ index: "2", value: "", status: "缺少信号", definition: "1", deltaValue: "",
      compareReading: "Temp（定义 4）", compareValue: "17", compareUnit: "=V", compareDefinition: "4",
      compareRaw: "18446744073709551615", compareLabel: "Max", compareDeltaValue: "9", reference: "1", deltaTime: "1" });
    expect(rows[1]).toMatchObject({ value: "3", deltaValue: "7", compareStatus: "缺少信号",
      compareValue: "", compareRaw: "", compareDefinition: "4", compareDeltaValue: "" });
    expect(rows[2]).toMatchObject({ compareRaw: "inf", compareStatus: "inf", compareBits: "0x7F800000" });
    const text = traceText(data, 1, true).split("\n").map(line => line.split("\t"));
    expect(text[0]).toEqual(["帧号", ...columns.map(c => c.label)]);
    expect(text.map(r => r[0])).toEqual(["帧号", "3", "5"]);
    expect(text[2]).toContain("'=V");
    expect(text[2][text[2].length - 1]).toBe("9");
    expect(traceText(data, 0, false).split("\n")).toHaveLength(2);
  });

  it("exports a second byte or interval without inventing DBC columns or changing the primary schema", async () => {
    const data = await range([frame(1), frame(2)], "b1");
    const before = traceColumns(data);
    const field = data.group.channels.find(c => c.key === "interval")!;
    data.compare = { field, values: await readValues(data.group, field, signal) };
    const columns = traceColumns(data);
    expect(columns.slice(0, before.length)).toEqual(before);
    expect(columns.slice(before.length).map(c => c.label)).toEqual(["对照读数", "对照值", "对照单位", "对照状态"]);
    expect([...traceRows(data)].map(r => r.cells.slice(-4))).toEqual([
      ["相邻帧间隔", "", "ms", "间隔不可用"], ["相邻帧间隔", "1", "ms", ""],
    ]);
    send.mockResolvedValueOnce(2).mockResolvedValueOnce(2);
    await expect(exportTrace(file, data, "csv", signal, vi.fn())).resolves.toBe(2);
    expect(send.mock.calls[0][1]).toMatchObject({ request: { count: 2, columns } });
    expect(vi.mocked(save).mock.calls[0][0]?.defaultPath).toBe("CAN.blf-CAN1-0x123-b1-interval-1-2.csv");
  });

  it("sends every frame in a dense range with bounded batches, never just pixel extrema", async () => {
    const data = await range(Array.from({ length: 5000 }, (_, i) => frame(i)), "b1");
    send.mockResolvedValueOnce(2048).mockResolvedValueOnce(4096).mockResolvedValueOnce(5000).mockResolvedValueOnce(5000);
    const progress = vi.fn();
    await expect(exportTrace(file, data, "csv", signal, progress)).resolves.toBe(5000);
    expect(send.mock.calls[0]).toEqual(["parser_export_begin", { request: {
      source: file.source, format: "csv", trace: true, columns: traceColumns(data), count: 5000, target: "/logs/chart.csv",
    } }]);
    expect(send.mock.calls[3][1]).toMatchObject({ id: 300, offset: 4096 });
    expect(send.mock.calls[4]).toEqual(["parser_export_finish", { id: 300 }]);
    expect(progress.mock.calls[progress.mock.calls.length - 1]).toEqual([5000, true]);
    expect(vi.mocked(save).mock.calls[0][0]?.defaultPath).toBe("CAN.blf-CAN1-0x123-b1-1-5000.csv");
    const first = [...traceRows({ ...data, span: { lo: 0, hi: 0 } })][0];
    expect(first.cells).toEqual(["1", "0.375", "1", "0x123", "CAN", "", "2", "CAFE", "字节 1", "254", "", ""]);
  });

  it("cancels mid-stream without asking the shell to publish", async () => {
    const data = await range(Array.from({ length: 2500 }, (_, i) => frame(i)), "dlc");
    const controller = new AbortController();
    send.mockResolvedValueOnce(2048);
    await expect(exportTrace(file, data, "tsv", controller.signal, () => controller.abort()))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(send.mock.calls.map(c => c[0])).toEqual(["parser_export_begin", "parser_export_rows", "parser_export_abort"]);
  });

  it("subtracts nanosecond timestamps cleanly without rounding away finer stamps", () => {
    expect(timeDelta(1001.001, 1001)).toBe(.001);
    expect(timeDelta(-12.001, -12.002)).toBe(.001);
    expect(timeDelta(0, 1e-15)).toBe(-1e-15);
    expect(timeDelta(undefined, 1)).toBeNaN();
  });
});

describe("CAN excursion exports", () => {
  it("preserves distinct BLF episodes across pages and bounded IPC batches", async () => {
    const data = await range(Array.from({ length: 5000 }, (_, i) => ({
      ...frame(i), dataHex: i % 2 ? "FFFE" : "00FE",
    })), "b0");
    const report = await scanLimits(data, { lower: 1, upper: 254 }, signal);
    send.mockResolvedValueOnce(2048).mockResolvedValueOnce(4096).mockResolvedValueOnce(5000).mockResolvedValueOnce(5000);
    const progress = vi.fn();
    await expect(exportExcursions(file, report, "tsv", signal, progress)).resolves.toBe(5000);
    expect(send.mock.calls[0]).toEqual(["parser_export_begin", { request: {
      source: file.source, format: "tsv", trace: true, columns: excursionColumns(true), count: 5000, target: "/logs/chart.csv",
    } }]);
    expect(vi.mocked(save).mock.calls[0][0]?.defaultPath).toBe("CAN.blf-CAN1-0x123-b0-越界-1-5000.tsv");
    expect(send.mock.calls[2][1]).toMatchObject({ id: 300, offset: 2048 });
    expect(send.mock.calls[3][1]).toMatchObject({ id: 300, offset: 4096 });
    const { rows } = send.mock.calls[3][1] as { rows: { line: number; cells: string[] }[] };
    expect(rows).toHaveLength(904);
    const last = rows[903];
    expect(last.line).toBe(10001);
    expect(last.cells).toHaveLength(excursionColumns(true).length);
    expect(last.cells.slice(0, 3)).toEqual(["10001", "10001", "5000"]);
    expect(last.cells.slice(10)).toEqual(["1", "254", "高于上限", "1", "5000", "5000", "5000",
      "4999.375", "4999.375", "0", "", "255", "4999.375", "FFFE", "1", "5000"]);
    expect(send.mock.calls[4]).toEqual(["parser_export_finish", { id: 300 }]);
    expect(progress.mock.calls).toEqual([[2048, false], [4096, false], [5000, false], [5000, true]]);
  });

  it("labels text lines, keeps missing clocks blank and protects pasted spreadsheet cells", async () => {
    const s = { name: "X", unit: "V", physical: -3, raw: 1, dbcIndex: 5 };
    const data = await range([{ ...frame(0), signals: [s], msgName: "=2\t+\n3", timestampMs: undefined }], "s5");
    const report = await scanLimits(data, { lower: -1 }, signal);
    const row = excursionRow(report, 0);
    expect(row.cells.slice(8, 14)).toEqual(["6", "V", "-1", "", "低于下限", "1"]);
    expect(row.cells.slice(17, 24)).toEqual(["", "", "", "缺少时间戳", "-3", "", "CAFE"]);
    const lines = excursionText(report, 0, false).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^起始行号\t结束行号\t极值行号\t/);
    expect(lines[1]).toContain("\t'=2 + 3\t");
    expect(lines[1]).toContain("\t-3\t\tCAFE\t");
    expect(excursionText(report, 0, true)).toMatch(/^起始帧号\t结束帧号\t极值帧号\t/);
  });

  it("exports only accepted runs and appends the active criteria to the file and clipboard", async () => {
    const data = await range([0, 2, 3, 4, 18, 19, 20, 21, 22].map(i => frame(i)), "dlc");
    const limits = { lower: 3, minFrames: 3, minMs: 0, maxGapMs: 1 };
    const report = await scanLimits(data, limits, signal);
    expect(report).toMatchObject({ count: 2, below: 8, excluded: 1, splits: 2 });
    const header = excursionColumns(true, limits);
    expect(header.slice(-3).map(c => c.key)).toEqual(["minFrames", "minMs", "maxGapMs"]);
    const lines = excursionText(report, 0, true).split("\n");
    expect(lines[0].split("\t").slice(-3)).toEqual(["最少连续帧数", "最短跨度 (ms)", "最大间隔 (ms)"]);
    expect(lines[1].split("\t").slice(-3)).toEqual(["3", "0", "1"]);
    send.mockResolvedValueOnce(2).mockResolvedValueOnce(2);
    await expect(exportExcursions(file, report, "csv", signal, vi.fn())).resolves.toBe(2);
    expect(send.mock.calls[0][1]).toMatchObject({ request: { columns: header, count: 2 } });
    const { rows } = send.mock.calls[1][1] as { rows: { line: number; cells: string[] }[] };
    expect(rows.map(r => r.line)).toEqual([7, 39]);
    expect(rows.map(r => r.cells[2])).toEqual(["1", "2"]);
    expect(rows.every(r => r.cells.length === header.length)).toBe(true);
    expect(rows[1].cells.slice(-3)).toEqual(["3", "0", "1"]);
    const partial = await scanLimits(data, { lower: 3, minFrames: 2 }, signal);
    expect(excursionRow(partial, 0).cells.slice(-3)).toEqual(["2", "", ""]);
  });

  it("writes every ranked match in order with original ordinals and excess, independently of the current page", async () => {
    const data = await range(Array.from({ length: 5001 }, (_, i) => ({
      ...frame(i), dataHex: i % 2 ? "FFFE" : "00FE",
    })), "b0");
    const report = await scanLimits(data, { lower: 3, upper: 254, minFrames: 1 }, signal);
    const count = 2501;
    const indices = Uint32Array.from({ length: count }, (_, i) => 5000 - i * 2);
    const order = { count, frames: count, indices };
    send.mockResolvedValueOnce(2048).mockResolvedValueOnce(count).mockResolvedValueOnce(count);
    await expect(exportExcursions(file, report, "csv", signal, vi.fn(), order)).resolves.toBe(count);
    expect(send.mock.calls[0][1]).toMatchObject({ request: { count, format: "csv" } });
    expect(vi.mocked(save).mock.calls[0][0]?.defaultPath).toBe("CAN.blf-CAN1-0x123-b0-越界列表-1-5001.csv");
    const batches = send.mock.calls.slice(1, 3).map(c => (c[1] as { rows: { line: number; cells: string[] }[] }).rows);
    expect(batches.map(b => b.length)).toEqual([2048, 453]);
    const rows = batches.flat();
    expect(rows.map(row => row.cells[2])).toEqual(Array.from(indices, i => String(i + 1)));
    const page = excursionPageText(report, Array.from(indices.slice(0, 50)), true).split("\n").map(r => r.split("\t"));
    expect(page[0].slice(-2)).toEqual(["最大间隔 (ms)", "超限幅度"]);
    expect(page[1].slice(-4)).toEqual(["1", "", "", "3"]);
    expect(page.slice(1)).toEqual(rows.slice(0, 50).map(row => [String(row.line), ...row.cells]));
    expect(excursionText(report, 0, true)).not.toContain("超限幅度");
  });

  it("aborts an excursion export before publishing any partial document report", async () => {
    const data = await range([frame(0), frame(1)], "dlc");
    const report = await scanLimits(data, { upper: 1 }, signal);
    const source = { kind: "document" as const, docId: 9, revision: 12 };
    const controller = new AbortController();
    send.mockResolvedValueOnce(1);
    await expect(exportExcursions({ source, name: "a.log" }, report, "csv", controller.signal, () => controller.abort()))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(send.mock.calls[0][1]).toMatchObject({ request: { source, columns: excursionColumns(false), count: 1 } });
    expect(send.mock.calls.map(c => c[0])).toEqual(["parser_export_begin", "parser_export_rows", "parser_export_abort"]);
  });
});

describe("CAN counter exports", () => {
  it("writes all filtered events with their actual preceding frames and aborts on cancellation", async () => {
    const seq = await range(Array.from({ length: 5000 }, (_, i) => ({ ...frame(i), dataHex: i % 2 ? "13FE" : "32FE" })), "b0");
    const report = await scanCounter(seq, readCounter({ start: "0", modulus: "16", step: "1", offset: "0", width: "4" }), signal);
    const rows = await report.select("jump", signal);
    expect(rows.length).toBe(2499);
    send.mockResolvedValueOnce(2048).mockResolvedValueOnce(2499).mockResolvedValueOnce(2499);
    await expect(exportCounter(file, report, rows, "tsv", signal, vi.fn())).resolves.toBe(2499);
    expect(send.mock.calls[0][1]).toMatchObject({ request: { columns: counterColumns(true), count: 2499, trace: true } });
    const batch = send.mock.calls[1][1] as { rows: { line: number; cells: string[] }[] };
    expect(batch.rows[0].line).toBe(7);
    expect(batch.rows[0].cells.slice(0, 8)).toEqual(["5", "3", "跳号", "3", "4", "2", "14", "1"]);
    expect(batch.rows[0].cells.slice(-2)).toEqual(["13FE", "32FE"]);
    expect(send.mock.calls[2][1]).toMatchObject({ offset: 2048 });
    expect(send.mock.calls[3][0]).toBe("parser_export_finish");
    send.mockResolvedValueOnce(301).mockResolvedValueOnce(2048);
    const stop = new AbortController();
    await expect(exportCounter(file, report, rows, "csv", stop.signal, () => stop.abort()))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(send.mock.calls.slice(-1)[0]).toEqual(["parser_export_abort", { id: 301 }]);
  });
});
