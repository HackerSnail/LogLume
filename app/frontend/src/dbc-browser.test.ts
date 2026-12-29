// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DbcBrowser } from "./dbc-browser";
import { call, type DbcInfo } from "./ipc";
import type { DbcCheck, DbcSignal, FrameDefinition } from "./dbc-model";

vi.mock("./ipc", () => ({ call: vi.fn(), IpcError: class extends Error {} }));
const send = vi.mocked(call);
const msg = { id: 2147483939, line: 7, name: "Engine", transmitter: "ECU", signalCount: 1, dlc: 1 };
const info: DbcInfo = { version: "V2", dbcId: 0, nodeCount: 1, messages: [msg], errors: [] };
const signal: DbcSignal = {
  message: 0, position: 3, name: "State", line: 11, littleEndian: false, kind: "u", mux: "m1",
  startBit: 2, length: 5, requiredBytes: 2, factor: 1, offset: 0, minimum: "0",
  maximum: "31", unit: "", matched: null, enumCount: 2, receivers: ["TCU"],
};
const issue: DbcCheck = {
  message: 0, signal: "Series", position: 3, line: 6, relatedLine: 4, relatedName: "Speed",
  code: "overlap", title: "信号位重叠", detail: "共用 DBC 位 15",
  overlap: [{ startBit: 15, length: 9, littleEndian: false }, { startBit: 8, length: 8, littleEndian: true }],
};
function page<T>(rows: T[]) { return { count: rows.length, rows, offset: 0, limit: 60 }; }
const views: DbcBrowser[] = [];
function setup(data = info, active = true, target?: FrameDefinition) {
  const host = {
    catalog: { path: "C:\\trace.dbc", name: "trace.dbc", info: data }, active, binary: false, current: vi.fn(() => true),
    filter: vi.fn(), jump: vi.fn(), reload: vi.fn(), release: vi.fn(), closed: vi.fn(),
  };
  const view = new DbcBrowser({ ...host, target });
  views.push(view);
  const root = document.querySelector<HTMLElement>("dialog.dbc-browser")!;
  const btn = (key: string) => root.querySelector<HTMLButtonElement>("[data-act=" + key + "]")!;
  const list = root.querySelector<HTMLElement>(".dbc-list")!;
  const detail = root.querySelector<HTMLElement>(".dbc-detail")!;
  const rows = () => [...list.querySelectorAll<HTMLElement>(".dbc-row")];
  const key = (k: string) => list.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  return { root, host, view, btn, list, detail, rows, key };
}
beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  for (const view of views.splice(0)) view.close();
  vi.unstubAllGlobals();
});

