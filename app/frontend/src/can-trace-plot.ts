import { compactNumber, envelope, traceAxis, yFraction, type Group, type Span } from "./can-trace-data";

import type { LimitsOverlay } from "./can-limits";

const NS = "http://www.w3.org/2000/svg";
function shape(name: string, cls: string, attributes: Record<string, string | number>, text?: string): SVGElement {
  const element = document.createElementNS(NS, name);
  element.setAttribute("class", cls);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

function ticks(min: number, max: number, n: number): number[] {
  if (min === max) return [min];
  const numbers: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    // A direct subtraction may overflow when both signs are near f64::MAX.
    const v = i === 0 ? min : i === n ? max : Number.isFinite(max - min)
      ? min + (max - min) * t : min * (1 - t) + max * t;
    if (numbers[numbers.length - 1] !== v) numbers.push(v);
  }
  return numbers;
}

function labels(values: number[]): string[] {
  for (const digits of [5, 7, 10, 13, 17]) {
    const list = values.map(v => compactNumber(v, digits));
    if (new Set(list).size === list.length) return list;
  }
  return values.map(String);
}

export function plotTrace(svg: SVGSVGElement, group: Group, values: Float64Array,
  span: Span, time: boolean, stepped: boolean) {
  const w = Math.max(240, svg.clientWidth), h = Math.max(140, svg.clientHeight);
  const axis = traceAxis(group, span, time);
  const top = 18, bottom = h - 34;
  const left = Math.min(94, Math.round(w * .25)), right = w - 20;
  const width = right - left;
  const stats = envelope(values, span, axis, width);
  const min = values[stats.low], max = values[stats.high];
  const x = (i: number) => left + width * axis.fraction(i);
  const valueY = (v: number) => top + (bottom - top) * yFraction(v, min, max);
  const y = (i: number) => valueY(values[i]);
  const layer = document.createDocumentFragment();
  const label = (text: string, px: number, py: number, anchor: string, maxWidth: number) => {
    const element = shape("text", "tr-label", { x: px, y: py, "text-anchor": anchor }, text);
    if (text.length * 7 > maxWidth) {
      element.setAttribute("lengthAdjust", "spacingAndGlyphs");
      element.setAttribute("textLength", String(maxWidth));
    }
    layer.append(element);
  };
  const line = (x1: number, y1: number, x2: number, y2: number, cls = "tr-grid") =>
    layer.append(shape("line", cls, { x1, x2, y1, y2 }));
  if (stats.count) {
    const series = ticks(min, max, Math.max(1, Math.min(5, Math.floor((bottom - top) / 40))));
    const text = labels(series);
    series.forEach((v, i) => {
      const py = valueY(v);
      line(left, py, right, py);
      label(text[i], left - 10, py + 4, "end", left - 14);
    });
    if (min < 0 && max > 0) line(left, valueY(0), right, valueY(0), "tr-zero");
  }
  const n = Math.max(1, Math.min(8, Math.floor(width / 105), span.hi - span.lo));
  const xt = ticks(axis.start, axis.end, n);
  const xl = labels(xt);
  xt.forEach((v, i) => {
    const only = xt.length === 1;
    const value = axis.timed ? v : Math.round(v);
    const u = only ? .5 : (value - axis.start) / (axis.end - axis.start);
    const px = left + width * u;
    line(px, top, px, bottom);
    const anchor = only ? "middle" : i === 0 ? "start" : i === xt.length - 1 ? "end" : "middle";
    label(axis.timed ? xl[i] : String(value), px, bottom + 21, anchor, width / n * (anchor === "middle" ? .88 : .62));
  });
  line(left, bottom, right, bottom, "tr-zero");
  const marks = shape("g", "tr-limits-overlay", {});
  layer.append(marks);
  if (stats.count) {
    let path = "", dots = "", gaps = "", connected = false;
    let previous = -1, run = 0;
    const px = (i: number) => x(i).toFixed(2);
    const py = (i: number) => y(i).toFixed(2);
    const dot = (i: number) => { dots += `M${px(i)},${py(i)}h0.01`; };
    const stop = () => {
      if (run === 1) dot(previous);
      run = 0;
      connected = false;
      previous = -1;
    };
    for (const p of stats.pixels) {
      if (p.gap) {
        stop();
        if (p.low >= 0) {
          dot(p.low);
          if (p.high !== p.low) dot(p.high);
        }
        continue;
      }
      const indices = [p.first, Math.min(p.low, p.high), Math.max(p.low, p.high), p.last];
      for (const i of indices) {
        if (i === previous) continue;
        if (!connected) path += `M${px(i)},${py(i)}`;
        else if (stepped) path += `H${px(i)}V${py(i)}`;
        else path += `L${px(i)},${py(i)}`;
        if (span.hi - span.lo < 50) dot(i);
        previous = i;
        connected = true;
        run++;
      }
    }
    stop();
    // Mark missing samples along the baseline. Bound work by the number of
    // visible pixel bins, even for alternating gaps in a very dense view.
    for (const p of stats.pixels) {
      if (p.gap) gaps += `M${px(p.gapAt)},${bottom}v-5`;
    }
    layer.append(shape("path", "tr-wave", { d: path }), shape("path", "tr-dot", { d: dots }),
      shape("path", "tr-gap", { d: gaps }));
  } else {
    layer.append(shape("text", "tr-empty", { x: left + width / 2, y: h / 2, "text-anchor": "middle" }, "此区间没有有效读数"));
  }

  const brush = shape("rect", "tr-brush", { x: 0, y: top, height: bottom - top, width: 0 });
  const pin = shape("line", "tr-pin", { y1: top, y2: bottom });
  const guide = shape("line", "tr-guide", { y1: top, y2: bottom });
  const point = shape("circle", "tr-point", { r: 4.5 });
  layer.append(brush, pin, guide, point);
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.replaceChildren(layer);

  return {
    axis, stats,
    limits(overlay?: LimitsOverlay) {
      marks.replaceChildren();
      if (!overlay || !stats.count) return;
      const extent = (range: Span) => {
        const lo = Math.max(span.lo, range.lo), hi = Math.min(span.hi, range.hi);
        if (lo > hi) return;
        const a = lo === span.lo ? left : x(lo);
        const b = hi === span.hi ? right : x(hi);
        return { x: Math.min(right - 2, a), width: Math.max(2, b - a) };
      };
      const window = extent(overlay.span);
      if (!window) return;
      for (const [bound, upper] of [[overlay.limits.lower, false], [overlay.limits.upper, true]] as const) {
        if (bound === undefined) continue;
        const at = bound < min ? bottom : bound > max ? top : valueY(bound);
        if (min !== max || (upper ? min > bound : min < bound)) {
          marks.append(shape("rect", "tr-outside", { ...window,
            y: upper ? top : at, height: upper ? at - top : bottom - at }));
        }
        if (min <= bound && bound <= max) {
          marks.append(shape("line", "tr-limit", { x1: window.x, x2: window.x + window.width, y1: at, y2: at }));
        }
      }
      const focus = overlay.selected && extent(overlay.selected);
      if (focus) marks.append(shape("rect", "tr-event", { ...focus, y: top, height: bottom - top }));
    },
    indexAt(clientX: number) {
      const bounds = svg.getBoundingClientRect();
      const local = (clientX - bounds.left) * w / Math.max(1, bounds.width);
      return axis.nearest((local - left) / width);
    },
    mark(index: number, reference?: number) {
      const n = String(x(index));
      guide.setAttribute("x1", n);
      guide.setAttribute("x2", n);
      const hasValue = Number.isFinite(values[index]);
      point.style.display = hasValue ? "" : "none";
      if (hasValue) {
        point.setAttribute("cx", n);
        point.setAttribute("cy", String(y(index)));
      }
      pin.style.display = "none";
      if (reference !== undefined && reference >= span.lo && reference <= span.hi) {
        pin.style.display = "";
        pin.setAttribute("x1", String(x(reference)));
        pin.setAttribute("x2", String(x(reference)));
      }
    },
    brush(a: number, b: number) {
      if (a === b) {
        brush.setAttribute("width", "0");
        return;
      }
      brush.setAttribute("x", String(Math.min(x(a), x(b))));
      brush.setAttribute("width", String(Math.abs(x(a) - x(b))));
    },
  };
}

export type TracePlot = ReturnType<typeof plotTrace>;
