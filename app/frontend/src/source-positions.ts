import type { RecordPoint } from "./recordindex";

export type SourceChange = "replace" | "edit" | "append";
interface Position {
  line: number;
  point?: RecordPoint;
  restore?: boolean;
  current?: () => boolean;
  record?: boolean;
}

interface PositionHost {
  ready(id: number, line: number): boolean;
  restore(id: number, line: number): void;
  jump(id: number, target: Position): void;
}

/** A saved viewport belongs to the source, even before its tab is first
 * shown. Search hits, on the other hand, belong to a specific revision. */
export class SourcePositions extends Map<number, Position> {
  private moving?: number;

  constructor(private host: PositionHost) { super(); }

  invalidate(id: number, change: SourceChange): void {
    if (change !== "append" || !this.get(id)?.restore) this.delete(id);
  }

  preserving(id: number, move: () => void): void {
    const previous = this.moving;
    this.moving = id;
    try { move(); } finally { this.moving = previous; }
  }

  /** A programmatic move near the tail must neither resume following
   * nor discard an outstanding restore during a list refresh. */
  manual(id: number, top: number): boolean {
    if (this.moving === id) return false;
    if (top > 0 && this.get(id)?.restore) this.delete(id);
    return true;
  }

  resume(id: number): void {
    const target = this.get(id);
    if (!target || !this.host.ready(id, target.line)) return;
    requestAnimationFrame(() => {
      if (this.get(id) !== target || !this.host.ready(id, target.line)) return;
      this.delete(id);
      if (target.restore) this.preserving(id, () => this.host.restore(id, target.line));
      else this.host.jump(id, target);
    });
  }
}
