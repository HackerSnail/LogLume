// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open, save } from "@tauri-apps/plugin-dialog";
import { TimingDialog } from "./can-timing";
import { timing } from "./can-timing-model";
import { IpcError } from "./ipc";
import { readSignalOptions, signalReport, type Run, type SignalGroup, type SignalInfo } from "./can-signal-report-model";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
const info: SignalInfo = { sessionId: 41, decoded: 500, selected: 402, skipped: 3, groups: 201,
  intervals: 0, issues: 310, missing: 0, tooShort: 0, tooLong: 0, reversals: 0,
  limits: { definitions: 12, ignoredBounds: 3, unmatched: 4, noBounds: 13, readings: 1103, inactive: 11, short: 6,
    badSelector: 1, nonFinite: 3, above: 900, below: 131, excluded: 9, excludedFrames: 14, splits: 15, unknownSpan: 7 } };
const point = { line: 2531, value: 33.033333, us: "-1844674407370955161", raw: "18446744073709551615" };
const group: SignalGroup = { group: 0, field: { message: "Power", messageIndex: 3,
  key: { channel: 4, id: 291, extended: false, kind: "fd" }, dbcExtended: false, position: 2, signal: "Temp",
  unit: "=foo\t<test>", declaration: 35, lower: null, upper: 30 }, frames: 402, readings: 391, inactive: 11,
  short: 0, badSelector: 0, nonFinite: 0, minimum: null, maximum: point, below: 0, above: 301, events: 232,
  excluded: 2, excludedFrames: 5, splits: 2, unknownSpan: 1 };
const run: Run = { field: group.field, firstLine: 2400, lastLine: 2652, peak: point, excess: 3.033333,
  frames: 5, direction: "above", clock: "missing_time", startUs: null, endUs: "1234", spanUs: null };
const find = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const field = (name: string) => find<HTMLInputElement>(`.ct-dialog [name="${name}"]`);
const button = (action: string) => find<HTMLButtonElement>(`.ct-dialog [data-action="${action}"]`);
const idle = () => vi.waitFor(() => expect(find(".ct-dialog").getAttribute("aria-busy")).toBe("false"));
const click = async (name: string) => { button(name).click(); await idle(); };
const change = async (name: string, value: string) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("change"));
  await idle();
};
const catalog = { path: "t.dbc", name: "<t>.dbc", info: { dbcId: 0, version: "", nodeCount: 0, messages: [],
  errors: [{ line: 3, context: "SG_", kind: "invalid" }] } };
