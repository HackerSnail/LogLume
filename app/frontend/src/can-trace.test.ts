// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { TraceView } from "./can-trace";
import { CanViewIndex } from "./canseries";
import type { DbcInfo, FrameJson } from "./ipc";
import * as declarations from "./dbc-model";

function frame(lineNumber: number, physical: number | null, unit = "V"): FrameJson {
  return {
    lineNumber, timestampMs: 1.25 * lineNumber, channel: 2, canId: 0x123, canIdHex: "0x123",
    dlc: 1, dataHex: "FF", isRemote: false, isFd: false, errorFrame: false,
    signals: [{ name: "Voltage", raw: 32, physical, unit }],
  };
}

const views: TraceView[] = [];
async function open(frames: FrameJson[], binary = false, dbc?: DbcInfo) {
  const index = new CanViewIndex({});
  index.appendFrom(frames);
  const { count, lastIndex } = index.groups[0];
  const closed = vi.fn(), reveal = vi.fn(), current = vi.fn(() => true);
  const view = new TraceView({ index, count, lastIndex, binary, dbc, selected: 0, current, closed, reveal });
  views.push(view);
  await new Promise(requestAnimationFrame);
  const root = document.querySelector<HTMLDialogElement>(".can-trace")!;
  const button = (name: string) => root.querySelector<HTMLButtonElement>("[data-do=" + name + "]")!;
  const plot = root.querySelector<HTMLElement>(".tr-plot")!;
  const cursor = root.querySelector<HTMLInputElement>("[name=cursor]")!;
  const key = (key: string, shiftKey = false) => plot.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey }));
  const select = async (name: string, value: string) => {
    const s = root.querySelector<HTMLSelectElement>("[name=" + name + "]")!;
    s.value = value;
    s.dispatchEvent(new Event("change"));
    await new Promise(requestAnimationFrame);
  };
  return { view, root, plot, button, cursor, select, key, current, closed, reveal };
}

