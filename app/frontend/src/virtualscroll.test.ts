// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { MAX_SPACER_PX, scrollBounds, VirtualScroll } from "./virtualscroll";

function mount(content = 600_000_000, headerHeight = 0, follow = false) {
  const root = document.createElement("div");
  const spacer = document.createElement("div");
  const header = document.createElement("div");
  root.append(header, spacer);
  let top = 0;
  let height = 400;
  Object.defineProperties(root, {
    clientHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.round(value); } },
  });
  Object.defineProperty(header, "offsetHeight", { value: headerHeight });
  const changed = vi.fn();
  const scroll = new VirtualScroll(root, spacer, 20, changed, header, () => follow);
  const drag = (n: number) => {
    root.scrollTop = n;
    root.dispatchEvent(new Event("scroll"));
  };
  const resize = (n: number) => {
    height = n;
    // Native clamping on resize can deliver scroll before ResizeObserver.
    if (top > MAX_SPACER_PX - height + headerHeight) drag(MAX_SPACER_PX - height + headerHeight);
    scroll.update(content);
  };
  const key = (key: string) => root.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true }));
  const wheel = (extra: WheelEventInit = {}) =>
    root.dispatchEvent(new WheelEvent("wheel", { deltaY: 1, cancelable: true, ...extra }));
  scroll.update(content);
  return { scroll, root, spacer, changed, drag, resize, key, wheel };
}

describe("virtual scrollbar", () => {
  it("keeps a visible active row after shrinking, without following an offscreen row", () => {
    const { scroll, resize } = mount(3_800_000);
    scroll.revealRow(189_999);
    expect(scroll.top).toBe(3_799_600);
    resize(105);
    expect(scroll.top).toBe(3_799_895);
    scroll.scrollTo(0);
    resize(80);
    expect(scroll.top).toBe(0);
    scroll.revealRow(1);
    expect(scroll.top).toBe(0);
    scroll.destroy();
  });

  it("keeps short documents unscaled and subtracts a sticky header", () => {
    expect(scrollBounds(12, 450)).toEqual({ height: 12, nativeMax: 0, logicalMax: 0 });
    const { scroll, root, drag, wheel } = mount(1000, 24);
    expect(scroll.height).toBe(376);
    expect(scroll.max).toBe(624);
    expect(scroll.compressed).toBe(false);
    scroll.scrollTo(1000);
    expect(root.scrollTop).toBe(624);
    drag(10);
    expect(scroll.top).toBe(10);
    expect(wheel()).toBe(true);
    scroll.destroy();
  });

  it("reaches the first, middle and last of 30 million rows, retaining sub-pixel anchors", () => {
    const { scroll, spacer, root, drag, changed } = mount();
    expect(spacer.style.height).toBe(MAX_SPACER_PX + "px");
    expect(scroll.max).toBe(599_999_600);
    const wanted = 21_234_567 * 20;
    scroll.scrollTo(wanted);
    const native = root.scrollTop;
    drag(native);
    expect(changed).not.toHaveBeenCalled();
    expect(scroll.top).toBe(wanted);
    expect(scroll.position(wanted - 80)).toBe(native - 80);
    drag((MAX_SPACER_PX - 400) / 2);
    expect(scroll.top).toBe(scroll.max / 2);
    drag(MAX_SPACER_PX - 400);
    expect(scroll.top).toBe(scroll.max);
    drag(0);
    expect(scroll.top).toBe(0);
    scroll.destroy();
  });

  it("moves by logical lines, wheel deltas and pages, leaving zoom shortcuts alone", () => {
    const { scroll, key, wheel, drag, changed } = mount();
    expect(key("ArrowDown")).toBe(false);
    expect(scroll.top).toBe(20);
    expect(wheel({ deltaMode: 1, deltaY: 3 })).toBe(false);
    expect(scroll.top).toBe(80);
    expect(wheel({ deltaMode: 2 })).toBe(false);
    expect(scroll.top).toBe(480);
    key("PageUp");
    expect(scroll.top).toBe(100);
    expect(wheel({ ctrlKey: true })).toBe(true);
    expect(wheel({ shiftKey: true })).toBe(true);
    expect(wheel({ deltaX: 24 })).toBe(true);
    key("End");
    expect(scroll.top).toBe(scroll.max);
    key("Home");
    expect(scroll.top).toBe(0);
    scroll.destroy();
    changed.mockClear();
    expect(key("ArrowDown")).toBe(true);
    expect(wheel()).toBe(true);
    drag(80);
    expect(changed).not.toHaveBeenCalled();
  });

  it("preserves the original line on growth, hiding and resizing, and pins only a live follower", () => {
    const { scroll, resize, drag } = mount();
    scroll.scrollTo(10_456_420);
    resize(0);
    drag(0);
    expect(scroll.top).toBe(10_456_420);
    resize(350);
    scroll.update(650_000_000);
    expect(scroll.top).toBe(10_456_420);
    scroll.update(500);
    expect(scroll.top).toBe(150);
    scroll.destroy();
    const live = mount(600_000_000, 24, true);
    live.resize(225);
    expect(live.scroll.top).toBe(live.scroll.max);
    live.resize(720);
    expect(live.changed.mock.calls.some(([moved]) => moved)).toBe(false);
    live.scroll.update(612_000_000);
    expect(live.scroll.top).toBe(live.scroll.max);
    live.scroll.destroy();
  });
});
