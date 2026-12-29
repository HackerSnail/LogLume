// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { openKeymapModal } from "./keymap-ui";

const actions = [
  { id: "open" as const, title: "打开文件…" },
  { id: "save" as const, title: "保存" },
];

function press(key: string, mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}) {
  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      ctrlKey: mods.ctrl ?? false,
      altKey: mods.alt ?? false,
      shiftKey: mods.shift ?? false,
      metaKey: mods.meta ?? false,
      bubbles: true,
      cancelable: true,
    }),
  );
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function row(id: string): HTMLElement {
  return document.querySelector(`[data-action="${id}"]`) as HTMLElement;
}

describe("keymap modal", () => {
  it("records a valid key and rejects conflicts / bare keys", async () => {
    const onSet = vi.fn().mockImplementation(async (_id, accel) => ({
      open: "Ctrl+O",
      save: accel ?? "Ctrl+S",
    }));
    const onClose = vi.fn();
    openKeymapModal({
      actions,
      bindings: { open: "Ctrl+O", save: "Ctrl+S" },
      onSet,
      onResetAll: vi.fn().mockResolvedValue({ open: "Ctrl+O", save: "Ctrl+S" }),
      onClose,
    });
    (row("save").querySelector(".keymap-record") as HTMLButtonElement).click();

    press("o", { ctrl: true }); // owned by open
    expect(row("save").querySelector(".keymap-error")!.textContent).toContain("打开文件");
    expect(onSet).not.toHaveBeenCalled();

    press("k"); // bare key would hijack typing
    expect(row("save").querySelector(".keymap-error")!.textContent).toContain("Ctrl");

    press("k", { alt: true });
    await flush();
    expect(onSet).toHaveBeenCalledWith("save", "Alt+K");
    expect(row("save").querySelector(".keymap-accel")!.textContent).toBe("Alt+K");

    (document.querySelector(".keymap-close") as HTMLButtonElement).click();
    expect(onClose).toHaveBeenCalledWith(true);
    expect(document.querySelector(".keymap-modal")).toBeNull();
  });

  it("Escape cancels recording without persisting", async () => {
    const onSet = vi.fn().mockResolvedValue({ open: "Ctrl+O" });
    const onClose = vi.fn();
    openKeymapModal({
      actions,
      bindings: { open: "Ctrl+O" },
      onSet,
      onResetAll: vi.fn().mockResolvedValue({ open: "Ctrl+O" }),
      onClose,
    });
    (row("open").querySelector(".keymap-record") as HTMLButtonElement).click();
    press("Escape");
    expect(onSet).not.toHaveBeenCalled();
    expect(document.querySelector(".keymap-modal")).not.toBeNull();

    (document.querySelector(".keymap-close") as HTMLButtonElement).click();
    expect(onClose).toHaveBeenCalledWith(false);
    expect(document.querySelector(".keymap-modal")).toBeNull();
  });
});

