import type { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { lineAtY, overviewBuckets, OVERVIEW_MAX_LINES } from "./editortools";

// CodeMirror shares immutable nodes between versions. Prefix sums over child
// nodes (or lines in a leaf) let a local edit reuse every unaffected branch.
const counts = new WeakMap<Text, Uint32Array>();

function prefix(doc: Text): Uint32Array {
  const cached = counts.get(doc);
  if (cached) return cached;
  const children = doc.children;
  const result = new Uint32Array((children ? children.length : doc.lines) + 1);
  if (children) {
    for (let i = 0; i < children.length; i++) {
      const child = prefix(children[i]);
      result[i + 1] = result[i] + child[child.length - 1];
    }
  } else {
    let i = 0;
    for (const line of doc.toJSON()) {
      result[i + 1] = result[i] + Number(/\S/.test(line));
      i++;
    }
  }
  counts.set(doc, result);
  return result;
}

function nonBlank(doc: Text, lines: number): number {
  const sums = prefix(doc);
  if (!doc.children) return sums[lines];
  let i = 0;
  for (const child of doc.children) {
    if (lines < child.lines) return sums[i] + nonBlank(child, lines);
    lines -= child.lines;
    i++;
  }
  return sums[i];
}

export function overviewDensity(doc: Text, height: number): number[] {
  if (height < 1 || doc.lines > OVERVIEW_MAX_LINES) return [];
  let previous = 0;
  return overviewBuckets(doc.lines, height).map(([from, to]) => {
    const count = nonBlank(doc, to);
    const ratio = (count - previous) / (to - from + 1);
    previous = count;
    return ratio;
  });
}

/** Keep even a sub-pixel viewport visible at either edge of a huge file. */
export function overviewWindow(first: number, last: number, total: number, px: number) {
  const height = Math.min(px, Math.max(4, px * (last - first + 1) / total));
  return { top: Math.max(0, Math.min(px - height, px * (first - 1) / total)), height };
}

export function mountOverview(view: EditorView) {
  const strip = document.createElement("div");
  strip.className = "cm-overview";
  strip.title = "文档概览 · 点击或拖动跳行";
  const canvas = document.createElement("canvas");
  const frame = document.createElement("div");
  frame.className = "cm-overview-frame";
  strip.append(canvas, frame);
  view.dom.appendChild(strip);

  let painted: Text | undefined;
  let scheduled: number | undefined;
  let destroyed = false;
  function draw() {
    scheduled = undefined;
    if (destroyed || strip.hidden) return;
    const px = strip.clientHeight, w = strip.clientWidth;
    if (!px || !w) return;
    const doc = view.state.doc;
    const scroller = view.scrollDOM;
    const offset = scroller.scrollTop - view.documentPadding.top;
    const first = doc.lineAt(view.lineBlockAtHeight(Math.max(0, offset)).from).number;
    const last = doc.lineAt(view.lineBlockAtHeight(offset + scroller.clientHeight - 1).to).number;
    const win = overviewWindow(first, last, doc.lines, px);
    frame.style.height = `${win.height}px`;
    frame.style.transform = `translateY(${win.top}px)`;

    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(w * dpr)), height = Math.max(1, Math.round(px * dpr));
    if (painted === doc && canvas.width === width && canvas.height === height) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    painted = doc;
    ctx.clearRect(0, 0, width, height);
    const density = overviewDensity(doc, px);
    ctx.fillStyle = "rgb(128,140,155)";
    for (let i = 0; i < density.length; i++) {
      const top = Math.round(i * height / density.length);
      const bottom = Math.round((i + 1) * height / density.length);
      ctx.globalAlpha = 0.12 + density[i] * 0.55;
      ctx.fillRect(0, top, width, bottom - top);
    }
  }

  function queue() {
    if (scheduled === undefined && !destroyed && !strip.hidden) scheduled = requestAnimationFrame(draw);
  }

  function jump(e: PointerEvent, initial: boolean) {
    const rect = strip.getBoundingClientRect();
    const line = lineAtY(e.clientY - rect.top, rect.height, view.state.doc.lines);
    const pos = view.state.doc.line(line).from;
    view.dispatch({
      selection: { anchor: pos }, userEvent: initial ? "navigate.overview" : undefined,
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
  }
  strip.onpointerdown = e => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    strip.setPointerCapture(e.pointerId);
    view.focus();
    jump(e, true);
  };
  strip.onpointermove = e => {
    if (strip.hasPointerCapture(e.pointerId)) jump(e, false);
  };

  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(queue);
  resize?.observe(strip);
  view.scrollDOM.addEventListener("scroll", queue);
  function setVisible(on: boolean) {
    strip.hidden = !on;
    view.scrollDOM.classList.toggle("cm-with-overview", on);
    if (on) queue();
    else painted = undefined;
    return on;
  }
  setVisible(true);
  return {
    queue, setVisible, visible: () => !strip.hidden,
    destroy() {
      destroyed = true;
      if (scheduled !== undefined) cancelAnimationFrame(scheduled);
      resize?.disconnect();
      view.scrollDOM.removeEventListener("scroll", queue);
      painted = undefined;
      strip.remove();
    },
  };
}
