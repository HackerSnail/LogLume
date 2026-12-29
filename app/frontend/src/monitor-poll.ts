import type { MonitorProbe } from "./ipc";

export type MonitorProblem = "missing" | "unavailable";

export function monitorNotice(problem: MonitorProblem): string {
  return problem === "missing" ? "等待文件恢复" : "暂不可读，正在重试";
}

interface PollHost {
  /** Skip readers, writers and indexers. A changed revision invalidates the result. */
  readyRevision(id: number): number | undefined;
  probe(ids: number[]): Promise<MonitorProbe[]>;
  receive(id: number, status: MonitorProbe["status"]): void;
  error(err: unknown): void;
}

/** One timer and at most one metadata request across all monitored tabs.
 * Active monitors include paused tails and read-only manual browsing. */
export class MonitorPoll {
  private readonly watching = new Map<number, number>();
  private next = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private failed = false;

  constructor(private readonly host: PollHost, private readonly delay = 1200) {}

  set(id: number, enabled: boolean): void {
    if (enabled) this.watching.set(id, ++this.next);
    else this.watching.delete(id);
    if (!this.watching.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.failed = false;
    } else this.schedule();
  }

  /** An OS notification can supersede an in-flight probe even when the file
   * is missing and therefore no new disk revision has been created. */
  invalidate(id: number): void {
    if (this.watching.has(id)) this.watching.set(id, ++this.next);
  }

  private schedule(): void {
    if (!this.watching.size || this.timer !== undefined || this.running) return;
    this.timer = setTimeout(() => { void this.check(); }, this.delay);
  }

  private async check(): Promise<void> {
    this.timer = undefined;
    this.running = true;
    const batch = new Map<number, { ticket: number; revision: number }>();
    try {
      for (const [id, ticket] of this.watching) {
        const revision = this.host.readyRevision(id);
        if (revision !== undefined) batch.set(id, { ticket, revision });
      }
      if (!batch.size) return;
      const results = await this.host.probe([...batch.keys()]);
      this.failed = false;
      for (const { docId, revision, status } of results) {
        const sent = batch.get(docId);
        if (!sent || sent.ticket !== this.watching.get(docId) || sent.revision !== revision ||
            this.host.readyRevision(docId) !== revision) continue;
        this.host.receive(docId, status);
      }
    } catch (err) {
      if (!this.failed && this.watching.size) {
        this.failed = true;
        this.host.error(err);
      }
    } finally {
      this.running = false;
      this.schedule();
    }
  }
}
