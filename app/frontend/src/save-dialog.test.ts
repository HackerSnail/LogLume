// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmUnsaved } from "./drafts";
import { confirmExternalConflict } from "./save-dialog";

const show = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
const prompt = () => document.querySelector<HTMLDialogElement>(".modal-3way")!;
const choice = (id: string) => prompt().querySelector<HTMLButtonElement>('[data-choice="' + id + '"]')!;

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = show;
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(() => {
  document.body.replaceChildren();
  show.mockClear();
});

describe("save decisions in the top layer", () => {
  it("presents the save decision modally over an existing tool and restores the exact field on native cancel", async () => {
    const tool = document.createElement("dialog");
    const area = document.createElement("textarea");
    tool.append(area);
    document.body.append(tool);
    tool.showModal();
    area.focus();
    const result = confirmUnsaved(["file.log"]);
    expect(show).toHaveBeenCalledTimes(2);
    expect(prompt().open).toBe(true);
    expect(document.activeElement).toBe(choice("save"));
    expect(await confirmExternalConflict("another.log", "changed")).toBe("cancel");
    const cancelled = new Event("cancel", { cancelable: true });
    prompt().dispatchEvent(cancelled);
    expect(cancelled.defaultPrevented).toBe(true);
    expect(await result).toBe("cancel");
    expect(tool.open).toBe(true);
    expect(document.activeElement).toBe(area);
  });

  it("names the conflicting target and defaults to cancellation without interpreting HTML", async () => {
    const path = "/project/<b>device</b>.log";
    const result = confirmExternalConflict(path, "磁盘现为 10 字节，2 处不能写入");
    expect(prompt().querySelector("#save-decision-path")?.textContent).toBe(path);
    expect(prompt().querySelector("b")).toBeNull();
    expect(prompt().textContent).toContain("2 处不能写入");
    expect(choice("compare")).toBeNull();
    expect(document.activeElement).toBe(choice("cancel"));
    expect(await confirmUnsaved(["doc"])).toBe("cancel");
    choice("cancel").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    expect(document.activeElement).toBe(choice("overwrite"));
    choice("overwrite").click();
    expect(await result).toBe("overwrite");
    expect(prompt()).toBeNull();
  });

  it("offers review only when the caller can reopen that disk version", async () => {
    const result = confirmExternalConflict("x.log", "changed", undefined, true);
    expect(document.activeElement).toBe(choice("cancel"));
    expect(choice("compare").textContent).toBe("对比磁盘…");
    choice("compare").click();
    expect(await result).toBe("compare");
  });

  it("requires a deliberate choice to reload and resolves once on dismissal", async () => {
    const first = confirmExternalConflict("x.log", "changed");
    prompt().click();
    expect(await first).toBe("cancel");
    const second = confirmExternalConflict("x.log", "changed");
    choice("reload").click();
    expect(await second).toBe("reload");
    const last = confirmExternalConflict("x.log", "changed");
    prompt().close();
    expect(await last).toBe("cancel");
  });
});