afterEach(() => {
  for (const view of views.splice(0)) view.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CAN trace dialog", () => {
  it("selects physical values, marks gaps, measures deltas and reveals the original table offset", async () => {
    const { button, root, plot, key, closed, reveal, view } = await open([
      frame(10, -5), { ...frame(11, 80), channel: 3 }, frame(14, null), frame(18, 12),
    ]);
    expect(root.querySelector(".tr-value")!.textContent).toBe("-5 V");
    expect(root.querySelector(".tr-mean")!.textContent).toBe("3.5");
    expect(root.querySelector(".tr-wave")!.getAttribute("d")).not.toContain("L");
    expect(root.querySelector(".tr-gap")!.getAttribute("d")).toContain("M");
    key(" ");
    button("gap").click();
    expect(root.querySelector(".tr-value")!.textContent).toBe("物理值无效");
    expect(root.querySelector<SVGElement>(".tr-point")!.style.display).toBe("none");
    button("high").click();
    expect(root.querySelector(".tr-ref")!.textContent).toContain("Δt 10 ms · Δ值 17 V");
    expect(plot.getAttribute("aria-valuenow")).toBe("3");
    key("Enter");
    expect(reveal).toHaveBeenCalledWith(3);
    expect(root.isConnected).toBe(false);
    view.close();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("pans the zoomed window on jumps and keeps the cursor across field and axis changes", async () => {
    const { button, root, cursor, key, select } = await open(Array.from({ length: 30 }, (_, i) => frame(i + 1, i)));
    key("ArrowRight", true);
    expect(cursor.value).toBe("11");
    key("+");
    expect(root.querySelector(".tr-count")!.textContent).toBe("有效 15 / 15");
    key("PageDown");
    key("End");
    expect(cursor.value).toBe("28");
    cursor.value = "1";
    cursor.dispatchEvent(new Event("change"));
    expect(button("prev").disabled).toBe(true);
    expect(cursor.value).toBe("1");
    cursor.value = "999";
    cursor.dispatchEvent(new Event("change"));
    expect(cursor.value).toBe("1");
    key("0");
    key("End");
    await select("field", "b0");
    expect(root.querySelector(".tr-value")!.textContent).toBe("255 · 0xFF");
    await select("axis", "index");
    expect(root.querySelector(".tr-window")!.textContent).toContain("组内帧序号");
    root.querySelector<HTMLInputElement>("[name=step]")!.click();
    await new Promise(requestAnimationFrame);
    expect(root.querySelector(".tr-wave")!.getAttribute("d")).toContain("H");
    expect(cursor.value).toBe("30");
  });

  it("defaults to DLC for remote requests and handles one-point and entirely empty views", async () => {
    const { root, button, select } = await open([
      { ...frame(9, null), dataHex: "", isRemote: true, signals: [], dlc: 5 },
    ], true);
    expect(button("reveal").textContent).toBe("选中第 9 帧");
    expect(button("in").disabled).toBe(true);
    expect(root.querySelector(".tr-value")!.textContent).toBe("5");
    expect(root.querySelector("svg")!.outerHTML).not.toMatch(/NaN|Infinity/);
    await select("field", "interval");
    expect(root.querySelector(".tr-empty")).not.toBeNull();
    expect(button("low").disabled && button("high").disabled).toBe(true);
    expect(button("gap").disabled).toBe(false);
    expect(root.querySelector("svg")!.outerHTML).not.toMatch(/NaN|Infinity/);
  });

  it("copies the reference first, avoids duplicate rows and quotes untrusted spreadsheet units", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { button, key } = await open([frame(1, -2, " =CMD\tbad\n"), frame(2, 3, " =CMD\tbad\n")]);
    button("pin").click();
    button("copy").click();
    expect(writeText.mock.calls[0][0].split("\n")).toHaveLength(2);
    key("ArrowRight");
    button("copy").click();
    const rows = writeText.mock.calls[1][0].split("\n").map(r => r.split("\t"));
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveLength(10);
    expect(rows[1].slice(7, 9)).toEqual(["-2", "' =CMD bad "]);
    expect(rows[2][0]).toBe("2");
  });


  it("navigates and zooms an excursion, showing its source and duration independently of plot redraws", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { root, button, select, cursor, key } = await open(
      Array.from({ length: 32 }, (_, i) => frame(10 + i, i < 3 ? -i : i > 20 && i < 25 ? 26 - i : 1)));
    const limit = (name: string) => root.querySelector<HTMLButtonElement>("[data-limit=" + name + "]")!;
    const input = (name: string) => root.querySelector<HTMLInputElement>("[name=" + name + "]")!;
    button("limits").click();
    input("lower").value = "0";
    input("upper").value = "1";
    limit("run").click();
    await vi.waitFor(() => expect(root.querySelector(".tl-summary")?.textContent).toContain("越界 6 帧，2 段"));
    expect(root.querySelector(".tl-description")?.textContent).toContain("行号 11–12");
    expect(cursor.value).toBe("3");
    expect(root.querySelectorAll(".tr-limit")).toHaveLength(2);
    expect(root.querySelectorAll(".tr-event")).toHaveLength(1);
    limit("longest").click();
    expect(root.querySelector(".tl-description")?.textContent).toContain("首末跨度 3.75 ms");
    expect(button("reveal").textContent).toBe("定位第 31 行");
    limit("end").click();
    expect(button("reveal").textContent).toBe("定位第 34 行");
    limit("zoom").click();
    expect(root.querySelector(".tr-count")!.textContent).toBe("有效 8 / 8");
    expect(root.querySelectorAll(".tr-event")).toHaveLength(1);
    limit("copy").click();
    expect(writeText.mock.calls[0][0].split("\n")[1].startsWith("31\t34\t31\t2\t")).toBe(true);
    await select("check-span", "span");
    expect(root.querySelector(".tr-event")).toBeNull();
    limit("run").click();
    await vi.waitFor(() => expect(root.querySelector(".tl-summary")?.textContent).toContain("越界 4 帧，1 段"));
    key("0");
    expect(root.querySelector(".tl-summary")?.textContent).toContain("第 20–27 帧");
    await select("field", "b0");
    expect(input("lower").value).toBe("");
    expect(root.querySelector(".tr-limit")).toBeNull();
    expect(button("limits").getAttribute("aria-expanded")).toBe("false");
  });

  it("uses sustained runs for locations, shows excluded totals and invalidates results when a criterion changes", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const samples = [1, 2, 3, 10, 12, 13, 14, 15].map((n, i) => frame(n, 20 - i));
    const { root, button, cursor, select } = await open(samples);
    const act = (name: string) => root.querySelector<HTMLButtonElement>("[data-limit=" + name + "]")!;
    const input = (name: string) => root.querySelector<HTMLInputElement>("[name=" + name + "]")!;
    const summary = root.querySelector<HTMLElement>(".tl-summary")!;
    const note = root.querySelector<HTMLElement>(".tl-note")!;
    button("limits").click();
    input("upper").value = "9";
    input("min-frames").value = "4";
    input("max-gap-ms").value = "1.25";
    input("min-ms").value = "3.75";
    input("min-ms").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.waitFor(() => expect(summary.textContent).toContain("越界 4 帧，1 段"));
    expect(summary.textContent).toContain("按间隔断开 2 次");
    expect(summary.textContent).toContain("已排除 4 帧，2 段");
    expect(cursor.value).toBe("5");
    expect(act("next").disabled).toBe(true);
    act("end").click();
    expect(button("reveal").textContent).toBe("定位第 15 行");
    act("copy").click();
    expect(writeText.mock.calls[0][0].split("\n")[1].endsWith("\t4\t3.75\t1.25")).toBe(true);
    input("min-ms").value = "4";
    input("min-ms").dispatchEvent(new Event("input"));
    expect(summary.hidden).toBe(true);
    expect(root.querySelector(".tr-event")).toBeNull();
    act("run").click();
    await vi.waitFor(() => expect(summary.textContent).toContain("越界 0 帧，0 段"));
    expect(note.textContent).toContain("没有符合全部条件");
    expect(root.querySelector<HTMLElement>(".tl-detail")!.hidden).toBe(true);
    act("clear").click();
    for (const key of ["upper", "min-ms", "min-frames", "max-gap-ms"]) expect(input(key).value).toBe("");
    input("lower").value = "1";
    input("min-frames").value = "1.5";
    act("run").click();
    expect(note.textContent).toContain("正整数");
    await select("field", "dlc");
    expect(input("min-frames").value).toBe("");
  });

  it("does not reuse stale limits, renders no invalid geometry, and supports BLF frame labels", async () => {
    const { root, button } = await open([frame(10, 0), frame(13, 0), frame(16, null)], true);
    button("limits").click();
    const run = root.querySelector<HTMLButtonElement>("[data-limit=run]")!;
    const lower = root.querySelector<HTMLInputElement>("[name=lower]")!;
    run.click();
    expect(root.querySelector(".tl-note")!.textContent).toContain("至少");
    lower.value = "1";
    run.click();
    await vi.waitFor(() => expect(root.querySelector(".tl-description")?.textContent).toContain("帧号 10–13"));
    expect(root.querySelector("svg")!.outerHTML).not.toMatch(/NaN|Infinity/);
    expect(root.querySelector(".tr-outside")).not.toBeNull();
    lower.value = "invalid";
    lower.dispatchEvent(new Event("input"));
    expect(root.querySelector(".tr-outside")).toBeNull();
    expect(root.querySelector<HTMLElement>(".tl-detail")!.hidden).toBe(true);
    run.click();
    expect(root.querySelector(".tl-note")!.textContent).toContain("下限");
  });

  it("aligns both plots by sample, including gaps and separately measured reference deltas", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { root, select, button, cursor, reveal } = await open([
      { ...frame(5, 2), dataHex: "10" }, { ...frame(6, 4), channel: 1 },
      { ...frame(7, null), dataHex: "15" }, { ...frame(9, 3), dataHex: "" }, frame(10, 1),
    ]);
    await select("compare", "b0");
    const primary = root.querySelector(".tr-primary")!, second = root.querySelector(".tr-secondary")!;
    const plot = second.querySelector<HTMLElement>(".tr-plot")!;
    const altKey = (key: string) => plot.dispatchEvent(new KeyboardEvent("keydown", { key }));
    expect(root.querySelectorAll(".tr-wave")).toHaveLength(2);
    expect(root.querySelector<HTMLOptionElement>("[name=compare] [value=s0]")!.disabled).toBe(true);
    expect(primary.querySelector(".tr-mean")!.textContent).toBe("2");
    expect(second.querySelector(".tr-mean")!.textContent).toBe("97.3333");
    altKey(" ");
    button("gap").click();
    expect(cursor.value).toBe("2");
    expect(plot.getAttribute("aria-valuetext")).toContain("第 7 行，字节 0 21");
    expect(root.querySelector(".tr-ref")!.textContent).toContain("ΔVoltage — V · Δ字节 0 5");
    expect(primary.querySelector(".tr-guide")!.getAttribute("x1")).toBe(second.querySelector(".tr-guide")!.getAttribute("x1"));
    button("compare-gap").click();
    expect(cursor.value).toBe("3");
    expect(root.querySelector(".tr-other-value")!.textContent).toContain("缺少字节");
    expect(root.querySelector<SVGElement>(".tr-secondary .tr-point")!.style.display).toBe("none");
    altKey("+");
    expect(primary.querySelector(".tr-count")!.textContent).toContain("/ 2");
    expect(second.querySelector(".tr-count")!.textContent).toContain("/ 2");
    button("copy").click();
    const [header, pin, current] = writeText.mock.calls[0][0].split("\n").map(line => line.split("\t"));
    expect(pin[0]).toBe("5");
    expect(current[0]).toBe("9");
    expect(current[header.indexOf("对照状态")]).toBe("缺少字节");
    expect(current[header.indexOf("读数差")]).toBe("1");
    altKey("0");
    button("compare-high").click();
    expect(cursor.value).toBe("4");
    altKey("Enter");
    expect(reveal).toHaveBeenCalledWith(4);
  });

  it("keeps limit bands on the primary only, shares the event window, and clears it on a swap", async () => {
    const { root, select, button, cursor } = await open([frame(1, -3), frame(2, 2), frame(3, -6)]);
    button("limits").click();
    root.querySelector<HTMLInputElement>("[name=lower]")!.value = "0";
    root.querySelector<HTMLButtonElement>("[data-limit=run]")!.click();
    await vi.waitFor(() => expect(root.querySelector(".tr-event")).not.toBeNull());
    await select("compare", "dlc");
    expect(root.querySelectorAll(".tr-limit")).toHaveLength(1);
    expect(root.querySelector(".tr-secondary .tr-outside")).toBeNull();
    expect(root.querySelectorAll(".tr-event")).toHaveLength(2);
    button("pin").click();
    button("low").click();
    button("swap").click();
    await new Promise(requestAnimationFrame);
    expect(root.querySelector<HTMLSelectElement>("[name=field]")!.value).toBe("dlc");
    expect(root.querySelector<HTMLSelectElement>("[name=compare]")!.value).toBe("s0");
    expect(cursor.value).toBe("3");
    expect(root.querySelector(".tr-ref")!.textContent).toContain("ΔVoltage -3 V");
    expect(root.querySelectorAll(".tr-event")).toHaveLength(0);
    expect(button("limits").getAttribute("aria-expanded")).toBe("false");
    await select("field", "s0");
    expect(root.querySelector<HTMLSelectElement>("[name=compare]")!.value).toBe("dlc");
    await select("compare", "");
    expect(root.querySelectorAll(".tr-guide")).toHaveLength(1);
    expect(root.querySelector(".tr-value")!.textContent).toBe("-6 V");
    expect(root.querySelector(".tr-other-value")!.textContent).toBe("");
    expect(button("swap").hidden).toBe(true);
  });

  it("rejects obsolete selections and can inspect a secondary when the primary has no values", async () => {
    const { root, select, button, key } = await open([frame(7, null), frame(8, null)], true);
    await Promise.all([select("compare", "interval"), select("compare", "dlc"), select("compare", "b0")]);
    expect(root.querySelector(".tr-primary .tr-empty")).not.toBeNull();
    expect(root.querySelector(".tr-secondary .tr-name")!.textContent).toBe("字节 0");
    expect(root.querySelectorAll(".tr-point")).toHaveLength(2);
    expect(root.querySelector(".tr-other-value")!.textContent).toContain("0xFF");
    expect(button("high").disabled).toBe(true);
    expect(button("compare-high").disabled).toBe(false);
    key("End");
    expect(button("reveal").textContent).toBe("选中第 8 帧");
    expect(root.querySelector(".tr-secondary svg")!.outerHTML).not.toMatch(/NaN|Infinity/);
  });

  it("cannot reveal a row after the underlying table has been replaced", async () => {
    const { current, button, reveal } = await open([frame(1, 0)]);
    current.mockReturnValue(false);
    button("reveal").click();
    expect(reveal).not.toHaveBeenCalled();
  });
});