describe("find and update shortcuts", () => {
  const get = <T extends HTMLElement = HTMLButtonElement>(name: string) =>
    document.querySelector<T>(".keymap-" + name)!;
  const search = (term: string) => {
    const input = get<HTMLInputElement>("search");
    input.value = term;
    input.dispatchEvent(new Event("input"));
  };
  const filter = (value: string) => {
    const select = get<HTMLSelectElement>("filter");
    select.value = value;
    select.dispatchEvent(new Event("change"));
  };
  const start = () => {
    const name = '日志 "A" [车速]\\试验';
    const onMacroSet = vi.fn(async (_name: string, accel: string | null) => ({ [name]: accel ?? "" }));
    const onSet = vi.fn(async (_id: string, accel: string | null) => ({ open: "Ctrl+O", save: accel || undefined }));
    const onResetAll = vi.fn(async () => ({ open: "Ctrl+O", save: "Ctrl+S" }));
    const onClose = vi.fn();
    openKeymapModal({
      actions: [...actions, { id: "open-blf", title: "打开 BLF…" }],
      bindings: { open: "Ctrl+O", save: "Ctrl+S" },
      macros: [{ name, accel: "Ctrl+Shift+S" }], onMacroSet, onSet, onResetAll, onClose,
    });
    return { name, onSet, onMacroSet, onResetAll, onClose };
  };

  it("filters names, ids, combinations and macros without changing a binding", () => {
    const { onClose } = start();
    try {
      expect(document.activeElement).toBe(get("search"));
      search("BlF 打开");
      expect(get("count").textContent).toBe("1 / 4");
      expect(row("open-blf")).not.toBeNull();
      search("open-b");
      expect(row("open")).toBeNull();
      search("ctrl s");
      expect(get("count").textContent).toBe("2 / 4");
      filter("macro");
      expect(get("name").textContent).toContain("车速");
      filter("empty");
      expect(get("empty").textContent).toContain("没有匹配");
      press("Escape");
      expect(get("count").textContent).toBe("4 / 4");
      filter("changed");
      expect(get("count").textContent).toBe("1 / 4");
      expect(get("name").textContent).toContain("车速");
    } finally { get("close").click(); }
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it("looks up one exact pressed combination across all filters and explains reserved keys", () => {
    const { onSet, onMacroSet } = start();
    try {
      filter("empty");
      get("lookup").click();
      press("Control", { ctrl: true });
      expect(get("lookup").getAttribute("aria-pressed")).toBe("true");
      press("s", { ctrl: true });
      expect(get("count").textContent).toBe("1 / 4");
      expect(row("save")).not.toBeNull();
      get("lookup").click();
      press("F3");
      expect(get("empty").textContent).toContain("固定");
      get("lookup").click();
      press("F11");
      expect(get("empty").textContent).toContain("未分配");
      get("lookup").click();
      press("Escape");
      expect(get<HTMLInputElement>("search").value).toBe("F11");
      expect(onSet).not.toHaveBeenCalled();
      expect(onMacroSet).not.toHaveBeenCalled();
    } finally { get("close").click(); }
  });

  it("records quoted macro names, checks hidden conflicting rows, and respects IME", async () => {
    const { name, onMacroSet } = start();
    try {
      filter("macro");
      get("record").click();
      expect(document.activeElement).toBe(get("record"));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true }));
      press("o", { ctrl: true });
      expect(get("error").textContent).toContain("打开文件");
      expect(onMacroSet).not.toHaveBeenCalled();
      press("F10");
      await flush();
      expect(onMacroSet).toHaveBeenCalledWith(name, "F10");
      expect(get("accel").textContent).toBe("F10");
      expect(document.activeElement).toBe(get("record"));
    } finally { get("close").click(); }
  });

  it("updates the filtered count after an unbind and confirms resetting even hidden actions", async () => {
    const { onResetAll, onSet } = start();
    try {
      filter("bound");
      row("save").querySelector<HTMLButtonElement>(".keymap-clear")!.click();
      await flush();
      expect(onSet).toHaveBeenCalledWith("save", "");
      expect(row("save")).toBeNull();
      expect(document.activeElement).toBe(get("search"));
      get("reset-all").click();
      press("Escape");
      expect(onResetAll).not.toHaveBeenCalled();
      expect(get("confirm").hidden).toBe(true);
      get("reset-all").click();
      get("confirm").click();
      await flush();
      expect(onResetAll).toHaveBeenCalledTimes(1);
      expect(row("save")).not.toBeNull();
      expect(get("count").textContent).toBe("3 / 4");
    } finally { get("close").click(); }
  });

  it("keeps settings usable after a rejected save and does not race unbinds", async () => {
    const { onSet } = start();
    try {
      onSet.mockRejectedValueOnce(new Error("disk unavailable"));
      search("保存");
      get("clear").click();
      get("clear").click();
      expect(get("close").disabled).toBe(true);
      await flush();
      expect(onSet).toHaveBeenCalledTimes(1);
      expect(get("error").textContent).toContain("失败");
      expect(get("accel").textContent).toBe("Ctrl+S");
      expect(get("close").disabled).toBe(false);
      get("clear").click();
      await flush();
      expect(get("accel").textContent).toBe("未绑定");
    } finally { get("close").click(); }
  });
});
