// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { CanPanel, FrameStore } from "./canpanel";
import { CanFilterBar } from "./canfields";
import type { FrameJson } from "./ipc";

function frame(lineNumber: number): FrameJson {
  return {
    lineNumber,
    channel: 1,
    canId: 0x100 + lineNumber,
    canIdHex: "0x100",
    dlc: 8,
    dataHex: "DEADBEEF",
    isRemote: false,
    isFd: false,
    errorFrame: false,
    signals: [],
  };
}

describe("FrameStore (spec §7.4 batched frame accumulation)", () => {
  it("frame_store_appends_in_order: two pushes keep insert order, length grows", () => {
    const s = new FrameStore();
    s.push([frame(1), frame(2)]);
    s.push([frame(3)]);
    expect(s.length).toBe(3);
    expect(s.all().map((f) => f.lineNumber)).toEqual([1, 2, 3]);
  });

  it("frame_store_clear: empties the store", () => {
    const s = new FrameStore();
    s.push([frame(1), frame(2)]);
    s.clear();
    expect(s.length).toBe(0);
    expect(s.all()).toEqual([]);
  });

  it("keeps the frame row across the scroll viewport and anchors its details below it", async () => {
    const host = document.createElement("div");
    const store = new FrameStore();
    store.push([frame(1), frame(2)]);
    const view = new CanPanel(host, {
      onRowActivate: () => {},
      onError: (err) => { throw new Error(err); },
    });
    view.attachStore(store);
    await new Promise(requestAnimationFrame);
    const first = host.querySelector<HTMLElement>(".can-row")!;
    expect(first.parentElement!.parentElement!.style.width).not.toBe("1px");
    first.click();
    await new Promise(requestAnimationFrame);
    const detail = host.querySelector<HTMLElement>(".can-signals")!;
    const second = host.querySelectorAll<HTMLElement>(".can-row")[1];
    expect(parseInt(second.style.top)).toBe(parseInt(detail.style.top) + parseInt(detail.style.height));
    view.destroy();
  });

  it("frame_store_revision: bumps on every mutation, so the panel can skip re-filtering on scroll", () => {
    const s = new FrameStore();
    const r0 = s.revision;
    s.push([frame(1)]);
    expect(s.revision).toBe(r0 + 1);
    s.push([frame(2), frame(3)]);
    expect(s.revision).toBe(r0 + 2);
    s.clear();
    expect(s.revision).toBe(r0 + 3);
    // read-only access never advances the revision
    const before = s.revision;
    s.all();
    void s.length;
    expect(s.revision).toBe(before);
  });
});

function setup() {
  const host = document.createElement("div");
  const store = new FrameStore();
  store.push([frame(1), frame(2), { ...frame(1), lineNumber: 3, dataHex: "DEADBE00" }]);
  const opts = {
    onRowActivate: vi.fn(), onCopy: vi.fn(), onFilterChange: vi.fn(),
    onError: (err: string) => { throw new Error(err); },
  };
  const panel = new CanPanel(host, opts);
  panel.attachStore(store);
  const button = (s: string) => Array.from(host.querySelectorAll("button")).find((el) => el.textContent === s)!;
  const key = (key: string) => host.querySelector(".can-scroll")!.dispatchEvent(new KeyboardEvent("keydown", { key }));
  return { host, store, panel, opts, button, key };
}