describe("declared DBC limits", () => {
  const message = { id: 291, line: 2, transmitter: "ECU", dlc: 4, name: "Drive", signalCount: 74 };
  const dbc = { dbcId: 0, version: "", nodeCount: 1, messages: [{ ...message, id: 0x80000123 }, message], errors: [] };
  const rows = [
    { ...frame(1, 0), msgName: "Drive", signals: [] },
    { ...frame(2, 2), msgName: "Drive", signals: [
      { name: "Range", raw: 1, physical: 1, unit: "V" },
      { name: "Range", raw: 4, physical: 4, unit: "V", dbcIndex: 73 },
    ] },
  ];
  function page(minimum: string, maximum: string, position = 73) {
    const signal = { message: 1, position, name: "Range", unit: "V", minimum, maximum, line: 120 } as declarations.DbcSignal;
    return { count: 74, limit: 60, offset: position, rows: [signal] };
  }

  it("previews the exact declaration only on demand without overwriting manual settings or running a scan", async () => {
    const read = vi.spyOn(declarations, "readSignals").mockResolvedValue(page("-.2500", "2.5e0"));
    const { root, button, select } = await open(rows, false, dbc);
    const input = (name: string) => root.querySelector<HTMLInputElement>("[name=" + name + "]")!;
    const fill = root.querySelector<HTMLButtonElement>("[data-limit=dbc]")!;
    await select("field", "s73");
    expect(read).not.toHaveBeenCalled();
    button("limits").click();
    input("min-frames").value = "3";
    input("lower").value = "11";
    await vi.waitFor(() => expect(fill.hidden).toBe(false));
    expect(read).toHaveBeenCalledWith(0, { message: 1, offset: 73, category: "all", text: "" });
    expect(input("lower").value).toBe("11");
    expect(root.querySelector(".tl-declared")!.textContent).toContain("第 120 行 · -.2500 ～ 2.5e0 V");
    fill.click();
    expect([input("lower").value, input("upper").value, input("min-frames").value]).toEqual(["-.2500", "2.5e0", "3"]);
    expect(root.querySelector<HTMLElement>(".tl-summary")!.hidden).toBe(true);
    expect(document.activeElement).toBe(root.querySelector("[data-limit=run]"));
    await select("field", "b0");
    button("limits").click();
    expect(root.querySelector<HTMLElement>(".tl-declared")!.hidden).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid or imprecise declarations, allows equal bounds with a warning, and ignores late requests", async () => {
    let resolve!: (data: ReturnType<typeof page>) => void;
    const read = vi.spyOn(declarations, "readSignals").mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const { root, button, select } = await open(rows, false, dbc);
    const fill = root.querySelector<HTMLButtonElement>("[data-limit=dbc]")!;
    const decl = root.querySelector<HTMLElement>(".tl-declared")!;
    button("limits").click();
    await select("field", "s73");
    read.mockResolvedValueOnce(page("0", "0"));
    button("limits").click();
    await vi.waitFor(() => expect(decl.textContent).toContain("占位"));
    resolve(page("1", "9", 0));
    await new Promise(requestAnimationFrame);
    expect(decl.textContent).toContain("占位");
    fill.click();
    const lower = root.querySelector<HTMLInputElement>("[name=lower]")!;
    expect(lower.value).toBe("0");
    for (const invalid of [page("1", "0"), page("NaN", "2"), page("1", "1e500"),
      page("0", "18446744073709551615"), page("18446744073709551615", "18446744073709551614"),
      page("1", "2", 0)]) {
      button("limits").click();
      read.mockResolvedValueOnce(invalid);
      button("limits").click();
      await vi.waitFor(() => expect(decl.textContent).toContain("可手动设置"));
      expect(fill.hidden).toBe(true);
      expect(lower.value).toBe("0");
    }
  });
});

