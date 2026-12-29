import { beforeEach, describe, expect, it, vi } from "vitest";
import { receiveReload } from "./reload-flow";
import type { DocInfo } from "./ipc";

const ipc = vi.hoisted(() => ({
  docReload: vi.fn(), docReloadFinish: vi.fn(), loadAllText: vi.fn(),
}));
vi.mock("./ipc", () => ipc);

const info: DocInfo = {
  docId: 9, revision: 70, mode: "edit", totalLines: 12, lineCountEstimate: 21,
  size: 87, mtimeMillis: 1, encoding: "GBK", eol: "crlf",
};
const content = { text: "台架数据", invalidCount: 0 };
const make = () => ({
  docId: 9, encoding: "GBK", editable: true, current: vi.fn(() => true), accept: vi.fn(),
});

beforeEach(() => {
  vi.resetAllMocks();
  ipc.docReload.mockResolvedValue(info);
  ipc.loadAllText.mockResolvedValue(content);
  ipc.docReloadFinish.mockResolvedValue(undefined);
});

describe("reload acceptance", () => {
  it("commits the precise revision only after the complete text has been installed", async () => {
    const job = make();
    job.accept.mockImplementation(async () => {
      await Promise.resolve();
      expect(ipc.docReloadFinish).not.toHaveBeenCalled();
    });
    expect(await receiveReload(job)).toBe(true);
    expect(ipc.docReload).toHaveBeenCalledWith(9, expect.any(Function), "GBK");
    expect(ipc.loadAllText).toHaveBeenCalledWith(9, 12);
    expect(job.accept).toHaveBeenCalledWith(info, content);
    expect(ipc.docReloadFinish.mock.calls).toEqual([[9, 70, true]]);
  });

  it("does not reopen a closed or newly edited tab", async () => {
    const job = make();
    job.current.mockReturnValue(false);
    expect(await receiveReload(job)).toBe(false);
    expect(ipc.docReload).not.toHaveBeenCalled();
    expect(ipc.docReloadFinish).not.toHaveBeenCalled();
  });

  it.each(["disk", "chunks"])("rolls back when the user types while waiting for %s", async stage => {
    const job = make();
    job.current.mockReturnValueOnce(true);
    if (stage === "chunks") job.current.mockReturnValueOnce(true);
    job.current.mockReturnValue(false);
    expect(await receiveReload(job)).toBe(false);
    expect(ipc.loadAllText).toHaveBeenCalledTimes(stage === "disk" ? 0 : 1);
    expect(job.accept).not.toHaveBeenCalled();
    expect(ipc.docReloadFinish.mock.calls).toEqual([[9, 70, false]]);
  });

  it.each(["open", "transfer", "mount"])("retains the old baseline after a failed %s", async stage => {
    const job = make();
    const action = stage === "open" ? ipc.docReload : stage === "transfer" ? ipc.loadAllText : job.accept;
    action.mockRejectedValueOnce(new Error("failed"));
    await expect(receiveReload(job)).rejects.toThrow("failed");
    expect(ipc.docReloadFinish.mock.calls).toEqual(stage === "open" ? [] : [[9, 70, false]]);
  });

  it.each([["readonly", true], ["edit", false], ["readonly", false]] as const)(
    "does not load the full text twice or load a large list (%s, editable=%s)", async (mode, editable) => {
      const job = { ...make(), editable };
      const next = { ...info, mode };
      ipc.docReload.mockResolvedValue(next);
      expect(await receiveReload(job)).toBe(true);
      expect(job.accept).toHaveBeenCalledWith(next, null);
      expect(ipc.loadAllText).not.toHaveBeenCalled();
      expect(ipc.docReloadFinish.mock.calls).toEqual([[9, 70, true]]);
    },
  );

  it("keeps a rotated monitor in the list when the replacement would normally be editable", async () => {
    const job = { ...make(), monitor: true };
    ipc.docReload.mockResolvedValue({ ...info, canEdit: true });
    expect(await receiveReload(job)).toBe(true);
    expect(job.accept).toHaveBeenCalledWith({ ...info, mode: "readonly", canEdit: true }, null);
    expect(ipc.loadAllText).not.toHaveBeenCalled();
    expect(ipc.docReloadFinish.mock.calls).toEqual([[9, 70, true]]);
  });

  it("reports a superseded confirmation without retrying it against a later revision", async () => {
    ipc.docReloadFinish.mockRejectedValue(new Error("superseded"));
    await expect(receiveReload(make())).rejects.toThrow("superseded");
    expect(ipc.docReloadFinish.mock.calls).toEqual([[9, 70, true]]);
  });
});
