import { isIMEEvent } from "./shell";

// A browser caps layout coordinates (on WebView2 with 150% scaling a 60M px
// spacer stops at ~22.37M). Keep the native scrollbar, but position just the
// rendered slice in its coordinate space. Rows themselves stay full size.
export const MAX_SPACER_PX = 8_000_000;

function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

export function scrollBounds(content: number, viewport: number) {
  const height = Math.min(MAX_SPACER_PX, Math.max(0, content));
  const logicalMax = Math.max(0, content - viewport);
  const nativeMax = Math.max(0, height - viewport);
  return { height, logicalMax, nativeMax };
}

/** Logical coordinates are exact even when a single pixel of the scrollbar
 * covers many rows. Only a new native scroll position discards the anchor. */
export class VirtualScroll {
  private logical = 0;
  private native = 0;
  private content = -1;
  private viewport = -1;
  private activeY?: number;
  private bounds = scrollBounds(0, 0);
  private observer?: ResizeObserver;

  constructor(
    private readonly root: HTMLElement,
    private readonly spacer: HTMLElement,
    private readonly lineHeight: number,
    private readonly changed: (moved: boolean) => void,
    private readonly header?: HTMLElement,
    private readonly followEnd?: () => boolean,
  ) {
    root.style.overflowAnchor = "none";
    // Overscan at the end must not lengthen the native scrollbar. Keep long
    // text visible horizontally so the outer box can still scroll sideways.
    spacer.style.overflowY = "clip";
    root.addEventListener("scroll", this.onScroll);
    root.addEventListener("wheel", this.onWheel, { passive: false });
    root.addEventListener("keydown", this.onKey);
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => {
        if (root.clientHeight > 0) {
          this.update(Math.max(0, this.content));
          this.changed(false);
        }
      });
      this.observer.observe(root);
    }
  }

  get height(): number {
    return Math.max(0, this.root.clientHeight - (this.header?.offsetHeight ?? 0));
  }

  get max(): number {
    return this.bounds.logicalMax;
  }

  get compressed(): boolean {
    return this.bounds.logicalMax > this.bounds.nativeMax;
  }

  get top(): number {
    this.readPosition();
    return this.logical;
  }

  /** Resizing, appending or expanding a row preserves the actual top line,
   * not the scrollbar fraction. A tail follower can explicitly pin to max. */
  update(content: number): void {
    const viewport = this.height;
    if (content === this.content && viewport === this.viewport) return;
    let previous = this.logical;
    // A focused row near the bottom would disappear when the dialog shrinks.
    // Respect manual scrolling if that row was already outside the viewport.
    const y = this.activeY;
    if (y !== undefined && viewport > 0 && viewport < this.viewport &&
        y >= previous - 1 && y + this.lineHeight <= previous + this.viewport + 1) {
      previous = Math.max(previous, y + this.lineHeight - viewport);
    }
    this.content = content;
    this.viewport = viewport;
    this.bounds = scrollBounds(content, viewport);
    const height = this.bounds.height + "px";
    if (this.spacer.style.height !== height) this.spacer.style.height = height;
    this.scrollTo(this.followEnd?.() ? this.max : previous);
  }

  scrollTo(px: number): void {
    this.logical = clamp(px, this.max);
    const target = this.max ? this.logical * this.bounds.nativeMax / this.max : 0;
    this.root.scrollTop = target;
    // Read back the browser's rounded value so native scroll events fired for
    // this write don't move the selection by a row (or a thousand rows).
    this.native = this.root.scrollTop;
  }

  /** Keep keyboard focus visible without re-centering on each key press. */
  revealRow(index: number): void {
    const y = this.activeY = index * this.lineHeight;
    const top = this.top;
    if (!this.height || y < top) this.scrollTo(y);
    else if (y + this.lineHeight > top + this.height) this.scrollTo(y + this.lineHeight - this.height);
  }

  /** Native Y of a row whose uncompressed offset is logicalPx. */
  position(logicalPx: number): number {
    return this.native + (logicalPx - this.logical);
  }

  private readPosition(): void {
    const p = this.root.scrollTop;
    if (this.native === p || !this.root.clientHeight || this.height !== this.viewport) return;
    this.native = p;
    const { logicalMax, nativeMax } = this.bounds;
    if (!nativeMax || p <= 0) this.logical = 0;
    else if (p >= nativeMax - 1) this.logical = logicalMax;
    else this.logical = clamp(p * logicalMax / nativeMax, logicalMax);
  }

  private onScroll = (): void => {
    if (!this.root.clientHeight || this.root.scrollTop === this.native) return;
    // On a taller viewport the browser can clamp scrollTop and deliver a
    // scroll event first. Using the old scale would pause a live follower.
    if (this.height !== this.viewport) {
      this.update(Math.max(0, this.content));
      this.changed(false);
      return;
    }
    this.readPosition();
    this.changed(true);
  };

  private onWheel = (event: WheelEvent): void => {
    if (event.defaultPrevented || !this.compressed || !event.cancelable || event.ctrlKey || event.metaKey || event.shiftKey ||
        !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const target = event.target;
    if (target instanceof Element && target.closest(".can-signals")) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? this.lineHeight : event.deltaMode === 2 ? this.height : 1;
    this.scrollTo(this.top + event.deltaY * scale);
    this.changed(true);
  };

  private onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || isIMEEvent(event) || event.target !== this.root || event.ctrlKey || event.metaKey ||
        event.altKey || event.shiftKey) return;
    const page = Math.max(this.lineHeight, this.height - this.lineHeight);
    let y = this.top;
    switch (event.key) {
      case "Home": y = 0; break;
      case "End": y = this.max; break;
      case "ArrowUp": y -= this.lineHeight; break;
      case "ArrowDown": y += this.lineHeight; break;
      case "PageUp": y -= page; break;
      case "PageDown": y += page; break;
      default: return;
    }
    event.preventDefault();
    this.scrollTo(y);
    this.changed(true);
  };

  destroy(): void {
    this.observer?.disconnect();
    this.root.removeEventListener("scroll", this.onScroll);
    this.root.removeEventListener("wheel", this.onWheel);
    this.root.removeEventListener("keydown", this.onKey);
  }
}
