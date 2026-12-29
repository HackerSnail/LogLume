// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { externalDot, TabStrip, type TabView } from "./tabs";

describe("externalDot (spec §4.4)", () => {
  it("shows a warn dot with a tooltip when externally changed", () => {
    expect(externalDot(true)).toEqual({
      text: "●",
      warn: true,
      title: "文件已被外部修改",
    });
  });

  it("clears text, warn class and tooltip when resolved", () => {
    expect(externalDot(false)).toEqual({ text: "", warn: false, title: "" });
  });
});

function stubView(docId: number, dirty = false): TabView {
  return {
    docId,
    root: document.createElement("div"),
    isDirty: () => dirty,
    focus: () => {},
    destroy: () => {},
  };
}

describe("TabStrip external flag (real DOM)", () => {
  it("captures the departing visible tab once, excluding activation refresh and close", () => {
    const left: number[] = [];
    const strip = new TabStrip(document.createElement("div"), {
      beforeSwitch(id) {
        expect(strip.active()?.info.docId).toBe(id);
        expect(strip.get(id)?.root.hidden).toBe(false);
        left.push(id);
      },
    });
    strip.add({ docId: 1, path: "a.log" }, stubView(1));
    strip.add({ docId: 2, path: "b.log" }, stubView(2));
    strip.activate(2);
    strip.activate(999);
    strip.cycle(-1);
    strip.remove(1);
    expect(left).toEqual([1, 2]);
  });

  it("offers new document by plus and by double-clicking empty tab space", () => {
    let created = 0;
    const host = document.createElement("div");
    const strip = new TabStrip(host, { onNew: () => { created++; } });
    strip.add({ docId: 1, path: "untitled://id/测试.txt" }, stubView(1));
    const bar = host.querySelector(".tabbar")!;
    expect(bar.lastElementChild?.className).toBe("tab-new");
    expect(bar.querySelector<HTMLElement>(".tab")?.title).toBe("测试.txt（尚未保存）");
    bar.querySelector<HTMLButtonElement>(".tab-new")!.click();
    bar.dispatchEvent(new MouseEvent("dblclick"));
    bar.querySelector(".tab")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(created).toBe(2);
  });

  it("swaps document mode in place without stealing focus from another tab", () => {
    const host = document.createElement("div");
    const strip = new TabStrip(host);
    const old = stubView(1);
    old.destroy = () => old.root.remove();
    strip.add({ docId: 1, path: "a.log" }, old);
    strip.add({ docId: 2, path: "b.log" }, stubView(2));
    const list = stubView(1);
    strip.add({ docId: 1, path: "a.log" }, list);
    expect(host.querySelectorAll(".tab")).toHaveLength(2);
    expect(strip.list().map((tab) => tab.docId)).toEqual([1, 2]);
    expect(strip.active()?.info.docId).toBe(2);
    expect(list.root.hidden).toBe(true);
    expect(host.contains(old.root)).toBe(false);
    strip.activate(1);
    expect(strip.active()?.view).toBe(list);
    expect(list.root.hidden).toBe(false);
  });

  it("updates the label, path and session after Save As without activating a background tab", () => {
    const host = document.createElement("div");
    const strip = new TabStrip(host);
    strip.add({ docId: 1, path: "before.txt" }, stubView(1));
    strip.add({ docId: 2, path: "other.log" }, stubView(2));
    strip.rename(1, "C:\\logs\\新文件.log");
    expect(host.querySelector(".tab-label")!.textContent).toBe("新文件.log");
    expect(host.querySelector<HTMLElement>(".tab")!.title).toBe("C:\\logs\\新文件.log");
    expect(strip.list()[0].path).toBe("C:\\logs\\新文件.log");
    expect(strip.active()?.info.docId).toBe(2);
  });

  it("keeps exactly one document visible when switching between editors and a log list", () => {
    const host = document.createElement("div");
    const strip = new TabStrip(host);
    const views = [stubView(1), stubView(2), stubView(3)];
    for (const view of views) {
      view.root.className = view.docId === 2 ? "listview" : "cm-editor";
      strip.add({ docId: view.docId, path: String(view.docId) }, view);
    }
    for (const id of [3, 2, 1, 3]) {
      strip.activate(id);
      expect(views.filter((v) => !v.root.hidden).map((v) => v.docId)).toEqual([id]);
      expect(strip.active()?.info.docId).toBe(id);
    }
    strip.remove(3);
    expect(strip.active()?.info.docId).toBe(2);
    expect(views[1].root.hidden).toBe(false);
    expect(views[0].root.hidden).toBe(true);
  });

  it("keeps a live alert count independent from external warnings, file paths and the active tab", () => {
    const host = document.createElement("div");
    const strip = new TabStrip(host);
    strip.add({ docId: 0, path: "a.log" }, stubView(0));
    strip.add({ docId: 1, path: "b.log" }, stubView(1));
    strip.setExternalFlag(0, true, "等待文件恢复");
    strip.setAlerts(0, 1234);
    const badge = host.querySelector<HTMLElement>(".tab-alerts")!;
    expect(badge.textContent).toBe("99+");
    expect(badge.title).toContain((1234).toLocaleString());
    expect(strip.active()?.info.docId).toBe(1);
    expect(host.querySelector(".tab-label")?.textContent).toBe("a.log");
    strip.setAlerts(0, 1, true);
    expect(badge.textContent).toBe("!");
    strip.setAlerts(0, 0, false, "恢复失败");
    expect(badge.title).toBe("恢复失败");
    expect(badge.textContent).toBe("!");
    strip.setAlerts(0, 12, false, "写入失败");
    expect(badge.textContent).toBe("12");
    strip.setAlerts(0, 0);
    expect(host.querySelector(".tab-alerts")).toBeNull();
    expect(host.querySelector<HTMLElement>(".ext-dot")?.title).toBe("等待文件恢复");
  });

  it("toggles the yellow dot without touching the dirty dot", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const strip = new TabStrip(host);
    strip.add({ docId: 1, path: "C:/logs/a.log" }, stubView(1));
    strip.refreshDirty(1);
    const dirty = host.querySelector(".dirty-dot") as HTMLElement;
    const ext = host.querySelector(".ext-dot") as HTMLElement;

    expect(ext.classList.contains("warn")).toBe(false);
    strip.setExternalFlag(1, true);
    expect(ext.textContent).toBe("●");
    expect(ext.classList.contains("warn")).toBe(true);
    expect(ext.title).toContain("外部修改");

    // A clean doc keeps its dirty dot hidden while externally flagged.
    strip.refreshDirty(1);
    expect(dirty.classList.contains("visible")).toBe(false);

    strip.setExternalFlag(1, false);
    expect(ext.classList.contains("warn")).toBe(false);
    expect(ext.textContent).toBe("");
  });

  it("keeps dirty and external markers independent", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const strip = new TabStrip(host);
    strip.add({ docId: 2, path: "C:/logs/b.log" }, stubView(2, true));
    strip.refreshDirty(2);
    const dirty = host.querySelector(".dirty-dot") as HTMLElement;
    const ext = host.querySelector(".ext-dot") as HTMLElement;
    expect(dirty.classList.contains("visible")).toBe(true);
    expect(ext.classList.contains("warn")).toBe(false);

    strip.setExternalFlag(2, true);
    expect(dirty.classList.contains("visible")).toBe(true);
    expect(ext.classList.contains("warn")).toBe(true);
  });
});

