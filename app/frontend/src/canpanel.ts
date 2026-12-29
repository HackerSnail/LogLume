// CAN frame and timing tables share a single virtual viewport. Source batches
// are indexed once per filter, and scroll only rebuilds the visible slice.
import type { FrameJson, SignalValueJson } from "./ipc";
import type { CtxMenuItem } from "./contextmenu";
import { VirtualScroll } from "./virtualscroll";
import { enumCode, groupFilter, sameCanFilter, type CanFilter } from "./canfilter";
import {
  CanViewIndex, DETAIL_HEIGHT, floatBits, FRAME_HEIGHT, frameTop, frameWindow, kindLabel,
  seriesCells, seriesTsv, summaryHeaders,
} from "./canseries";

/** Accumulates decoded frames in arrival order; the table's data source. */
export class FrameStore {
  private frames: FrameJson[] = [];
  private rev = 0;
  private epoch = 0;

  push(frames: FrameJson[]): void {
    // Copy so a caller reusing its batch array can't mutate our history.
    for (const f of frames) this.frames.push(f);
    this.rev++;
  }

  all(): readonly FrameJson[] {
    return this.frames;
  }

  clear(): void {
    this.frames = [];
    this.epoch++;
    this.rev++;
  }

  get generation(): number {
    return this.epoch;
  }

  get length(): number {
    return this.frames.length;
  }

  // Bumps on every mutation so the panel can tell "data changed" from a
  // scroll-only repaint and skip re-filtering / rebuilding the table.
  get revision(): number {
    return this.rev;
  }
}

export interface CanPanelOpts {
  onRowActivate(lineNumber: number, fromTrace?: boolean): void;
  traceFile?(): import("./can-trace-export").TraceFile | undefined;
  dbc?(): import("./ipc").DbcInfo | undefined;
  onDefinition?(frame: FrameJson, position?: number): void;
  onCompare?(reference: FrameJson, sample: FrameJson, current: () => boolean): void;
  onError(e: string): void;
  onFilterChange?(filter: CanFilter): void;
  onCopy?(text: string, message: string): void;
}

function div(cls: string, text = ""): HTMLDivElement {
  const el = document.createElement("div");
  el.className = cls;
  el.textContent = text;
  return el;
}

function button(label: string, title: string, action: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "can-toggle";
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener("click", action);
  return btn;
}

function cells(row: HTMLElement, values: string[], header = false): void {
  for (const value of values) {
    const cell = div("can-cell", value);
    cell.setAttribute("role", header ? "columnheader" : "gridcell");
    cell.title = value;
    row.append(cell);
  }
}

export class CanPanel {
  private store: FrameStore | null = null;
  private filter: CanFilter = {};
  private index = new CanViewIndex(this.filter);
  private revision = -1;
  private generation = -1;
  private expanded: number[] = [];
  private selected = -1;
  private binary = false;
  private hex = true;
  private relative = false;
  private micros = false;
  private summary = false;
  private returnFilter: CanFilter | null = null;
  private readonly root = div("canpanel can-frames");
  private readonly scroller = div("can-scroll");
  private readonly thead = div("can-hrow");
  private readonly spacer = div("can-spacer");
  private readonly rowsBox = div("can-rows");
  private readonly status = div("can-status");
  private readonly signalRows = new WeakMap<Element, {
    index: CanViewIndex; frame: FrameJson; signal: SignalValueJson; row: number;
  }>();
  private pinned?: FrameJson;
  private comparing = false;
  private comparison?: import("./can-compare").FrameComparison;
  private readonly pinButton: HTMLButtonElement;
  private trace?: import("./can-trace").TraceView;
  private tracing = false;
  private readonly traceButton: HTMLButtonElement;
  private readonly summaryButton: HTMLButtonElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly timeButton: HTMLButtonElement;
  private readonly scroll: VirtualScroll;
  private pending = 0;
  private dirty = true;
  private lastWindow = "";
  private destroyed = false;

