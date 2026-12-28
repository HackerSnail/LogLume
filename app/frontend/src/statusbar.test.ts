// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Statusbar } from "./statusbar";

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
