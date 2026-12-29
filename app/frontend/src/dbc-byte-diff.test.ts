// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { byteChanges, changeSummary, changesTsv } from "./dbc-byte-diff";
import { TrialBytes } from "./dbc-trial-bits";
import type { DbcSignal } from "./dbc-model";

describe("DBC payload comparison", () => {
  it("reports each toggled bit for every byte pair, including the last CAN FD bit", () => {
    for (let i = 0; i < 256; i++) {
      for (let j = 0; j < 256; j++) {
        const changes = byteChanges([i], [j]);
        const mask = changes[0]?.bits.reduce((bits, n) => bits + 2 ** n, 0) ?? 0;
        if (mask !== (i ^ j) || changes.length !== Number(i !== j)) throw new Error(`${i} → ${j}`);
      }
    }
    const base = Array(64).fill(255);
    const next = [...base];
    next[63] = 126;
    const delta = byteChanges(base, next);
    expect(changeSummary(delta)).toBe("改 1 字节 / 2 位");
    expect(changesTsv(delta).split("\r\n")[1]).toBe("63\t修改\t0xFF\t0x7E\t0x81\t7 0\t511 504");
  });

  it("never invents zero bits for a missing or added byte", () => {
    const removed = byteChanges([0, 0x81, 0], [0, 0x80]);
    expect(changeSummary(removed)).toBe("改 1 字节 / 1 位 · 缺少 1 字节");
    expect(changesTsv(removed).split("\r\n")[2]).toBe("2\t缺少\t0x00\t\t\t\t");
    const added = byteChanges([], [0]);
    expect(changeSummary(added)).toBe("新增 1 字节");
    expect(changesTsv(added).split("\r\n")[1]).toBe("0\t新增\t\t0x00\t\t\t");
    expect(changeSummary(byteChanges([], []))).toBe("无变化");
  });
});

describe("DBC bit controls", () => {
  afterEach(() => document.body.replaceChildren());

  function setup(base: number[], data = base) {
    const root = document.createElement("div");
    document.body.append(root);
    const copy = vi.fn();
    const apply = vi.fn((value: number[]) => { panel.update(value); });
    const panel = new TrialBytes(root, base, "原帧", { apply, copy });
    panel.update(data);
    const btn = (q: string) => root.querySelector<HTMLButtonElement>(q)!;
    const cmd = (k: string) => btn(`[data-byte=${k}]`);
    const byte = (i: number) => btn(`[data-index="${i}"]`);
    const bit = (b: number) => btn(`[data-bit="${b}"]`);
    const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key }));
    return { panel, root, copy, apply, cmd, byte, bit, press };
  }

  it("maps non-byte-aligned Motorola fields and follows declaration changes without toggling any bits", () => {
    const { panel, apply, cmd, byte, bit } = setup([0x04, 0xf0, 0]);
    const field = { position: 8, name: "Load", startBit: 2, length: 7, littleEndian: false } as DbcSignal;
    panel.highlight(field);
    expect(byte(0).title).toContain("0x07");
    expect(byte(1).title).toContain("0xF0");
    cmd("toggle").click();
    expect(bit(2).title).toContain("DBC 位 2 · 原始值位 6");
    expect(bit(3).title).not.toContain("原始值位");
    cmd("nextByte").click();
    expect(bit(7).title).toContain("DBC 位 15 · 原始值位 3");
    expect(bit(4).title).toContain("原始值位 0");
    panel.highlight({ ...field, position: 9, startBit: 16, littleEndian: true }, true);
    expect(bit(0).title).toContain("DBC 位 16 · 原始值位 0");
    expect(bit(6).getAttribute("aria-pressed")).toBe("false");
    expect(apply).not.toHaveBeenCalled();
  });

  it("moves across byte boundaries, sets and clears bits, pins a copy and restores a byte", () => {
    const original = [0x00, 0xa5];
    const { apply, copy, cmd, byte, bit, press, panel } = setup(original);
    byte(0).click();
    press("End");
    expect(document.activeElement).toBe(bit(0));
    press("ArrowRight");
    expect(document.activeElement).toBe(bit(7));
    expect(bit(7).title).toContain("字节 1");
    press("0");
    press("0");
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith([0, 0x25]);
    expect(original).toEqual([0, 0xa5]);
    cmd("copy").click();
    expect(copy).toHaveBeenCalledWith(changesTsv(byteChanges(original, [0, 0x25])));
    cmd("pin").click();
    expect(cmd("copy").disabled).toBe(true);
    bit(0).click();
    expect(apply).toHaveBeenLastCalledWith([0, 0x24]);
    expect(bit(0).classList.contains("dt-delta")).toBe(true);
    cmd("revert").click();
    expect(apply).toHaveBeenLastCalledWith([0, 0x25]);
    expect(cmd("revert").disabled).toBe(true);
    press("ArrowUp");
    press("1");
    expect(apply).toHaveBeenLastCalledWith([1, 0x25]);
    cmd("restore").click();
    expect(apply).toHaveBeenLastCalledWith([0, 0x25]);
    expect(panel.collapse()).toBe(true);
    expect(panel.collapse()).toBe(false);
  });

  it("visits absent bytes without enabling partial writes and hides controls on invalid input", () => {
    const { panel, apply, cmd, byte, bit, root } = setup([0x10, 0x20, 0], [0]);
    expect(byte(1)).toBeNull();
    cmd("toggle").click();
    cmd("next").click();
    expect(bit(1).disabled).toBe(true);
    expect(cmd("revert").disabled).toBe(true);
    expect(byte(1).title).toContain("缺少");
    bit(1).click();
    expect(apply).not.toHaveBeenCalled();
    cmd("next").click();
    expect(byte(2).getAttribute("aria-expanded")).toBe("true");
    cmd("next").click();
    expect(byte(0).getAttribute("aria-expanded")).toBe("true");
    cmd("restore").click();
    expect(apply).toHaveBeenLastCalledWith([0x10, 0x20, 0]);
    panel.invalid();
    expect(cmd("toggle").hidden).toBe(true);
    expect(root.querySelector<HTMLElement>(".dt-bits")!.hidden).toBe(true);
    expect(byte(0)).toBeNull();
    panel.update([]);
    cmd("toggle").click();
    expect(byte(2).title).toContain("缺少");
    cmd("pin").click();
    expect(cmd("toggle").hidden).toBe(true);
  });
});
