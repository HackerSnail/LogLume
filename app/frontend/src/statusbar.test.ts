// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { selectionSize, Statusbar } from "./statusbar";

function mountBar(): { root: HTMLElement; chip: HTMLElement; bar: Statusbar } {
  const root = document.createElement("div");
  document.body.append(root);
  const bar = new Statusbar(root);
  const chip = root.querySelector(".status-watch") as HTMLElement;
  expect(chip).toBeTruthy();
  return { root, chip, bar };
}

describe("Statusbar.setWatch (spec §4.4)", () => {
  it("hides the chip while watching works", () => {
    const { chip } = mountBar();
    expect(chip.style.display).toBe("none");
    expect(chip.textContent).toBe("");
  });

  it("shows a warn chip with the degradation reason and clears on ok", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const bar = new Statusbar(root);
    const chip = root.querySelector(".status-watch") as HTMLElement;

    bar.setWatch("degraded", "notify 不可用");
    expect(chip.style.display).toBe("");
    expect(chip.textContent).toContain("已降级");
    expect(chip.title).toBe("notify 不可用");

    bar.setWatch("ok");
    expect(chip.style.display).toBe("none");
    expect(chip.textContent).toBe("");
    expect(chip.title).toBe("");
  });
});

describe("Statusbar syntax dropdown (spec §8)", () => {
  it("shows display names but reports mode ids", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const seen: string[] = [];
    new Statusbar(root, { onMode: (m) => seen.push(m) });
    const sel = root.querySelector(".mode") as HTMLSelectElement;
    const labels = Array.from(sel.options).map((o) => o.textContent);

    expect(labels.slice(0, 6)).toEqual(["Auto", "Plain Text", "Log", "INI", "JSON", "C/C++"]);
    expect(labels).toContain("TypeScript");
    const opt = (value: string): HTMLOptionElement | undefined =>
      Array.from(sel.options).find((o) => o.value === value);
    expect(opt("javascript")?.textContent).toBe("JavaScript");
    expect(opt("typescript")?.textContent).toBe("TypeScript");
    expect(opt("jsx")?.textContent).toBe("JSX");
    expect(opt("tsx")?.textContent).toBe("TSX");

    sel.value = "javascript";
    sel.dispatchEvent(new Event("change"));
    expect(seen).toEqual(["javascript"]);
  });

  it("names the detected mode, keeps a missing choice visible and clears it on tab changes", () => {
    const { bar, root } = mountBar();
    const sel = root.querySelector<HTMLSelectElement>(".mode")!;
    bar.setMode("auto", true, "python");
    expect(sel.title).toContain("Auto · Python");
    bar.setMode("plugin:ecu", true, null);
    expect(sel.value).toBe("plugin:ecu");
    expect(sel.title).toContain("插件不可用");
    expect(sel.selectedOptions[0].disabled).toBe(true);
    bar.setMode("auto", true, null);
    expect(sel.querySelector("[data-unavailable]")).toBeNull();
    expect(sel.title).toContain("Auto · Plain Text");
    bar.setMode("auto", false);
    expect(sel.title).toBe("语法 · Auto");
  });

  it("rebuilds options for syntax plugins and keeps the selection", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const seen: string[] = [];
    const bar = new Statusbar(root, { onMode: (m) => seen.push(m) });
    const sel = root.querySelector(".mode") as HTMLSelectElement;
    sel.value = "javascript";

    bar.setSyntaxModes([
      { id: "auto", label: "Auto" },
      { id: "javascript", label: "JavaScript" },
      { id: "plugin:plc-log", label: "PLC 日志" },
    ]);
    expect(Array.from(sel.options).map((o) => o.value)).toEqual([
      "auto",
      "javascript",
      "plugin:plc-log",
    ]);
    expect(sel.options[2].textContent).toBe("PLC 日志");
    expect(sel.value).toBe("javascript"); // still offered → selection survives

    sel.value = "plugin:plc-log";
    sel.dispatchEvent(new Event("change"));
    expect(seen).toEqual(["plugin:plc-log"]);
  });
});

