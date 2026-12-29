// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import type { EditorHandle } from "./editor";
import { docSave, IpcError, type SaveReportJson } from "./ipc";
import { copySuggestion, writeSnapshot } from "./save-flow";

vi.mock("./ipc", async importOriginal => ({
  ...await importOriginal<typeof import("./ipc")>(), docSave: vi.fn(),
}));
vi.mock("./editor", () => ({ editorAnchors: () => [] }));
const save = vi.mocked(docSave);
const loss = { count: 1, characters: "🚘", utf8Confirmation: "safe" };
const report = { conflict: false, replaceCount: 0 } as SaveReportJson;
function context(code = "unmappable", withLoss = true) {
  save.mockRejectedValueOnce(new IpcError({
    code, confirmation: "original", message: "save prompt", detail: "磁盘现为 2 字节",
    loss: withLoss ? loss : undefined,
  })).mockResolvedValueOnce(report);
  return {
    handle: { docId: 4, unchanged: vi.fn(() => true) } as unknown as EditorHandle,
    snapshot: { doc: Text.of(["A", "B🚘"]), eol: "LF" },
    target: "/work/台架.txt", encoding: "GBK", revision: 89,
    openDocs: vi.fn(() => [4, 5]), current: vi.fn(() => true),
    conflict: vi.fn(), reload: vi.fn(async () => {}), activate: vi.fn(),
    chooseCopy: vi.fn(async (): Promise<string | null> => "/work/b.txt"),
  };
}
async function choose(id: string) {
  await Promise.resolve();
  await Promise.resolve();
  const dialog = document.querySelector(".modal-3way")!;
  expect(dialog.textContent).toContain("/work/台架.txt");
  expect(document.activeElement).toBe(dialog.querySelector("[data-choice=cancel]"));
  dialog.querySelector<HTMLButtonElement>("[data-choice=" + id + "]")!.click();
}
afterEach(() => {
  save.mockReset();
  document.body.replaceChildren();
});

describe("confirmed document saves", () => {
  it("preserves directories, extensions and hidden file names in copy suggestions", () => {
    expect(copySuggestion("c:\\temp.test\\a.b.txt")).toBe("c:\\temp.test\\a.b-副本.txt");
    expect(copySuggestion("a.b/.env")).toBe("a.b/.env-副本");
    expect(copySuggestion("/etc/notes")).toBe("/etc/notes-副本");
  });

  it("binds the lossless alternative to a distinct version of the same snapshot", async () => {
    const ctx = context();
    const result = writeSnapshot(ctx);
    await choose("utf8");
    expect(await result).toEqual({ report, target: ctx.target });
    expect(save.mock.calls[1][0]).toEqual({
      ...save.mock.calls[0][0], encoding: "UTF-8", confirmation: "safe", force: true,
    });
  });

  it("uses the original confirmation and prepares undoable changes only for an explicit lossy write", async () => {
    const ctx = context("conflict");
    const result = writeSnapshot(ctx);
    await choose("overwrite");
    expect((await result)?.placeholders?.apply(ctx.snapshot.doc).toString()).toBe("A\nB?");
    expect(save.mock.calls[1][0]).toEqual({ ...save.mock.calls[0][0], confirmation: "original", force: true });
    expect(ctx.conflict).toHaveBeenCalledOnce();
  });

  it.each([true, false])("creates a fresh, guarded copy with loss=%s", async withLoss => {
    const ctx = context("conflict", withLoss);
    const result = writeSnapshot(ctx);
    await choose("copy");
    expect(await result).toEqual({ report, target: "/work/b.txt" });
    expect(ctx.chooseCopy).toHaveBeenCalledWith("/work/台架-副本.txt");
    expect(save.mock.calls[1][0]).toEqual({
      ...save.mock.calls[0][0], path: "/work/b.txt", preservePath: ctx.target, encoding: withLoss ? "UTF-8" : "GBK",
    });
  });

  it.each([true, false])("compares the current target without retrying the save, with loss=%s", async withLoss => {
    const ctx = { ...context("conflict", withLoss), compare: vi.fn(async () => {
      expect(document.querySelector(".save-conflict")).toBeNull();
      expect(ctx.activate).toHaveBeenCalledOnce();
    }) };
    const result = writeSnapshot(ctx);
    await choose("compare");
    expect(await result).toBeNull();
    expect(ctx.compare).toHaveBeenCalledOnce();
    expect(ctx.reload).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("does not use an outdated editor snapshot to open a comparison", async () => {
    const ctx = { ...context("conflict"), compare: vi.fn(async () => {}) };
    ctx.current.mockReturnValueOnce(true).mockReturnValue(false);
    const result = writeSnapshot(ctx);
    const rejected = expect(result).rejects.toThrow("新改动");
    await choose("compare");
    await rejected;
    expect(ctx.compare).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("stops after cancellation, reload or a cancelled second chooser", async () => {
    for (const id of ["cancel", "reload", "copy"]) {
      const ctx = context("conflict");
      ctx.chooseCopy.mockResolvedValue(null);
      const result = writeSnapshot(ctx);
      await choose(id);
      expect(await result).toBeNull();
      expect(save).toHaveBeenCalledOnce();
      expect(ctx.reload).toHaveBeenCalledTimes(id === "reload" ? 1 : 0);
      save.mockReset();
    }
  });

  it("rechecks editor state after the second file chooser", async () => {
    const ctx = context();
    ctx.chooseCopy.mockImplementation(async () => {
      ctx.current.mockReturnValue(false);
      return "/work/c.txt";
    });
    const result = writeSnapshot(ctx);
    await choose("copy");
    await expect(result).rejects.toThrow("新改动");
    expect(save).toHaveBeenCalledOnce();
  });
});
