import { el, button } from "./dbc-detail";
import { signalBits, type DbcSignal } from "./dbc-model";
import { hexByte } from "./dbc-trial-model";
import { byteChanges, changeSummary, changesTsv, type ByteChange } from "./dbc-byte-diff";

interface Host {
  apply(data: number[]): void;
  copy(text: string): void;
  pinned?(): void;
}

const template = `
  <div class="dt-bar dt-compare">
    <div class="dt-stats" role="status"></div>
    <button data-byte="toggle" aria-controls="trial-bits" aria-expanded="false">逐位查看</button>
  </div>
  <div class="dt-bytes" role="group" aria-label="载荷字节，按序号从 0 开始"></div>
  <section id="trial-bits" class="dt-bits" aria-label="逐位试算" hidden>
    <div class="dt-bar">
      <b class="dt-base"></b>
      <small class="dt-diff" role="status"></small>
      <button data-byte="next" title="循环定位下一个有变化的字节">下一处</button>
      <button data-byte="copy" title="复制变化字节、异或掩码和位号为 TSV">复制差异</button>
      <button data-byte="pin" title="以当前载荷作为本次试算的比较基准">设为基准</button>
      <button data-byte="restore" title="将整个试算载荷还原为基准">恢复基准</button>
    </div>
    <div class="dt-bit-row">
      <div class="dt-bit-nav">
        <button data-byte="prevByte" aria-label="上一字节">‹</button>
        <b class="dt-byte-name"></b>
        <button data-byte="nextByte" aria-label="下一字节">›</button>
        <span class="dt-byte-values"></span>
      </div>
      <div class="dt-switches" role="group" aria-label="从位 7 到位 0，空格或回车翻转"></div>
      <button data-byte="revert">还原此字节</button>
    </div>
    <small class="dt-bit-note"></small>
  </section>`;

const format = (v?: number) => v === undefined ? "—" : hexByte(v);

export class TrialBytes {
  private data: number[] = [];
  private base: number[];
  private baseName: string;
  private changes: ByteChange[] = [];
  private grid: HTMLElement;
  private panel: HTMLElement;
  private cells: HTMLButtonElement[] = [];
  private switches: HTMLButtonElement[] = [];
  private labels = new Map<number, number>();
  private signal?: DbcSignal;
  private index = 0;
  private bit = 7;
  get baseline() { return this.base.slice(); }
  get label() { return this.baseName; }
  private get size() { return Math.max(this.data.length, this.base.length); }
  private get expanded() { return !this.panel.hidden; }

  constructor(private root: HTMLElement, base: number[], fromFrame: boolean, private host: Host) {
    root.innerHTML = template;
    this.grid = this.get(".dt-bytes");
    this.panel = this.get(".dt-bits");
    this.base = base;
    this.baseName = fromFrame ? "原帧" : "打开时";
    this.cmd("toggle").onclick = () => {
      if (!this.collapse()) this.show(this.index);
    };
    this.cmd("prevByte").onclick = () => this.show(this.index - 1);
    this.cmd("nextByte").onclick = () => this.show(this.index + 1);
    this.cmd("next").onclick = () => {
      const c = this.changes.find(c => c.index > this.index) ?? this.changes[0];
      if (c) {
        this.bit = c.bits[0] ?? 7;
        this.show(c.index);
      }
    };
    this.cmd("copy").onclick = () => this.host.copy(changesTsv(this.changes));
    this.cmd("pin").onclick = () => {
      this.base = this.data.slice();
      this.baseName = "自定基准";
      this.compare();
      this.host.pinned?.();
      this.focusBit();
    };
    this.cmd("restore").onclick = () => {
      this.host.apply(this.base.slice());
      this.focusBit();
    };
    this.cmd("revert").onclick = () => {
      if (this.index >= this.data.length || this.index >= this.base.length) return;
      this.change(this.base[this.index]);
    };

    const box = this.get(".dt-switches");
    for (let b = 7; b >= 0; b--) {
      const target = button("", "", () => {
        this.bit = b;
        this.change(this.data[this.index] ^ (1 << b));
      });
      target.dataset.bit = String(b);
      target.append(el("small", "", String(b)), el("strong"), el("small"));
      target.onkeydown = e => this.key(e, b);
      box.append(target);
      this.switches[b] = target;
    }
  }

