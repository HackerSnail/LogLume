// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "./ipc";
import { TrialDialog } from "./dbc-trial";
import { candumpText, parsePayload, payloadText, trialTsv, type TrialPage, type TrialRow } from "./dbc-trial-model";
import type { DbcSignal } from "./dbc-model";

vi.mock("./ipc", () => ({ call: vi.fn(), IpcError: class extends Error {} }));
const send = vi.mocked(call);
const message = { id: 291, name: "Motor", line: 2, transmitter: "HIL", dlc: 3, signalCount: 62 };
const sample = { channel: 3, lineNumber: 182, dataHex: "01FF", isFd: true, brs: true, esi: true };
const signal: DbcSignal = {
  message: 0, position: 61, name: "State", line: 68, littleEndian: false, kind: "u", mux: "m1",
  startBit: 10, length: 3, requiredBytes: 2, factor: 1, offset: 0, minimum: "0",
  maximum: "7", unit: "", matched: null, enumCount: 0, receivers: ["TCU"],
};
function row(pos: number): TrialRow {
  return { signal: { ...signal, position: pos }, issue: null,
    value: { name: "State", unit: "", raw: 7, physical: 7 } };
}
const page = (offset = 60): TrialPage => ({
  counts: { active: 2, inactive: 59, short: 1 }, offset, rows: [row(offset), row(offset + 1)], count: 62, limit: 60,
});

describe("manual DBC payloads", () => {
  it("recognises whole HEX bytes without joining half-bytes or silently truncating long input", () => {
    expect(parsePayload("   ")).toEqual([]);
    expect(parsePayload("0x0f,  11.22:0xAb \n00FF")).toEqual([15, 17, 34, 171, 0, 255]);
    expect(payloadText(parsePayload("cC00ff"))).toBe("CC 00 FF");
    expect(parsePayload("FF".repeat(64))).toHaveLength(64);
    for (const invalid of ["0x", "ZZ", "FE.", "F F", "F.F", "01. .02", "0x1", "F".repeat(130), "can0 123#01"]) {
      expect(() => parsePayload(invalid)).toThrow();
    }
  });

  it("formats an extended CAN FD frame with the captured channel and BRS/ESI flags", () => {
    expect(candumpText(message, [])).toBe("can0 123#");
    expect(candumpText({ ...message, id: 0x80000123 }, [1, 2], sample)).toBe("can3 00000123##30102");
    expect(candumpText({ ...message, id: 0x900 }, Array(12).fill(128))).toBe("can0 00000900##0" + "80".repeat(12));
  });

  it("keeps 64-bit raw text, IEEE payloads, units and diagnostic cells in spreadsheet-safe TSV", () => {
    const a = row(0), b = row(1), c = row(2);
    a.value!.rawExact = "18446744073709551615";
    a.value!.enumText = "=1\t+\n1";
    b.value = { ...b.value!, raw: 0x7fc00000, rawFloat: "NaN", floatType: "f32", physical: null };
    c.value = null;
    c.issue = "至少需要 3 字节";
    const lines = trialTsv(message, [1, 2], [a, b, c]).split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("\t18446744073709551615\t7\t\t'=1 + 1");
    expect(lines[2]).toContain("\tNaN\t\t");
    expect(lines[2]).toContain("0x7FC00000");
    expect(lines[3]).toContain("至少需要 3 字节");
    expect(lines.every(line => line.split("\t").length === 17)).toBe(true);
  });
});

