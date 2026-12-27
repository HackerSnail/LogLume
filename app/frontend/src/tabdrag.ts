/** Reorder tabs via pointer capture. Native drag events belong to Tauri's
 * external file drop handler, so an internal move never creates a File drop. */
export function wireTabDrag(bar: HTMLElement, drop: (docId: number, index: number) => void): void {
  let active = false;
  let suppressClick = false;
  bar.addEventListener("click", e => {
    if (suppressClick && e.detail > 0) {
      e.preventDefault();
      e.stopPropagation();
      suppressClick = false;
    }
  }, true);
  bar.addEventListener("wheel", e => {
    if (e.ctrlKey || e.metaKey || e.deltaX || !e.deltaY || bar.scrollWidth <= bar.clientWidth) return;
    const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? bar.clientWidth : 1;
    bar.scrollLeft += e.deltaY * unit;
    e.preventDefault();
  }, { passive: false });

  bar.addEventListener("pointerdown", start => {
    if (!active) suppressClick = false;
    if (active || start.button !== 0 || !start.isPrimary || !(start.target instanceof Element)) return;
    const tab = start.target.closest<HTMLElement>(".tab");
    if (!tab || start.target.closest("button")) return;
    const id = Number(tab.dataset.docId);
    const pointer = start.pointerId;
    const left = start.clientX;
    let x = left;
    let frame = 0;
    let index = -1;
    let marker: HTMLElement | undefined;
    let dragging = false;
    const events = new AbortController();
    const { signal } = events;
    tab.setPointerCapture(pointer);
    active = true;

    function update(): void {
      if (!tab?.isConnected) return finish(false);
      const others = Array.from(bar.querySelectorAll<HTMLElement>(".tab")).filter(el => el !== tab);
      let at = others.findIndex(el => {
        const rect = el.getBoundingClientRect();
        return x < rect.left + rect.width / 2;
      });
      if (at < 0) at = others.length;
      index = at;
      const next = others[at] ?? others[at - 1];
      if (marker !== next && marker) delete marker.dataset.dropEdge;
      marker = next;
      if (marker) marker.dataset.dropEdge = at === others.length ? "right" : "left";
    }

    function autoScroll(): void {
      frame = 0;
      const { left, right } = bar.getBoundingClientRect();
      const dx = Math.min(0, x - left - 38) + Math.max(0, x - right + 38);
      if (!dx) return;
      const before = bar.scrollLeft;
      bar.scrollLeft += Math.sign(dx) * Math.min(20, Math.ceil(Math.abs(dx) / 2));
      if (before === bar.scrollLeft) return;
      update();
      if (!signal.aborted) frame = requestAnimationFrame(autoScroll);
    }

    function finish(commit: boolean): void {
      if (signal.aborted) return;
      events.abort();
      active = false;
      if (frame) cancelAnimationFrame(frame);
      if (marker) delete marker.dataset.dropEdge;
      tab?.classList.remove("tab-dragging");
      if (tab?.hasPointerCapture(pointer)) tab.releasePointerCapture(pointer);
      if (dragging) {
        // The release would otherwise generate a second activation. The next
        // genuine press resets this even if the gesture was cancelled.
        suppressClick = true;
        if (commit && index >= 0) drop(id, index);
      }
    }

    tab.addEventListener("pointermove", e => {
      if (e.pointerId !== pointer) return;
      x = e.clientX;
      if (!dragging && Math.abs(x - left) < 5) return;
      dragging = true;
      tab.classList.add("tab-dragging");
      update();
      if (!frame && !signal.aborted) frame = requestAnimationFrame(autoScroll);
    }, { signal });
    tab.addEventListener("pointerup", e => {
      if (e.pointerId !== pointer) return;
      if (dragging) {
        x = e.clientX;
        update();
      }
      finish(true);
    }, { signal });
    const abort = (e: PointerEvent) => { if (e.pointerId === pointer) finish(false); };
    tab.addEventListener("pointercancel", abort, { signal });
    // When the captured element was removed, lostpointercapture targets
    // the document. Always release the listeners, including on window blur.
    document.addEventListener("lostpointercapture", abort, { capture: true, signal });
    window.addEventListener("blur", () => finish(false), { signal });
    window.addEventListener("keydown", e => {
      if (e.key === "Escape" && dragging) {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    }, { capture: true, signal });
  });
}