describe("DBC browser", () => {
  it("selects a frame's message on another page even with import warnings, keeping the source flag for filtering", () => {
    const messages = Array.from({ length: 72 }, (_, i) => ({ ...msg, name: "Message" + i, line: i + 10 }));
    const { detail, rows, btn, host } = setup({ ...info, messages, errors: [{ line: 1, kind: "bad BO_", context: "!" }] },
      true, { message: 67, actualExtended: false });
    expect(rows()[7].getAttribute("aria-selected")).toBe("true");
    expect(detail.querySelector("h3")?.textContent).toBe("Message67");
    btn("filter").click();
    expect(host.filter).toHaveBeenCalledWith({ idFrom: 291, idTo: 291, extended: false });
  });

  it("opens paired samples in comparison mode on the requested message page and keeps the reference off other messages", async () => {
    const messages = Array.from({ length: 72 }, (_, i) => ({ ...msg, name: "Message" + i, line: i + 1 }));
    const sample = { lineNumber: 90, dataHex: "01", channel: 2, isFd: false };
    const reference = { ...sample, lineNumber: 30, dataHex: "02" };
    send.mockResolvedValue({ ...page([]), counts: { active: 0, inactive: 0, short: 0 },
      differences: { modified: 0, gained: 0, lost: 0, status: 0 } });
    const view = new DbcBrowser({
      catalog: { path: "engine.dbc", name: "engine.dbc", info: { ...info, messages } },
      target: { message: 67, actualExtended: true }, sample, reference, binary: true,
      active: true, current: () => true, closed: vi.fn(), filter: vi.fn(), jump: vi.fn(), reload: vi.fn(), release: vi.fn(),
    });
    views.push(view);
    const trial = document.querySelector<HTMLElement>(".dbc-trial")!;
    expect(trial.querySelector(".dt-origin")!.textContent).toContain("第 90 帧");
    expect(send).toHaveBeenCalledWith("dbc_trial", expect.objectContaining({ query: expect.objectContaining({
      message: 67, data: [1], baseline: [2], category: "changed",
    }) }));
    await vi.waitFor(() => expect(trial.querySelector(".dt-comparison")!.textContent).toContain("第 30 帧"));
    trial.querySelector<HTMLButtonElement>("[data-act=close]")!.click();
    document.querySelector<HTMLElement>(".dbc-row")!.click();
    document.querySelector<HTMLButtonElement>("[data-act=trial]")!.click();
    const other = document.querySelector<HTMLElement>(".dbc-trial")!;
    expect(other.querySelector(".dt-origin")!.textContent).toContain("手动输入");
    expect(send.mock.calls[1][1]).toMatchObject({ query: { message: 60, data: [0], category: "all" } });
  });

  it("selects a sparse signal by its declaration position within the correct message", async () => {
    const secondPage = Array.from({ length: 4 }, (_, i) => ({ ...signal, position: 60 + i, line: 100 + i, enumCount: 0 }));
    send.mockResolvedValueOnce({ ...page(secondPage), count: 64, offset: 60 });
    const { btn, detail, host } = setup({ ...info, messages: [{ ...msg, signalCount: 64 }] },
      true, { message: 0, position: 62, actualExtended: true });
    await vi.waitFor(() => expect(detail.textContent).toContain("第 102 行"));
    expect(send.mock.calls[0]).toEqual(["dbc_signals", { dbcId: 0, query: {
      message: 0, offset: 60, category: "all", text: "",
    } }]);
    btn("filter").click();
    expect(host.filter).toHaveBeenCalledWith(expect.objectContaining({ extended: true, signalPosition: 63 }));
  });

  it("filters structural checks, maps the shared bits, copies all matches and follows the other declaration", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const checks = { ...page([issue]), total: 14 };
    send.mockResolvedValueOnce(checks).mockResolvedValueOnce(checks).mockResolvedValueOnce("行号\t问题\n6\t信号位重叠");
    const { btn, detail, host, root } = setup();
    btn("checks").click();
    await vi.waitFor(() => expect(btn("checks").textContent).toBe("结构检查 14"));
    expect(send.mock.calls[0]).toEqual(["dbc_checks", { dbcId: 0, query: { offset: 0, category: "all", text: "" } }]);
    expect(btn("filter").hidden).toBe(true);
    expect(root.querySelector<HTMLSelectElement>(".dbc-signal-category")!.hidden).toBe(true);
    const category = root.querySelector<HTMLSelectElement>(".dbc-check-category")!;
    expect(category.hidden).toBe(false);
    const input = root.querySelector<HTMLInputElement>(".dbc-tools input")!;
    input.value = "Speed 0x123 overlap";
    input.dispatchEvent(new Event("input"));
    category.value = "layout";
    category.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(detail.querySelectorAll(".dbc-overlap .dbc-both")).toHaveLength(8));
    expect(detail.querySelector(".dbc-overlap")?.getAttribute("aria-label")).toContain("8、9、10、11、12、13、14、15");
    const request = { dbcId: 0, query: { offset: 0, category: "layout", text: input.value } };
    expect(send.mock.calls[1]).toEqual(["dbc_checks", request]);
    btn("copy").click();
    expect(writeText).toHaveBeenCalledWith("6\t信号位重叠\t0x123\t扩展\tEngine\t4\tSeries\t4\tSpeed\toverlap\t共用 DBC 位 15");
    btn("all").click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("行号\t问题\n6\t信号位重叠"));
    expect(send.mock.calls[2]).toEqual(["dbc_check_text", request]);
    detail.querySelector<HTMLButtonElement>(".dbc-identity .dbc-link:last-child")!.click();
    expect(host.jump).toHaveBeenCalledWith(4);
    expect(host.filter).not.toHaveBeenCalled();
  });

  it("opens the exact signal on a later page and remembers the selected finding when returning", async () => {
    const last = { ...issue, position: 124, signal: "S124", line: 126 };
    const checks = { ...page([issue, last]), total: 122, count: 122, offset: 120 };
    send.mockResolvedValueOnce({ ...checks, offset: 0 }).mockResolvedValueOnce(checks)
      .mockResolvedValueOnce({ ...page(Array.from({ length: 5 }, (_, i) => ({
        ...signal, position: 120 + i, name: "S" + (120 + i), enumCount: 0,
      }))), offset: 120, count: 125 }).mockResolvedValueOnce(checks);
    const { btn, key, rows, detail, host, root } = setup();
    btn("checks").click();
    await vi.waitFor(() => expect(btn("next").disabled).toBe(false));
    const pageNumber = root.querySelector<HTMLInputElement>(".dbc-page")!;
    pageNumber.value = "3";
    pageNumber.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.waitFor(() => expect(rows()[0]?.getAttribute("aria-posinset")).toBe("121"));
    key("End");
    detail.querySelector<HTMLButtonElement>(".dbc-identity .dbc-link")!.click();
    await vi.waitFor(() => expect(detail.querySelector("h3")?.textContent).toBe("S124"));
    expect(send.mock.calls[2]).toEqual(["dbc_signals", { dbcId: 0, query: {
      message: 0, offset: 120, category: "all", text: "",
    } }]);
    btn("checks").click();
    await vi.waitFor(() => expect(rows()[1]?.getAttribute("aria-selected")).toBe("true"));
    expect(rows()[1].getAttribute("aria-posinset")).toBe("122");
    btn("inspect").click();
    expect(host.jump).toHaveBeenCalledWith(126);
  });

  it("distinguishes a clean snapshot from no matches and leaves import warnings visible", async () => {
    send.mockResolvedValueOnce({ ...page([]), total: 4 }).mockResolvedValueOnce({ ...page([]), total: 0 });
    const { btn, list, detail } = setup({ ...info, errors: [{ line: 9, kind: "bad SG_", context: "bad" }] });
    btn("checks").click();
    await vi.waitFor(() => expect(list.textContent).toContain("没有匹配项"));
    btn("checks").click();
    await vi.waitFor(() => expect(list.textContent).toContain("未发现结构问题"));
    expect(detail.textContent).toContain("另有 1 条导入告警");
    expect(btn("all").hidden && btn("inspect").disabled).toBe(true);
  });

  it("ignores late check and clipboard responses after switching sections", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    let finish!: (result: unknown) => void, copy!: (result: unknown) => void;
    send.mockResolvedValueOnce({ ...page([issue]), total: 14 })
      .mockImplementationOnce(() => new Promise(resolve => { copy = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { btn, detail } = setup();
    btn("checks").click();
    await vi.waitFor(() => expect(btn("all").hidden).toBe(false));
    btn("all").click();
    btn("checks").click();
    btn("messages").click();
    finish({ ...page([]), total: 0 });
    copy("stale");
    await new Promise(requestAnimationFrame);
    expect(detail.textContent).toContain("Engine");
    expect(btn("checks").textContent).toBe("结构检查 14");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("starts on import warnings and copies the full result across pages without injecting markup", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const errors = Array.from({ length: 72 }, (_, i) => ({ line: i + 1, kind: "bad SG_", context: "=X\t<img>" }));
    const { btn, key, rows, detail, host } = setup({ ...info, errors });
    expect(btn("warnings").getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toHaveLength(60);
    expect(detail.querySelector("img")).toBeNull();
    key("PageDown");
    expect(rows()).toHaveLength(12);
    btn("all").click();
    const text = writeText.mock.calls[0][0];
    expect(text.split("\n")).toHaveLength(73);
    expect(text).toContain("\t'=X <img>");
    key("End");
    key("Enter");
    expect(host.closed).toHaveBeenCalledTimes(1);
    expect(host.jump).toHaveBeenCalledWith(72);
  });

  it("opens the specific message, checks the bit map and filters using a full-width enum value", async () => {
    const raw = "18446744073709551615";
    send.mockResolvedValueOnce(page([signal])).mockResolvedValueOnce(page([{ raw, label: "Running" }]));
    const { btn, host, detail } = setup();
    btn("inspect").click();
    await vi.waitFor(() => expect(detail.querySelector(".dbc-raw")?.textContent).toBe(raw));
    expect(send.mock.calls[0]).toEqual(["dbc_signals", { dbcId: 0, query: { message: 0, offset: 0, category: "all", text: "" } }]);
    expect(send.mock.calls[1]).toEqual(["dbc_values", { dbcId: 0, message: 0, position: 3, offset: 0, text: "" }]);
    expect(detail.querySelector(".dbc-bit-start")?.textContent).toBe("4");
    expect(detail.querySelectorAll(".dbc-bit-over")).toHaveLength(2);
    expect(detail.textContent).toContain("需要 2 字节");
    detail.querySelector<HTMLButtonElement>(".dbc-value button:last-child")!.click();
    expect(host.filter).toHaveBeenCalledWith({ idFrom: 291, idTo: 291, extended: true,
      signalName: "State", signalPosition: 4, signalOp: "==", signalRaw: raw });
  });

  it("drops a late query response after returning to messages", async () => {
    let resolve!: (result: unknown) => void;
    send.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const { list, detail, btn, host } = setup();
    btn("signals").click();
    expect(list.getAttribute("aria-busy")).toBe("true");
    btn("messages").click();
    resolve(page([signal]));
    await new Promise(requestAnimationFrame);
    expect(detail.textContent).toContain("Engine");
    expect(detail.textContent).not.toContain("State");
    btn("filter").click();
    expect(host.filter).toHaveBeenCalledWith({ idFrom: 291, idTo: 291, extended: true });
  });

  it("keeps invalid imports read-only and never acts on a replaced catalog", () => {
    const { btn, host, root } = setup({ ...info, messages: [], errors: [{ line: 9, kind: "bad BO_", context: "bad" }] }, false);
    expect(btn("remove").hidden && btn("filter").hidden).toBe(true);
    host.current.mockReturnValue(false);
    btn("inspect").click();
    expect(root.isConnected).toBe(false);
    expect(host.jump).not.toHaveBeenCalled();
  });

  it("requires an explicit second click to drop the live database", () => {
    const { btn, host } = setup();
    btn("remove").click();
    expect(host.release).not.toHaveBeenCalled();
    btn("remove").click();
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.closed).toHaveBeenCalledTimes(1);
  });

  it("can retry a failed signal page and jump to the declared source line", async () => {
    send.mockRejectedValueOnce(new Error("读取失败")).mockResolvedValueOnce(page([{ ...signal, enumCount: 0 }]));
    const { list, btn, host, detail } = setup();
    btn("signals").click();
    await vi.waitFor(() => expect(list.textContent).toContain("读取失败"));
    list.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(detail.textContent).toContain("State"));
    btn("inspect").click();
    expect(host.jump).toHaveBeenCalledWith(11);
  });
});
