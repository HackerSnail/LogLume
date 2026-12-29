import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchTabs, inScope, tabLabel, type TabSearch } from "./findtabs";
import { fifDocument, IpcError, type FifBatch, type FifRequest, type FifStats, type FifTab } from "./ipc";

vi.mock("./ipc", () => ({
  fifDocument: vi.fn(),
  IpcError: class extends Error { constructor(public payload: { code: string; message: string }) { super(payload.message); } },
}));

const call = vi.mocked(fifDocument);
const docs: FifTab[] = (["edited", "draft", "monitor", "file"] as const).map((kind, i) => ({
  docId: i, position: i + 1, path: kind === "draft" ? "" : `/d${i}/test.log`, name: "test.log", kind,
  lines: 30, revision: 2, version: i + 1, encoding: i === 2 ? "GBK" : "UTF-8",
}));
const request: FifRequest = {
  root: "", pattern: "DTC", mode: "literal", caseSensitive: false, word: true, recursive: false,
  hiddenDirs: false, include: "*.log", exclude: "old*", maxHits: 10,
};
function summary(n: number, flags: Partial<FifStats> = {}): FifStats {
  return { files: 1, matchedFiles: n ? 1 : 0, skipped: 0, bytes: 69, hits: n, truncated: false, cancelled: false,
    binary: 0, oversized: 0, invalidFiles: 0, longLines: 0, errors: 0, issues: [], batches: n ? 1 : 0, ...flags };
}
function part(n = 1): FifBatch {
  return { sequence: 0, files: [{ absolute: "test.log", path: "test.log", encoding: "UTF-8",
    rows: Array.from({ length: n }, (_, i) => ({ line: i + 1, column: 1, length: 3, mark: [0, 3], text: "DTC" })) }] };
}
function setup() {
  const controller = new AbortController();
  const input = vi.fn<TabSearch["input"]>(tab => ({ revision: 2, encoding: tab.encoding, text:
    tab.kind === "edited" ? "" : tab.kind === "draft" ? "DTC private" : null }));
  const current = vi.fn(() => true);
  const publish = vi.fn();
  const tick = vi.fn();
  const host = { list: () => docs, input, current };
  const run = (maxHits = 10) => searchTabs(host, "open", { ...request, maxHits }, publish, tick, controller.signal);
  return { controller, host, input, current, publish, tick, run };
}

beforeEach(() => {
  call.mockReset();
  call.mockImplementation(async (q, d, send, tick) => {
    if (d.probe) return summary(0, { truncated: true });
    tick({ requestId: d.docId + 1, path: d.name, files: 1, hits: 1, bytes: 69 });
    if (q.maxHits) send(part());
    return summary(1, { batches: q.maxHits ? 1 : 0 });
  });
});

describe("search across open document snapshots", () => {
  it("filters the scope before requesting editor contents and keeps drafts out of filesystem paths", () => {
    expect(inScope(docs, "open")).toEqual(docs);
    expect(inScope(docs, "unsaved")).toEqual(docs.slice(0, 2));
    expect(inScope(docs, "monitors")).toEqual([docs[2]]);
    expect(tabLabel(docs[1])).toBe("test.log（草稿 · 标签 2）");
    expect(tabLabel(docs[3])).toBe("/d3/test.log");
  });

  it("sends one snapshot at a time, keeps empty edits and preserves source identity for same-name files", async () => {
    const { run, input, publish, tick } = setup();
    const job = run();
    expect(input).toHaveBeenCalledOnce();
    const stats = await job;
    expect(stats).toMatchObject({ hits: 4, matchedFiles: 4, bytes: 276, batches: 4 });
    expect(call.mock.calls.map(c => c[1].input.text)).toEqual(["", "DTC private", null, null]);
    expect(call.mock.calls.map(c => c[0].maxHits)).toEqual([10, 9, 8, 7]);
    expect(publish.mock.calls.map(([b]) => b.sequence)).toEqual([0, 1, 2, 3]);
    expect(publish.mock.calls.map(([b]) => b.files[0].tab)).toEqual(docs);
    expect(publish.mock.calls[2][0].files[0].encoding).toBe("GBK");
    expect(JSON.stringify(publish.mock.calls)).not.toContain("private");
    expect(tick).toHaveBeenLastCalledWith(expect.objectContaining({ hits: 4, bytes: 276, files: 4 }));
  });

  it("keeps disk boundaries per result tab and never attaches one to an editor payload", async () => {
    const { publish, run } = setup();
    const prefix = { origin: 7, revision: 2, records: 3, size: 146, head: [4], tail: null, digest: [1, 2] };
    call.mockImplementation(async (_, d, send) => {
      send(part());
      return summary(1, { prefix: d.docId === 3 ? { ...prefix, revision: 4 } : prefix });
    });
    await run();
    expect(publish.mock.calls.map(([b]) => b.files[0].tab.prefix)).toEqual([undefined, undefined, prefix, undefined]);
    expect(docs[2].prefix).toBeUndefined();
  });

  it("distinguishes an exact cap from a hit in another tab without accidentally enabling count-only", async () => {
    const { run, publish } = setup();
    const stats = await run(2);
    expect(stats).toMatchObject({ truncated: true, hits: 2, batches: 2 });
    expect(call.mock.calls.map(c => c[0].maxHits)).toEqual([2, 1, 1]);
    expect(call.mock.calls.map(c => c[1].probe)).toEqual([false, false, true]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect((await run(4)).truncated).toBe(false);
    const countOnly = setup();
    expect(await countOnly.run(0)).toMatchObject({ hits: 4, matchedFiles: 4, batches: 0, truncated: false });
    expect(countOnly.publish).not.toHaveBeenCalled();
  });

  it("discards stale, closed and unavailable tabs and keeps searching the rest", async () => {
    const { run, input, current, publish } = setup();
    input.mockReturnValueOnce(undefined);
    current.mockReturnValueOnce(false);
    call.mockImplementationOnce(async (_, __, send) => { send(part()); return summary(1); });
    call.mockRejectedValueOnce(new IpcError({ code: "search_source", message: "busy" }));
    const stats = await run();
    expect(stats).toMatchObject({ hits: 1, skipped: 3, errors: 3, files: 1 });
    expect(stats.issues.join(" ")).toContain("busy");
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][0].files[0].tab.docId).toBe(3);
  });

  it("propagates malformed search conditions and incomplete deliveries, never publishing partial results", async () => {
    const { run, publish, host, tick, controller } = setup();
    await expect(searchTabs(host, "open", { ...request, include: "sub/*.txt" }, publish, tick, controller.signal)).rejects.toThrow("文件名");
    expect(call).not.toHaveBeenCalled();
    call.mockRejectedValueOnce(new IpcError({ code: "invalid_argument", message: "regex" }));
    await expect(run()).rejects.toThrow("regex");
    call.mockImplementationOnce(async (_, __, send) => { send(part()); return summary(2); });
    await expect(run()).rejects.toThrow("不完整");
    expect(publish).not.toHaveBeenCalled();
  });

  it("drops in-flight batches and never reads the next buffer after cancellation", async () => {
    const { controller, run, publish, input } = setup();
    call.mockImplementationOnce(async (_, __, send) => {
      send(part());
      controller.abort();
      return summary(1);
    });
    expect(await run()).toMatchObject({ cancelled: true, hits: 0 });
    expect(publish).not.toHaveBeenCalled();
    expect(input).toHaveBeenCalledOnce();
  });
});
