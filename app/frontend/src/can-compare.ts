import type { DbcInfo, FrameJson } from "./ipc";
import { kindLabel } from "./canseries";
import { timeDelta } from "./can-trace-data";
import { frameDefinition } from "./dbc-model";
import { el } from "./dbc-detail";
import { byteChanges, changeSummary } from "./dbc-byte-diff";
import { hexByte, parsePayload, payloadText } from "./dbc-trial-model";
import { clipboardLine } from "./parser-results";
import "./can-compare.css";

interface Host {
  a: FrameJson;
  b: FrameJson;
  binary: boolean;
  dbc?: DbcInfo;
  current(): boolean;
  closed(): void;
  signals?(a: FrameJson, b: FrameJson): void;
}

function source(frame: FrameJson, binary: boolean) {
  return `第 ${frame.lineNumber} ${binary ? "帧" : "行"}`;
}

function flags(frame: FrameJson) {
  if (!frame.isFd) return "";
  return [frame.brs === undefined ? "" : "BRS " + Number(frame.brs),
    frame.esi === undefined ? "" : "ESI " + Number(frame.esi)].filter(Boolean).join(" · ");
}

export function matchingDefinition(dbc: DbcInfo | undefined, a: FrameJson, b: FrameJson) {
  if (!dbc || a.errorFrame || b.errorFrame || a.isRemote || b.isRemote ||
      a.canId !== b.canId || !!a.isExtended !== !!b.isExtended) return;
  const left = frameDefinition(dbc, a), right = frameDefinition(dbc, b);
  if (left && left.message === right?.message) return left;
}

const asHex = (v?: number) => v === undefined ? "" : hexByte(v);
const binary8 = (v?: number) => v === undefined ? "" : v.toString(2).padStart(8, "0");

export function compareFrames(a: FrameJson, b: FrameJson) {
  const before = parsePayload(a.dataHex), after = parsePayload(b.dataHex);
  const changes = byteChanges(before, after);
  const bits = new Map(changes.map(c => [c.index, c.bits]));
  const elapsed = timeDelta(b.timestampMs, a.timestampMs);
  const rows = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => {
    const left = before[i], right = after[i];
    const flipped = bits.get(i) ?? [];
    const change = left === undefined ? "新增" : right === undefined ? "缺少" : left === right ? "相同" : "修改";
    const mask = left === undefined || right === undefined ? undefined : left ^ right;
    return { i, left, right, mask, change, flipped, positions: flipped.map(n => i * 8 + n) };
  });
  return { before, after, summary: changeSummary(changes), rows, elapsed };
}

export function frameComparisonTsv(a: FrameJson, b: FrameJson, binary: boolean, changedOnly: boolean) {
  const { rows, elapsed } = compareFrames(a, b);
  const keys = [binary ? "帧号" : "行号", "时间 (ms)", "通道", "ID", "帧类型", "标志", "DLC", "消息", "载荷 HEX"];
  const header = ["字节序号", "变化", "A HEX", "B HEX", "异或 HEX", "A 二进制", "B 二进制", "变化位 (7–0)", "DBC 位号",
    "B − A (ms)", ...keys.map(k => "A " + k), ...keys.map(k => "B " + k)];
  const meta = (f: FrameJson) => [String(f.lineNumber), String(f.timestampMs ?? ""), String(f.channel),
    f.canIdHex, kindLabel(f), flags(f), String(f.dlc), f.msgName ?? "", f.dataHex];
  const suffix = [Number.isFinite(elapsed) ? String(elapsed) : "", ...meta(a), ...meta(b)];
  const lines = [clipboardLine(header)];
  const code = (n?: number) => n === undefined ? "" : "0x" + hexByte(n);
  for (const r of rows) {
    if (changedOnly && r.change === "相同") continue;
    lines.push(clipboardLine([String(r.i), r.change, code(r.left), code(r.right), code(r.mask), binary8(r.left),
      binary8(r.right), r.flipped.join(" "), r.positions.join(" "), ...suffix]));
  }
  if (lines.length === 1) lines.push(clipboardLine(["", "无变化", ...Array<string>(7).fill(""), ...suffix]));
  return lines.join("\r\n");
}

const template = `
<header>
  <h2 id="cc-heading">报文对照</h2>
  <span class="cc-time"></span>
  <button data-cc="swap" title="只交换本窗口的 A 和 B，保留表格基准">交换 A / B</button>
  <button data-cc="close" title="关闭（Esc）" aria-label="关闭报文对照">×</button>
</header>
<div class="cc-pair">
  <div data-item="a"><b>A</b><div><div class="cc-meta"></div><code></code></div><button data-cc="a">复制 A</button></div>
  <div data-item="b"><b>B</b><div><div class="cc-meta"></div><code></code></div><button data-cc="b">复制 B</button></div>
</div>
<div class="cc-controls">
  <b role="status" class="cc-summary"></b>
  <label><input type="checkbox"> 仅差异</label>
</div>
<div class="cc-body" tabindex="0" aria-label="字节和位变化">
  <table><thead><tr><th>字节</th><th>变化</th><th>A</th><th>B</th><th>异或</th>
    <th>A · 位 7–0</th><th>B · 位 7–0</th><th>变化位</th><th>DBC 位号</th></tr></thead><tbody></tbody></table>
  <div class="cc-empty"></div>
</div>
<footer>
  <small role="status"></small>
  <button data-cc="copy">复制对照表</button>
  <button data-cc="signals" hidden>信号对照…</button>
</footer>`;

