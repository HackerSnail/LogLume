import { formula, hexId, messageId, muxLabel, readValues, reason, signalBits, typeLabel,
  type DbcSignal, type DbcValue, type DbcCheck, type Entry } from "./dbc-model";
import { IpcError } from "./ipc";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", content = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.textContent = content;
  return e;
}

export function button(text: string, title: string, click: () => void, cls = ""): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.title = title;
  b.onclick = click;
  return b;
}

export function errorMessage(err: unknown): string {
  return err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err);
}

function facts(entries: [string, string | number][]): HTMLElement {
  const box = el("dl", "dbc-facts");
  for (const [label, value] of entries) box.append(el("dt", "", label), el("dd", "", String(value) || "—"));
  return box;
}

function layout(s: DbcSignal, dlc: number): HTMLElement {
  const bits = signalBits(s);
  const firstByte = Math.floor(s.startBit / 8);
  const labels = new Map(bits.map((bit, i) => [bit, i]));
  const section = el("div", "dbc-bit-layout");
  const header = el("div", "dbc-subtitle", "载荷位图");
  header.append(el("small", "", "格内数字为原始值位号，0 为最低位"));
  const grid = el("div", "dbc-bit-grid");
  grid.setAttribute("role", "img");
  grid.setAttribute("aria-label", `有效位从低到高依次位于 ${bits.join("、")}`);
  grid.append(el("small", "", "字节"));
  for (let b = 7; b >= 0; b--) grid.append(el("small", "", String(b)));
  for (let byte = firstByte; byte < s.requiredBytes; byte++) {
    grid.append(el("small", "", String(byte)));
    for (let b = 7; b >= 0; b--) {
      const id = byte * 8 + b;
      const raw = labels.get(id);
      const cell = el("span", "", raw === undefined ? "" : String(raw));
      if (raw !== undefined) {
        cell.className = byte >= dlc ? "dbc-bit-over" : id === s.startBit ? "dbc-bit-start" : "dbc-bit";
        cell.title = `字节 ${byte}，位 ${b} · DBC 位 ${id} → 原始值位 ${raw}`;
      }
      grid.append(cell);
    }
  }
  if (s.requiredBytes > dlc) section.append(el("div", "dbc-note warn",
    `完整解码需要 ${s.requiredBytes} 字节，报文只声明了 ${dlc} 字节。载荷不足时该信号会缺失。`));
  section.append(header, grid);
  return section;
}

function overlapMap(r: DbcCheck): HTMLElement {
  const [current, other] = r.overlap!;
  const left = new Set(signalBits(current).filter(n => n < 512));
  const right = new Set(signalBits(other).filter(n => n < 512));
  const shared = [...left].filter(n => right.has(n)).sort((a, b) => a - b);
  const used = [...left, ...right];
  const section = el("div", "dbc-bit-layout");
  const header = el("div", "dbc-subtitle", "重叠位图");
  header.append(el("small", "", "格内为 DBC 位号"));
  const legend = el("div", "dbc-legend");
  legend.append(el("span", "dbc-current", "A · " + r.signal), el("span", "dbc-related", "B · " + r.relatedName),
    el("span", "dbc-both", `共同占用 ${shared.length} 位`));
  const grid = el("div", "dbc-bit-grid dbc-overlap");
  grid.setAttribute("role", "img");
  grid.setAttribute("aria-label", "共同占用的 DBC 位 " + shared.join("、"));
  grid.append(el("small", "", "字节"));
  for (let b = 7; b >= 0; b--) grid.append(el("small", "", String(b)));
  const last = Math.floor(Math.max(...used) / 8);
  for (let byte = Math.floor(Math.min(...used) / 8); byte <= last; byte++) {
    grid.append(el("small", "", String(byte)));
    for (let b = 7; b >= 0; b--) {
      const bit = byte * 8 + b;
      const a = left.has(bit), c = right.has(bit);
      const cell = el("span", a && c ? "dbc-both" : a ? "dbc-current" : c ? "dbc-related" : "");
      if (a || c) {
        cell.textContent = String(bit);
        cell.title = `DBC 位 ${bit} · ${a && c ? "共同占用" : a ? "A" : "B"}`;
      }
      grid.append(cell);
    }
  }
  section.append(header, legend, grid);
  return section;
}

export interface DetailActions {
  dbcId: number;
  jump(line: number): void;
  filter(value: DbcValue): void;
  copy(text: string): void;
  definition(message: number, position: number): void;
}