  constructor(host: HTMLElement, private readonly opts: CanPanelOpts) {
    const toolbar = div("can-toolbar");
    this.summaryButton = button("ID 统计", "按通道、ID 和帧类型查看数量与时间间隔", () => {
      const previous = this.returnFilter;
      this.summary = !this.summary;
      this.returnFilter = null;
      if (previous) this.changeFilter(previous);
      this.resetViewport();
    });
    this.copyButton = button("复制统计", "复制所有分组，粘贴到电子表格", () => {
      this.opts.onCopy?.(seriesTsv(this.index.groups, this.hex, this.micros), "已复制报文统计");
    });
    this.traceButton = button("趋势图", "查看选中报文或首个可见组的趋势图（表格内按 T）", () => void this.openTrace());
    this.traceButton.disabled = true;
    const id = button("十六进制", "切换 ID 进制", () => {
      this.hex = !this.hex;
      id.textContent = this.hex ? "十六进制" : "十进制";
      this.repaint();
    });
    this.timeButton = button("绝对时间", "切换绝对时间或相对最早时间戳的偏移", () => {
      this.relative = !this.relative;
      this.timeButton.textContent = this.relative ? "相对时间" : "绝对时间";
      this.repaint();
    });
    const unit = button("ms", "切换毫秒和微秒", () => {
      this.micros = !this.micros;
      unit.textContent = this.micros ? "µs" : "ms";
      this.repaint();
    });
    this.pinButton = button("", "取消固定基准", () => this.pin());
    this.pinButton.hidden = true;
    this.pinButton.classList.add("can-pin");
    toolbar.append(this.summaryButton, this.copyButton, this.traceButton, this.pinButton, id, this.timeButton, unit, this.status);
    this.scroller.tabIndex = 0;
    this.scroller.setAttribute("role", "grid");
    this.scroller.setAttribute("aria-label", "CAN 报文，上下键选择，空格展开，回车定位，P 固定基准，C 对照");
    this.thead.setAttribute("role", "row");
    this.spacer.append(this.rowsBox);
    this.scroller.append(this.thead, this.spacer);
    this.scroller.addEventListener("keydown", (event) => this.keyDown(event));
    this.root.append(toolbar, this.scroller);
    host.append(this.root);
    this.scroll = new VirtualScroll(this.scroller, this.spacer, FRAME_HEIGHT, () => this.render(), this.thead);
  }

  attachStore(store: FrameStore): void {
    if (this.store === store && this.generation === store.generation) return;
    if (this.pinned) this.pin();
    this.store = store;
    this.binary = this.opts.traceFile?.()?.source.kind === "blf";
    this.summary = false;
    this.resetIndex({});
  }

  setFilter(filter: CanFilter): void {
    if (sameCanFilter(this.filter, filter) && this.generation === this.store?.generation) return;
    this.resetIndex(filter);
  }

  showFrames(filter: CanFilter): void {
    this.summary = false;
    this.returnFilter = null;
    this.setFilter(filter);
    this.resetViewport();
  }

  private resetIndex(filter: CanFilter): void {
    this.trace?.close();
    this.comparison?.close();
    if (this.generation !== this.store?.generation && this.pinned) this.pin();
    this.filter = filter;
    this.index = new CanViewIndex(filter);
    this.generation = this.store?.generation ?? -1;
    this.revision = -1;
    this.returnFilter = null;
    this.resetViewport();
  }

  private changeFilter(filter: CanFilter): void {
    this.setFilter(filter);
    this.opts.onFilterChange?.(filter);
  }

  /** Used by both the row context menu and summary drill-down. */
  focusGroup(i: number): void {
    const f = this.summary ? this.index.groups[i]?.frame : this.index.rows[i];
    if (!f) return;
    const previous = this.summary ? this.filter : null;
    this.summary = false;
    this.changeFilter(groupFilter(this.filter, f));
    this.returnFilter = previous;
    this.resetViewport();
  }

