//! Harmony ArkWeb entry: Chinese toolbar, status bar, unsaved protection,
//! draft recovery and read-only segmented browsing. No Tauri IPC is started.

import { getBridge, type HarmonyBridge } from "./bridge";
import {
  clearDraft, newDraft, openFile, readDraft, saveFile, writeDraft,
  type HarmonyDoc,
} from "./document";
import { canSaveInPlace } from "./encoding";
import { HarmonyEditor, type CursorState } from "./editor";
import { pageCount, readLastSegment, readSegment, type SegmentPage } from "./segments";
import "./styles.css";

const root = document.getElementById("app")!;

function fitViewport(): void {
  root.style.height = `${window.innerHeight}px`;
  root.style.width = `${window.innerWidth}px`;
  const topChrome = bar.offsetHeight + (findBar.hidden ? 0 : findBar.offsetHeight);
  const bottomChrome = status.offsetHeight + statusGap.offsetHeight;
  const editorH = Math.max(0, window.innerHeight - topChrome - bottomChrome);
  editorHost.style.height = `${editorH}px`;
  editor.view.requestMeasure();
}

const bar = el("div", "h-toolbar");
const nameEl = el("span", "h-name");
const dirtyEl = el("span", "h-dirty");
dirtyEl.textContent = "●";
dirtyEl.hidden = true;
const titleGroup = el("div", "h-title");
titleGroup.append(nameEl, dirtyEl);

const actions: Record<string, HTMLButtonElement> = {};
function btn(id: string, label: string, title: string, run: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.title = title;
  b.addEventListener("click", run);
  actions[id] = b;
  return b;
}

const segmentNav = el("div", "h-segment-nav");
segmentNav.hidden = true;
segmentNav.append(
  btn("first", "首段", "跳到第一段", () => void goSegment("first")),
  btn("prev", "上一段", "查看上一段", () => void goSegment("prev")),
  btn("next", "下一段", "查看下一段", () => void goSegment("next")),
  btn("last", "末段", "跳到最后一段", () => void goSegment("last")),
);

const tools = el("div", "h-tools");
tools.append(
  btn("new", "新建", "新建文档 (Ctrl+N)", () => void newAction()),
  btn("open", "打开", "通过系统选择器打开 (Ctrl+O)", () => void openAction()),
  btn("save", "保存", "保存 (Ctrl+S)", () => void saveAction(false)),
  btn("saveas", "另存为", "另存为 UTF-8 (Ctrl+Shift+S)", () => void saveAction(true)),
  btn("find", "查找", "查找 (Ctrl+F)", () => showFind(false)),
  btn("replace", "替换", "查找并替换 (Ctrl+H)", () => showFind(true)),
  btn("wrap", "自动换行", "切换自动换行 (Ctrl+U)", () => toggleWrap()),
  btn("undo", "撤销", "撤销 (Ctrl+Z)", () => editor.undo()),
  btn("redo", "重做", "重做 (Ctrl+Y)", () => editor.redo()),
);
bar.append(titleGroup, tools, segmentNav);

const findBar = el("div", "h-find-bar");
findBar.hidden = true;
const findInput = document.createElement("input");
findInput.type = "text";
findInput.placeholder = "查找内容";
findInput.setAttribute("aria-label", "查找内容");
const caseInput = document.createElement("input");
caseInput.type = "checkbox";
const caseLabel = el("label", "h-check");
caseLabel.append(caseInput, document.createTextNode("区分大小写"));
const replaceInput = document.createElement("input");
replaceInput.type = "text";
replaceInput.placeholder = "替换为";
replaceInput.setAttribute("aria-label", "替换为");
const replaceRow = el("span", "h-replace-row");
replaceRow.append(replaceInput,
  btn("replace-one", "替换", "替换当前匹配", () => replaceOne()),
  btn("replace-all", "全部替换", "替换当前文档或当前段中的所有匹配", () => replaceAll()));
findBar.append(
  findInput,
  btn("find-prev", "上一个", "上一个匹配 (Shift+F3)", () => findMove(true)),
  btn("find-next", "下一个", "下一个匹配 (F3)", () => findMove(false)),
  caseLabel,
  replaceRow,
  btn("find-close", "关闭", "关闭查找栏 (Esc)", () => { findBar.hidden = true; fitViewport(); editor.focus(); }),
);

const editorHost = el("div", "h-editor");
const statusGap = el("div", "h-gap");
const status = el("div", "h-status");
const statusPos = el("span", "h-pos");
const statusLines = el("span", "h-lines");
const statusEnc = el("span", "h-enc");
const statusEol = el("span", "h-eol");
const statusSize = el("span", "h-size");
const statusState = el("span", "h-state");
status.append(statusPos, statusLines, statusEnc, statusEol, statusSize, statusState);

const toast = el("div", "h-toast");
const modal = el("div", "h-modal");
modal.hidden = true;
root.append(bar, findBar, editorHost, statusGap, status, toast, modal);

