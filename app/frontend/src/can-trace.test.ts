// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { TraceView } from "./can-trace";
import { CanViewIndex } from "./canseries";
import type { FrameJson } from "./ipc";

function frame(lineNumber: number, physical: number | null, unit = "V"): FrameJson {
  return {
    lineNumber, timestampMs: 1.25 * lineNumber, channel: 2, canId: 0x123, canIdHex: "0x123",
    dlc: 1, dataHex: "FF", isRemote: false, isFd: false, errorFrame: false,
    signals: [{ name: "Voltage", raw: 32, physical, unit }],
  };
}

const views: TraceView[] = [];
async function open(frames: FrameJson[], binary = false) {
  const index = new CanViewIndex({});
  index.appendFrom(frames);
  const { count, lastIndex } = index.groups[0];
  const closed = vi.fn(), reveal = vi.fn(), current = vi.fn(() => true);
  const view = new TraceView({ index, count, lastIndex, binary, selected: 0, current, closed, reveal });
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

  it("cannot reveal a row after the underlying table has been replaced", async () => {
    const { current, button, reveal } = await open([frame(1, 0)]);
    current.mockReturnValue(false);
    button("reveal").click();
    expect(reveal).not.toHaveBeenCalled();
  });
});
