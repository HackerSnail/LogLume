import { afterEach, describe, expect, it, vi } from "vitest";
import type { MonitorProbe } from "./ipc";
import { MonitorPoll } from "./monitor-poll";

function setup() {
  vi.useFakeTimers();
  const revisions = new Map([[0, 20], [1, 21], [2, 22], [3, 23], [4, 24]]);
  const probe = vi.fn(async (ids: number[]): Promise<MonitorProbe[]> =>
    ids.map(docId => ({ docId, revision: revisions.get(docId)!, status: "changed" })));
  const receive = vi.fn(), error = vi.fn();
  const poll = new MonitorPoll({ probe, readyRevision: id => revisions.get(id), receive, error });
  const tick = () => vi.advanceTimersByTimeAsync(1200);
  return { revisions, probe, receive, error, poll, tick };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("periodic log checks", () => {
  it("starts a single timer for explicitly monitored tabs, batches ready readers and stops after close", async () => {
    const { poll, probe, receive, tick } = setup();
    await tick();
    expect(probe).not.toHaveBeenCalled();
    poll.set(0, true);
    poll.set(1, true);
    poll.set(1, true);
    poll.set(9, true); // busy
    expect(vi.getTimerCount()).toBe(1);
    await tick();
    expect(probe).toHaveBeenCalledWith([0, 1]);
    expect(receive.mock.calls).toEqual([[0, "changed"], [1, "changed"]]);
    poll.set(0, false);
    poll.set(1, false);
    await tick();
    expect(probe).toHaveBeenCalledOnce();
    poll.set(9, false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards old probes across an append, a newer notification, close and a stop/restart pair", async () => {
    const { poll, probe, receive, revisions, tick } = setup();
    let resolve!: (results: MonitorProbe[]) => void;
    probe.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    for (const id of revisions.keys()) poll.set(id, true);
    await tick();
    const before = [...revisions].map(([docId, revision]) => ({ docId, revision, status: "missing" as const }));
    revisions.set(0, 40);
    poll.invalidate(1);
    poll.set(2, false);
    poll.set(3, false);
    poll.set(3, true);
    await tick();
    await tick();
    expect(probe).toHaveBeenCalledOnce();
    resolve([...before, { docId: 4, revision: 99, status: "changed" }, { docId: 6, revision: 26, status: "missing" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(receive.mock.calls).toEqual([[4, "missing"]]);
    await tick();
    expect(probe).toHaveBeenLastCalledWith([0, 1, 4, 3]);
    expect(receive).toHaveBeenCalledTimes(5);
  });

  it("separates inaccessible from absent files and allows a return to the same revision", async () => {
    const { poll, probe, receive, tick } = setup();
    poll.set(0, true);
    for (const status of ["missing", "unavailable", "current", "changed"] as const) {
      probe.mockResolvedValueOnce([{ docId: 0, revision: 20, status }]);
      await tick();
    }
    expect(receive.mock.calls).toEqual([[0, "missing"], [0, "unavailable"], [0, "current"], [0, "changed"]]);
  });

  it("retries after IPC errors and reports an outage just once until a successful tick", async () => {
    const { poll, probe, receive, error, tick } = setup();
    poll.set(1, true);
    probe.mockRejectedValueOnce("offline").mockRejectedValueOnce("still offline");
    await tick();
    await tick();
    expect(error.mock.calls).toEqual([["offline"]]);
    await tick();
    expect(receive).toHaveBeenCalledOnce();
    probe.mockRejectedValueOnce("later");
    await tick();
    expect(error.mock.calls).toEqual([["offline"], ["later"]]);
  });

  it("does not resurrect polling after every tab is closed while a request is in flight", async () => {
    const { poll, probe, receive, tick } = setup();
    poll.set(0, true);
    probe.mockImplementationOnce(async () => {
      poll.set(0, false);
      return [{ docId: 0, revision: 20, status: "changed" }];
    });
    await tick();
    await tick();
    expect(receive).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