  /** Retain the series tail and size from the moment the user opens the chart.
   * Later parse batches may extend the same index without moving its old rows. */
  async openTrace(i?: number, field?: string): Promise<void> {
    if (this.tracing || this.trace || this.destroyed || document.querySelector("dialog[open]")) return;
    const index = this.index;
    // The command palette can open a hidden dock and change filters before
    // the frame table has painted its new index. Never reuse the old list.
    if (this.pending && this.revision !== this.store?.revision) {
      await new Promise(requestAnimationFrame);
      if (index !== this.index || this.tracing || this.trace || this.destroyed || document.querySelector("dialog[open]")) return;
    }
    if (!this.count) return this.opts.onError("没有可见报文，请检查报文筛选条件");
    const generation = this.generation;
    const current = () => !this.destroyed && index === this.index && generation === this.store?.generation;
    if (!current()) return;
    const row = i ?? (this.selected >= 0 ? this.selected :
      frameWindow(this.scroll.top, 1, this.count, this.expanded, 0).first);
    const selected = this.summary ? index.groups[row]?.lastIndex : row;
    const frame = index.rows[selected];
    const series = frame && index.groupFor(frame);
    if (!series) return;
    const { count, lastIndex } = series;
    const file = this.opts.traceFile?.();
    const binary = file?.source.kind === "blf";
    this.tracing = true;
    try {
      const { TraceView } = await import("./can-trace");
      if (!current() || document.querySelector("dialog[open]")) return;
      this.trace = new TraceView({
        index, count, lastIndex, selected, binary, file, field, current, dbc: this.opts.dbc?.(),
        closed: () => { this.trace = undefined; },
        reveal: (at) => {
          if (!current()) return;
          this.summary = false;
          this.selected = at;
          if (!this.expanded.includes(at)) this.expanded = [...this.expanded, at].sort((a, b) => a - b);
          this.scroller.scrollLeft = 0;
          if (!binary) this.opts.onRowActivate(index.rows[at].lineNumber, true);
          else this.scroller.focus({ preventScroll: true });
          this.scroll.update(frameTop(this.count, this.expanded));
          this.revealSelection(true);
          this.repaint();
        },
      });
    } catch (e) {
      if (current()) this.opts.onError(`无法查看趋势图：${String(e)}`);
    } finally {
      this.tracing = false;
    }
  }

  groupActions(row: number): CtxMenuItem[] {
    const index = this.index, summary = this.summary;
    const current = () => !this.destroyed && index === this.index && summary === this.summary &&
      this.generation === this.store?.generation;
    const frame = summary ? index.groups[row]?.frame : index.rows[row];
    return [
      ...this.definitionAction(frame, current),
      ...(summary ? [] : this.comparisonActions(row, frame, current)),
      { label: "查看该组趋势图", run: () => { if (current()) void this.openTrace(row); } },
      { label: "只看此通道、ID 和帧类型", run: () => { if (current()) this.focusGroup(row); } },
    ];
  }

  private pin(frame?: FrameJson) {
    this.pinned = frame;
    this.pinButton.hidden = !frame;
    if (frame) {
      const where = `第 ${frame.lineNumber} ${this.binary ? "帧" : "行"}`;
      this.pinButton.textContent = `基准 · ${where} ×`;
      this.pinButton.title = `${where} · CAN${frame.channel} · ${frame.canIdHex} · ${kindLabel(frame)}。选中另一帧按 C 对照，点击此处取消固定`;
    }
    this.repaint();
  }

  private comparisonActions(row: number, frame: FrameJson | undefined, current: () => boolean): CtxMenuItem[] {
    if (!frame || frame.errorFrame || frame.isRemote) return [];
    const pin = this.pinned;
    const previous = this.index.rows[this.index.previous[row]];
    const items: CtxMenuItem[] = [{
      label: pin === frame ? "取消固定基准" : pin ? "改用此帧作基准" : "固定为对照基准", hint: "P",
      run: () => { if (current() && pin === this.pinned) this.pin(pin === frame ? undefined : frame); },
    }];
    if (pin && pin !== frame) items.push({
      label: `与基准对照（第 ${pin.lineNumber} ${this.binary ? "帧" : "行"}）`, hint: "C",
      run: () => { if (current() && this.pinned === pin) void this.compare(pin, frame); },
    });
    if (previous) items.push({
      label: "与同组上一帧对照", hint: !pin || pin === frame ? "C" : undefined,
      run: () => { if (current()) void this.compare(previous, frame); },
    });
    return items;
  }