describe("CAN frames and statistics", () => {
  it("waits for a just-opened dock to index the active filter and skips superseded requests", async () => {
    const { panel } = setup();
    try {
      const pending = panel.openTrace();
      panel.setFilter({ idFrom: 0x102 });
      await pending;
      expect(document.querySelector(".can-trace")).toBeNull();
      panel.setFilter({ idTo: 0x101 });
      await panel.openTrace();
      await vi.waitFor(() => expect(document.querySelector(".can-trace .tr-count")?.textContent).toBe("有效 2 / 2"));
    } finally { panel.destroy(); }
  });

  it("explains when an active filter leaves a command with no group to plot", async () => {
    const onError = vi.fn(), store = new FrameStore();
    store.push([frame(1)]);
    const panel = new CanPanel(document.createElement("div"), { onError, onRowActivate: vi.fn() });
    try {
      panel.attachStore(store);
      panel.setFilter({ channel: 3 });
      await panel.openTrace();
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("筛选"));
      expect(document.querySelector(".can-trace")).toBeNull();
    } finally { panel.destroy(); }
  });

  it("opens a filtered group snapshot from statistics and reveals the chosen original row", async () => {
    const { panel, host, button, store, opts } = setup();
    button("ID 统计").click();
    await new Promise(requestAnimationFrame);
    const opening = panel.openTrace(0);
    store.push([{ ...frame(1), lineNumber: 4 }]);
    panel.render();
    await opening;
    await new Promise(requestAnimationFrame);
    const dialog = document.querySelector<HTMLDialogElement>("dialog.can-trace")!;
    expect(dialog.querySelector(".tr-count")!.textContent).toBe("有效 2 / 2");
    expect(dialog.querySelector<HTMLInputElement>("[name=cursor]")!.value).toBe("2");
    dialog.querySelector<HTMLButtonElement>("[data-do=reveal]")!.click();
    await new Promise(requestAnimationFrame);
    expect(opts.onRowActivate).toHaveBeenCalledWith(3, true);
    expect(host.querySelector<HTMLElement>(".can-row[aria-selected=true][aria-expanded=true]")!.dataset.lineNumber).toBe("3");
    expect(dialog.isConnected).toBe(false);
    panel.destroy();
  });

  it("opens changed bytes by offset, drops old menus and closes traces on a store reset", async () => {
    const { panel, host, store, button, key } = setup();
    await new Promise(requestAnimationFrame);
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    const action = panel.groupActions(0).find(a => a.label.includes("趋势图"))!;
    host.querySelector<HTMLButtonElement>(".can-bytes mark button")!.click();
    await vi.waitFor(() => expect(document.querySelector(".can-trace .tr-value")?.textContent).toBe("0 · 0x00"));
    store.clear();
    panel.render();
    await new Promise(requestAnimationFrame);
    expect(button("趋势图").disabled).toBe(true);
    expect(document.querySelector(".can-trace")).toBeNull();
    store.push([frame(42)]);
    panel.render();
    await new Promise(requestAnimationFrame);
    action.run();
    await new Promise(requestAnimationFrame);
    expect(document.querySelector(".can-trace")).toBeNull();
    key("t");
    await vi.waitFor(() => expect(document.querySelector(".can-trace")).not.toBeNull());
    panel.destroy();
    expect(document.querySelector(".can-trace")).toBeNull();
  });

  it("keeps a pinned frame through filtering and appends, and drops it with stale menus on replacement", async () => {
    const { panel, host, store, key } = setup();
    const pin = host.querySelector<HTMLButtonElement>(".can-pin")!;
    const dialog = () => document.querySelector<HTMLDialogElement>(".can-comparison");
    try {
      await new Promise(requestAnimationFrame);
      key("Home");
      key("p");
      expect(pin.textContent).toContain("第 1 行");
      const old = panel.groupActions(1).find(c => c.label.includes("与基准对照"))!;
      panel.setFilter({ idFrom: 0x102 });
      await new Promise(requestAnimationFrame);
      old.run();
      await new Promise(requestAnimationFrame);
      expect(dialog()).toBeNull();
      expect(pin.hidden).toBe(false);
      store.push([frame(10)]);
      panel.render();
      key("c");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(dialog()!.textContent).toContain("第 1 行");
      expect(dialog()!.textContent).toContain("第 2 行");
      expect(dialog()!.querySelector<HTMLButtonElement>("[data-cc=signals]")!.hidden).toBe(true);
      const replace = panel.groupActions(0).find(c => c.label.includes("改用"))!;
      store.clear();
      store.push([frame(30)]);
      panel.render();
      await new Promise(requestAnimationFrame);
      expect(dialog()).toBeNull();
      expect(pin.hidden).toBe(true);
      replace.run();
      expect(pin.hidden).toBe(true);
      key("p");
      expect(pin.textContent).toContain("第 30 行");
      panel.attachStore(new FrameStore());
      expect(pin.hidden).toBe(true);
    } finally { panel.destroy(); }
  });

  it("compares a visible series predecessor across interleaved IDs and skips requests and errors", async () => {
    const { panel, store, button, key } = setup();
    store.push([{ ...frame(4), errorFrame: true }, { ...frame(5), isRemote: true }]);
    try {
      await new Promise(requestAnimationFrame);
      const comparisonItems = (i: number) => panel.groupActions(i).filter(c => /基准|对照/.test(c.label));
      expect(comparisonItems(3)).toHaveLength(0);
      expect(comparisonItems(4)).toHaveLength(0);
      const previous = comparisonItems(2).find(c => c.label.includes("上一帧"))!;
      previous.run();
      const dialog = () => document.querySelector<HTMLDialogElement>(".can-comparison");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      const cards = dialog()!.querySelectorAll(".cc-meta");
      expect(cards[0].textContent).toContain("第 1 行");
      expect(cards[1].textContent).toContain("第 3 行");
      dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));
      button("ID 统计").click();
      expect(comparisonItems(0)).toHaveLength(0);
      key("p");
      key("c");
      await new Promise(requestAnimationFrame);
      expect(dialog()).toBeNull();
    } finally { panel.destroy(); }
  });

  it("binds frame, summary and signal definition commands to the decoded snapshot", async () => {
    const store = new FrameStore(), host = document.createElement("div");
    const selected = { ...frame(1), msgName: "Bench", signals: [
      { name: "Speed", raw: 4, physical: 8, unit: "rpm", dbcIndex: 3 },
    ] };
    store.push([selected, { ...frame(2), lineNumber: 2 }]);
    const onDefinition = vi.fn();
    let dbc = { dbcId: 1, version: "", messages: [], errors: [], nodeCount: 1 };
    const panel = new CanPanel(host, { onRowActivate: vi.fn(), onError: vi.fn(), onDefinition, dbc: () => dbc });
    try {
      panel.attachStore(store);
      await new Promise(requestAnimationFrame);
      const group = () => panel.groupActions(0).find(a => a.label.includes("DBC"))!;
      group().run();
      expect(onDefinition).toHaveBeenCalledWith(selected, undefined);
      expect(panel.groupActions(1).some(a => a.label.includes("DBC"))).toBe(false);
      host.querySelector<HTMLElement>(".can-row")!.click();
      await new Promise(requestAnimationFrame);
      const cmd = panel.signalActions(host.querySelector<HTMLElement>(".can-signals td")!).find(a => a.label.includes("DBC"))!;
      cmd.run();
      expect(onDefinition).toHaveBeenLastCalledWith(selected, 3);
      dbc = { ...dbc, dbcId: 9 };
      cmd.run();
      expect(onDefinition).toHaveBeenCalledTimes(2);
      Array.from(host.querySelectorAll("button")).find(el => el.textContent === "ID 统计")!.click();
      await new Promise(requestAnimationFrame);
      const summary = group();
      summary.run();
      expect(onDefinition).toHaveBeenCalledTimes(3);
      store.clear();
      summary.run();
      expect(onDefinition).toHaveBeenCalledTimes(3);
    } finally { panel.destroy(); }
  });

  it("targets the actual DBC position in a sparse signal menu and ignores a replaced store", async () => {
    const { panel, host, store, key, opts } = setup();
    store.push([{ ...frame(1), lineNumber: 7, signals: [
      { name: "Mode", raw: 1, physical: 1, unit: "" },
      { name: "Speed", raw: 4, physical: 8, unit: "rpm", dbcIndex: 3 },
    ] }]);
    await new Promise(requestAnimationFrame);
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    const commands = panel.signalActions(host.querySelector<HTMLElement>(".can-signals tbody tr:last-child td")!);
    commands.find(x => x.label.includes("趋势图"))!.run();
    await vi.waitFor(() => expect(document.querySelector<HTMLSelectElement>(".can-trace [name=field]")?.value).toBe("s3"));
    commands.find(x => x.label.endsWith("有此信号"))!.run();
    expect(opts.onFilterChange).toHaveBeenLastCalledWith(expect.objectContaining({
      signalName: "Speed", signalPosition: 4, signalOp: "present",
    }));
    panel.attachStore(new FrameStore());
    expect(document.querySelector(".can-trace")).toBeNull();
    panel.destroy();
  });

  it("shows IEEE numbers separately from exact bits, even for invalid measurements", async () => {
    const { panel, store, host, key, opts } = setup();
    store.push([{ ...frame(6), signals: [
      { name: "Voltage", raw: 3242721280, floatType: "f32", rawFloat: "-12.5", physical: -5.25, unit: "V" },
      { name: "Clock", raw: 18442240474082181120, rawExact: "18442240474082181120",
        floatType: "f64", rawFloat: "-inf", physical: null, unit: "s" },
      { name: "State", raw: 3, physical: 3, unit: "" },
    ] }]);
    await new Promise(requestAnimationFrame);
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    const rows = host.querySelectorAll<HTMLTableRowElement>(".can-signals tbody tr");
    const values = (i: number) => [...rows[i].cells].map(c => c.textContent);
    expect(values(0)).toEqual(["Voltage", "-12.5", "-5.25", "—", "V", "f32", "0xC1480000"]);
    expect(values(1)).toEqual(["Clock", "-inf", "—", "—", "s", "f64", "0xFFF0000000000000"]);
    expect(values(2)).toEqual(["State", "3", "3", "—", "—", "整数", "—"]);
    const actions = panel.signalActions(rows[1].cells[6]);
    actions.find(a => a.label.includes("原始位相同"))!.run();
    expect(opts.onFilterChange).toHaveBeenCalledWith(expect.objectContaining({
      signalName: "Clock", signalOp: "==", signalRaw: "18442240474082181120",
    }));
    panel.destroy();
  });

  it("shows the per-frame FD flags without splitting a series when they change", async () => {
    const { host, store, panel, key } = setup();
    store.push([{ ...frame(4), isFd: true, brs: false, esi: true },
      { ...frame(4), isFd: true, brs: true, esi: false, lineNumber: 5 }]);
    await new Promise(requestAnimationFrame);
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    const note = host.querySelector(".can-detail-note")!.textContent;
    expect(note).toContain("上一帧在第 4 行");
    expect(note).toContain("BRS 1 · ESI 0");
    panel.destroy();
  });

  it("reveals the last detail cleanly beyond the spacer limit and keeps keyboard selection", async () => {
    const { host, store, panel } = setup();
    const grid = host.querySelector<HTMLElement>(".can-scroll")!;
    Object.defineProperty(grid, "clientHeight", { value: 240 });
    store.push(Array(340_000).fill(frame(4)));
    store.push([frame(340_004)]);
    await new Promise(requestAnimationFrame);
    const key = (key: string) => grid.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    const selected = host.querySelector<HTMLElement>(".can-row[aria-selected=true]")!;
    expect(selected.dataset.lineNumber).toBe("340004");
    const detail = host.querySelector<HTMLElement>(".can-signals")!;
    const offset = parseFloat(detail.parentElement!.style.transform.replace("translateY(", ""));
    expect(offset + parseFloat(detail.style.top) + parseFloat(detail.style.height)).toBeCloseTo(grid.scrollTop + 240);
    key("PageUp");
    await new Promise(requestAnimationFrame);
    expect(host.querySelector<HTMLElement>(".can-row[aria-selected=true]")!.dataset.frameIndex).toBe("339994");
    panel.destroy();
  });

  it("shows exact wide raw integers, signed enums and an explicit gap on overflow", async () => {
    const { host, store, panel, key } = setup();
    store.push([{ ...frame(4), signals: [
      { name: "Full", raw: 2 ** 64, rawExact: "18446744073709551615", physical: 2 ** 64,
        enumText: "Maximum", unit: "ticks" },
      { name: "Signed", raw: -1, physical: -0.5, enumText: "Negative", unit: "" },
      { name: "Voltage", raw: 255, physical: null, unit: "V" },
    ] }]);
    await new Promise(requestAnimationFrame);
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    const rows = Array.from(host.querySelectorAll<HTMLTableRowElement>(".can-signals tbody tr"));
    expect(rows[0].cells[1].textContent).toBe("18446744073709551615");
    expect(rows[0].cells[2].title).toContain("双精度");
    expect(rows[0].cells[3].textContent).toBe("Maximum");
    expect(rows[1].cells[1].textContent).toBe("-1");
    expect(rows[1].cells[3].textContent).toBe("Negative");
    expect(rows[2].cells[2].textContent).toBe("—");
    expect(rows[2].cells[2].title).toContain("溢出");
    panel.destroy();
  });

  it("binds signal actions to their source and drops stale comparisons before replacing a filter", async () => {
    const { panel, store, host, key, opts } = setup();
    const signal = { name: "Counter", raw: 2 ** 64, rawExact: "18446744073709551615", physical: 1,
      enumText: "RUN", unit: "" };
    store.push([{ ...frame(8), signals: [signal] }]);
    panel.setFilter({ signalName: "Counter", signalOp: "==", signalValue: 1, dataHex: "DE" });
    await new Promise(requestAnimationFrame);
    key(" ");
    await new Promise(requestAnimationFrame);
    const commands = panel.signalActions(host.querySelector<HTMLElement>(".can-signals td")!);
    expect(commands.map(x => x.label)).toContain("同组 · 原始值相同");
    commands.find(x => x.label.endsWith("原始值相同"))!.run();
    expect(opts.onFilterChange).toHaveBeenLastCalledWith({
      idFrom: 0x108, idTo: 0x108, frameKind: "classic", channel: 1, extended: false, dataHex: "DE",
      signalName: "Counter", signalPosition: 1, signalRaw: "18446744073709551615", signalOp: "==",
    });
    panel.attachStore(new FrameStore());
    commands.find(x => x.label.endsWith("枚举相同"))!.run();
    expect(opts.onFilterChange).toHaveBeenCalledTimes(1);
    panel.destroy();
  });

  it("copies all groups, drills down and restores the original filter", async () => {
    const { panel, host, button, opts } = setup();
    panel.setFilter({ dataHex: "DE" });
    button("ID 统计").click();
    await new Promise(requestAnimationFrame);
    expect(host.querySelectorAll(".can-row")).toHaveLength(2);
    button("复制统计").click();
    expect(opts.onCopy.mock.calls[0][0].split("\n")).toHaveLength(3);
    host.querySelector<HTMLElement>(".can-row")!.click();
    await new Promise(requestAnimationFrame);
    expect(opts.onFilterChange).toHaveBeenLastCalledWith({
      idFrom: 0x101, idTo: 0x101, dataHex: "DE", extended: false, channel: 1, frameKind: "classic",
    });
    expect(host.querySelector(".can-status")!.textContent).toBe("2/3 帧");
    expect(opts.onRowActivate).not.toHaveBeenCalled();
    button("返回统计").click();
    await new Promise(requestAnimationFrame);
    expect(opts.onFilterChange).toHaveBeenLastCalledWith({ dataHex: "DE" });
    expect(host.querySelector(".can-status")!.textContent).toBe("2 组 · 3/3 帧");
    panel.destroy();
  });

  it("keeps expanded details during appends and resets on clear or same-generation doc switch", async () => {
    const { host, store, panel, key, opts } = setup();
    await new Promise(requestAnimationFrame);
    key("End");
    key(" ");
    await new Promise(requestAnimationFrame);
    expect(opts.onRowActivate).not.toHaveBeenCalled();
    expect(host.querySelector(".can-bytes mark")!.textContent).toBe("00");
    store.push([frame(4)]);
    panel.setFilter({});
    panel.render();
    await new Promise(requestAnimationFrame);
    expect(host.querySelector(".can-signals")!.textContent).toContain("第 1 行");
    key("Home");
    key("Enter");
    expect(opts.onRowActivate).toHaveBeenCalledWith(1);
    const second = new FrameStore();
    second.push([frame(42)]);
    panel.attachStore(second);
    await new Promise(requestAnimationFrame);
    expect(host.querySelector(".can-row")!.getAttribute("data-line-number")).toBe("42");
    expect(host.querySelector(".can-signals")).toBeNull();
    second.clear();
    second.push([frame(43)]);
    panel.render();
    await new Promise(requestAnimationFrame);
    expect(host.querySelector(".can-row")!.getAttribute("data-line-number")).toBe("43");
    panel.destroy();
  });
});

