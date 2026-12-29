import { afterEach, describe, expect, it, vi } from "vitest";
import { SourcePositions } from "./source-positions";

function setup() {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  const ready = vi.fn(() => true);
  const jump = vi.fn();
  const restore = vi.fn((id: number, line: number): boolean => positions.manual(id, line * 20));
  const positions = new SourcePositions({ ready, restore, jump });
  return { ready, restore, jump, positions, paint: () => frames.splice(0).forEach(f => f(1)) };
}
afterEach(() => { vi.unstubAllGlobals(); });

describe("read-only source positions", () => {
  it("preserves saved lines through background appends and restores without unpausing", () => {
    const { ready, positions, restore, paint } = setup();
    ready.mockReturnValue(false);
    positions.set(1, { line: 290, restore: true });
    positions.resume(1);
    positions.invalidate(1, "append");
    positions.preserving(1, () => expect(positions.manual(1, 32)).toBe(false));
    expect(positions.get(1)?.line).toBe(290);
    ready.mockReturnValue(true);
    positions.resume(1);
    positions.resume(1);
    paint();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(1, 290);
    expect(restore).toHaveReturnedWith(false);
    expect(positions.has(1)).toBe(false);
    expect(positions.manual(1, 999)).toBe(true);
  });

  it("does not apply a pending jump from a stale revision or restore after rotation", () => {
    const { positions, restore, jump, paint } = setup();
    positions.set(1, { line: 98 });
    positions.set(2, { line: 238, restore: true });
    positions.resume(1);
    positions.resume(2);
    positions.invalidate(1, "append");
    positions.invalidate(2, "replace");
    paint();
    expect(restore).not.toHaveBeenCalled();
    expect(jump).not.toHaveBeenCalled();
    expect(positions.size).toBe(0);
  });

  it("checks readiness again at paint time and respects a manual scroll or later jump", () => {
    const { positions, restore, ready, jump, paint } = setup();
    positions.set(1, { line: 52, restore: true });
    positions.resume(1);
    ready.mockReturnValue(false);
    paint();
    expect(positions.has(1)).toBe(true);
    ready.mockReturnValue(true);
    positions.resume(1);
    positions.manual(1, 132);
    expect(positions.has(1)).toBe(false);
    const target = { line: 30, record: false };
    positions.set(1, target);
    positions.resume(1);
    paint();
    expect(restore).not.toHaveBeenCalled();
    expect(jump).toHaveBeenCalledWith(1, target);
  });

  it("restores nested movement guards after a failure", () => {
    const { positions } = setup();
    expect(() => positions.preserving(7, () => {
      positions.preserving(8, () => expect(positions.manual(8, 230)).toBe(false));
      expect(positions.manual(7, 142)).toBe(false);
      throw new Error("failed");
    })).toThrow("failed");
    expect(positions.manual(7, 142)).toBe(true);
  });
});