  private async compare(a: FrameJson, b: FrameJson) {
    if (this.comparison || this.comparing || this.destroyed || document.querySelector("dialog[open]")) return;
    const index = this.index, pin = this.pinned, dbc = this.opts.dbc?.();
    const current = () => !this.destroyed && index === this.index && !this.summary &&
      this.generation === this.store?.generation && this.pinned === pin && this.opts.dbc?.() === dbc;
    this.comparing = true;
    try {
      const { FrameComparison } = await import("./can-compare");
      if (!current() || document.querySelector("dialog[open]")) return;
      this.comparison = new FrameComparison({
        a, b, dbc, binary: this.binary, current,
        closed: () => { this.comparison = undefined; },
        signals: this.opts.onCompare ? (left, right) => {
          if (current()) this.opts.onCompare?.(left, right, current);
        } : undefined,
      });
    } catch (e) {
      if (current()) this.opts.onError(`无法对照报文，${String(e)}`);
    } finally {
      this.comparing = false;
    }
  }

  private definitionAction(frame: FrameJson | undefined, current: () => boolean, position?: number): CtxMenuItem[] {
    if (!frame?.msgName || !this.opts.onDefinition || frame.errorFrame) return [];
    const dbc = this.opts.dbc?.();
    if (!dbc) return [];
    return [{
      label: position === undefined ? "查看 DBC 报文定义" : "查看 DBC 信号定义",
      run: () => {
        if (current() && this.opts.dbc?.() === dbc) this.opts.onDefinition?.(frame, position);
      },
    }];
  }

  /** Bind menu commands to the actual decoded signal, even if a new batch
   * redraws these virtual rows while the context menu is open. */
  signalActions(cell: HTMLElement): CtxMenuItem[] {
    const target = this.signalRows.get(cell.parentElement!);
    if (!target) return [];
    const { index, frame, signal, row } = target;
    const definition = signal.dbcIndex ?? frame.signals.indexOf(signal);
    const code = enumCode(signal);
    const current = () => index === this.index && !this.destroyed && !this.summary &&
      this.store?.generation === this.generation;
    const choose = (condition: CanFilter) => () => {
      if (!current()) return;
      const filter = groupFilter(this.filter, frame);
      delete filter.signalValue;
      delete filter.signalRaw;
      delete filter.signalEnum;
      delete filter.signalEnumCode;
      this.changeFilter({ ...filter, signalName: signal.name, signalPosition: definition + 1, ...condition });
    };
    return [
      ...this.definitionAction(frame, current, definition),
      { label: "查看信号趋势图", run: () => {
        if (current()) void this.openTrace(row, "s" + definition);
      } },
      { label: signal.floatType ? "同组 · 浮点原始位相同" : "同组 · 原始值相同",
        run: choose({ signalOp: "==", signalRaw: signal.rawExact ?? String(signal.raw) }) },
      { label: "同组 · 枚举相同", disabled: !signal.enumText,
        run: choose({ signalOp: "==", signalEnum: signal.enumText }) },
      { label: "同组 · 枚举代码相同", disabled: code === undefined,
        run: choose({ signalOp: "==", signalEnumCode: code }) },
      { label: "同组 · 未定义枚举", disabled: signal.enumText === undefined && !signal.enumMissing,
        run: choose({ signalOp: "unmapped" }) },
      { label: "同组 · 物理值无效", run: choose({ signalOp: "nonfinite" }) },
      { label: "同组 · 有此信号", run: choose({ signalOp: "present" }) },
      { label: "同组 · 缺少此信号", run: choose({ signalOp: "missing" }) },
    ];
  }

  private resetViewport(): void {
    this.scroll.scrollTo(0);
    this.scroller.scrollLeft = 0;
    this.expanded = [];
    this.selected = -1;
    this.repaint();
  }

