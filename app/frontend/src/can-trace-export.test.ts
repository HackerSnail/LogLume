import { beforeEach, describe, expect, it, vi } from "vitest";
import { save } from "@tauri-apps/plugin-dialog";
import { call, type FrameJson } from "./ipc";
import { CanViewIndex } from "./canseries";
import { collectGroup, readValues, timeDelta } from "./can-trace-data";
import { exportTrace, traceColumns, traceRows, type TraceRange } from "./can-trace-export";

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