function bitCell(value: number | undefined, changed: number[]) {
  const cell = el("td", "cc-bits");
  if (value === undefined) cell.textContent = "—";
  else for (const [i, bit] of [...binary8(value)].entries()) {
    const val = el("span", changed.includes(7 - i) ? "cc-flip" : "", bit);
    val.title = `位 ${7 - i}`;
    cell.append(val);
  }
  return cell;
}

export class FrameComparison {
  private root = el("dialog", "can-comparison");
  private a: FrameJson;
  private b: FrameJson;
  private only: HTMLInputElement;
  private closed = false;
  private version = 0;

  constructor(private host: Host) {
    this.a = host.a;
    this.b = host.b;
    this.root.innerHTML = template;
    this.root.setAttribute("aria-labelledby", "cc-heading");
    this.only = this.root.querySelector("input")!;
    this.only.onchange = () => this.render();
    this.cmd("swap").onclick = () => {
      [this.a, this.b] = [this.b, this.a];
      this.render();
    };
    this.cmd("close").onclick = () => this.close();
    this.cmd("a").onclick = () => void this.copy(this.a.dataHex, "A 的 HEX");
    this.cmd("b").onclick = () => void this.copy(this.b.dataHex, "B 的 HEX");
    this.cmd("copy").onclick = () => void this.copy(
      frameComparisonTsv(this.a, this.b, host.binary, this.only.checked), "对照表");
    this.cmd("signals").hidden = !(host.signals && matchingDefinition(host.dbc, host.a, host.b));
    this.cmd("signals").onclick = () => {
      if (this.closed || !host.current() || this.cmd("signals").hidden) return;
      this.close();
      host.signals?.(this.a, this.b);
    };
    this.root.onkeydown = e => e.stopPropagation();
    this.root.oncancel = e => { e.preventDefault(); this.close(); };
    this.root.onclose = () => this.close();
    this.render();
    document.body.append(this.root);
    if (this.root.showModal) this.root.showModal();
    else this.root.open = true;
    this.get(".cc-body").focus({ preventScroll: true });
  }

  private get(q: string) { return this.root.querySelector<HTMLElement>(q)!; }
  private cmd(key: string) { return this.root.querySelector<HTMLButtonElement>(`[data-cc="${key}"]`)!; }

  private render() {
    ++this.version;
    const { a, b, host } = this;
    const { rows, summary, elapsed, before, after } = compareFrames(a, b);
    this.get(".cc-summary").textContent = summary;
    this.get(".cc-time").textContent = Number.isFinite(elapsed) ? `B − A　${elapsed} ms` : "时间差不可用";
    const flagsDiffer = a.canId !== b.canId || !!a.isExtended !== !!b.isExtended || a.channel !== b.channel || a.isFd !== b.isFd;
    this.get("footer small").textContent = flagsDiffer ? "通道、ID 或帧类型不同，请核对两侧来源" : "字节序号从 0 开始，底色标出翻转位";
    for (const [key, f, bytes] of [["a", a, before], ["b", b, after]] as const) {
      const card = this.get(`[data-item=${key}]`);
      card.querySelector(".cc-meta")!.textContent = [source(f, host.binary),
        f.timestampMs === undefined ? "无时间戳" : f.timestampMs + " ms", "CAN" + f.channel, f.canIdHex,
        kindLabel(f), flags(f), "DLC " + f.dlc, f.msgName].filter(Boolean).join(" · ");
      card.querySelector("code")!.textContent = payloadText(bytes) || "0 字节";
      this.cmd(key).disabled = !bytes.length;
      this.cmd(key).title = "复制连续的载荷 HEX";
    }
    const body = this.get("tbody");
    body.replaceChildren();
    for (const r of rows) {
      if (this.only.checked && r.change === "相同") continue;
      const row = el("tr", r.change === "相同" ? "" : "cc-changed");
      for (const text of [String(r.i), r.change, asHex(r.left), asHex(r.right), asHex(r.mask)]) {
        row.append(el("td", "", text || "—"));
      }
      row.append(bitCell(r.left, r.flipped), bitCell(r.right, r.flipped),
        el("td", "", r.flipped.join(" ") || "—"), el("td", "", r.positions.join(" ") || "—"));
      body.append(row);
    }
    this.get(".cc-body").scrollTop = 0;
    this.get(".cc-empty").textContent = body.childElementCount ? "" : rows.length ? "两帧载荷相同" : "两帧均为 0 字节";
  }

  private async copy(text: string, what: string) {
    if (this.closed || !this.host.current()) return;
    const ticket = ++this.version;
    let message = "已复制" + what;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      message = "剪贴板不可用";
    }
    if (!this.closed && ticket === this.version) this.get("footer small").textContent = message;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.root.close?.();
    this.root.remove();
    this.host.closed();
  }
}
