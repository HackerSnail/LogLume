// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "./ipc";
import { TrialDialog } from "./dbc-trial";
import { candumpText, parsePayload, payloadText, TrialHistory, trialInput, trialTsv, type TrialPage, type TrialRow } from "./dbc-trial-model";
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
  it("retains exact raw integers, signed bit patterns, IEEE payloads and negative zero in the edit form", () => {
    const r = row(0);
    r.signal = { ...r.signal, kind: "i", length: 12 };
    r.value!.raw = -2;
    expect(trialInput(r, "bits")).toBe("0xFFE");
    expect(trialInput(r, "raw")).toBe("-2");
    r.signal.length = 64;
    Object.assign(r.value!, { rawExact: "18446744073709551615", physical: -0 });
    expect(trialInput(r, "raw")).toBe("18446744073709551615");
    expect(trialInput(r, "bits")).toBe("0xFFFFFFFFFFFFFFFF");
    expect(trialInput(r, "physical")).toBe("-0");
    r.value!.rawFloat = "NaN";
    expect(trialInput(r, "raw")).toBe("NaN");
  });

  it("groups a typing session, caps undo history and drops the redo branch after a replacement", () => {
    const h = new TrialHistory("");
    h.record("1", true);
    h.record("10", true);
    h.finish();
    h.record("20", true);
    h.record("30");
    expect(h.step(false)).toBe("20");
    expect(h.step(false)).toBe("10");
    expect(h.step(false)).toBe("");
    expect(h.canUndo).toBe(false);
    expect(h.step(true)).toBe("10");
    h.record("00");
    expect(h.canRedo).toBe(false);
    for (let i = 0; i < 60; i++) h.record(String(i));
    for (let i = 1; i <= 50; i++) expect(h.step(false)).toBe(String(59 - i));
    expect(h.canUndo).toBe(false);
  });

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

  it("reviews changed bytes, implicit changes and precision warnings before applying, with undo and redo", async () => {
    const change = { data: [1, 250], value: { raw: 2, physical: 2, unit: "V", enumText: "OK" }, bits: "0x2",
      affected: 1, examples: ["#3 Other（值变化）"], warnings: ["受量化影响"] };
    send.mockResolvedValueOnce(page()).mockResolvedValueOnce(change).mockResolvedValue(page());
    const { dlg, input, btn } = open();
    await vi.waitFor(() => expect(btn("edit").disabled).toBe(false));
    const target = dlg.querySelector<HTMLInputElement>(".dt-editor input")!;
    const apply = dlg.querySelector<HTMLButtonElement>("[data-edit=apply]")!;
    btn("edit").click();
    expect(target.value).toBe("7");
    target.value = "2.4";
    target.dispatchEvent(new Event("input"));
    expect(apply.disabled).toBe(true);
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.waitFor(() => expect(apply.disabled).toBe(false));
    expect(send.mock.calls[1]).toEqual(["dbc_preview_edit", { dbcId: 0, edit: {
      message: 0, position: 61, mode: "physical", data: [1, 255], text: "2.4",
    } }]);
    expect(input.value).toBe("01 FF");
    const report = dlg.querySelector(".dt-preview")!.textContent!;
    for (const label of ["FF → FA", "2 V", "受量化影响", "#3 Other", "OK"]) expect(report).toContain(label);
    apply.click();
    expect(input.value).toBe("01 FA");
    btn("undo").click();
    expect(input.value).toBe("01 FF");
    btn("redo").click();
    expect(input.value).toBe("01 FA");
    expect(btn("redo").disabled).toBe(true);
  });

  it("shares the payload history with keyboard undo and redo and preserves IME shortcuts", () => {
    send.mockResolvedValue(page());
    const { input, btn, type } = open();
    const shortcut = (key: string, other: KeyboardEventInit = {}) =>
      !input.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, cancelable: true, ...other }));
    type("01");
    type("0100");
    btn("pad").click();
    expect(shortcut("z", { isComposing: true })).toBe(false);
    expect(shortcut("z", { altKey: true })).toBe(false);
    expect(input.value).toBe("01 00 00");
    expect(shortcut("z")).toBe(true);
    expect(input.value).toBe("0100");
    expect(shortcut("z", { ctrlKey: false, metaKey: true })).toBe(true);
    expect(input.value).toBe("01 FF");
    expect(shortcut("Z", { shiftKey: true })).toBe(true);
    expect(input.value).toBe("0100");
    expect(shortcut("y")).toBe(true);
    expect(input.value).toBe("01 00 00");
    expect(btn("redo").disabled).toBe(true);
    expect(shortcut("a")).toBe(false);
  });

  it("does not apply stale previews after editing, switching rows or leaving the editor", async () => {
    let complete!: (p: unknown) => void;
    const change = { data: [2, 255], value: { raw: 1, physical: 1, unit: "" }, bits: "0x1",
      affected: 0, examples: [], warnings: [] };
    send.mockResolvedValueOnce(page()).mockImplementationOnce(() => new Promise(done => { complete = done; }))
      .mockResolvedValueOnce(change);
    const { dlg, input, btn } = open();
    await vi.waitFor(() => expect(btn("edit").disabled).toBe(false));
    btn("edit").click();
    const field = dlg.querySelector<HTMLInputElement>(".dt-editor input")!;
    const apply = dlg.querySelector<HTMLButtonElement>("[data-edit=apply]")!;
    const preview = dlg.querySelector<HTMLButtonElement>("[data-edit=preview]")!;
    preview.click();
    field.value = "1";
    field.dispatchEvent(new Event("input"));
    complete(change);
    await new Promise(requestAnimationFrame);
    expect(apply.disabled).toBe(true);
    preview.click();
    await vi.waitFor(() => expect(apply.disabled).toBe(false));
    dlg.querySelector<HTMLTableRowElement>("tbody tr")!.click();
    expect(dlg.querySelector<HTMLElement>(".dt-editor")!.hidden).toBe(true);
    apply.click();
    expect(input.value).toBe("01 FF");
    btn("edit").click();
    dlg.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(dlg.isConnected).toBe(true);
    expect(dlg.querySelector<HTMLElement>(".dt-editor")!.hidden).toBe(true);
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
