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