const copy = vi.fn();
function show(blf = false) {
  const doc = { id: 19, name: "台架.log", kind: "candump", regex: "", selection: "10:45",
    filter: { channel: 0, idFrom: 291, idTo: 291, extended: false, dataHex: "AA", timeToMs: 1234,
      signalName: "Temp", signalPosition: 2, signalValue: 123 },
    current: vi.fn(() => true), input: vi.fn(() => ({ revision: 2, encoding: "utf8", text: "dirty" })),
    reveal: vi.fn() };
  const closed = vi.fn();
  const dialog = new TimingDialog({ doc, catalog, closed, blf: blf ? { path: "a.blf", filter: {} } : undefined });
  return { dialog, doc, closed };
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  vi.spyOn(signalReport, "start").mockResolvedValue(info);
  vi.spyOn(signalReport, "page").mockImplementation(async (_, query) => query.view === "signals"
    ? { view: "signals", rows: [group], total: 201 }
    : { view: "runs", rows: [run], total: query.clock ? 1 : 232 });
  vi.spyOn(timing, "close").mockResolvedValue(undefined);
  vi.spyOn(timing, "prepare").mockResolvedValue({ id: 22, written: 1 });
  vi.spyOn(timing, "finish").mockResolvedValue(undefined);
  vi.mocked(save).mockResolvedValue("report.csv");
  vi.mocked(open).mockResolvedValue("other.blf");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

describe("signal report scope", () => {
  it("uses the whole DBC by default and exact duration strings for selected signals", () => {
    expect(readSignalOptions({}, 0)).toEqual({ scope: {}, limits: { dbcId: 0 } });
    expect(readSignalOptions({ ids: "0x0", signal: " Ab ", position: "2", upper: "-3.005e+2", minFrames: "5",
      minSpan: "18446744073709551.615", maxGap: "0.000", range: "13:22" }, 4)).toEqual({
      scope: { idFrom: 0, idTo: 0, first: 13, last: 22 }, limits: { dbcId: 4, signal: "Ab", position: 2,
        upper: -300.5, minFrames: 5, minSpanUs: "18446744073709551615", maxGapUs: "0" },
    });
  });
  it("rejects ambiguous, invalid and underflowing criteria before requesting a snapshot", () => {
    const invalid: Record<string, string>[] = [{ frameKind: "remote" }, { frameKind: "error" },
      { ids: "1..2", position: "1" }, { position: "1" }, { ids: "1", upper: "2" }, { signal: "a", lower: "3" },
      { ids: "1", signal: "A", lower: "1e-990" }, { ids: "1", signal: "A", lower: "4", upper: "3.99" },
      { minSpan: "2.0001" }, { maxGap: "-1" }, { minFrames: "0" }, { minFrames: "1e6" },
      { ids: "3", position: "9007199254740992" }];
    for (const v of invalid) expect(() => readSignalOptions(v, 3)).toThrow();
    const { doc } = show();
    expect(field("position").value).toBe("2");
    expect(find(".ct-catalog").textContent).toContain("1 处导入告警");
    expect(document.querySelector(".ct-catalog t")).toBeNull();
    field("minFrames").value = "0";
    button("start").click();
    expect(field("minFrames").getAttribute("aria-invalid")).toBe("true");
    expect(doc.input).not.toHaveBeenCalled();
    button("clear").click();
    for (const name of ["signal", "position", "ids", "minFrames"]) expect(field(name).value).toBe("");
  });
});

describe("whole-DBC report", () => {
  it("scans a selection from the current buffer and keeps numbers exact and clipboard cells safe", async () => {
    const { doc } = show();
    field("minSpan").value = "0.007";
    button("selection").click();
    await click("start");
    expect(signalReport.start).toHaveBeenCalledWith({ kind: "document", docId: 19, sourceKind: "candump", input: doc.input() },
      { limits: { dbcId: 0, signal: "Temp", position: 2, minSpanUs: "7" },
        scope: { idFrom: 291, idTo: 291, extended: false, channel: 0, first: 10, last: 45 } },
      expect.any(Function), expect.any(AbortSignal));
    expect(find(".ct-stats").textContent).toContain("忽略无效范围 3");
    expect(document.querySelector(".ct-grid test")).toBeNull();
    for (const action of ["copy", "events", "copy"]) await click(action);
    expect(copy).toHaveBeenCalledTimes(2);
    for (const [tsv] of copy.mock.calls) {
      const [header, row] = tsv.split("\n");
      expect(header.split("\t").length).toBe(row.split("\t").length);
      for (const value of [point.raw, point.us, "2531", "'=foo <test>"]) expect(row).toContain(value);
    }
  });
  it("restores the summary search, order and page after drilling into group zero and a time filter", async () => {
    const { dialog, doc } = show();
    await click("start");
    field("search").value = "CAN4 #2 Temp";
    field("filter").value = "above";
    await change("sort", "frames");
    await click("last");
    find<HTMLButtonElement>(".ct-anomaly button").click();
    await idle();
    expect(button("all").textContent).toContain("#2 Temp");
    await change("direction", "above");
    await change("clock", "missing");
    await click("export");
    expect(timing.prepare).toHaveBeenCalledWith(41, { view: "runs", group: 0, direction: "above", clock: "missing" },
      "report.csv", expect.any(Function), expect.any(AbortSignal));
    expect(timing.finish).toHaveBeenCalledWith(41, 22, true);
    find<HTMLButtonElement>('.ct-grid [title="定位原文第 2531 行"]').click();
    expect(doc.reveal).toHaveBeenCalledWith(2531);
    expect(find(".ct-return").textContent).toContain("返回越界报告");
    dialog.resume();
    await click("all");
    expect(button("all").hidden).toBe(true);
    expect(field("clock").value).toBe("missing");
    await click("series");
    const calls = vi.mocked(signalReport.page).mock.calls;
    expect(calls[calls.length - 1].slice(1, 3)).toEqual([
      { view: "signals", search: "CAN4 #2 Temp", filter: "above", sort: "frames" }, 200]);
    expect(field("page").value).toBe("3");
    expect(field("search").value).toBe("CAN4 #2 Temp");
  });
  it("restores a BLF and original range when narrowing after abandoned criteria changes", async () => {
    show(true);
    field("range").value = "20:32";
    await click("start");
    await click("events");
    expect(document.querySelector('.ct-grid [title^="定位原文"]')).toBeNull();
    await click("settings");
    button("blf").click();
    await vi.waitFor(() => expect(find(".ct-source").textContent).toBe("other.blf"));
    field("range").value = "22:";
    field("lower").value = "33";
    await click("back");
    find<HTMLButtonElement>(".ct-key button").click();
    expect(field("range").value).toBe("20:32");
    expect(field("lower").value).toBe("");
    expect(field("signal").value).toBe("Temp");
    expect(field("frameKind").value).toBe("fd");
    field("upper").value = "26";
    await click("start");
    expect(signalReport.start).toHaveBeenLastCalledWith({ kind: "blf", path: "a.blf" },
      { limits: { signal: "Temp", position: 2, upper: 26, dbcId: 0 }, scope: {
        first: 20, last: 32, idFrom: 291, idTo: 291, channel: 4, extended: false, frameKind: "fd" } },
      expect.any(Function), expect.any(AbortSignal));
  });
  it("keeps the previous filters on abort and rejects a stale report after a catalog change", async () => {
    show();
    await click("start");
    vi.mocked(signalReport.page).mockImplementationOnce(async () => {
      button("stop").click();
      return { view: "signals", rows: [], total: 0 };
    });
    await change("sort", "missing");
    expect(field("sort").value).toBe("events");
    expect(find(".ct-count").textContent).toContain("201");
    vi.mocked(signalReport.page).mockRejectedValueOnce(
      new IpcError({ code: "conflict", message: "日志、DBC 或 CAN 报告已变化，请重新检查" }));
    await click("next");
    expect(timing.close).toHaveBeenCalledWith(41);
    expect(button("back").hidden).toBe(true);
    expect(find(".ct-error").textContent).toContain("重新检查");
  });
  it("keeps the invalidated source warning visible and allows an independent BLF", async () => {
    const { dialog } = show();
    dialog.invalidate(19);
    button("clear").click();
    field("ids").dispatchEvent(new Event("input", { bubbles: true }));
    expect(button("start").disabled).toBe(true);
    expect(find(".ct-error").textContent).toContain("原文已变化");
    button("blf").click();
    await vi.waitFor(() => expect(button("start").disabled).toBe(false));
    await click("start");
    expect(find(".ct-error").textContent).toBe("");
    expect(vi.mocked(signalReport.start).mock.calls[0][0]).toEqual({ kind: "blf", path: "other.blf" });
  });
  it("releases a late session when replaced mid-scan", async () => {
    const { dialog, closed } = show();
    button("start").click();
    dialog.dismiss();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(timing.close).toHaveBeenCalledWith(41);
    expect(signalReport.page).not.toHaveBeenCalled();
  });
});