describe("DBC trial dialog", () => {
  let view: TrialDialog;
  function open() {
    const host = {
      catalog: { name: "a.dbc", path: "a.dbc", info: { dbcId: 0, version: "", nodeCount: 0, messages: [message], errors: [] } },
      message: 0, position: 61, sample, binary: true, current: vi.fn(() => true),
      drafts: new Map<number, string>(), closed: vi.fn(), definition: vi.fn(),
    };
    view = new TrialDialog(host);
    const dlg = document.querySelector<HTMLElement>(".dbc-trial")!;
    const btn = (name: string) => dlg.querySelector<HTMLButtonElement>("[data-act=" + name + "]")!;
    const input = dlg.querySelector("textarea")!;
    const type = (s: string) => { input.value = s; input.dispatchEvent(new Event("input")); };
    return { dlg, host, btn, input, type };
  }
  beforeEach(() => { vi.resetAllMocks(); });
  afterEach(() => { view?.close(); vi.unstubAllGlobals(); });

  it("starts on a later definition, keeps editor input isolated and supports frame reset and row navigation", async () => {
    const writeText = vi.fn(async (_t: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    send.mockResolvedValue(page());
    const { dlg, host, btn, input } = open();
    await vi.waitFor(() => expect(btn("rows").disabled).toBe(false));
    expect(send).toHaveBeenCalledWith("dbc_trial", { dbcId: 0, query: {
      message: 0, data: [1, 255], offset: 60, text: "", category: "all",
    } });
    expect(dlg.querySelector(".dt-origin")!.textContent).toContain("第 182 帧");
    expect(dlg.querySelector(".dt-selected")!.textContent).toContain("#62 State");
    expect(dlg.querySelector(".dt-hit")?.getAttribute("title")).toContain("0x07");
    btn("pad").click();
    expect(input.value).toBe("01 FF 00");
    btn("zero").click();
    expect(input.value).toBe("00 00 00");
    btn("reset").click();
    expect(input.value).toBe("01 FF");
    await vi.waitFor(() => expect(btn("rows").disabled).toBe(false));
    btn("frame").click();
    expect(writeText).toHaveBeenCalledWith("can3 123##301FF");
    btn("rows").click();
    expect(writeText).toHaveBeenCalledWith(trialTsv(message, [1, 255], page().rows));
    const key = (key: string) => dlg.querySelector(".dt-scroller")!.dispatchEvent(new KeyboardEvent("keydown", { key }));
    key("ArrowUp");
    key("Enter");
    expect(host.closed).toHaveBeenCalledOnce();
    expect(host.definition).toHaveBeenCalledWith(60);
    expect(dlg.isConnected).toBe(false);
  });

  it("identifies rounded physical integers and distinguishes an empty enum label from no matching label", async () => {
    const values = page();
    Object.assign(values.rows[1].value!, { rawExact: "18446744073709551615", enumText: "" });
    send.mockResolvedValue(values);
    const { dlg } = open();
    await vi.waitFor(() => expect(dlg.querySelector(".dt-selected")!.textContent).toContain("完整整数见原始值"));
    const cells = dlg.querySelector<HTMLTableRowElement>("tbody tr[aria-selected=true]")!.cells;
    expect(cells[3].textContent).toBe("18446744073709551615");
    expect(cells[4].title).toContain("双精度");
    expect(cells[6].textContent).toBe("（空文本）");
  });

  it("discards late rows and stale copy actions, validates input and coalesces rapid changes", async () => {
    let resolve!: (p: TrialPage) => void;
    send.mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockResolvedValue(page());
    const { dlg, btn, type, host } = open();
    type("1");
    resolve(page());
    await new Promise(requestAnimationFrame);
    expect(dlg.querySelector(".dt-stats")!.textContent).toContain("两位");
    expect(dlg.querySelectorAll("tbody tr")).toHaveLength(0);
    expect([btn("frame"), btn("rows"), btn("definition")].every(b => b.disabled)).toBe(true);
    type("FA");
    type("ABCD");
    await vi.waitFor(() => expect(dlg.querySelectorAll("tbody tr")).toHaveLength(2));
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.drafts.get(0)).toBe("AB CD");
    type("02");
    host.current.mockReturnValue(false);
    await vi.waitFor(() => expect(host.closed).toHaveBeenCalledOnce());
    expect(dlg.isConnected).toBe(false);
  });

  it("returns to the first page if the payload changes which filtered signals exist", async () => {
    send.mockResolvedValueOnce(page()).mockResolvedValueOnce({ ...page(), count: 0, rows: [] })
      .mockResolvedValueOnce({ ...page(0), rows: [row(0)], count: 1 });
    const { dlg, type } = open();
    await vi.waitFor(() => expect(dlg.querySelectorAll("tbody tr")).toHaveLength(2));
    type("");
    await vi.waitFor(() => expect(dlg.querySelector(".dt-page")!.textContent).toBe("1–1 / 1"));
    expect(send.mock.calls[2][1]).toMatchObject({ query: { data: [], offset: 0 } });
  });
});