describe("working with many tabs", () => {
  function setup() {
    const host = document.createElement("div");
    const changes: number[][] = [];
    const closed: number[] = [];
    const strip = new TabStrip(host, {
      onOrderChange: () => { changes.push(strip.list().map(i => i.docId)); },
      onClose: id => { closed.push(id); },
    });
    const paths = ["C:\\甲\\logs\\trace.log", "D:\\乙\\logs\\trace.log", "C:\\2.txt", "C:\\3.txt"];
    paths.forEach((path, i) => strip.add({ docId: i + 1, path }, stubView(i + 1)));
    const elem = (id: number) => host.querySelector<HTMLElement>('.tab[data-doc-id="' + id + '"]')!;
    const order = () => Array.from(host.querySelectorAll<HTMLElement>(".tab"), node => Number(node.dataset.docId));
    return { host, changes, closed, strip, elem, order };
  }

  it("prefers the next neighbor, falls back to the previous and wraps both ways", () => {
    const { strip } = setup();
    strip.activate(2);
    strip.remove(2);
    expect(strip.active()?.info.docId).toBe(3);
    strip.cycle(1);
    expect(strip.active()?.info.docId).toBe(4);
    strip.cycle(1);
    expect(strip.active()?.info.docId).toBe(1);
    strip.cycle(-1);
    expect(strip.active()?.info.docId).toBe(4);
    strip.remove(4);
    expect(strip.active()?.info.docId).toBe(3);
    strip.remove(1);
    strip.remove(3);
    strip.cycle(1);
    expect(strip.active()).toBeNull();
  });

  it("moves the same view, keeps dirty flags and fires once per actual change", () => {
    const { strip, elem, order, changes } = setup();
    const view = strip.get(1);
    const one = elem(1);
    strip.setExternalFlag(1, true);
    strip.moveTo(1, 2);
    expect(order()).toEqual([2, 3, 1, 4]);
    expect(strip.list().map(i => i.docId)).toEqual(order());
    expect(strip.active()?.info.docId).toBe(4);
    expect(strip.get(1)).toBe(view);
    expect(elem(1)).toBe(one);
    expect(elem(1).querySelector(".ext-dot.warn")).toBeTruthy();
    strip.moveTo(1, 20);
    strip.moveTo(1, 3);
    strip.moveTo(99, -1);
    strip.moveTo(1, NaN);
    strip.moveTo(4, -1);
    expect(changes).toEqual([[2, 3, 1, 4], [2, 3, 4, 1], [4, 2, 3, 1]]);
    expect(strip.active()?.info.docId).toBe(4);
  });

  it("shows only as many parent directories as disambiguation needs and hides draft IDs", () => {
    const { strip, elem } = setup();
    expect(strip.context(1)).toBe("甲/logs");
    expect(strip.context(2)).toBe("乙/logs");
    expect(elem(1).querySelector(".tab-dir")?.textContent).toBe("甲/logs");
    expect(strip.context(3)).toBe("");
    strip.rename(2, "D:/foo/archive/trace.log");
    expect(strip.context(1)).toBe("logs");
    expect(strip.context(2)).toBe("archive");
    strip.rename(2, "untitled://secret/trace.log");
    expect(strip.context(2)).toBe("未保存");
    expect(elem(2).outerHTML).not.toContain("secret");
    strip.remove(2);
    expect(strip.context(1)).toBe("");
    expect(elem(1).querySelector(".tab-dir")?.textContent).toBe("");
  });

  it("supports keyboard-only tab navigation and dispatches Delete through the close guard", () => {
    const { host, strip, elem, closed } = setup();
    expect(host.querySelector("[role=tablist]")).toBeTruthy();
    expect(elem(4).getAttribute("aria-selected")).toBe("true");
    const key = (id: number, key: string) =>
      elem(id).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    key(4, "ArrowRight");
    expect(strip.active()?.info.docId).toBe(1);
    expect(elem(1).tabIndex).toBe(0);
    expect(elem(4).tabIndex).toBe(-1);
    key(1, "End");
    key(4, "Delete");
    expect(closed).toEqual([4]);
    expect(strip.get(4)).toBeDefined();
  });
});

