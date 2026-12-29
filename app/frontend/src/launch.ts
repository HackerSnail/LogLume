/** The shell keeps requests until this window has processed them. Listen
 * before reading so launches on either side of startup cannot fall in a gap.
 * A wake-up never carries data, so stale or coalesced notifications are safe. */
export interface LaunchBatch {
  id: number;
  paths: string[];
}

interface LaunchActions {
  subscribe: (wake: () => void) => Promise<unknown>;
  read: (after: number) => Promise<LaunchBatch[]>;
  handled: (through: number) => Promise<void>;
  open: (paths: string[]) => Promise<void>;
  error: (error: unknown) => void;
}

export class LaunchInbox {
  private cursor = 0;
  private pending = false;
  private live = false;
  private running = false;

  constructor(private actions: LaunchActions) {}

  private wake = (): void => {
    this.pending = true;
    if (this.live) void this.drain();
  };

  /** Explicit arguments participate in the existing startup plan so saved
   * coordinates and manual encodings are honored on the first read. */
  async initial(): Promise<string[]> {
    try {
      await this.actions.subscribe(this.wake);
    } catch (error) {
      this.actions.error(error);
    }
    this.pending = false;
    try {
      const batches = await this.actions.read(0);
      this.cursor = batches[batches.length - 1]?.id ?? 0;
      return batches.flatMap(batch => batch.paths);
    } catch (error) {
      this.actions.error(error);
      this.pending = true;
      return [];
    }
  }

  /** Also called between background restores. A secondary launch shouldn't
   * wait for the rest of a large workspace to finish loading. */
  async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending) {
        this.pending = false;
        const batches = await this.actions.read(this.cursor);
        if (!batches.length) continue;
        await this.actions.open(batches.flatMap(batch => batch.paths));
        this.cursor = batches[batches.length - 1].id;
        if (this.live) await this.actions.handled(this.cursor);
      }
    } catch (error) {
      this.actions.error(error);
    } finally {
      this.running = false;
      if (this.live && this.pending) void this.drain();
    }
  }

  /** During startup the session is written only when all restored tabs
   * are in place. A reload before that point must replay the launch. */
  async resume(completed: boolean): Promise<void> {
    if (completed && this.cursor) {
      try {
        await this.actions.handled(this.cursor);
      } catch (error) {
        this.actions.error(error);
      }
    }
    this.live = true;
    await this.drain();
  }
}