  private repaint(): void {
    this.dirty = true;
    this.render();
  }

  destroy(): void {
    this.destroyed = true;
    this.pinned = undefined;
    this.comparison?.close();
    this.trace?.close();
    this.scroll.destroy();
    if (this.pending) cancelAnimationFrame(this.pending);
    this.root.remove();
  }

  render(): void {
    if (this.pending || this.destroyed) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      try {
        this.paint();
      } catch (e) {
        this.opts.onError(`报文表格渲染出错：${String(e)}`);
      }
    });
  }

  private get count(): number {
    return this.summary ? this.index.groups.length : this.index.rows.length;
  }

  private paint(): void {
    const store = this.store;
    if (!store) return;
    if (store.generation !== this.generation) this.resetIndex(this.filter);
    const changed = this.revision !== store.revision;
    if (changed) {
      const min = this.index.minTimestamp;
      this.index.appendFrom(store.all());
      if (this.relative && min !== this.index.minTimestamp) this.dirty = true;
      this.revision = store.revision;
    }
    if (this.dirty) {
      this.root.classList.toggle("is-summary", this.summary);
      this.scroller.setAttribute("aria-label", this.summary
        ? "CAN 报文统计，上下键选择，回车查看明细" : "CAN 报文，上下键选择，空格展开，回车定位，P 固定基准，C 对照");
      this.summaryButton.textContent = this.summary ? "报文明细" : this.returnFilter ? "返回统计" : "ID 统计";
      this.summaryButton.setAttribute("aria-pressed", String(this.summary));
      this.copyButton.hidden = !this.summary;
      this.timeButton.hidden = this.summary;
      this.thead.replaceChildren();
      cells(this.thead, this.summary ? summaryHeaders(this.micros) : [
        this.binary ? "帧号" : "行号", this.micros ? "时间 (µs)" : "时间 (ms)", "通道", "ID", "帧类型", "DLC", "原始数据", "消息", "信号",
      ], true);
    }
    if (changed || this.dirty) {
      this.traceButton.disabled = this.copyButton.disabled = this.count === 0;
      this.scroller.setAttribute("aria-rowcount", String(this.count + 1));
      this.status.textContent = (this.summary ? `${this.count} 组 · ` : "") +
        `${this.index.rows.length}/${store.length} 帧`;
    }
    this.scroll.update(this.count ? frameTop(this.count, this.expanded) : 54);
    const { first, last } = frameWindow(this.scroll.top, Math.max(1, this.scroll.height), this.count, this.expanded);
    const origin = frameTop(first, this.expanded);
    this.rowsBox.style.transform = `translateY(${this.scroll.position(origin)}px)`;
    const key = `${first}:${last}`;
    if (this.dirty || (changed && (this.summary || this.count === 0)) || key !== this.lastWindow) {
      const frag = document.createDocumentFragment();
      if (!this.count) {
        const message = store.length ? "没有符合条件的报文，可清除过滤后重试" : "选择报文源后点击「解析报文」，或打开 BLF 文件";
        frag.append(div("can-empty", message));
      }
      for (let i = first; i < last; i++) {
        const row = this.row(i);
        const top = frameTop(i, this.expanded) - origin;
        row.style.top = `${top}px`;
        frag.append(row);
        if (row.getAttribute("aria-expanded") === "true") {
          const detail = this.detail(i);
          detail.style.top = `${top + FRAME_HEIGHT}px`;
          detail.style.height = `${DETAIL_HEIGHT}px`;
          frag.append(detail);
        }
      }
      this.rowsBox.replaceChildren(frag);
      this.lastWindow = key;
      this.dirty = false;
    }
  }

  private row(i: number): HTMLElement {
    const row = div("can-row");
    row.dataset.frameIndex = String(i);
    row.setAttribute("role", "row");
    row.setAttribute("aria-rowindex", String(i + 2));
    row.setAttribute("aria-selected", String(i === this.selected));
    if (this.summary) {
      const group = this.index.groups[i];
      row.dataset.summary = "true";
      row.title = "查看这组报文";
      cells(row, seriesCells(group, this.hex, this.micros));
      const count = row.children[4] as HTMLElement;
      count.style.setProperty("--share", `${100 * group.count / this.index.maxCount}%`);
      count.title = `${group.count} 帧 · 点击查看此组明细`;
    } else {
      const f = this.index.rows[i];
      const t = f.timestampMs;
      const time = t === undefined ? "—" : this.duration(t - (this.relative ? this.index.minTimestamp ?? 0 : 0));
      cells(row, [
        String(f.lineNumber), time, String(f.channel), this.hex ? f.canIdHex : String(f.canId),
        kindLabel(f), String(f.dlc), f.dataHex || "—", f.msgName ?? "—", String(f.signals.length || "—"),
      ]);
      row.setAttribute("aria-expanded", String(this.expanded.includes(i)));
      row.dataset.lineNumber = String(f.lineNumber);
      if (this.pinned === f) {
        row.dataset.pinned = "true";
        row.title = "已固定为对照基准";
      }
    }
    row.addEventListener("click", () => this.activate(i, true));
    return row;
  }

  private activate(i: number, jump: boolean): void {
    if (this.summary) return this.focusGroup(i);
    this.selected = i;
    this.expanded = this.expanded.includes(i)
      ? this.expanded.filter((n) => n !== i) : [...this.expanded, i].sort((a, b) => a - b);
    if (jump) this.opts.onRowActivate(this.index.rows[i].lineNumber);
    this.scroll.update(frameTop(this.count, this.expanded));
    this.revealSelection(this.expanded.includes(i));
    this.repaint();
  }

  private keyDown(event: KeyboardEvent): void {
    if ((event.target as Element)?.closest("button")) return;
    if (!this.count || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const i = Math.min(Math.max(0, this.selected), this.count - 1);
    const page = Math.max(1, Math.floor(this.scroll.height / FRAME_HEIGHT) - 1);
    switch (event.key) {
      case "p": case "P": case "c": case "C": {
        if (this.summary || event.repeat || this.generation !== this.store?.generation) return;
        event.preventDefault();
        const frame = this.index.rows[i];
        if (frame.errorFrame || frame.isRemote) return this.opts.onError("请选择 CAN 数据帧");
        if (event.key.toLowerCase() === "p") {
          this.pin(this.pinned === frame ? undefined : frame);
        } else {
          const other = this.pinned && this.pinned !== frame ? this.pinned : this.index.rows[this.index.previous[i]];
          if (other) void this.compare(other, frame);
          else this.opts.onError("没有同组上一帧，可选中另一帧按 P 固定基准");
        }
        return;
      }
      case "t": case "T":
        event.preventDefault();
        if (!event.repeat) void this.openTrace();
        return;
      case "PageDown": this.selected = Math.min(this.count - 1, i + page); break;
      case "PageUp": this.selected = Math.max(0, i - page); break;
      case "ArrowDown": this.selected = Math.min(this.count - 1, this.selected + 1); break;
      case "ArrowUp": this.selected = Math.max(0, i - 1); break;
      case "Home": this.selected = 0; break;
      case "End": this.selected = this.count - 1; break;
      case " ":
      case "Enter":
        event.preventDefault();
        this.activate(i, event.key === "Enter");
        return;
      default: return;
    }
    event.preventDefault();
    this.revealSelection(false);
    this.repaint();
  }

  private revealSelection(detail: boolean): void {
    const h = this.scroll.height;
    if (!h) return;
    const y = frameTop(this.selected, this.expanded);
    const end = y + Math.min(h, FRAME_HEIGHT + (detail ? DETAIL_HEIGHT : 0));
    if (y < this.scroll.top) this.scroll.scrollTo(y);
    else if (end > this.scroll.top + h) this.scroll.scrollTo(end - h);
  }

  private duration(ms: number): string {
    return this.micros ? (ms * 1000).toFixed(0) : ms.toFixed(3);
  }

  private detail(i: number): HTMLElement {
    const f = this.index.rows[i];
    const before = this.index.rows[this.index.previous[i]];
    const box = div("can-signals");
    const data = div("can-bytes");
    let note = before ? `上一帧在第 ${before.lineNumber} ${this.binary ? "帧" : "行"}` : "组内首帧";
    if (before?.timestampMs !== undefined && f.timestampMs !== undefined) {
      const dt = f.timestampMs - before.timestampMs;
      note += ` · ${dt < 0 ? "时间倒退" : "间隔"} ${this.duration(Math.abs(dt))} ${this.micros ? "µs" : "ms"}`;
    }
    if (before && before.dlc !== f.dlc) note += ` · DLC ${before.dlc} → ${f.dlc}`;
    if (f.isFd && f.brs !== undefined && f.esi !== undefined) note += ` · BRS ${Number(f.brs)} · ESI ${Number(f.esi)}`;
    box.append(div("can-detail-note", note));
    for (let p = 0; p < f.dataHex.length; p += 2) {
      const byte = f.dataHex.slice(p, p + 2);
      const prev = before?.dataHex.slice(p, p + 2);
      const changed = prev !== undefined && byte !== prev;
      const span = document.createElement(changed ? "mark" : "span");
      const open = document.createElement("button");
      open.type = "button";
      open.textContent = byte;
      open.title = `字节 ${p / 2} · ${changed ? (prev || "新增") + " → " : ""}${byte} · 点击查看趋势图`;
      open.setAttribute("aria-label", open.title);
      open.onclick = () => void this.openTrace(i, "b" + p / 2);
      span.append(open);
      data.append(span);
    }
    if (data.childElementCount) box.append(data);
    if (!f.signals.length) {
      const reason = f.errorFrame ? "错误帧，无数据" : f.isRemote ? "远程请求帧，无数据" :
        f.msgName ? "当前载荷没有可解码的信号" : "未匹配 DBC";
      box.append(div("can-detail-note", reason));
      return box;
    }
    const table = document.createElement("table");
    const head = table.createTHead().insertRow();
    const hasFloat = f.signals.some(signal => signal.floatType);
    const columns = ["信号", "原始值", "物理值", "枚举", "单位"];
    if (hasFloat) columns.push("类型", "浮点原始位");
    for (const name of columns) {
      const th = document.createElement("th");
      th.textContent = name;
      head.append(th);
    }
    const body = table.createTBody();
    for (const [position, s] of f.signals.entries()) {
      const row = body.insertRow();
      this.signalRows.set(row, { index: this.index, frame: f, signal: s, row: i });
      const raw = s.rawExact ?? s.raw;
      const label = s.enumMissing ? "未定义" : s.enumText === "" ? "（空文本）" : s.enumText ?? "—";
      const values = [s.name, s.rawFloat ?? raw, s.physical ?? "—", label, s.unit || "—"];
      if (hasFloat) values.push(s.floatType ?? "整数", floatBits(s) || "—");
      for (const value of values) row.insertCell().textContent = String(value);
      row.cells[0].title = `DBC 信号定义序号 ${(s.dbcIndex ?? position) + 1} · 右击可筛选此定义或查看趋势图`;
      if (s.enumMissing) {
        row.cells[3].title = "该信号有枚举表，当前读数未定义。右击可筛选";
        row.cells[3].className = "can-invalid-physical";
      } else if (s.enumText !== undefined) row.cells[3].title = "枚举代码 " + enumCode(s);
      if (s.physical == null) {
        row.cells[2].title = "非有限值或物理值溢出，可用「物理值无效」筛选";
        row.cells[2].className = "can-invalid-physical";
      } else if (!s.floatType && s.rawExact) row.cells[2].title = "物理值按双精度浮点数计算，完整整数见原始值";
      if (s.floatType) {
        row.cells[1].title = "应用比例和偏移前的浮点数";
        row.cells[6].title = "原始位的无符号整数 " + raw;
      }
    }
    box.append(table);
    return box;
  }
}