  private get(q: string) { return this.root.querySelector<HTMLElement>(q)!; }
  private cmd(key: string) { return this.root.querySelector<HTMLButtonElement>(`[data-byte="${key}"]`)!; }

  collapse() {
    if (!this.expanded) return false;
    this.panel.hidden = true;
    this.render();
    this.cmd("toggle").focus({ preventScroll: true });
    return true;
  }

  invalid() {
    this.panel.hidden = true;
    this.cmd("toggle").hidden = true;
    this.grid.replaceChildren();
    this.cells = [];
    this.signal = undefined;
    this.labels.clear();
  }

  update(data: number[]) {
    this.data = data;
    this.signal = undefined;
    this.labels.clear();
    this.compare();
  }

  private compare() {
    this.changes = byteChanges(this.base, this.data);
    this.index = Math.max(0, Math.min(this.index, this.size - 1));
    if (!this.size) this.panel.hidden = true;
    this.cmd("toggle").hidden = !this.size;
    this.render();
  }

  highlight(s?: DbcSignal, follow = false) {
    const previous = this.signal;
    this.signal = s;
    this.labels = new Map(s ? signalBits(s).map((n, i) => [n, i]) : []);
    if (s && (!this.expanded || follow && s.position !== previous?.position) && s.startBit < this.size * 8) {
      this.index = Math.min(s.startBit >> 3, this.expanded ? this.size - 1 : Math.max(0, this.data.length - 1));
      this.bit = s.startBit & 7;
    }
    this.render();
  }

  private show(index: number) {
    this.panel.hidden = false;
    this.choose(index);
    this.focusBit();
  }