describe("Statusbar tail follow (Roadmap)", () => {
  it("offers live alerts only in monitor mode, including a collapsed panel with hits", () => {
    const root = document.createElement("div");
    let clicks = 0;
    const bar = new Statusbar(root, { onAlerts: () => clicks++ });
    const button = root.querySelector<HTMLButtonElement>(".status-alerts")!;
    bar.setFollowAvailable(true);
    expect(button.hidden).toBe(true);
    bar.setFollowAvailable(true, true);
    button.click();
    expect(clicks).toBe(1);
    bar.setAlerts(true, 7);
    expect(button.hidden).toBe(false);
    expect(button.textContent).toContain("7");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    bar.setAlerts(true, 7, true, true);
    expect(button.textContent).toContain("中断");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    bar.setAlerts(false, 0, false, false, "预设不存在");
    expect(button.textContent).toContain("设置异常");
    expect(button.title).toBe("预设不存在");
    bar.setAlerts(true, 4, true, false, "写入失败");
    expect(button.textContent).toContain("4");
    expect(button.title).toBe("写入失败");
    bar.clear();
    expect(button.hidden).toBe(true);
    expect(button.textContent).toBe("提醒");
  });

  it("keeps monitor availability distinct from follow and watcher health", () => {
    const { root, bar, chip } = mountBar();
    const notice = root.querySelector<HTMLElement>(".status-monitor-wait")!;
    expect(notice.hidden).toBe(true);
    bar.setWatch("degraded", "共享路径");
    bar.setFollowAvailable(true, true, true);
    bar.setFollow(true);
    bar.setMonitorProblem("missing");
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain("等待文件");
    expect(notice.title).toContain("自动更新");
    bar.setMonitorProblem("unavailable");
    expect(notice.textContent).toContain("暂不可读");
    expect(chip.textContent).toContain("已降级");
    expect(root.querySelector(".status-follow")?.getAttribute("aria-pressed")).toBe("true");
    bar.setFollowAvailable(true, false);
    expect(notice.hidden).toBe(true);
    expect(notice.textContent).toBe("");
    expect(notice.title).toBe("");
  });

  it("shows the toggle only for read-only docs and reflects the state", () => {
    const { root, bar } = mountBar();
    const btn = root.querySelector(".status-follow") as HTMLButtonElement;
    expect(btn.style.display).toBe("none");

    bar.setFollowAvailable(true);
    expect(btn.style.display).toBe("");
    bar.setFollow(true);
    expect(btn.classList.contains("active")).toBe(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");

    bar.setFollowAvailable(false); // leaving a read-only doc clears it
    expect(btn.style.display).toBe("none");
    expect(btn.classList.contains("active")).toBe(false);
  });

  it("only offers to end an explicit monitor and reflects whether editing is available", () => {
    const root = document.createElement("div");
    let stops = 0;
    const bar = new Statusbar(root, { onStopMonitor: () => { stops++; } });
    const end = root.querySelector<HTMLButtonElement>(".status-monitor-stop")!;
    bar.setFollowAvailable(true);
    expect(end.hidden).toBe(true);
    bar.setFollowAvailable(true, true, true);
    expect(end.hidden).toBe(false);
    expect(end.title).toContain("编辑器");
    end.click();
    expect(stops).toBe(1);
    bar.setFollowAvailable(true, true, false);
    expect(end.title).toContain("大文件");
    bar.clear();
    expect(end.hidden).toBe(true);
  });

  it("reports toggle changes with onFollow", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const seen: boolean[] = [];
    const bar = new Statusbar(root, { onFollow: (on) => seen.push(on) });
    bar.setFollowAvailable(true);
    const btn = root.querySelector(".status-follow") as HTMLButtonElement;
    btn.click();
    btn.click();
    expect(seen).toEqual([true, false]);
  });
});

