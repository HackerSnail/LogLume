import { describe, expect, it, vi } from "vitest";
import { ALERT_LIMIT, AlertHistory, AlertTracker, alertTsv, type AlertHost, type AlertSource } from "./alert-model";
import type { AlertBatch, AlertHit, AlertRule } from "./ipc";

const rule: AlertRule = { mode: "regex", pattern: "^ERROR$", caseSensitive: true, word: false };

function row(line: number, text = "ERROR"): AlertHit {
  return { line, text, level: null, column: 1, length: 5, mark: [0, 5] };
}

function report(lastLine: number, hits: number[], values: Partial<AlertBatch> = {}): AlertBatch {
  return {
    firstLine: values.scanned === undefined ? 1 :
      lastLine - values.scanned + Number(hits.includes(lastLine) || !!values.skippedTail),
    lastLine, matched: hits.length, scanned: lastLine, rows: hits.map(n => row(n)),
    skipped: 0, skippedTail: false, invalid: false, invalidTail: false, ...values,
  };
}

function setup() {
  let doc: AlertSource | undefined = { revision: 1, totalLines: 100, encoding: "GBK" };
  const validate = vi.fn<AlertHost["validate"]>(async () => {});
  const scan = vi.fn<AlertHost["scan"]>();
  const changed = vi.fn();
  const tracker = new AlertTracker(7, { validate, scan, source: () => doc, changed });
  return {
    tracker, validate, scan, changed,
    source: (totalLines?: number, revision = (doc?.revision ?? 0) + 1) => {
      doc = totalLines ? { revision, totalLines, encoding: "GBK" } : undefined;
    },
  };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

describe("incremental log alert history", () => {
  it("reconciles partial rows, skips and decoder errors without double counting", () => {
    const h = new AlertHistory(7);
    h.apply(report(8, [7, 8], { scanned: 2, invalidTail: true }), 8);
    expect(h.rows.map(r => r.line)).toEqual([8, 7]);
    expect(h.invalid).toBe(true);
    h.apply(report(8, [8], { scanned: 1 }), 8);
    expect(h.matched).toBe(2);
    expect(h.invalid).toBe(false);
    h.apply(report(8, [], { scanned: 1, skipped: 1, skippedTail: true }), 8);
    expect([h.matched, h.skipped]).toEqual([1, 1]);
    h.apply(report(11, [9, 10], { scanned: 3, skipped: 1, invalid: true }), 11);
    expect([h.matched, h.skipped]).toEqual([3, 1]);
    h.apply(report(13, [], { scanned: 2 }), 13);
    expect(h.rows.map(r => r.line)).toEqual([10, 9, 7]);
    expect(h.invalid).toBe(true);
  });

  it("keeps 200 stable previews even when the latest provisional match disappears", () => {
    const h = new AlertHistory(1);
    h.apply(report(800, Array.from({ length: ALERT_LIMIT + 1 }, (_, i) => 600 + i), { matched: 800 }), 800);
    expect(h.rows.length).toBe(200);
    expect(h.rows[0].line).toBe(800);
    h.apply(report(801, [], { scanned: 1 }), 801);
    expect(h.matched).toBe(799);
    expect(h.rows.map(r => r.line)).toEqual(Array.from({ length: 200 }, (_, i) => 799 - i));
    h.apply(report(804, [801, 803], { scanned: 3 }), 804);
    expect([h.matched, h.rows[0].line, h.rows.length]).toEqual([801, 803, 200]);
  });

  it("rejects incomplete results, impossible counts and invalid coordinates atomically", () => {
    const h = new AlertHistory(1);
    h.apply(report(3, [1, 3]), 3);
    for (const batch of [
      report(6, [3], { scanned: 4 }), report(5, [2], { scanned: 3 }),
      report(5, [3, 3], { scanned: 3 }), report(5, [3], { scanned: 1 }),
      report(5, [3], { scanned: 2, skipped: 2 }), report(5, [3], { scanned: 2, matched: 2 }),
      report(5, [3], { scanned: 2, rows: [{ ...row(3), mark: [5, 7] }] }),
      report(5, [3], { scanned: 2, rows: [{ ...row(3), column: 0 }] }),
      report(5, [5], { scanned: 3, skipped: 1, skippedTail: true }),
    ]) expect(() => h.apply(batch, 5)).toThrow("不完整");
    expect([h.matched, h.first, h.rows.length]).toEqual([2, 3, 2]);
  });

  it("copies source coordinates and neutralizes spreadsheet formulas in previews", () => {
    expect(alertTsv([row(8, "  =cmd\tX\nA"), { ...row(4), level: "error" }]))
      .toBe("行号\t列号\t级别\t命中预览\r\n8\t1\t匹配\t'  =cmd X A\r\n4\t1\t错误\tERROR");
  });
});

describe("alert scheduling", () => {
  it("keeps the boundary and rows together and rejects mixed or incomplete snapshots before applying them", async () => {
    const { tracker, scan, source } = setup();
    const prefix = { origin: 1, revision: 1, records: 100, size: 300, head: Array(8).fill(1), tail: null, digest: Array(32).fill(2) };
    scan.mockResolvedValueOnce(report(100, [3, 100], { prefix }));
    await tracker.start(rule, "all");
    expect(tracker.prefix).toEqual(prefix);
    source(101, 2);
    const valid = { ...prefix, revision: 2, records: 101, size: 304 };
    for (const bad of [{ head: [1] }, { tail: [300] }, { digest: [0] }, { revision: 3 }, { origin: 2 },
      { size: 299 }, { records: 100 }, { records: 102 }]) {
      scan.mockResolvedValueOnce(report(101, [101], { scanned: 2, prefix: { ...valid, ...bad } }));
      tracker.append();
      await Promise.resolve();
      expect(tracker.error).toMatch(/不完整|不符/);
      expect(tracker.prefix).toEqual(prefix);
      expect(tracker.history.rows.map(r => r.line)).toEqual([100, 3]);
    }
    scan.mockResolvedValueOnce(report(101, [101], { scanned: 2, prefix: valid }));
    tracker.append();
    await Promise.resolve();
    tracker.stop();
    expect(tracker.prefix).toEqual(valid);
    expect(tracker.history.rows.map(r => r.line)).toEqual([101, 3]);
    tracker.replace("rotation");
    expect(tracker.prefix).toBeUndefined();
    expect(tracker.history.rows).toEqual([]);
  });

  it("captures recent rows excluding an empty final placeholder and drops the boundary on clear", async () => {
    const { tracker, scan } = setup();
    const prefix = { origin: 1, revision: 1, records: 99, size: 750, head: Array(8).fill(2), tail: Array(8).fill(3), digest: null };
    scan.mockResolvedValueOnce(report(100, [99], { scanned: 99, prefix }));
    await tracker.start(rule, "recent");
    expect(tracker.prefix).toEqual(prefix);
    tracker.clear();
    expect(tracker.prefix).toBeUndefined();
  });

  it("starts on subsequent changes and coalesces rapid appends into a suffix catch-up pass", async () => {
    const { tracker, scan, source } = setup();
    await tracker.start(rule, "new");
    expect(scan).not.toHaveBeenCalled();
    const slow = pending<AlertBatch>();
    scan.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(report(128, [113], { scanned: 18 }));
    source(110);
    tracker.append();
    source(124);
    tracker.append();
    source(128);
    tracker.append();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan.mock.calls[0][0]).toEqual({ docId: 7, rule, revision: 2, encoding: "GBK", first: 100 });
    slow.resolve(report(110, [106, 110], { scanned: 11 }));
    await vi.waitFor(() => expect(tracker.scanning).toBe(false));
    expect(scan.mock.calls[1][0]).toMatchObject({ first: 110, revision: 4 });
    expect(tracker.history.rows.map(r => r.line)).toEqual([113, 106]);
    expect(tracker.history.matched).toBe(2);
  });

  it("includes writes during validation and leaves a good rule active if replacement fails", async () => {
    const { tracker, scan, source, validate } = setup();
    const slow = pending<void>();
    validate.mockReturnValueOnce(slow.promise);
    const start = tracker.start(rule, "new");
    source(105);
    tracker.append();
    scan.mockResolvedValueOnce(report(105, [102], { scanned: 5 }));
    slow.resolve();
    await start;
    await vi.waitFor(() => expect(tracker.history.matched).toBe(1));
    expect(scan.mock.calls[0][0].first).toBe(100);
    validate.mockRejectedValueOnce(new Error("invalid regex"));
    await tracker.start({ ...rule, pattern: "[" }, "all");
    expect(tracker.validationError).toContain("invalid regex");
    expect(tracker.rule).toEqual(rule);
    expect(tracker.enabled).toBe(true);
    expect(tracker.history.matched).toBe(1);
  });

  it("waits for the index before starting and rechecks replacements from line one", async () => {
    const { tracker, scan, source } = setup();
    source();
    await tracker.start(rule, "recent");
    expect(tracker.note).toContain("等待索引");
    expect(scan).not.toHaveBeenCalled();
    source(3500);
    scan.mockResolvedValueOnce(report(3500, [2601], { scanned: 1000 }));
    tracker.indexed();
    expect(scan.mock.calls[0][0].first).toBeNull();
    await vi.waitFor(() => expect(tracker.history.matched).toBe(1));
    tracker.clear();
    expect(tracker.history.first).toBe(3500);
    source(5000);
    scan.mockResolvedValueOnce(report(5000, [5, 4001]));
    tracker.replace("rotation");
    await vi.waitFor(() => expect(tracker.history.matched).toBe(2));
    expect(scan.mock.calls[1][0].first).toBe(1);
    source(6000);
    scan.mockResolvedValueOnce(report(6000, [5650], { scanned: 1000 }));
    tracker.replace("reload");
    expect(scan.mock.calls[2][0].first).toBeNull();
    await vi.waitFor(() => expect(tracker.history.matched).toBe(1));
  });

  it("cancels stale scans and ignores their late progress and terminal results", async () => {
    const { tracker, scan, source } = setup();
    const slow = pending<AlertBatch>();
    scan.mockReturnValueOnce(slow.promise);
    await tracker.start(rule, "all");
    const [, progress, signal] = scan.mock.calls[0];
    source(200);
    tracker.append();
    tracker.clear();
    expect(signal.aborted).toBe(true);
    progress({ requestId: 9, bytes: 10, total: 14000, scanned: 3, written: 2 });
    slow.resolve(report(100, [20, 30]));
    await slow.promise;
    expect(tracker.progress).toBeUndefined();
    expect(tracker.history.matched).toBe(0);
    expect(tracker.history.first).toBe(200);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(tracker.enabled).toBe(true);
  });

  it("retries from the last successful cursor and stops when requested", async () => {
    const { tracker, scan, source } = setup();
    scan.mockResolvedValueOnce(report(100, [30])).mockRejectedValueOnce(new Error("locked"));
    await tracker.start(rule, "all");
    source(125);
    tracker.append();
    await vi.waitFor(() => expect(tracker.error).toBe("locked"));
    expect(tracker.history.matched).toBe(1);
    scan.mockResolvedValueOnce(report(125, [122], { scanned: 25 }));
    tracker.append();
    await vi.waitFor(() => expect(tracker.history.matched).toBe(2));
    expect(scan.mock.calls[2][0].first).toBe(100);
    expect(tracker.error).toBe("");
    tracker.stop();
    source(150);
    tracker.append();
    expect(scan).toHaveBeenCalledTimes(3);
    expect(tracker.history.rows.map(r => r.line)).toEqual([122, 30]);
  });

  it("ignores a superseded validation and closing during a pending request", async () => {
    const { tracker, validate, scan, changed } = setup();
    const slow = pending<void>(), inflight = pending<AlertBatch>();
    validate.mockReturnValueOnce(slow.promise);
    const initial = tracker.start(rule, "all");
    scan.mockReturnValueOnce(inflight.promise);
    await tracker.start({ ...rule, mode: "warn" }, "recent");
    slow.resolve();
    await initial;
    expect(tracker.rule?.mode).toBe("warn");
    tracker.destroy();
    changed.mockClear();
    inflight.reject(new Error("old request"));
    await Promise.resolve();
    expect(tracker.enabled).toBe(false);
    expect(scan.mock.calls[0][2].aborted).toBe(true);
    expect(tracker.error).toBe("");
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("alert rule lifetime across file changes", () => {
  it("keeps validation through the first write to an empty log and scans those rows", async () => {
    const { tracker, source, scan, validate } = setup();
    source(1);
    const slow = pending<void>();
    validate.mockReturnValueOnce(slow.promise);
    const opening = tracker.start(rule, "new");
    source(14);
    tracker.replace("firstWrite");
    expect(tracker.validating).toBe(true);
    source(17);
    tracker.append();
    scan.mockResolvedValueOnce(report(17, [3, 14]));
    slow.resolve();
    await opening;
    await vi.waitFor(() => expect(tracker.history.matched).toBe(2));
    expect(scan.mock.calls[0][0]).toMatchObject({ first: 1, rule, revision: 4 });
    expect(tracker.note).toContain("首行");
    expect(tracker.note).not.toContain("轮转");
    expect(tracker.scope).toBe("new");
  });

  it("restarts the old rule on rotation if a pending update is invalid", async () => {
    const { tracker, source, scan, validate } = setup();
    await tracker.start(rule, "new");
    const slow = pending<void>();
    validate.mockReturnValueOnce(slow.promise);
    const update = tracker.start({ ...rule, pattern: "[" }, "recent");
    scan.mockResolvedValueOnce(report(12, [2]));
    source(12);
    tracker.replace("rotation");
    slow.reject(new Error("invalid regex"));
    await update;
    await vi.waitFor(() => expect(tracker.history.matched).toBe(1));
    expect(tracker.rule).toEqual(rule);
    expect(tracker.validationError).toBe("invalid regex");
    expect(tracker.note).toContain("轮转");
  });

  it("retains the effective starting range through index completion, clear and stop", async () => {
    const { tracker, source, scan, validate } = setup();
    source();
    await tracker.start(rule, "all");
    tracker.clear();
    source(3200);
    tracker.indexed();
    expect(tracker.history.first).toBe(3200);
    expect(scan).not.toHaveBeenCalled();
    const slow = pending<void>();
    validate.mockReturnValueOnce(slow.promise);
    const update = tracker.start(rule, "new");
    source();
    tracker.replace("rotation");
    tracker.stop();
    source(45);
    tracker.indexed();
    slow.resolve();
    await update;
    expect(tracker.enabled).toBe(false);
    expect(tracker.validating).toBe(false);
    expect(scan).not.toHaveBeenCalled();
  });

  it("includes appends made after indexing and before validation returns", async () => {
    const { tracker, source, scan, validate } = setup();
    source();
    const slow = pending<void>();
    validate.mockReturnValueOnce(slow.promise);
    const start = tracker.start(rule, "new");
    source(11);
    tracker.indexed();
    source(14);
    tracker.append();
    scan.mockResolvedValueOnce(report(14, [12], { scanned: 3 }));
    slow.resolve();
    await start;
    await vi.waitFor(() => expect(tracker.history.matched).toBe(1));
    expect(scan.mock.calls[0][0].first).toBe(11);
  });
});