it("round-trips a definition number until the message or signal identity is edited", () => {
  const apply = vi.fn();
  const bar = new CanFilterBar(apply);
  const get = (name: string) => bar.element.querySelector<HTMLInputElement>("[name=" + name + "]")!;
  const filter = { idFrom: 0x123, idTo: 0x123, signalName: "Speed", signalPosition: 3, signalOp: "present" } as const;
  bar.restore(filter);
  const more = bar.element.querySelector("button")!;
  more.click();
  more.click();
  expect(get("signalPosition").value).toBe("3");
  get("channel").value = "1";
  get("channel").dispatchEvent(new Event("input", { bubbles: true }));
  expect(bar.commit()).toBe(true);
  expect(apply).toHaveBeenLastCalledWith({ ...filter, channel: 1 });
  get("signalPosition").value = "0";
  expect(bar.commit()).toBe(false);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(get("signalPosition").getAttribute("aria-invalid")).toBe("true");
  for (const key of ["signalName", "idFrom", "idTo", "extended", "msgName"]) {
    bar.restore(filter);
    get(key).dispatchEvent(new Event("input", { bubbles: true }));
    expect(get("signalPosition").value).toBe("");
  }
});

it("restores raw, enum, presence and physical controls without leaking old values or operators", () => {
  const apply = vi.fn();
  const bar = new CanFilterBar(apply);
  const get = (name: string) => bar.element.querySelector<HTMLInputElement>("[name=" + name + "]")!;
  bar.restore({ signalName: "Mode", signalRaw: "18446744073709551615", signalOp: ">=" });
  expect(get("signalKind").value).toBe("raw");
  expect(get("signalValue").value).toBe("18446744073709551615");
  expect(bar.commit()).toBe(true);
  expect(apply).toHaveBeenLastCalledWith({ signalName: "Mode", signalRaw: "18446744073709551615", signalOp: ">=" });
  get("signalValue").value = " RUN ";
  get("signalKind").value = "enum";
  get("signalKind").dispatchEvent(new Event("change", { bubbles: true }));
  expect(get("signalOp").value).toBe("==");
  expect(apply).toHaveBeenLastCalledWith({ signalName: "Mode", signalEnum: " RUN ", signalOp: "==" });
  bar.restore({ signalName: "Mode", signalEnum: "RUN", signalOp: "!=" });
  expect(get("signalOp").value).toBe("!=");
  expect(get("signalKind").value).toBe("enum");
  expect(get("signalValue").value).toBe("RUN");
  bar.restore({ signalName: "Mode", signalOp: "missing" });
  expect(get("signalValue").hidden && get("signalOp").hidden).toBe(true);
  bar.commit();
  expect(apply).toHaveBeenLastCalledWith({ signalName: "Mode", signalOp: "missing" });
  bar.restore({ signalName: "Mode", signalOp: "==", signalEnumCode: "9007199254740994" });
  expect(get("signalKind").value).toBe("enumCode");
  expect(bar.commit()).toBe(true);
  expect(apply).toHaveBeenLastCalledWith({ signalName: "Mode", signalEnumCode: "9007199254740994", signalOp: "==" });
  bar.restore({ signalOp: "unmapped" });
  expect(get("signalKind").value).toBe("unmapped");
  expect(get("signalName").placeholder).toBe("任意信号");
  expect(get("signalValue").hidden && get("signalOp").hidden).toBe(true);
  expect(bar.element.querySelector(".has-filter")).not.toBeNull();
  expect(bar.commit()).toBe(true);
  expect(apply).toHaveBeenLastCalledWith({ signalOp: "unmapped" });
  bar.restore({ signalOp: "nonfinite" });
  expect(get("signalKind").value).toBe("nonfinite");
  expect(get("signalName").placeholder).toBe("任意信号");
  expect(get("signalValue").hidden && get("signalOp").hidden).toBe(true);
  expect(bar.element.querySelector(".has-filter")).not.toBeNull();
  bar.commit();
  expect(apply).toHaveBeenLastCalledWith({ signalOp: "nonfinite" });
  bar.restore();
  expect(get("signalKind").value).toBe("physical");
  expect(get("signalOp").value).toBe(">");
  expect(get("signalValue").hidden).toBe(false);
  expect(get("signalValue").value).toBe("");
  expect(bar.element.querySelector(".has-filter")).toBeNull();
});