describe("mounting session tabs", () => {
  it("inserts hidden editors before and after a live document without activating, focusing or navigating", () => {
    const host = document.createElement("div");
    const events: string[] = [];
    const strip = new TabStrip(host, {
      onActivate: id => events.push("active " + id),
      beforeSwitch: id => events.push("left " + id),
      onOrderChange: () => events.push("order"),
    });
    function mount(id: number, index?: number) {
      const view = stubView(id);
      view.focus = () => events.push("focus " + id);
      strip.add({ docId: id, path: id + ".log" }, view, { background: true, index });
      return view;
    }
    const selected = mount(2);
    const later = mount(4);
    const first = mount(1, 0);
    mount(3, 2);
    expect(events).toEqual(["focus 2", "active 2", "order", "order", "order"]);
    expect(strip.active()?.view).toBe(selected);
    expect(first.root.hidden && later.root.hidden).toBe(true);
    const els = Array.from(host.querySelectorAll<HTMLElement>("[role=tab]"));
    expect(els.map(el => el.dataset.docId)).toEqual(["1", "2", "3", "4"]);
    expect(els.map(el => el.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(els.map(el => el.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);
    els[0].click();
    expect(events.slice(-3)).toEqual(["left 2", "focus 1", "active 1"]);
    expect(first.root.hidden).toBe(false);
    strip.cycle(1);
    expect(strip.active()?.view).toBe(selected);
  });

  it("leaves control focus alone on the first mount and honors a foreground reopen slot", () => {
    const host = document.createElement("div");
    const strip = new TabStrip(host, { onNew: () => {} });
    const first = stubView(4);
    first.focus = () => { throw new Error("startup stole focus"); };
    strip.add({ docId: 4, path: "right" }, first, { background: true, focus: false });
    expect(strip.active()?.view).toBe(first);
    expect(first.root.hidden).toBe(false);
    strip.add({ docId: 3, path: "left" }, stubView(3), { index: 0 });
    expect(strip.active()?.info.docId).toBe(3);
    expect(strip.list().map(i => i.docId)).toEqual([3, 4]);
    expect(host.querySelector(".tabbar")?.lastElementChild?.className).toBe("tab-new");
  });
});
