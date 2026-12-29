import { describe, expect, it, vi } from "vitest";
import { LaunchInbox, type LaunchBatch } from "./launch";

function setup() {
  let notify!: () => void;
  const queue: LaunchBatch[] = [];
  let next = 0;
  const actions = {
    subscribe: vi.fn(async (wake: () => void) => { notify = wake; }),
    read: vi.fn(async (after: number) => queue.filter(batch => batch.id > after)),
    handled: vi.fn(async (through: number) => {
      while (queue.length && queue[0].id <= through) queue.shift();
    }),
    open: vi.fn(async (_paths: string[]) => {}),
    error: vi.fn(),
  };
  const push = (...paths: string[]) => {
    queue.push({ id: ++next, paths });
    notify?.();
  };
  return { actions, queue, push, wake: () => notify(), inbox: new LaunchInbox(actions) };
}

describe("launch handoff", () => {
  it("subscribes first, includes queued files, and acknowledges only after session restore", async () => {
    const { inbox, actions, push, queue } = setup();
    push("first", "first");
    push("second");
    expect(await inbox.initial()).toEqual(["first", "first", "second"]);
    expect(actions.subscribe.mock.invocationCallOrder[0]).toBeLessThan(actions.read.mock.invocationCallOrder[0]);
    expect(queue).toHaveLength(2);
    push("third");
    push("fourth");
    await inbox.drain();
    expect(actions.open.mock.calls).toEqual([[["third", "fourth"]]]);
    expect(actions.handled).not.toHaveBeenCalled();
    await inbox.resume(true);
    expect(actions.handled).toHaveBeenCalledWith(4);
    expect(queue).toEqual([]);
    expect(await new LaunchInbox(actions).initial()).toEqual([]);
  });

  it("picks up arrivals during the initial IPC read exactly once despite duplicate wake-ups", async () => {
    const { inbox, actions, push, wake } = setup();
    push("a");
    actions.read.mockImplementationOnce(async () => {
      push("b");
      wake();
      return [{ id: 1, paths: ["a"] }];
    });
    expect(await inbox.initial()).toEqual(["a"]);
    await inbox.resume(true);
    expect(actions.open.mock.calls).toEqual([[["b"]]]);
    expect(actions.handled.mock.calls).toEqual([[1], [2]]);
    wake();
    await vi.waitFor(() => expect(actions.read).toHaveBeenCalledWith(2));
    expect(actions.open).toHaveBeenCalledTimes(1);
  });

  it("serializes launches while opening a slow file and drains arrivals during acknowledgement", async () => {
    const { inbox, actions, push, queue, wake } = setup();
    await inbox.initial();
    await inbox.resume(true);
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    actions.open.mockImplementationOnce(async () => {
      push("two");
      await slow;
    });
    actions.handled.mockImplementationOnce(async () => {
      queue.shift();
      push("four");
      wake();
    });
    push("one");
    await vi.waitFor(() => expect(actions.open).toHaveBeenCalledWith(["one"]));
    push("three");
    expect(actions.open).toHaveBeenCalledTimes(1);
    expect(actions.handled).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(queue).toEqual([]));
    expect(actions.open.mock.calls).toEqual([[["one"]], [["two", "three", "four"]]]);
    expect(actions.handled.mock.calls).toEqual([[1], [4]]);
  });

  it("keeps interrupted startup batches available to a new page", async () => {
    const { inbox, actions, push } = setup();
    push("one");
    await inbox.initial();
    push("two");
    await inbox.drain();
    await inbox.resume(false);
    expect(actions.handled).not.toHaveBeenCalled();
    const fresh = new LaunchInbox(actions);
    expect(await fresh.initial()).toEqual(["one", "two"]);
    await fresh.resume(true);
    expect(actions.handled).toHaveBeenCalledWith(2);
  });

  it("retries after a failed initial read and retains a failed open for the next notification", async () => {
    const { inbox, actions, push, queue } = setup();
    actions.read.mockRejectedValueOnce(new Error("read"));
    push("one");
    expect(await inbox.initial()).toEqual([]);
    actions.open.mockRejectedValueOnce(new Error("open"));
    await inbox.resume(true);
    expect(actions.error).toHaveBeenCalledTimes(2);
    expect(actions.handled).not.toHaveBeenCalled();
    push("two");
    await vi.waitFor(() => expect(queue).toEqual([]));
    expect(actions.open.mock.calls).toEqual([[["one"]], [["one", "two"]]]);
  });

  it("does not reopen acknowledged work on this page if an IPC reply is lost", async () => {
    const { inbox, actions, push } = setup();
    push("a");
    await inbox.initial();
    actions.handled.mockRejectedValueOnce(new Error("ack"));
    await inbox.resume(true);
    expect(actions.error).toHaveBeenCalledOnce();
    push("b");
    await vi.waitFor(() => expect(actions.handled).toHaveBeenCalledWith(2));
    expect(actions.open.mock.calls).toEqual([[["b"]]]);
  });

  it("still loads the initial arguments when the listener is unavailable", async () => {
    const { inbox, actions, push } = setup();
    push("a");
    actions.subscribe.mockRejectedValueOnce(new Error("listen"));
    expect(await inbox.initial()).toEqual(["a"]);
    expect(actions.error).toHaveBeenCalledOnce();
  });
});