export function enumTable(s: DbcSignal, dbcId: number, makeRow: (v: DbcValue) => HTMLElement,
  visible?: () => void): HTMLElement {
  const section = el("section", "dbc-values");
  const head = el("div", "dbc-subtitle", `枚举 · ${s.enumCount.toLocaleString()}`);
  const query = el("input");
  query.type = "search";
  query.autocomplete = "off";
  query.placeholder = "查原始值或枚举文本";
  query.setAttribute("aria-label", "查原始值或枚举文本");
  head.append(query);
  const list = el("div", "dbc-enum-rows");
  const foot = el("div", "dbc-pages");
  section.append(head, list, foot);
  let ticket = 0, timer = 0;
  const load = async (offset: number) => {
    const id = ++ticket;
    list.textContent = "正在读取枚举…";
    foot.replaceChildren();
    try {
      const page = await readValues(dbcId, s, query.value, offset);
      if (id !== ticket || !section.isConnected) return;
      const frag = document.createDocumentFragment();
      for (const v of page.rows) frag.append(makeRow(v));
      if (!page.count) frag.append(el("div", "dbc-note", "没有匹配的枚举"));
      list.replaceChildren(frag);
      list.scrollTop = 0;
      if (page.count > page.limit) {
        const prev = button("上一页", "上一页枚举", () => void load(offset - page.limit));
        const next = button("下一页", "下一页枚举", () => void load(offset + page.limit));
        prev.disabled = offset === 0;
        next.disabled = offset + page.limit >= page.count;
        foot.append(prev, el("span", "", `${offset + 1}–${offset + page.rows.length} / ${page.count}`), next);
      }
    } catch (e) {
      if (id === ticket && section.isConnected) list.textContent = errorMessage(e);
    } finally {
      if (id === ticket && section.isConnected) visible?.();
    }
  };
  query.oninput = () => {
    ++ticket;
    clearTimeout(timer);
    list.textContent = "正在筛选…";
    foot.replaceChildren();
    timer = window.setTimeout(() => { if (section.isConnected) void load(0); }, 150);
  };
  void load(0);
  return section;
}

export function renderDetail(root: HTMLElement, entry: Entry, host: DetailActions): void {
  const top = el("div", "dbc-detail-head");
  const title = el("h3");
  const link = (n: number) => button(`第 ${n} 行 ↗`, "打开 DBC 文件并定位声明", () => host.jump(n), "dbc-link");
  top.append(title);
  root.replaceChildren(top);
  root.scrollTop = 0;
  if (entry.type === "warnings") {
    title.textContent = reason(entry.warning);
    top.append(link(entry.warning.line));
    root.append(el("div", "dbc-note warn", entry.warning.kind),
      el("pre", "dbc-context", entry.warning.context),
      el("p", "dbc-note", "核对导入时的原文，修正并保存 DBC 后重新载入。"));
    return;
  }
  const m = entry.msg;
  if (entry.type === "messages") {
    title.textContent = m.name;
    top.append(link(m.line));
    root.append(el("div", "dbc-identity", messageId(m)), facts([
      ["总线 ID", `${hexId(m)}（${m.id & 0x1fffffff}）`], ["DBC ID", String(m.id)],
      ["报文长度", m.dlc + " 字节"], ["发送节点", m.transmitter],
      ["信号数", m.signalCount], ["报文定义序号", entry.index + 1],
    ]));
    if (m.signalCount) root.append(el("p", "dbc-note", "双击报文，或点「查看信号」浏览这条报文的全部定义。"));
    return;
  }
  if (entry.type === "checks") {
    const r = entry.issue;
    title.textContent = r.title;
    top.append(link(r.line));
    root.append(el("div", "dbc-identity", messageId(m) + " · " + m.name),
      el("div", "dbc-note warn", r.detail));
    const info = el("div", "dbc-issue");
    info.append(el("strong", "", r.overlap ? `A · ${r.signal}` : r.signal ?? m.name), " ", el("code", "", r.code));
    const links = el("div", "dbc-identity");
    if (r.position != null) {
      const position = r.position;
      links.append(button(`查看定义 ${position + 1}`, "打开此信号的完整定义与位图",
        () => host.definition(r.message, position), "dbc-link"));
    }
    if (r.relatedLine != null) {
      links.append(el("span", "", (r.overlap ? "B · " : "关联定义 · ") + (r.relatedName ?? "")),
        link(r.relatedLine));
    }
    root.append(info, links);
    if (r.overlap) root.append(overlapMap(r));
    root.append(el("p", "dbc-note", "检查基于导入时的声明。修正并保存 DBC 后，重新载入即可复查。"));
    return;
  }
  const s = entry.signal;
  title.textContent = s.name;
  top.append(link(s.line));
  const message = el("div", "dbc-identity", messageId(m) + " · " + m.name);
  message.append(link(m.line));
  root.append(message, facts([
    ["信号定义序号", s.position + 1], ["起始位 / 长度", `${s.startBit} / ${s.length} 位`],
    ["位序", s.littleEndian ? "Intel · 小端" : "Motorola · 大端"],
    ["类型", typeLabel(s) + (s.kind === "i" ? " · 有符号" : s.kind === "u" ? " · 无符号" : " · IEEE 浮点")],
    ["物理值", formula(s)], ["单位", s.unit],
    ["声明范围", `${s.minimum || "—"} 至 ${s.maximum || "—"}`], ["复用", muxLabel(s)],
    ["发送节点", m.transmitter], ["接收节点", s.receivers.join(", ")],
  ]), layout(s, m.dlc));
  if (s.matched) {
    const v = s.matched;
    const note = el("div", "dbc-note", `命中枚举　${v.raw} · ${v.label} `);
    if (v.reachable === false) note.append(el("small", "warn", "信号无法精确表示该代码"));
    else note.append(button("筛选", "按命中枚举的代码替换报文筛选", () => host.filter(v)));
    root.append(note);
  }
  if (s.enumCount) root.append(enumTable(s, host.dbcId, v => {
    const row = el("div", "dbc-value");
    const raw = button(v.raw, "复制精确枚举代码", () => host.copy(v.raw), "dbc-raw");
    const filter = button("筛选", "按此枚举代码替换报文筛选，浮点信号使用缩放前的整数", () => host.filter(v));
    const action = v.reachable === false ? el("small", "warn", "不可表示") : filter;
    row.append(raw, el("span", "", v.label || "（空文本）"), action);
    return row;
  }));
}