it("blocks invalid export drafts, focuses their field and restores valid advanced conditions", () => {
  const apply = vi.fn();
  const toolbar = new CanFilterBar(apply);
  document.body.append(toolbar.element);
  const input = (name: string) => toolbar.element.querySelector<HTMLInputElement>("[name=" + name + "]")!;
  input("dataHex").value = "A";
  expect(toolbar.commit(true)).toBe(false);
  expect(apply).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(input("dataHex"));
  expect(input("dataHex").getAttribute("aria-invalid")).toBe("true");
  expect(toolbar.element.querySelector<HTMLElement>(".can-extra")!.hidden).toBe(false);
  input("dataHex").value = "ab cd";
  input("dataHex").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(apply).toHaveBeenLastCalledWith({ dataHex: "ABCD" });
  toolbar.restore({ idFrom: 0x123, channel: 0, extended: false, signalValue: 0, signalName: "Temp", signalOp: "<" });
  expect(input("idFrom").value).toBe("0x123");
  expect(input("extended").value).toBe("standard");
  expect(input("channel").value).toBe("0");
  expect(input("signalOp").value).toBe("<");
  toolbar.element.querySelectorAll("button")[1].click();
  expect(apply).toHaveBeenLastCalledWith({});
  expect(input("signalOp").value).toBe(">");
  expect(toolbar.element.querySelector("[aria-invalid]")).toBeNull();
  toolbar.element.remove();
});
