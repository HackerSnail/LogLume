import { Text } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtractPlan } from "./find-extract";
import { editorChunks, expectedUnits, streamReport } from "./find-report";
import { editorText } from "./bookmark-model";

const bridge = vi.hoisted(() => ({ run: vi.fn(), reply: vi.fn(), cancel: vi.fn() }));
vi.mock("./ipc", () => ({
  runWithProgress: bridge.run, call: bridge.reply, searchCancel: bridge.cancel,
  IpcError: class extends Error {}, docSelectionText: vi.fn(),
}));

function group(id: number, doc?: Text): ExtractPlan {
  const tab = { docId: id, name: "log.txt", path: id + "/log.txt", revision: 5, version: 2, position: id,
    kind: "file" as const, lines: 2, encoding: "UTF-8" };
  return {
    tab, title: tab.path, lines: [1, 2], range: { ranges: [[0, 1]], count: 2 },
    source: { doc, total: 2, current: vi.fn(() => true) },
  };
}
const pull = (serial: number, phase = "pull", index = 0) =>
  ({ requestId: 7, phase, serial, index, bytes: 0, total: 0 });
const layout = { numbered: true, headings: "name" } as const;

beforeEach(() => {
  vi.resetAllMocks();
  bridge.reply.mockResolvedValue(true);
  bridge.cancel.mockResolvedValue(undefined);
});

describe("editor report chunks", () => {
  it("preserves empty rows, numbering widths, skipped ranges and astral characters at every block seam", () => {
    const lines = Array.from({ length: 10030 }, (_, i) => i % 3 ? "" : "测🚙" + i);
    lines[0] = "a".repeat(8191) + "🚗" + "文".repeat(65534) + "🔧";
    lines[2] = "x".repeat(65535) + "🚙";
    lines[999] = "车".repeat(600000);
    const doc = Text.of(lines);
    const range = { ranges: [[0, 9999], [10010, 10010], [10028, 10029]] as [number, number][], count: 10003 };
    for (const numbered of [true, false]) for (const separator of ["\n", "\r\n"] as const) {
      const chunks = [...editorChunks(doc, range.ranges, numbered, separator)];
      expect(chunks.length).toBeGreaterThan(3);
      for (const block of chunks) {
        expect(block.length).toBeGreaterThan(0);
        expect(new TextEncoder().encode(block).length).toBeLessThanOrEqual(1024 * 1024);
        expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(block)).toBe(false);
      }
      const expected = editorText(doc, range, numbered, separator);
      expect(chunks.join("") === expected).toBe(true);
      expect(expectedUnits(doc, range.ranges, numbered, separator)).toBe(expected.length);
    }
    expect([...editorChunks(Text.of([""]), [[0, 0]], false)]).toEqual([]);
    expect([...editorChunks(Text.of(["", "", ""]), [[0, 0], [2, 2]], false)]).toEqual(["\n"]);
  });

  it("bounds transfers even for isolated empty lines and checks the exact CRLF length", () => {
    const rows = Array.from({ length: 100000 }, (_, i) => [i * 2, i * 2] as [number, number]);
    const doc = Text.of(Array(200000).fill(""));
    const chunks = [...editorChunks(doc, rows, false, "\r\n")];
    expect(chunks.length).toBe(2);
    expect(chunks.join("") === "\r\n".repeat(99999)).toBe(true);
    expect(expectedUnits(doc, rows, false, "\r\n")).toBe(199998);
  });

  it("sends only a manifest before requested chunks, never sends a disk buffer, and acknowledges completion", async () => {
    const a = group(1, Text.of(["unsaved text", "🔧"]));
    const b = group(2);
    const prefix = { revision: 5, size: 100, records: 2, origin: 9, head: [], tail: null, digest: null };
    b.tab.prefix = prefix;
    const body = "1\tunsaved text\n2\t🔧";
    bridge.run.mockImplementation(async (cmd, args, notify) => {
      expect(cmd).toBe("selection_report");
      expect(JSON.stringify(args)).not.toContain("unsaved text");
      expect(args.request.sections[0].editorUnits).toBe(body.length);
      expect(args.request.sections[1].selection.prefix).toEqual(prefix);
      expect(args.request.sections[1].editorUnits).toBeUndefined();
      notify(pull(1));
      notify(pull(2));
      notify(pull(0, "read", 1));
      notify(pull(0, "verify", 1));
      notify(pull(3, "commit"));
      return true;
    });
    const signal = new AbortController().signal;
    expect(await streamReport([a, b], layout, "out.txt", signal, vi.fn())).toBe(true);
    expect(bridge.reply.mock.calls.map(([cmd, o]) => [cmd, o.serial, o.text])).toEqual([
      ["selection_report_reply", 1, body], ["selection_report_reply", 2, ""], ["selection_report_reply", 3, ""],
    ]);
  });

  it("declines early commit, out of order pulls, changed documents and requests for a disk source", async () => {
    for (const phase of ["commit", "wrong", "changed", "disk"]) {
      bridge.reply.mockClear();
      const a = group(1, Text.of(["a", "b"]));
      bridge.run.mockImplementationOnce(async (_, __, notify) => {
        if (phase === "changed") {
          notify(pull(1));
          notify(pull(2));
          a.source.current = () => false;
          notify(pull(3, "commit"));
        } else notify(pull(phase === "wrong" ? 2 : 1, phase === "commit" ? "commit" : "pull", phase === "disk" ? 1 : 0));
        return false;
      });
      await expect(streamReport([a, group(2)], layout, "out.txt", new AbortController().signal, vi.fn())).rejects.toThrow();
      expect(bridge.reply.mock.calls[bridge.reply.mock.calls.length - 1][1].text).toBeNull();
    }
  });

  it("does not start after cancellation and stops the native job on delivery failure", async () => {
    const stop = new AbortController();
    stop.abort();
    const groups = [group(1, Text.of(["a", "b"]))];
    expect(await streamReport(groups, layout, "out.txt", stop.signal, vi.fn())).toBe(false);
    expect(bridge.run).not.toHaveBeenCalled();
    bridge.reply.mockRejectedValue(new Error("ipc closed"));
    bridge.run.mockImplementationOnce(async (_, __, notify) => {
      notify(pull(1));
      await vi.waitFor(() => expect(bridge.cancel).toHaveBeenCalledWith(7), { interval: 5 });
      return false;
    });
    await expect(streamReport(groups, layout, "out.txt", new AbortController().signal, vi.fn())).rejects.toThrow("ipc closed");
  });
});