describe("Statusbar cursor count", () => {
  it("opens the same jump action from an editable or read-only position and clears it", () => {
    const root = document.createElement("div");
    let jumps = 0;
    const bar = new Statusbar(root, { onJump: () => { jumps++; } });
    const pos = root.querySelector<HTMLButtonElement>(".doc-pos")!;
    expect(pos.hidden).toBe(true);
    bar.setPos(18, 4, 100);
    expect(pos.hidden).toBe(false);
    expect(pos.title).toContain("跳转");
    pos.click();
    bar.setReadonly(1200000);
    expect(pos.textContent).toContain("1200000");
    pos.click();
    expect(jumps).toBe(2);
    bar.clear();
    expect(pos.hidden).toBe(true);
    expect(pos.textContent).toBe("");
  });

  it("names compact selectors and keeps their tooltips in sync with changes and plugins", () => {
    const { root, bar } = mountBar();
    const [enc, eol, mode] = root.querySelectorAll("select");
    expect([enc, eol, mode].map(el => el.getAttribute("aria-label"))).toEqual(["编码", "行尾", "语法"]);
    bar.setEncoding("GBK");
    bar.setEol("crlf");
    bar.setSyntaxModes([{ id: "auto", label: "Auto" }, { id: "plugin:long", label: "自定义日志" }]);
    bar.setMode("plugin:long", true);
    expect(enc.title).toContain("GBK");
    expect(eol.title).toContain("CRLF");
    expect(mode.title).toContain("自定义日志");
    mode.value = "auto";
    mode.dispatchEvent(new Event("change"));
    expect(mode.title).toContain("Auto");
  });

  it("counts non-empty ranges once per touched line using normalized UTF-16 positions", () => {
    const state = EditorState.create({
      doc: "a🚗bc\r\nx\r\nyz",
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([
        EditorSelection.range(3, 1), EditorSelection.range(4, 6), EditorSelection.cursor(7),
        EditorSelection.range(10, 8),
      ]),
    });
    const size = selectionSize(state);
    expect(size).toEqual({ lines: 2, units: 6 });
    const { bar, root } = mountBar();
    bar.setPos(1, 2, 3, 4, size);
    const pos = root.querySelector<HTMLElement>(".doc-pos")!;
    expect(pos.textContent).toContain("已选 2 行 · 长度 6");
    expect(pos.title).toContain("UTF-16");
    expect(bar.positionText()).toBe("行 1/3 · 列 2 · 4 个光标");
    bar.setPos(1, 2, 3, 1, selectionSize(EditorState.create()));
    expect(pos.textContent).toBe("行 1/3 · 列 2");
    bar.clear();
    expect(bar.positionText()).toBe("");
  });

  it("distinguishes source row, filtered count and unfinished index and drops stale selection details", () => {
    const { bar, root } = mountBar();
    const pos = root.querySelector<HTMLElement>(".doc-pos")!;
    bar.setReadonly(1200000, { line: 111, selected: 3, indexed: 90 });
    expect(pos.textContent).toBe("只读 · 行 111/约 1200000 · 已选 3 行 · 已索引 90 行");
    bar.setReadonly(1150000, { line: 111, filtered: 9 });
    expect(pos.textContent).toBe("只读 · 行 111/1150000 · 筛后 9 行");
    expect(bar.positionText()).toBe("只读 · 行 111/1150000");
    bar.setReadonly(1150000, { filtered: 0 });
    expect(pos.textContent).toBe("只读 · 共 1150000 行 · 筛后 0 行");
  });

  it("shows line/column only while a single cursor is active", () => {
    const { root, bar } = mountBar();
    bar.setPos(3, 5, 100);
    expect(root.querySelector(".doc-pos")?.textContent).toBe("行 3/100 · 列 5");
    bar.setPos(3, 5, 100, 1);
    expect(root.querySelector(".doc-pos")?.textContent).toBe("行 3/100 · 列 5");
  });

  it("adds the cursor count when several cursors are active", () => {
    const { root, bar } = mountBar();
    bar.setPos(3, 5, 100, 4);
    expect(root.querySelector(".doc-pos")?.textContent).toBe("行 3/100 · 列 5 · 4 个光标");
  });
});
