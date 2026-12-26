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
