import { describe, expect, it } from "vitest";
import { DocumentEvents } from "./document-events";
import type { ExternalEvent } from "./ipc";

function setup() {
  const path = "台架/数据.log";
  const doc = { path, revision: 10 };
  const docs = new Map([[0, doc]]);
  const busy = new Set<number>();
  const delivered: ExternalEvent[] = [];
  const event: ExternalEvent = { path, docId: 0, kind: "changed", revision: 10 };
  const events = new DocumentEvents({
    current: id => docs.get(id), busy: id => busy.has(id), deliver: e => delivered.push(e),
  });
  return { doc, docs, busy, delivered, event, events };
}

describe("external change routing", () => {
  it("does not forward another document's change or an old deletion to the current tab", () => {
    const { delivered, event, events } = setup();
    events.receive({ ...event, docId: 1 });
    events.receive({ ...event, revision: 9, kind: "removed" });
    events.receive({ ...event, path: "saved-elsewhere.log" });
    expect(delivered).toEqual([]);
    events.receive(event);
    expect(delivered).toEqual([event]);
  });

  it("discards changes from before a successful save but delivers them if the save failed", () => {
    const { doc, busy, delivered, event, events } = setup();
    busy.add(0);
    events.receive(event);
    events.flush(0);
    expect(delivered).toEqual([]);
    busy.delete(0);
    doc.revision++;
    events.flush(0);
    expect(delivered).toEqual([]);
    busy.add(0);
    const next = { ...event, revision: doc.revision };
    events.receive(next);
    busy.delete(0);
    events.flush(0);
    events.flush(0);
    expect(delivered).toEqual([next]);
  });

  it("routes Save As notifications by the resulting path without losing a newer change", () => {
    const { doc, busy, delivered, event, events } = setup();
    busy.add(0);
    const next = { ...event, path: "new.log", revision: 14 };
    events.receive(next);
    events.receive({ ...event, kind: "removed" });
    doc.path = next.path;
    doc.revision = next.revision;
    busy.delete(0);
    events.flush(0);
    expect(delivered).toEqual([next]);
  });

  it("coalesces by document during mount and drops a queued event on close", () => {
    const { docs, busy, delivered, event, events } = setup();
    busy.add(0);
    busy.add(7);
    events.receive(event);
    const mounted = { ...event, docId: 7, kind: "removed" as const };
    events.receive({ ...mounted, kind: "changed" });
    events.receive(mounted);
    events.forget(0);
    docs.set(7, { path: event.path, revision: 10 });
    busy.clear();
    events.flush(0);
    events.flush(7);
    expect(delivered).toEqual([mounted]);
  });

  it("continues to signal changes when a dirty editor interrupted a disk reload", () => {
    const { busy, delivered, event, events } = setup();
    busy.add(0);
    const newer = { ...event, revision: 11 };
    events.receive(newer);
    busy.delete(0);
    events.flush(0);
    expect(delivered).toEqual([newer]);
  });
});
