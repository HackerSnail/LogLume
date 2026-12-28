// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DbcBrowser } from "./dbc-browser";
import { call, type DbcInfo } from "./ipc";
import type { DbcSignal } from "./dbc-model";

vi.mock("./ipc", () => ({ call: vi.fn(), IpcError: class extends Error {} }));
const send = vi.mocked(call);
const msg = { id: 2147483939, line: 7, name: "Engine", transmitter: "ECU", signalCount: 1, dlc: 1 };
const info: DbcInfo = { version: "V2", dbcId: 0, nodeCount: 1, messages: [msg], errors: [] };
const signal: DbcSignal = {
  message: 0, position: 3, name: "State", line: 11, littleEndian: false, kind: "u", mux: "m1",
  startBit: 2, length: 5, requiredBytes: 2, factor: 1, offset: 0, minimum: "0",
  maximum: "31", unit: "", matched: null, enumCount: 2, receivers: ["TCU"],
};
function page<T>(rows: T[]) { return { count: rows.length, rows, offset: 0, limit: 60 }; }
const views: DbcBrowser[] = [];
function setup(data = info, active = true) {
  const host = {
    catalog: { path: "C:\\trace.dbc", name: "trace.dbc", info: data }, active, binary: false, current: vi.fn(() => true),
    filter: vi.fn(), jump: vi.fn(), reload: vi.fn(), release: vi.fn(), closed: vi.fn(),
  };
  const view = new DbcBrowser(host);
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