let bridge: HarmonyBridge;
try {
  bridge = getBridge();
} catch (error) {
  toast.textContent = (error as Error).message;
  throw error;
}

let doc: HarmonyDoc = newDraft();
let segment: SegmentPage | null = null;
let wrapOn = false;
let draftTimer: number | undefined;
let toastTimer: number | undefined;

function el(className: string, tag = "div"): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function notify(message: string, error = false): void {
  toast.textContent = message;
  toast.classList.toggle("is-error", error);
  toast.hidden = false;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, error ? 6000 : 3000);
}

function humanSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MiB`;
}

function updateChrome(): void {
  nameEl.textContent = doc.name;
  dirtyEl.hidden = !doc.dirty;
  const isSegment = doc.mode === "segment";
  segmentNav.hidden = !isSegment;
  actions.save.disabled = isSegment || !canSaveInPlace(doc.encoding);
  actions.save.title = !canSaveInPlace(doc.encoding)
    ? "非 UTF-8 来源请另存为 UTF-8，禁止静默覆盖原文件"
    : "保存 (Ctrl+S)";
  actions.saveas.disabled = isSegment;
  actions.wrap.classList.toggle("is-active", wrapOn);
  actions.wrap.setAttribute("aria-pressed", String(wrapOn));
  actions.undo.disabled = isSegment;
  actions.redo.disabled = isSegment;
  actions.replace.disabled = isSegment;
  replaceRow.hidden = isSegment;
  statusEnc.textContent = isSegment ? "UTF-8" : doc.encoding + (doc.bom && !doc.encoding.includes("BOM") ? " (BOM)" : "");
  statusEol.textContent = isSegment ? "—" : doc.eol;
  statusSize.textContent = humanSize(doc.size);
  statusState.textContent = isSegment && segment
    ? `只读分段 · 第 ${segment.index + 1}/${pageCount(doc.size)} 段 · 字节 ${segment.start}–${segment.end}`
    : doc.dirty ? "未保存" : doc.size ? "已保存" : "新文档";
  fitViewport();
}

function updateCursor(c: CursorState): void {
  statusPos.textContent = `行 ${c.line}, 列 ${c.col}${c.selected ? ` (已选 ${c.selected})` : ""}`;
  statusLines.textContent = `共 ${c.lines} 行`;
}

const editor = new HarmonyEditor({
  parent: editorHost,
  wrap: wrapOn,
  onCursor: updateCursor,
  onChange(text, dirty) {
    if (doc.mode === "segment") return;
    doc.text = text;
    doc.dirty = dirty;
    updateChrome();
    if (draftTimer !== undefined) window.clearTimeout(draftTimer);
    draftTimer = window.setTimeout(() => {
      if (doc.dirty) writeDraft({ name: doc.name, text: doc.text, encoding: "UTF-8", eol: doc.eol, at: Date.now() });
      else clearDraft();
    }, 400);
  },
});

/** Three-way unsaved prompt; returns true only when it is safe to continue. */
function modalChoice(title: string, message: string, choices: { id: string; label: string; primary?: boolean }[]): Promise<string> {
  return new Promise((resolve) => {
    modal.textContent = "";
    const card = el("div", "h-modal-card");
    const h = el("h2", "h-modal-title");
    h.textContent = title;
    const p = el("p", "h-modal-msg");
    p.textContent = message;
    const row = el("div", "h-modal-actions");
    card.append(h, p, row);
    const close = (id: string) => {
      modal.hidden = true;
      document.removeEventListener("keydown", onKey, true);
      resolve(id);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close("cancel"); }
    };
    for (const choice of choices) {
      const b = btn(`modal-${choice.id}`, choice.label, "", () => close(choice.id));
      if (choice.primary) b.classList.add("is-primary");
      row.append(b);
    }
    modal.append(card);
    modal.hidden = false;
    document.addEventListener("keydown", onKey, true);
    row.querySelector<HTMLButtonElement>("button.is-primary")?.focus();
  });
}

async function confirmDiscard(): Promise<boolean> {
  if (!doc.dirty) return true;
  const choice = await modalChoice("未保存的修改", `「${doc.name}」有未保存的修改，要如何处理？`, [
    { id: "cancel", label: "取消" },
    { id: "discard", label: "不保存" },
    { id: "save", label: "保存", primary: true },
  ]);
  if (choice === "cancel") return false;
  if (choice === "discard") { clearDraft(); return true; }
  await doSave(!canSaveInPlace(doc.encoding));
  return !doc.dirty;
}

async function doSave(asCopy: boolean): Promise<boolean> {
  if (doc.mode === "segment") {
    notify("只读分段不能保存回原文件", true);
    return false;
  }
  try {
    const result = await saveFile(bridge, doc, editor.getText(), asCopy);
    if (result.canceled || !result.doc) {
      notify("已取消保存，当前修改已保留");
      return false;
    }
    doc = result.doc;
    editor.markSaved();
    clearDraft();
    updateChrome();
    notify(asCopy ? `已另存为 ${doc.name}` : `已保存 ${doc.name}`);
    return true;
  } catch (error) {
    notify((error as Error).message, true);
    return false;
  }
}

async function saveAction(asCopy: boolean): Promise<void> {
  await doSave(asCopy);
}

async function newAction(): Promise<void> {
  if (!await confirmDiscard()) return;
  bridge.reset();
  doc = newDraft();
  segment = null;
  clearDraft();
  editor.setDocument("", doc.name, false);
  findBar.hidden = true;
  updateChrome();
  editor.focus();
}

async function openAction(): Promise<void> {
  if (!await confirmDiscard()) return;
  try {
    const result = await openFile(bridge);
    if (result.canceled || !result.doc) return;
    doc = result.doc;
    if (doc.mode === "segment") {
      segment = await readSegment(bridge, doc.size, 0);
      editor.setDocument(segment.text, doc.name, true);
    } else {
      segment = null;
      editor.setDocument(doc.text, doc.name, false);
    }
    clearDraft();
    findBar.hidden = true;
    updateChrome();
    editor.focus();
    if (doc.mode === "segment") notify("超过 4 MiB，已以 UTF-8 只读分段打开");
  } catch (error) {
    notify((error as Error).message, true);
  }
}

async function goSegment(kind: "first" | "prev" | "next" | "last"): Promise<void> {
  if (doc.mode !== "segment") return;
  try {
    const target = kind === "first" ? 0
      : kind === "last" ? -1
        : (segment?.index ?? 0) + (kind === "next" ? 1 : -1);
    const page = target < 0
      ? await readLastSegment(bridge, doc.size)
      : await readSegment(bridge, doc.size, target);
    segment = page;
    editor.setDocument(page.text, doc.name, true);
    findBar.hidden = true;
    updateChrome();
  } catch (error) {
    notify((error as Error).message, true);
  }
}

function toggleWrap(): void {
  wrapOn = !wrapOn;
  editor.setWrap(wrapOn);
  updateChrome();
}

function showFind(withReplace: boolean): void {
  findBar.hidden = false;
  replaceRow.hidden = !withReplace || doc.mode === "segment";
  fitViewport();
  findInput.focus();
  findInput.select();
}

function findMove(backwards: boolean): void {
  const query = findInput.value;
  if (!query) { notify("请输入查找内容"); return; }
  if (!editor.find(query, caseInput.checked, backwards)) notify("未找到匹配");
}

function replaceOne(): void {
  const query = findInput.value;
  if (!query) { notify("请输入查找内容"); return; }
  if (editor.replaceSelection(replaceInput.value)) {
    editor.find(query, caseInput.checked, false);
    return;
  }
  if (!editor.find(query, caseInput.checked, false)) notify("未找到匹配");
}

function replaceAll(): void {
  const query = findInput.value;
  const count = editor.replaceAll(query, replaceInput.value, caseInput.checked);
  notify(count ? `已替换 ${count} 处` : "未找到匹配");
}

document.addEventListener("keydown", (e) => {
  if (!modal.hidden) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && !e.altKey) {
    if (key === "n") { e.preventDefault(); void newAction(); }
    else if (key === "o") { e.preventDefault(); void openAction(); }
    else if (key === "s") { e.preventDefault(); void doSave(e.shiftKey); }
    else if (key === "f") { e.preventDefault(); showFind(false); }
    else if (key === "h") { e.preventDefault(); showFind(true); }
    else if (key === "u") { e.preventDefault(); toggleWrap(); }
  } else if (e.key === "F3") {
    e.preventDefault();
    if (findInput.value) findMove(e.shiftKey);
    else showFind(false);
  } else if (e.key === "Escape" && !findBar.hidden) {
    e.preventDefault();
    findBar.hidden = true;
    fitViewport();
    editor.focus();
  }
});

findInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); findMove(e.shiftKey); }
});
replaceInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); replaceOne(); }
});

// Recover an unsaved draft from the app's private domStorage on cold start.
try {
  bridge.reset();
  const draft = readDraft();
  if (draft && draft.text) {
    doc = {
      ...newDraft(draft.name), text: draft.text, eol: draft.eol === "CR" || draft.eol === "CRLF" ? draft.eol : "LF",
      encoding: "UTF-8", dirty: true,
    };
    editor.setDocument(doc.text, doc.name, false, true);
    doc.dirty = true;
    notify("已恢复未保存的草稿");
  } else {
    editor.setDocument("", doc.name, false);
  }
} catch (error) {
  editor.setDocument("", doc.name, false);
  notify((error as Error).message, true);
}
fitViewport();
window.addEventListener("resize", fitViewport);
updateChrome();
editor.focus();

window.addEventListener("error", (e) => notify(e.message || "页面发生错误", true));