  reveal() {
    if (this.expanded && this.panel.contains(document.activeElement)) {
      this.panel.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  private choose(index: number, bit = this.bit) {
    if (index < 0 || index >= this.size) return;
    this.index = index;
    this.bit = bit;
    this.render();
  }

  private focusBit() {
    if (!this.expanded) return this.cmd("toggle").focus();
    if (this.index >= this.data.length) this.cells[this.index]?.focus();
    else this.switches[this.bit].focus({ preventScroll: true });
    this.reveal();
  }

  private change(value: number) {
    if (this.index >= this.data.length) return;
    const next = this.data.slice();
    next[this.index] = value;
    this.host.apply(next);
    this.focusBit();
  }

  private key(e: KeyboardEvent, b: number) {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    let next = this.index * 8 + 7 - b;
    switch (e.key) {
      case "ArrowLeft": next--; break;
      case "ArrowRight": next++; break;
      case "ArrowUp": next -= 8; break;
      case "ArrowDown": next += 8; break;
      case "Home": next = this.index * 8; break;
      case "End": next = this.index * 8 + 7; break;
      case "0": case "1": {
        e.preventDefault();
        this.bit = b;
        const val = (this.data[this.index] & ~(1 << b)) | (+e.key << b);
        if (val !== this.data[this.index]) this.change(val);
        return;
      }
      default: return;
    }
    e.preventDefault();
    if (next >= 0 && next < this.data.length * 8) {
      this.choose(next >> 3, 7 - (next & 7));
      this.focusBit();
    }
  }

  private newCell(i: number) {
    const cell = button("", "", () => this.show(i));
    cell.dataset.index = String(i);
    cell.append(el("small", "", String(i)), el("b"));
    cell.onkeydown = e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      let next = i;
      switch (e.key) {
        case "ArrowLeft": next--; break;
        case "ArrowRight": next++; break;
        case "Home": next = 0; break;
        case "End": next = this.cells.length - 1; break;
        default: return;
      }
      e.preventDefault();
      if (this.cells[next]) {
        this.choose(next);
        this.cells[next].focus();
      }
    };
    return cell;
  }

  private render() {
    const size = this.expanded ? this.size : this.data.length;
    if (this.index >= size) this.index = Math.max(0, size - 1);
    const toggle = this.cmd("toggle");
    const summary = changeSummary(this.changes);
    toggle.setAttribute("aria-expanded", String(this.expanded));
    toggle.textContent = this.expanded ? "收起逐位对照" : "逐位对照" + (this.changes.length ? " · " + summary : "");
    toggle.title = "与" + this.baseName + "比较，点字节查看和翻转各位";
    while (this.cells.length > size) this.cells.pop()!.remove();
    while (this.cells.length < size) {
      const cell = this.newCell(this.cells.length);
      this.cells.push(cell);
      this.grid.append(cell);
    }
    for (const [i, cell] of this.cells.entries()) {
      const value = this.data[i], before = this.base[i];
      let mask = 0;
      for (let b = 0; b < 8; b++) if (this.labels.has(i * 8 + b)) mask |= 1 << b;
      const bits = value === undefined ? "缺少" : value.toString(2).padStart(8, "0");
      cell.title = `字节 ${i} · ${bits} · 信号掩码 0x${hexByte(mask)} · ${this.baseName} ${format(before)} → 当前 ${format(value)}`;
      cell.setAttribute("aria-label", cell.title);
      cell.tabIndex = this.index === i ? 0 : -1;
      cell.setAttribute("aria-expanded", String(this.expanded && i === this.index));
      cell.classList.toggle("dt-hit", !!mask);
      cell.classList.toggle("dt-delta", value !== before);
      cell.lastElementChild!.textContent = format(value);
    }
    const current = this.cells[this.index];
    if (current) {
      const top = current.offsetTop - this.grid.scrollTop;
      if (top < 0) this.grid.scrollTop = current.offsetTop;
      else if (top + current.offsetHeight > this.grid.clientHeight) {
        this.grid.scrollTop += top + current.offsetHeight - this.grid.clientHeight;
      }
    }
    if (!this.expanded) return;
    this.get(".dt-base").textContent = this.baseName + " → 当前";
    this.get(".dt-diff").textContent = summary;
    for (const key of ["next", "copy", "pin", "restore"]) this.cmd(key).disabled = !this.changes.length;
    this.cmd("prevByte").disabled = !this.index;
    this.cmd("nextByte").disabled = this.index >= size - 1;
    const byte = this.data[this.index], base = this.base[this.index];
    this.cmd("revert").disabled = byte === undefined || base === undefined || byte === base;
    this.get(".dt-byte-name").textContent = "字节 " + this.index;
    this.get(".dt-byte-values").textContent = format(base) + " → " + format(byte);
    const note = this.get(".dt-bit-note");
    const signal = this.signal && this.cells[this.index].classList.contains("dt-hit") ? this.signal : undefined;
    note.textContent = byte === undefined ? "当前载荷缺少此字节，可恢复基准或手动补齐。" :
      "点击翻转，方向键移动，0 / 1 赋值。" + (signal ? `下标为 #${signal.position + 1} ${signal.name} 的原始值位号。` : "");
    for (const [b, cell] of this.switches.entries()) {
      const id = this.index * 8 + b, label = this.labels.get(id);
      const value = byte === undefined ? "—" : String((byte >> b) & 1);
      const before = base === undefined ? "—" : String((base >> b) & 1);
      const parts = [`字节 ${this.index} · 位 ${b} · DBC 位 ${id}`, label === undefined ? "" : `原始值位 ${label}`,
        `${this.baseName} ${before} → 当前 ${value}`];
      cell.title = parts.filter(Boolean).join(" · ");
      cell.setAttribute("aria-label", cell.title);
      cell.setAttribute("aria-pressed", String(value === "1"));
      cell.classList.toggle("dt-delta", before !== "—" && value !== "—" && before !== value);
      cell.classList.toggle("dt-mapped", label !== undefined);
      cell.tabIndex = this.bit === b ? 0 : -1;
      cell.disabled = byte === undefined;
      cell.children[1].textContent = value;
      cell.children[2].textContent = label === undefined ? "" : String(label);
    }
  }
}
