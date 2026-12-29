import type { ExternalEvent } from "./ipc";

interface Host {
  current(id: number): { path: string; revision: number } | undefined;
  busy(id: number): boolean;
  deliver(event: ExternalEvent): void;
}

/** Route notifications to their own document, even if a path is reused.
 * Opening, saving and reloading can change the path or revision before the
 * frontend receives the operation's result. Recheck on completion. */
export class DocumentEvents {
  private readonly pending = new Map<number, ExternalEvent>();

  constructor(private readonly host: Host) {}

  receive(event: ExternalEvent): void {
    const id = event.docId;
    if (this.host.busy(id)) {
      const prior = this.pending.get(id);
      if (!prior || event.revision >= prior.revision) this.pending.set(id, event);
      return;
    }
    const doc = this.host.current(id);
    // Backend revisions advance on reopen or append. If editing interrupted
    // a reload, its newer disk revision can still have a real external change.
    if (doc?.path === event.path && doc.revision <= event.revision) this.host.deliver(event);
  }

  flush(id: number): void {
    const event = this.pending.get(id);
    if (!event || this.host.busy(id)) return;
    this.pending.delete(id);
    this.receive(event);
  }

  forget(id: number): void {
    this.pending.delete(id);
  }
}
