import type { OcrOutcome, OcrProgress } from "./ipc";
import { fieldNames, OcrGrid, type FieldKind, type OcrFormat, type OcrRowFilter } from "./ocrgrid";
import "./ocrreview.css";

type Engine = "auto" | "system" | "onnx";
type Language = "auto" | "zh" | "en";

interface ReviewOptions {
  name: string;
  recognize(engine: Engine, language: Language, tick: (p: OcrProgress) => void, signal: AbortSignal): Promise<OcrOutcome>;
  copy(text: string): Promise<void>;
  extract(text: string, extension: string): Promise<boolean>;
  confirmDiscard(message: string): Promise<boolean>;
  onClose(): void;
}

export interface OcrReview {
  requestClose(): Promise<boolean>;
}

const engineLabels: Record<string, string> = { windows: "Windows", vision: "Vision", onnx: "PP-ONNX" };
const extensions = { tsv: "tsv", csv: "csv", aligned: "txt", plain: "txt" };

function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + (n - 1) % 26) + name;
  }
  return name;
}

function choice(label: string, checked: boolean, run: (on: boolean) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => run(input.checked));
  return input;
}

/** One review owns one image and its pending job. A failed retry leaves
 * the previous corrections, selection and preview intact. */
export function showOcrReview(options: ReviewOptions): OcrReview {
  const dialog = document.createElement("dialog");
  dialog.className = "ocr-review";
  dialog.setAttribute("aria-labelledby", "ocr-title");
  dialog.innerHTML = `
    <header class="ocr-top">
      <strong id="ocr-title">图片转文字</strong>
      <span class="ocr-file"></span>
      <select class="ocr-engine" aria-label="识别引擎">
        <option value="auto">自动选择引擎</option><option value="system">系统引擎</option><option value="onnx">离线 PP-ONNX</option>
      </select>
      <select class="ocr-language" aria-label="语言">
        <option value="auto">自动语言</option><option value="zh">简体中文</option><option value="en">英文</option>
      </select>
      <button class="ocr-retry">重新识别</button><button class="ocr-close" aria-label="关闭" title="关闭（Esc）">×</button>
    </header>
    <div class="ocr-notice" role="status" hidden></div>
    <div class="ocr-progress" hidden><progress max="100"></progress><span></span><button>取消识别</button></div>
    <div class="ocr-body">
      <section class="ocr-source">
        <div class="ocr-toolbar"><strong>原图</strong><span class="ocr-size"></span>
          <button data-zoom="out" aria-label="缩小">−</button><button data-zoom="fit" title="适应宽度">适应</button>
          <button data-zoom="in" aria-label="放大">+</button>
        </div>
        <div class="ocr-image-scroll">
          <div class="ocr-image"><img alt="识别原图" draggable="false"><svg xmlns="http://www.w3.org/2000/svg" aria-label="识别区域"></svg></div>
        </div>
        <div class="ocr-source-info"><span></span><label>低于 <input class="ocr-threshold" type="number" min="0" max="100" value="60" aria-label="低置信度阈值百分比"> % 标黄</label></div>
      </section>
      <div class="ocr-divider" tabindex="0" role="separator" aria-orientation="vertical"
        aria-label="调整原图宽度" aria-valuemin="25" aria-valuemax="70" aria-valuenow="40"
        title="拖动或用左右键调整宽度，双击复位"></div>
      <section class="ocr-table-pane">
        <div class="ocr-toolbar"><strong>校对表格</strong><span class="ocr-count"></span>
          <button class="ocr-all-cols">清空列</button><button class="ocr-issues">下一处疑点</button>
        </div>
        <div class="ocr-table-scroll"><table class="ocr-grid" aria-label="识别结果"><thead></thead><tbody></tbody></table></div>
        <div class="ocr-page" hidden><button data-page="-1">上一页</button><span></span><button data-page="1">下一页</button></div>
        <div class="ocr-detail"><span>点击原图定位单元格，红色表示格式异常</span><button hidden>还原此格</button></div>
      </section>
    </div>
    <footer class="ocr-bottom">
      <label>从第 <input class="ocr-first" type="number" min="1" value="1" aria-label="起始行"> 行起</label>
      <select class="ocr-filter" aria-label="提取行范围">
        <option value="all">全部勾选行</option><option value="issues">仅含疑点行</option><option value="checked">跳过疑点行</option>
      </select>
      <strong class="ocr-selection" aria-live="polite"></strong>
      <select class="ocr-format" aria-label="输出格式">
        <option value="tsv">TSV 制表符</option><option value="csv">CSV 逗号</option>
        <option value="aligned">对齐文本</option><option value="plain">普通文本</option>
      </select>
      <button class="ocr-copy">复制</button><button class="ocr-extract" title="提取到未保存的文档（Ctrl+Enter）">新建文档</button>
    </footer>`;

  const find = <T extends Element = HTMLElement>(selector: string): T => dialog.querySelector<T>(selector)!;
  const button = (selector: string) => find<HTMLButtonElement>(selector);
  const select = (selector: string) => find<HTMLSelectElement>(selector);
  const file = find(".ocr-file");
  file.textContent = file.title = options.name;
  const engine = select(".ocr-engine");
  const language = select(".ocr-language");
  const retry = button(".ocr-retry");
  const notice = find(".ocr-notice");
  const progress = find(".ocr-progress");
  const first = find<HTMLInputElement>(".ocr-first");
  const threshold = find<HTMLInputElement>(".ocr-threshold");
  const copy = button(".ocr-copy");
  const extract = button(".ocr-extract");
  const nextIssue = button(".ocr-issues");
  const allCols = button(".ocr-all-cols");
  const image = find(".ocr-image");
  const svg = find<SVGSVGElement>(".ocr-image svg");
  const imageScroll = find(".ocr-image-scroll");
  const scroll = find(".ocr-table-scroll");
  const head = find<HTMLTableSectionElement>(".ocr-grid thead");
  const body = find<HTMLTableSectionElement>(".ocr-grid tbody");
  const undo = button(".ocr-detail button");
  let grid: OcrGrid | undefined;
  let job: AbortController | undefined;
  let working = false, closed = false, confirming = false;
  let current: [number, number] | undefined;
  let page = 0, pageSize = 80, zoom = 1;
  const inputs = new Map<string, HTMLInputElement>();
  const marks = new Map<string, SVGRectElement[]>();

  function message(text = "", error = false): void {
    notice.textContent = text;
    notice.hidden = !text;
    notice.classList.toggle("error", error);
  }

  function updateControls(): void {
    const locked = !!job || working || confirming;
    find<HTMLElement>(".ocr-body").inert = locked || !grid;
    find<HTMLElement>(".ocr-bottom").inert = locked || !grid;
    retry.disabled = engine.disabled = locked;
    language.disabled = locked || engine.value === "onnx";
    language.title = engine.value === "onnx" ? "离线组件同时识别中文和英文" : "";
    progress.hidden = !job;
    dialog.classList.toggle("has-result", !!grid);
    if (!grid) {
      copy.disabled = extract.disabled = true;
      return;
    }
    const cols = grid.columns.filter(Boolean).length;
    const rows = grid.outputRows().length;
    const issues = grid.issues().length;
    const changes = grid.edits.size;
    const label = `已选 ${rows} 行 × ${cols} 列`;
    find(".ocr-selection").textContent = changes ? `${label} · 已改 ${changes} 格` : label;
    nextIssue.textContent = issues ? `下一处疑点 (${issues})` : "无疑点";
    nextIssue.disabled = issues === 0;
    allCols.textContent = cols === grid.columns.length ? "清空列" : "全选列";
    copy.disabled = extract.disabled = locked || !cols || !rows;
  }

  function detail(): void {
    const info = find(".ocr-detail span");
    if (!grid || !current) {
      info.textContent = "点击原图定位单元格，红色表示格式异常";
      info.title = "";
      undo.hidden = true;
      return;
    }
    const [r, c] = current;
    const original = grid.original(r, c);
    const score = grid.confidence[r][c];
    const issue = grid.issue(r, c);
    undo.hidden = grid.rows[r][c] === original;
    const parts = [`${columnName(c)}${r + 1}`];
    if (issue) parts.push(issue.reason);
    else if (score != null) parts.push(`置信度 ${Math.round(score * 100)}%`);
    parts.push(`原文 ${original || "（空）"}`);
    info.textContent = info.title = parts.join(" · ");
    info.classList.toggle("warn", !!issue);
  }

  function paintCell(r: number, c: number): void {
    if (!grid) return;
    const key = `${r}:${c}`;
    const el = inputs.get(key);
    const issue = grid.issue(r, c);
    const changed = grid.edits.has(key);
    if (el) {
      el.dataset.issue = issue?.kind ?? "";
      el.classList.toggle("edited", changed);
      el.title = [issue?.reason, changed ? `原文 ${grid.original(r, c)}` : ""].filter(Boolean).join(" · ");
      el.setAttribute("aria-invalid", String(!!issue));
    }
    for (const mark of marks.get(key) ?? []) {
      mark.classList.toggle("flag", !!issue);
    }
  }

  function paintSelection(): void {
    if (!grid) return;
    const model = grid;
    const rows = new Set(model.outputRows());
    for (const tr of body.rows) {
      const r = Number(tr.dataset.row);
      tr.classList.toggle("excluded", !rows.has(r));
      tr.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked = model.included[r];
      for (const cell of tr.cells) {
        cell.classList.toggle("excluded", cell.cellIndex > 0 && !model.columns[cell.cellIndex - 1]);
      }
    }
    for (const [key, items] of marks) {
      const [r, c] = key.split(":").map(Number);
      for (const mark of items) mark.classList.toggle("excluded", !rows.has(r) || !model.columns[c]);
    }
    const all = find<HTMLInputElement>(".ocr-row-all");
    const included = model.included.filter(Boolean).length;
    all.checked = included === model.rows.length;
    all.indeterminate = included > 0 && !all.checked;
    head.querySelectorAll<HTMLInputElement>(".ocr-col").forEach((el, i) => {
      el.checked = model.columns[i];
      el.closest("th")?.classList.toggle("excluded", !el.checked);
    });
    updateControls();
  }

  function activate(r: number, c: number, focus: boolean): void {
    if (!grid || !grid.rows[r] || c < 0 || c >= grid.columns.length) return;
    if (current) {
      for (const item of marks.get(current.join(":")) ?? []) item.classList.remove("active");
    }
    current = [r, c];
    if (Math.floor(r / pageSize) !== page) {
      page = Math.floor(r / pageSize);
      drawRows();
    }
    const key = current.join(":");
    const boxes = marks.get(key) ?? [];
    for (const item of boxes) item.classList.add("active");
    if (focus) {
      const input = inputs.get(key);
      input?.focus({ preventScroll: true });
      input?.select();
      input?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } else {
      boxes[0]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
    detail();
  }

  function drawHeaders(model: OcrGrid): void {
    head.replaceChildren();
    const tr = head.insertRow();
    const check = choice("选择全部行", true, (on) => {
      model.included.fill(on);
      paintSelection();
    });
    check.className = "ocr-row-all";
    const corner = document.createElement("th");
    corner.append(check);
    tr.append(corner);
    model.columns.forEach((selected, c) => {
      const name = columnName(c);
      const th = document.createElement("th");
      th.scope = "col";
      const label = document.createElement("label");
      const box = choice(`选择 ${name} 列`, selected, (on) => {
        model.columns[c] = on;
        paintSelection();
      });
      box.className = "ocr-col";
      label.append(box, document.createTextNode(name));
      const kind = document.createElement("select");
      kind.setAttribute("aria-label", `${name} 列校验类型`);
      const inferred = model.checks[c];
      const short = { ...fieldNames, bytes: "字节", hex: "HEX", boolean: "布尔" };
      kind.title = `自动推断为${fieldNames[inferred.kind]}，点击选择校验规则`;
      kind.add(new Option(`自动·${short[inferred.kind]}`, "auto"));
      for (const [key, text] of Object.entries(fieldNames)) kind.add(new Option(text, key));
      kind.addEventListener("change", () => {
        model.checks[c] = kind.value === "auto" ? inferred : { kind: kind.value as FieldKind, start: model.firstRow };
        kind.title = kind.value === "auto" ? `自动推断为${fieldNames[inferred.kind]}` : `按${fieldNames[model.checks[c].kind]}校验`;
        model.rows.forEach((_, r) => paintCell(r, c));
        paintSelection();
        detail();
      });
      th.append(label, kind);
      tr.append(th);
    });
  }

  function drawRows(): void {
    if (!grid) return;
    const model = grid;
    const start = page * pageSize;
    const end = Math.min(model.rows.length, start + pageSize);
    body.replaceChildren();
    inputs.clear();
    scroll.scrollTop = 0;
    const pager = find(".ocr-page");
    pager.hidden = model.rows.length <= pageSize;
    find(".ocr-page span").textContent = `${start + 1}–${end} / ${model.rows.length}`;
    button('[data-page="-1"]').disabled = page === 0;
    button('[data-page="1"]').disabled = end === model.rows.length;
    const widths = model.columns.map((_, c) => {
      let chars = 0;
      for (let r = start; r < end; r++) {
        const value = model.rows[r][c].slice(0, 48);
        chars = Math.max(chars, value.replace(/[^\x00-\xff]/g, "__").length);
      }
      return Math.min(310, Math.max(82, chars * 8 + 18));
    });
    for (let r = start; r < end; r++) {
      const tr = body.insertRow();
      tr.dataset.row = String(r);
      const th = document.createElement("th");
      th.scope = "row";
      const label = document.createElement("label");
      const box = choice(`选择第 ${r + 1} 行`, model.included[r], (on) => {
        model.included[r] = on;
        paintSelection();
      });
      label.append(box, document.createTextNode(String(r + 1)));
      th.append(label);
      tr.append(th);
      model.rows[r].forEach((text, c) => {
        const td = tr.insertCell();
        const input = document.createElement("input");
        input.className = "ocr-value";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.value = text;
        input.style.width = `${widths[c]}px`;
        input.setAttribute("aria-label", `${columnName(c)}${r + 1}`);
        input.addEventListener("focus", () => activate(r, c, false));
        input.addEventListener("input", () => {
          model.edit(r, c, input.value);
          if (!notice.hidden) message();
          paintCell(r, c);
          if (model.filter === "all") updateControls();
          else paintSelection();
          detail();
        });
        input.addEventListener("keydown", (e) => {
          if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
          if (["Enter", "ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault();
            const delta = e.key === "ArrowUp" || (e.key === "Enter" && e.shiftKey) ? -1 : 1;
            activate(r + delta, c, true);
          }
        });
        td.append(input);
        inputs.set(`${r}:${c}`, input);
        paintCell(r, c);
      });
    }
    paintSelection();
  }

  function setZoom(next: number): void {
    zoom = Math.min(6, Math.max(1, next));
    if (grid && imageScroll.clientWidth > 0 && imageScroll.clientHeight > 0) {
      const padding = parseFloat(getComputedStyle(imageScroll).paddingLeft) * 2 || 0;
      const fit = Math.min(imageScroll.clientWidth - padding,
        (imageScroll.clientHeight - padding) * grid.source.image_width / grid.source.image_height);
      image.style.width = `${Math.max(1, fit * zoom)}px`;
    } else image.style.width = "100%";
    button('[data-zoom="fit"]').textContent = zoom === 1 ? "适应" : `${Math.round(zoom * 100)}%`;
    button('[data-zoom="in"]').disabled = zoom >= 6;
    button('[data-zoom="out"]').disabled = zoom <= 1;
    if (current) {
      marks.get(current.join(":"))?.[0]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  function drawSource(model: OcrGrid): void {
    const source = model.source;
    const w = source.image_width, h = source.image_height;
    find(".ocr-size").textContent = `${w} × ${h}`;
    const img = find<HTMLImageElement>(".ocr-image img");
    img.src = source.preview;
    image.style.aspectRatio = `${w} / ${h}`;
    imageScroll.scrollTop = imageScroll.scrollLeft = 0;
    setZoom(1);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.replaceChildren();
    marks.clear();
    source.table.word_indices.forEach((row, r) => row.forEach((ids, c) => {
      const boxes: SVGRectElement[] = [];
      const issue = model.issue(r, c);
      for (const id of ids) {
        const word = source.words[id];
        if (!word || word.w <= 0 || word.h <= 0) continue;
        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        rect.setAttribute("x", String(word.x - 1));
        rect.setAttribute("y", String(word.y - 1));
        rect.setAttribute("width", String(word.w + 2));
        rect.setAttribute("height", String(word.h + 2));
        rect.classList.toggle("flag", !!issue);
        rect.addEventListener("click", () => activate(r, c, true));
        svg.append(rect);
        boxes.push(rect);
      }
      marks.set(`${r}:${c}`, boxes);
    }));
    const mean = model.meanConfidence;
    const stats = find(".ocr-source-info span");
    const engine = engineLabels[source.engine] ?? source.engine;
    const score = mean === null ? "无置信度数据" : `平均置信度 ${Math.round(mean * 100)}%`;
    stats.textContent = stats.title = `${engine} · ${source.language} · ${score}`;
    find(".ocr-source-info label").hidden = mean === null;
    threshold.value = "60";
    if (mean !== null && mean < 0.5) message("识别置信度较低，建议重新截取清晰图片。", true);
  }

  function bindResult(outcome: OcrOutcome): void {
    const model = new OcrGrid(outcome);
    grid = model;
    dialog.style.setProperty("--ocr-preferred-height", `${Math.min(860, Math.max(520, model.rows.length * 32 + 282))}px`);
    current = undefined;
    page = 0;
    pageSize = Math.min(80, Math.max(1, Math.floor(1800 / model.columns.length)));
    first.value = "1";
    first.max = String(model.rows.length);
    select(".ocr-filter").value = "all";
    find(".ocr-count").textContent = `${model.rows.length} 行 · ${model.columns.length} 列`;
    drawSource(model);
    drawHeaders(model);
    drawRows();
    detail();
  }

  async function approve(message: string): Promise<boolean> {
    if (confirming || working) return false;
    if (!grid?.edits.size) return true;
    confirming = true;
    updateControls();
    try {
      return await options.confirmDiscard(message);
    } catch {
      notice.textContent = "确认窗口不可用，已保留校对内容。";
      notice.hidden = false;
      return false;
    } finally {
      confirming = false;
      updateControls();
    }
  }

  const divider = find(".ocr-divider");
  const workspace = find(".ocr-body");
  const split = (value: number) => {
    const pct = Math.round(Math.min(70, Math.max(25, value)));
    divider.setAttribute("aria-valuenow", String(pct));
    workspace.style.setProperty("--ocr-split", `${pct}%`);
  };
  divider.addEventListener("pointerdown", (e) => {
    if (e.button === 0) divider.setPointerCapture(e.pointerId);
  });
  divider.addEventListener("pointermove", (e) => {
    if (!divider.hasPointerCapture(e.pointerId)) return;
    const bounds = workspace.getBoundingClientRect();
    split(100 * (e.clientX - bounds.left) / bounds.width);
  });
  divider.addEventListener("dblclick", () => split(40));
  divider.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      split(Number(divider.getAttribute("aria-valuenow")) + (e.key === "ArrowLeft" ? -5 : 5));
    }
  });
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
    if (!closed && grid) setZoom(zoom);
  });
  resize?.observe(imageScroll);

  function close(): void {
    if (closed) return;
    closed = true;
    resize?.disconnect();
    job?.abort();
    if (typeof dialog.close === "function") dialog.close();
    dialog.remove();
    options.onClose();
  }

  async function requestClose(): Promise<boolean> {
    if (closed) return true;
    if (!await approve("关闭将丢弃本次校对的修改。确定关闭吗？")) return false;
    close();
    return true;
  }

  async function recognize(): Promise<void> {
    if (closed || job || !await approve("重新识别成功后会替换校对内容。确定继续吗？")) return;
    if (closed || job) return;
    const token = new AbortController();
    job = token;
    message();
    updateControls();
    const meter = find<HTMLProgressElement>(".ocr-progress progress");
    const caption = find(".ocr-progress span");
    meter.value = 0;
    caption.textContent = "准备识别…";
    try {
      const outcome = await options.recognize(engine.value as Engine, language.value as Language, (p) => {
        if (closed || token !== job) return;
        meter.value = Math.max(meter.value, p.pct);
        caption.textContent = `${p.stage} ${meter.value}%`;
      }, token.signal);
      if (closed || token !== job) return;
      if (!outcome.table.rows.length || !outcome.table.column_count) {
        message("未识别到文字，请换用其他引擎或更清晰的图片。", true);
        return;
      }
      bindResult(outcome);
    } catch (err) {
      if (!closed && token === job) message(err instanceof Error ? err.message : String(err), true);
    } finally {
      if (!closed && token === job) {
        job = undefined;
        updateControls();
      }
    }
  }

  async function submit(toClipboard: boolean): Promise<void> {
    if (closed || working || job || !grid || copy.disabled || extract.disabled) return;
    const format = select(".ocr-format").value as OcrFormat;
    const text = grid.output(format);
    if (!text.trim()) {
      message("选中的内容为空，请调整行或列。", true);
      return;
    }
    working = true;
    updateControls();
    try {
      if (toClipboard) {
        await options.copy(text);
        message(`已复制 ${grid.outputRows().length} 行${format === "tsv" ? "，可粘贴到表格软件" : ""}`);
      } else if (await options.extract(text, extensions[format])) {
        close();
      } else {
        message("无法新建文档，已保留校对内容。", true);
      }
    } catch (err) {
      message(toClipboard ? "剪贴板不可用，可先新建文档再复制。" : String(err), true);
    } finally {
      working = false;
      if (!closed) updateControls();
    }
  }

  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    void requestClose();
  });
  dialog.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "w") {
      e.preventDefault();
      void requestClose();
    } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void submit(false);
    }
  });
  engine.addEventListener("change", updateControls);
  retry.addEventListener("click", () => void recognize());
  button(".ocr-close").addEventListener("click", () => void requestClose());
  button(".ocr-progress button").addEventListener("click", () => {
    job?.abort();
    job = undefined;
    updateControls();
    message(grid ? "已停止识别，保留上一次的校对结果。" : "已取消识别。");
  });
  button('[data-zoom="out"]').addEventListener("click", () => setZoom(zoom / 1.5));
  button('[data-zoom="fit"]').addEventListener("click", () => setZoom(1));
  button('[data-zoom="in"]').addEventListener("click", () => setZoom(zoom * 1.5));
  imageScroll.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2));
  }, { passive: false });
  for (const el of dialog.querySelectorAll<HTMLButtonElement>("[data-page]")) {
    el.addEventListener("click", () => {
      page += Number(el.dataset.page);
      drawRows();
    });
  }
  threshold.addEventListener("change", () => {
    if (!grid) return;
    const model = grid;
    model.threshold = Math.min(100, Math.max(0, Number(threshold.value) || 0)) / 100;
    threshold.value = String(Math.round(model.threshold * 100));
    model.rows.forEach((row, r) => row.forEach((_, c) => paintCell(r, c)));
    paintSelection();
    detail();
  });
  first.addEventListener("change", () => {
    if (!grid) return;
    grid.firstRow = Math.min(grid.rows.length - 1, Math.max(0, Math.floor(Number(first.value) || 1) - 1));
    first.value = String(grid.firstRow + 1);
    paintSelection();
  });
  select(".ocr-filter").addEventListener("change", (e) => {
    if (!grid) return;
    grid.filter = (e.target as HTMLSelectElement).value as OcrRowFilter;
    paintSelection();
  });
  allCols.addEventListener("click", () => {
    if (!grid) return;
    grid.columns.fill(!grid.columns.every(Boolean));
    paintSelection();
  });
  nextIssue.addEventListener("click", () => {
    const issues = grid?.issues();
    if (!issues?.length) return;
    const i = issues.findIndex(([r, c]) => current?.[0] === r && current?.[1] === c);
    const [r, c] = issues[(i + 1) % issues.length];
    activate(r, c, true);
  });
  undo.addEventListener("click", () => {
    if (!grid || !current) return;
    const [r, c] = current;
    activate(r, c, true);
    const input = inputs.get(current.join(":"));
    if (input) {
      input.value = grid.original(r, c);
      input.dispatchEvent(new Event("input"));
    }
  });
  copy.addEventListener("click", () => void submit(true));
  extract.addEventListener("click", () => void submit(false));
  document.body.append(dialog);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  updateControls();
  void recognize();
  return { requestClose };
}
