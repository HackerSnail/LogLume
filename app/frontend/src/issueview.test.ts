// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorHandle } from "./editor";
import type { IssueGroup, IssueSummary, QueryRequest, QuerySpec } from "./ipc";
import { IssueWorkspace } from "./issueview";

const io = vi.hoisted(() => ({ run: vi.fn(), write: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: io.save }));
vi.mock("./ipc", () => ({ issueRun: io.run, issueExport: io.write, IpcError: class extends Error {} }));

const group = (line: number, sample = "ERROR " + line): IssueGroup => ({
  level: "error", count: 1, first: line, last: line, firstTime: "", lastTime: "", examples: [line],
  sample, clipped: false, column: 1, length: 5,
});
const stats = (n: number): IssueSummary => ({
  scanned: n + 4, considered: n, groups: n, batches: 1, cancelled: false,
  warnings: 0, errors: n, fatal: 0, ungrouped: 0, firstUngrouped: null, invalidLines: 0,
});
const until = (fn: () => void) => vi.waitFor(fn, { interval: 5 });
function setup(editor?: EditorHandle) {
  const panel = document.createElement("div");
  document.body.append(panel);
  const doc = (id: number) => ({ revision: id + 2, path: `/test${id}.log`, encoding: "GBK", editor });
  const host = { panel, doc, show: vi.fn(), query: vi.fn<() => QuerySpec | undefined>(),
    reveal: vi.fn(), create: vi.fn().mockResolvedValue(true), copy: vi.fn(), toast: vi.fn() };
  const workspace = new IssueWorkspace(host);
  const el = (selector: string) => panel.querySelector<HTMLElement>(selector)!;
  const click = (action: string) => el(`[data-act=${action}]`).click();
  const key = (k: string) => el(`[data-key=${k}]`) as HTMLInputElement;
  const end = () => until(() => expect(el("progress").hidden).toBe(true));
  const press = (key: string, options: KeyboardEventInit = {}) => el(".issues-list")
    .dispatchEvent(new KeyboardEvent("keydown", { key, ...options, bubbles: true, cancelable: true }));
  return { workspace, panel, host, el, key, click, end, press };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  io.run.mockImplementation(async (q: QueryRequest, _, send) => {
    send({ groups: [group(1, "ERROR tab " + q.docId), group(2, "ERROR first"), group(3, "ERROR second")] });
    return stats(3);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

describe("offline issue panel", () => {
  it("keeps only source-matched query conditions, detects a changed query and uses unsaved text", async () => {
    const editor = { isDirty: () => true, snapshot: () => ({ doc: "updated" }) } as unknown as EditorHandle;
    const { workspace, host, el, key, end } = setup(editor);
    host.query.mockReturnValue({ conditions: [{ mode: "include", kind: "literal", text: "a" }],
      before: 2, after: 1, lineTo: 8, matchAny: true, caseSensitive: true });
    workspace.open(0, true);
    await end();
    expect(io.run.mock.calls[0][0]).toMatchObject({ text: "updated", before: 0, after: 0, lineTo: 8, matchAny: true });
    expect(el(".issues-summary span").textContent).toContain("仅命中 3 行");
    host.query.mockReturnValue(undefined);
    workspace.queryChanged(0);
    expect(el("code")).toBeNull();
    expect(el(".issues-status").textContent).toContain("查询结果已变化");
    expect(key("scope").value).toBe("all");
  });

  it("filters and exports in displayed order, keeps reports per tab and only navigates to live lines", async () => {
    const { workspace, host, el, key, click, end, press } = setup();
    workspace.open(0);
    await end();
    key("search").value = "errOR";
    key("search").dispatchEvent(new Event("input"));
    key("order").value = "last";
    key("order").dispatchEvent(new Event("change"));
    expect(el("code").textContent).toBe("ERROR second");
    click("export");
    await Promise.resolve();
    expect(io.write).not.toHaveBeenCalled();
    io.save.mockResolvedValue("/report.csv");
    click("export");
    await until(() => expect(io.write).toHaveBeenCalled());
    expect(io.write.mock.calls[0][2].map((row: IssueGroup) => row.first)).toEqual([3, 2, 1]);
    key("search").value = "First";
    key("search").dispatchEvent(new Event("input"));
    press("Enter");
    expect(host.reveal).toHaveBeenCalledWith(0, 2, { column: 1, length: 5 }, expect.any(Function));
    const current = host.reveal.mock.calls[0][3];
    expect(current()).toBe(true);
    click("draft");
    expect(host.create).toHaveBeenCalledWith(expect.stringContaining("ERROR first"), "test0-错误汇总.tsv");
    workspace.open(1);
    await end();
    expect(el("code").textContent).toBe("ERROR tab 1");
    workspace.activate(0);
    expect(key("search").value).toBe("First");
    workspace.invalidate(0);
    expect(current()).toBe(false);
    expect(el("code")).toBeNull();
  });

  it("does not replace a valid report on stop or a truncated transport and rejects late dialog saves", async () => {
    const { workspace, el, click, end } = setup();
    workspace.open(0);
    await end();
    io.run.mockResolvedValueOnce(stats(1));
    click("run");
    await end();
    expect(el(".issues-status").textContent).toContain("不完整");
    expect(el("code").textContent).toBe("ERROR tab 0");
    click("run");
    const signal = io.run.mock.calls[2][4];
    click("stop");
    expect(signal.aborted).toBe(true);
    await end();
    expect(el(".issues-status").textContent).toContain("保留上次");
    io.save.mockResolvedValue("/not-written.csv");
    click("export");
    workspace.invalidate(0);
    await Promise.resolve();
    expect(io.write).not.toHaveBeenCalled();
    click("run");
    workspace.drop(0);
    expect(io.run.mock.calls[3][4].aborted).toBe(true);
    expect(el(".issues")).toBeNull();
  });

  it("keeps a small viewport at 20,000 groups, supports keyboard copy and exposes a limit jump", async () => {
    io.run.mockImplementationOnce(async (_q, _g, send) => {
      send({ groups: Array.from({ length: 20_000 }, (_, i) => group(i + 1)) });
      return { ...stats(20_000), considered: 20_001, warnings: 1, ungrouped: 1, firstUngrouped: 20_001 };
    });
    const { workspace, host, panel, click, press, end } = setup();
    workspace.open(0);
    await end();
    press("End");
    press("c", { ctrlKey: true });
    expect(panel.querySelectorAll("code").length).toBeLessThan(18);
    expect(host.copy.mock.calls[0][0]).toContain("ERROR 20000");
    expect(host.copy.mock.calls[0][0].split("\r\n")).toHaveLength(2);
    click("limit");
    expect(host.reveal).toHaveBeenCalledWith(0, 20_001, undefined, expect.any(Function));
  });
});