describe("excursion list", () => {
  async function list(binary = false) {
    const frames = Array.from({ length: 119 }, (_, i) => frame(500 + 2 * i, i % 2 ? -i : i + 1));
    frames[5].timestampMs = undefined;
    const ctx = await open(frames, binary);
    const { root, button } = ctx;
    const input = (name: string) => root.querySelector<HTMLInputElement>("[name=" + name + "]")!;
    const limit = (key: string) => root.querySelector<HTMLButtonElement>("[data-limit=" + key + "]")!;
    const act = (key: string) => root.querySelector<HTMLButtonElement>("[data-list=" + key + "]")!;
    const dialog = () => root.querySelector<HTMLDialogElement>(".can-limit-list")!;
    const grid = () => dialog().querySelector<HTMLTableElement>("table")!;
    const selected = () => grid().querySelector("tr[aria-selected=true] td")?.textContent;
    const press = (key: string) => grid().dispatchEvent(new KeyboardEvent("keydown", { key }));
    const ready = () => vi.waitFor(() => expect(grid().getAttribute("aria-busy")).toBe("false"));
    const show = async () => { limit("list").click(); await ready(); };
    await ctx.select("compare", "dlc");
    button("limits").click();
    input("lower").value = input("upper").value = "0";
    limit("run").click();
    await vi.waitFor(() => expect(root.querySelector(".tl-description")?.textContent).toContain("高于上限"));
    await show();
    return { ...ctx, dialog, grid, selected, press, act, input, limit, ready, show };
  }

  it("uses the original run number when navigating a filtered table, copying, zooming and revealing a BLF row", async () => {
    const writeText = vi.fn(async (_s: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { root, dialog, selected, act, grid, press, show, select, cursor, reveal, input } = await list(true);
    expect(grid().tBodies[0].rows).toHaveLength(50);
    expect(grid().tHead?.textContent).toContain("起始帧号");
    expect(act("save").hidden).toBe(true);
    await select("side", "below");
    await select("sort", "excess");
    expect(selected()).toBe("118");
    press("PageDown");
    expect(input("page").value).toBe("2");
    expect(selected()).toBe("18");
    act("copy").click();
    const lines = writeText.mock.calls[0][0].split("\n");
    expect(lines).toHaveLength(10);
    expect(lines[1].startsWith("534\t534\t534\t18\t")).toBe(true);
    expect(lines[1].endsWith("\t17")).toBe(true);
    press("End");
    press("ArrowUp");
    press("Enter");
    expect(dialog()).toBeNull();
    expect(cursor.value).toBe("4");
    expect(root.querySelectorAll(".tr-event")).toHaveLength(2);
    await show();
    expect(selected()).toBe("4");
    press("Home");
    act("zoom").click();
    expect(cursor.value).toBe("118");
    expect(root.querySelector(".tr-count")!.textContent).toBe("有效 4 / 4");
    await show();
    press("ArrowDown");
    act("source").click();
    expect(reveal).toHaveBeenCalledWith(115);
    expect(root.isConnected).toBe(false);
  });

  it("isolates empty filters, closes only the list on cancel and discards the query on a new check", async () => {
    const { dialog, select, act, limit, selected, input, grid, show, ready, cursor } = await list();
    await select("clock", "issue");
    expect(selected()).toBe("6");
    expect(grid().textContent).toContain("缺少时间戳");
    await select("side", "above");
    expect(selected()).toBeUndefined();
    expect(act("copy").disabled && act("source").disabled).toBe(true);
    dialog().dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(dialog()).toBeNull();
    expect(cursor.value).toBe("1");
    await show();
    expect(selected()).toBeUndefined();
    limit("run").click();
    expect(dialog()).toBeNull();
    await vi.waitFor(() => expect(input("episode").value).toBe("1"));
    await new Promise(requestAnimationFrame);
    await show();
    expect(selected()).toBe("1");
    input("page").value = "10";
    input("page").dispatchEvent(new Event("change"));
    expect(input("page").value).toBe("1");
    expect(dialog().querySelector(".tr-tip")!.textContent).toContain("1 至 3");
    grid().querySelector<HTMLButtonElement>("[data-key=peak] button")!.click();
    await ready();
    expect(selected()).toBe("119");
    act("direction").click();
    await ready();
    expect(selected()).toBe("118");
    grid().tBodies[0].rows[1].dispatchEvent(new MouseEvent("dblclick"));
    expect(cursor.value).toBe("116");
    expect(dialog()).toBeNull();
  });
});

describe("counter review on the trace", () => {
  function controls(root: HTMLDialogElement) {
    const dialog = () => root.querySelector<HTMLDialogElement>(".can-counter")!;
    const field = (name: string) => dialog().querySelector<HTMLInputElement>("[name=" + name + "]")!;
    const act = (name: string) => dialog().querySelector<HTMLButtonElement>("[data-list=" + name + "]")!;
    const edit = (name: string, value: string) => {
      field(name).value = value;
      field(name).dispatchEvent(new Event("input"));
    };
    const run = async () => {
      act("run").click();
      await vi.waitFor(() => expect(field("events").disabled).toBe(false));
    };
    const state = () => dialog().querySelector(".tc-summary")!.textContent;
    return { dialog, field, act, edit, run, state };
  }

  it("reviews byte counters by nibble, compares adjacent group frames, preserves the filter and reveals the original BLF row", async () => {
    const writeText = vi.fn(async (_s: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const values = ["BE", "CF", "D0", "E3", "F3", "04"];
    const data = values.map((dataHex, i) => ({ ...frame(2 * i + 1, i), dataHex }));
    data.splice(3, 0, { ...frame(6, 0), channel: 3 });
    const { root, select, button, cursor, reveal } = await open(data, true);
    const { dialog, act, field, run, state } = controls(root);
    await select("field", "b0");
    button("counter").click();
    act("low").click();
    expect(field("modulus").value).toBe("16");
    await run();
    expect(state()).toContain("比较 5 次 · 回绕 1 · 跳号 1 · 重复 1");
    expect(dialog().querySelector("thead")!.textContent).toContain("当前帧号");
    expect(act("save").hidden).toBe(true);
    act("pair").click();
    expect(document.querySelector(".can-comparison")!.textContent).toContain("第 5 帧");
    expect(document.querySelector(".can-comparison")!.textContent).toContain("第 7 帧");
    document.querySelector<HTMLButtonElement>("[data-cc=close]")!.click();
    await select("events", "repeat");
    act("copy").click();
    expect(writeText.mock.calls[0][0].split("\n")[1].split("\t").slice(0, 7))
      .toEqual(["9", "7", "5", "重复", "3", "4", "3"]);
    act("previous").click();
    expect(dialog()).toBeNull();
    expect(cursor.value).toBe("4");
    button("counter").click();
    expect(field("events").value).toBe("repeat");
    act("source").click();
    expect(reveal).toHaveBeenCalledWith(5);
    expect(root.isConnected).toBe(false);
  });

  it("rejects a bad bit range, clears stale output on edit or field switch, and hides for floats and intervals", async () => {
    const data = [frame(2, -1), frame(4, 0)];
    for (const row of data) row.signals[0].floatType = "f64";
    const { root, button, select, view } = await open(data);
    const { dialog, act, field, edit, run } = controls(root);
    expect(button("counter").hidden).toBe(true);
    await select("field", "b0");
    button("counter").click();
    act("high").click();
    edit("width", "5");
    act("run").click();
    expect(dialog().querySelector(".tl-empty")!.textContent).toContain("位段");
    act("byte").click();
    await run();
    expect(dialog().querySelectorAll("tbody tr")).toHaveLength(1);
    edit("gap", "0.1");
    expect(dialog().querySelectorAll("tbody tr")).toHaveLength(0);
    expect(act("source").disabled).toBe(true);
    await run();
    expect(dialog().querySelector("tbody")!.textContent).toContain("时间中断");
    await select("field", "interval");
    expect(dialog()).toBeNull();
    expect(button("counter").hidden).toBe(true);
    await select("field", "b0");
    button("counter").click();
    expect(field("gap").value).toBe("");
    await run();
    act("pair").click();
    view.close();
    expect(document.querySelector(".can-comparison")).toBeNull();
  });

  it("does not overwrite user values with late DBC metadata and can explicitly fill the exact signed bounds", async () => {
    const signal = { name: "Voltage", position: 0, message: 0, unit: "V", length: 64, kind: "i", line: 8 } as declarations.DbcSignal;
    let finish!: (data: declarations.Page<declarations.DbcSignal>) => void;
    const read = vi.spyOn(declarations, "readSignals").mockImplementation(() => new Promise(done => { finish = done; }));
    const message = { id: 291, line: 2, transmitter: "ECU", dlc: 1, name: "Drive", signalCount: 1 };
    const { root, button } = await open([{ ...frame(10, 0), msgName: "Drive" }], false,
      { dbcId: 12, version: "", nodeCount: 1, messages: [message], errors: [] });
    const { act, field, edit, run, dialog } = controls(root);
    expect(read).not.toHaveBeenCalled();
    button("counter").click();
    edit("modulus", "15");
    edit("start", "1");
    finish({ count: 1, limit: 60, offset: 0, rows: [signal] });
    await vi.waitFor(() => expect(act("use").hidden).toBe(false));
    expect(field("modulus").value).toBe("15");
    expect(field("start").value).toBe("1");
    act("use").click();
    expect(field("start").value).toBe("-9223372036854775808");
    expect(field("modulus").value).toBe("18446744073709551616");
    await run();
    expect(dialog().querySelector(".tl-empty")!.textContent).toContain("没有可比较");
    expect(act("copy").disabled).toBe(true);
  });
});
