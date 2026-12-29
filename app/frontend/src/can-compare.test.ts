// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareFrames, frameComparisonTsv, FrameComparison, matchingDefinition } from "./can-compare";
import type { DbcInfo, FrameJson } from "./ipc";

const a: FrameJson = {
  lineNumber: 1, timestampMs: 1.0001, channel: 1, canId: 291, canIdHex: "0x123", isRemote: false, errorFrame: false,
  dataHex: "0000FF", isFd: false, dlc: 3, signals: [], msgName: "Test",
};
const b: FrameJson = { ...a, lineNumber: 9, timestampMs: 1.0003, dataHex: "0080", dlc: 2 };
const msg = { name: "Test", id: 291, dlc: 3, signalCount: 1, line: 2, transmitter: "Lab" };
const dbc: DbcInfo = { dbcId: 9, version: "", messages: [msg, { ...msg, id: 0x80000123 }], nodeCount: 1, errors: [] };

describe("CAN frame comparison", () => {
  let view: FrameComparison | undefined;
  afterEach(() => {
    view?.close();
    vi.unstubAllGlobals();
  });

  it("keeps time precision and distinguishes unchanged, absent and zero bytes through a swap", () => {
    const pair = compareFrames(a, b);
    expect(pair.elapsed).toBe(0.0002);
    expect(pair.summary).toBe("改 1 字节 / 1 位 · 缺少 1 字节");
    expect(pair.rows.map(r => r.change)).toEqual(["相同", "修改", "缺少"]);
    expect(pair.rows[1].positions).toEqual([15]);
    expect(pair.rows[2].mask).toBeUndefined();
    expect(compareFrames(b, a).elapsed).toBe(-0.0002);
    expect(compareFrames(b, a).rows[2].change).toBe("新增");
    expect(compareFrames(a, { ...b, timestampMs: undefined }).elapsed).toBeNaN();
    const last = compareFrames({ ...a, dataHex: "00".repeat(64) }, { ...b, dataHex: "00".repeat(63) + "81" });
    expect(last.rows[63].positions).toEqual([511, 504]);
  });

  it("copies the chosen byte subset with both frame identities, safe message text and FD flags", () => {
    const sample = { ...b, isFd: true, brs: true, esi: false, msgName: " =label\nv2" };
    const lines = frameComparisonTsv(a, sample, true, true).split("\r\n").map(t => t.split("\t"));
    expect(lines.map(r => r.length)).toEqual([28, 28, 28]);
    expect(lines[0][10]).toBe("A 帧号");
    expect(lines[1].slice(0, 10)).toEqual(["1", "修改", "0x00", "0x80", "0x80", "00000000", "10000000", "7", "15", "0.0002"]);
    expect(lines[1].slice(-4)).toEqual(["BRS 1 · ESI 0", "2", "' =label v2", "0080"]);
    expect(lines[2].slice(1, 9)).toEqual(["缺少", "0xFF", "", "", "11111111", "", "", ""]);
    const empty = { ...a, dataHex: "", dlc: 0 };
    const noData = frameComparisonTsv(empty, empty, false, false).split("\r\n");
    expect(noData).toHaveLength(2);
    expect(noData[1].split("\t")).toHaveLength(28);
    expect(noData[1]).toContain("无变化");
  });

  it("only follows the same DBC declaration on data frames, including across channels", () => {
    expect(matchingDefinition(dbc, a, { ...b, channel: 2 })?.message).toBe(0);
    for (const bad of [{ isExtended: true }, { canId: 10 }, { isRemote: true }, { errorFrame: true }, { msgName: "X" }]) {
      expect(matchingDefinition(dbc, a, { ...b, ...bad })).toBeUndefined();
    }
    expect(matchingDefinition(undefined, a, b)).toBeUndefined();
    expect(matchingDefinition(dbc, { ...a, isExtended: true }, { ...b, isExtended: true })?.message).toBe(1);
  });

  it("restricts copy to visible differences, keeps orientation on handoff and closes once", () => {
    const current = vi.fn(() => true), signals = vi.fn(), closed = vi.fn(), writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    view = new FrameComparison({ a, b, dbc, binary: false, current, closed, signals });
    const root = document.querySelector<HTMLDialogElement>(".can-comparison")!;
    const action = (k: string) => root.querySelector<HTMLButtonElement>(`[data-cc=${k}]`)!.click();
    expect(root.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(root.querySelectorAll(".cc-flip")).toHaveLength(2);
    root.querySelector("input")!.click();
    expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
    action("copy");
    expect(writeText).toHaveBeenCalledWith(frameComparisonTsv(a, b, false, true));
    action("swap");
    action("a");
    expect(writeText).toHaveBeenLastCalledWith(b.dataHex);
    current.mockReturnValueOnce(false);
    action("signals");
    expect(signals).not.toHaveBeenCalled();
    action("signals");
    expect(signals).toHaveBeenCalledWith(b, a);
    expect(root.isConnected).toBe(false);
    view.close();
    expect(closed).toHaveBeenCalledOnce();
  });
});
