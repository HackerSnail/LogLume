//! App wiring: layout, open/save/encoding/search flows over the Task 8 IPC.
//! `doc_open` returns `mode` (spec §4.3/A1): `"edit"` (≤200MB) mounts CodeMirror,
//! `"readonly"` (>200MB) mounts the virtual list (Task 10). GUI acceptance
//! (`tauri dev`, GBK no-mojibake roundtrip, drag-drop, recent-20, 1GB list
//! scroll) is the Task 11 pass; the logic below is headless-checked by
//! `tsc --noEmit` (strict) + `vitest`.

import { open, save, ask } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import {
  docOpen,
  docNew,
  docClose,
  docSetEncoding,
  loadAllText,
  loadWindow,
  appPing,
  dbcImport,
  dbcRelease,
  canParse,
  canParseBlf,
  canCancel,
  canDecodeSnippet,
  docLinesAt,
  docLinePage,
  docSelectionText,
  type RecordSelection,
  exportCsv,
  exportJsonl,
  exportBlfCsv,
  exportBlfJsonl,
  exportCanCancel,
  recoverySave,
  recoveryDiscard,
  recoveryList,
  recoveryLoad,
  recoveryEnabled,
  recoverySetEnabled,
  watchSubscribe,
  watchStatus,
  keymapGet,
  keymapSet,
  keymapReset,
  docTailAppend,
  docMonitorProbe,
  monitorAlertValidate,
  monitorAlertScan,
  type AlertHit,
  exportText,
  scriptList,
  scriptRead,
  scriptWrite,
  scriptDelete,
  scriptRun,
  scriptPreview,
  scriptCancel,
  mf4Open,
  mf4Close,
  mf4Channels,
  mf4Summary,
  mf4Records,
  mf4ExportCsv,
  mf4ExportCancel,
  mf4Series,
  type ExternalEvent,
  IpcError,
  type DocInfo,
  type SaveReportJson,
  type IndexProgress,
  type CanExportStats,
  type RecoveryEntry,
  syntaxPluginsList,
  parserPluginsList,
  parserRun,
  parserCancel,
  viewerOpen,
  viewerRows,
  viewerClose,
  viewerExportCsv,
  type ParserPluginInfo,
  type ViewerInfo,
  recentCatalog,
  recentPin,
  recentRemove,
  recentClear,
  type RecentEntry,
  viewerPdfBytes,
  launchArgs,
  launchHandled,
  workspaceBegin,
  revealInFolder,
  aiConfigGet,
  type AiConfigView,
  type FifHit,
  type FifTab,
  ocrImage,
} from "./ipc";
import { ParserPanel, RowStore } from "./parserpanel";
import { CSV_PARSER, REGEX_PARSER, ParserFields, parserChoices } from "./parser-fields";
import { PdfView, clampPage, stepZoom } from "./pdfview";
import { Debouncer, formatSavedAt, humanSize, RecoveryQueue } from "./recovery";
import { confirmUnsaved, documentTitle, draftKey, isDraft, nextDraftName } from "./drafts";
import { eventToAccel, DEFAULT_BINDINGS, mergeBindings, type ActionId } from "./keymap";
import { openKeymapModal } from "./keymap-ui";
import { openAiSettingsModal } from "./aisettings";
import { AiPanel, type AiScenario } from "./aipanel";
import type { ScriptModal } from "./script-ui";
import { Mf4View, type Mf4Query } from "./mf4-ui";
import type { EditorHandle, EditorSnapshot } from "./editor";
import type { LineTask } from "./line-edit";
import { LineBar } from "./line-view";
import { lineCommands } from "./line-commands";
import {
  MACRO_STORE_MAX,
  parseMacros,
  parseRepeatCount,
  serializeMacros,
  type NamedMacro,
} from "./editortools";
import { ListView, isNearBottom } from "./listview";
import { columnOffset, parseJump } from "./jump";
import { Navigation } from "./navigation";
import type { RecordPoint } from "./recordindex";
import { CanPanel, FrameStore } from "./canpanel";
import { lineInput, StreamJob } from "./lineinput";
import { CanFilterBar } from "./canfields";
import { type CanFilter } from "./canfilter";
import { kindLabel } from "./canseries";
import { CAN_REGEX_HINT, CAN_REGEX_TITLE, SNIPPET_LIMIT, SNIPPET_TOO_LARGE, snippetLine } from "./can-regex";
import { TabStrip, type TabPlacement } from "./tabs";
import { DocumentEvents } from "./document-events";
import { selectionSize, Statusbar } from "./statusbar";
import { extOf } from "./encoding-menu";
import { refreshSyntax, registerPluginLanguages, selectedSyntax, syntaxModes } from "./syntax-catalog";
import type { SyntaxReport } from "./syntax-report";
import { initTheme } from "./theme";
import { InspectorGit } from "./inspector-git";
import { InspectorDetails } from "./inspector-details";
import {
  makeResizable,
  loadFlag,
  storeFlag,
  isIMEEvent,
  MIN_SIDEBAR,
  MAX_SIDEBAR,
  MIN_INSPECTOR,
  MAX_INSPECTOR,
} from "./shell";
import type { Command } from "./palette";
import { openCommandList } from "./palette-view";
import { showContextMenu, type CtxRow } from "./contextmenu";
import { fieldClipboardRows } from "./field-clipboard";
import { isLogDocument } from "./docKind";
import { BOOKMARK_LIMIT_MESSAGE, mergeBookmarks, parseBookmarkStore, serializeBookmarkStore, type BookmarkStore } from "./bookmarks-store";
import type { FormatCommand } from "./format-plan";
import { macroForAccel, parseMacroBindings, serializeMacroBindings, type MacroBindings } from "./macrokeys";
import { LaunchInbox } from "./launch";
import { receiveReload } from "./reload-flow";
import { ALERT_PRESET_KEY } from "./alert-id";
import { ClosedFiles, historyKey, normalizeSession, parseSession, StartupPlan, type FileLocation, type MonitorMode, type SavedSession } from "./session";
import { MonitorPoll, monitorNotice, type MonitorProblem } from "./monitor-poll";
import { FollowActions, monitorMode, monitorTitle, resumeTail, tailState, trackAppend, type TailState } from "./monitor";
import type { MonitorEntry, MonitorRow } from "./monitor-report";
import { SourcePositions, type SourceChange } from "./source-positions";
import {
  addTag,
  parseTagStore,
  removeTag,
  serializeTagStore,
  TAGS_PER_DOC_MAX,
  type TagStore,
} from "./doctags";
import "./styles.css";

// Paint the stored theme as early as module eval allows (index.html also runs a
// pre-paint inline script to dodge a light flash on a dark preference).
const theme = initTheme();

interface DocState {
  path: string;
  /** Fresh on edits and reloads. Appends retain complete record positions. */
  searchVersion?: number;
  revision: number;
  explicitEncoding?: string;
  syntax?: string;
  encoding: string;
  eol: string;
  totalLines: number;
  mode: "edit" | "readonly";
  monitor?: boolean;
  monitorProblem?: MonitorProblem;
  alertPreset?: string;
  canEdit?: boolean;
  /** Unmappable bytes in the last decoded window (spec §5.4 persistent ⚠). */
  invalid: number;
  partialIndex?: boolean;
  /** Last known disk metadata, including completed tail refreshes. */
  size: number;
  mtime: number;
}

const docStates = new Map<number, DocState>();
/** Rich, kind-specific handles keyed by doc id (the tab strip holds the views). */
const editors = new Map<number, EditorHandle>();
const lists = new Map<number, ListView>();
/** Lines indexed so far per doc; drives the list "待索引" placeholder (Task 11). */
const indexed = new Map<number, number>();
let busy = false;
let openingStartupFile = false;
const idleWaiters = new Set<() => void>();
const nextIdle = () => new Promise<void>(resolve => idleWaiters.add(resolve));
const writingDocs = new Set<number>();
const modifiedDocs = new Map<number, string>();
/** Crash-recovery schedule (spec §4.4): 2s idle → write the doc's shadow. */
let recoveryOn = true; // refreshed from config.toml at startup (Task 6)
const recoveryDebounce = new Debouncer(2000, (docId) => fireRecovery(docId));
/** In-flight shadow writes per path: discard must wait, or a late write revives it. */
const recoveryWrites = new RecoveryQueue();
// A session-restored tab does not own an older shadow until the user restores it.
const ownedShadows = new Map<number, string>();
const restoring = new Set<string>();
let closePending = false;
let savingAll = false;
let recoveryChk: HTMLInputElement | null = null;
let recoveryBannerEl: HTMLElement | null = null;
let recoveryEntries: RecoveryEntry[] = [];
// External-watch reload single-flight (per doc) + one non-blocking bar.
const watchReloading = new Set<number>();
const switchingEncoding = new Set<number>();
const watchPending = new Set<number>();
const mountingDocs = new Set<number>();
const tailReading = new Set<number>();
function documentBusy(id: number): boolean {
  return mountingDocs.has(id) || writingDocs.has(id) || watchReloading.has(id) ||
    switchingEncoding.has(id) || tailReading.has(id);
}
const externalEvents = new DocumentEvents({
  current: id => docStates.get(id),
  busy: documentBusy,
  deliver: handleExternalEvent,
});
let extBarEl: HTMLElement | null = null;
let extBarDocId: number | null = null;
// Tail follow (Roadmap): per-doc on/paused state + one owner-bound "back to bottom" chip.
const followStates = new Map<number, TailState>();
const alertPanels = new Map<number, import("./alert-view").AlertPanel>();
const followActions = new FollowActions(jumpToTailChange, resumeFollow);
const tailToast = new Map<number, { pending: number; at: number }>();
const indexing = new Set<number>();
const pendingTail = new Set<number>();
const monitorPoll = new MonitorPoll({
  readyRevision: id => monitoring(id) && !documentBusy(id) && !indexing.has(id)
    ? docStates.get(id)?.revision : undefined,
  probe: docMonitorProbe,
  receive: (id, result) => {
    const ds = docStates.get(id);
    if (!ds?.monitor) return;
    if (result === "missing" || result === "unavailable") {
      setMonitorProblem(id, result);
    } else if (result === "changed" || ds.monitorProblem) {
      // When the same file comes back, verify it once before clearing the notice.
      void handleReadonlyAppend(id, ds.path);
    }
  },
  error: reportError,
});
// Keymap: raw config overrides + the merged view used for dispatch/palette hints.
let keymapOverrides: Record<string, string> = {};
let keymapState = mergeBindings({});
let keymapModalOpen = false;
let scriptModalOpen = false;
let scriptModal: ScriptModal | undefined;
/** AI is opt-in: `null` until the first config read, `enabled=false` by default. */
let aiConfig: AiConfigView | null = null;
let aiModalOpen = false;
let aiBtn: HTMLButtonElement | null = null;
let aiPanel: AiPanel | null = null;

// ---- CanPanel / CAN decode state (spec §7.4) --------------------------------
// One panel instance is re-attached to whichever document is active; each
// document keeps its own accumulated frames + last filter so switching tabs
// restores that doc's table instead of the previous one's.
const canStores = new Map<number, FrameStore>();
const canFilters = new Map<number, CanFilter>();
const canSources = new Map<number, { kind: string; regex: string }>();
// BLF view (Roadmap-2): no source document; its store/filter use a pseudo key.
const BLF_KEY = -2;
let blfView: { path: string; store: FrameStore } | null = null;
let activeDbc: import("./dbc-model").Catalog | undefined;
let dbcBrowser: import("./dbc-browser").DbcBrowser | undefined;
let dbcLoading = false;
let canPanel: CanPanel | null = null; // lazily built on first dock open
let canDockEl: HTMLElement | null = null;
let canDockVisible = false;
let canJob: StreamJob | undefined;
// Dock controls, resolved in layout(); guarded null until then.
let canSrcSel: HTMLSelectElement | null = null;
let canRegexInput: HTMLInputElement | null = null;
let canRegexRow: HTMLElement | null = null;
let canDbcLine: HTMLElement | null = null;
// CAN export (spec §7.5): shares the dock's single-flight with parsing.
let canExportJob: StreamJob | undefined;
let canExportStatus: HTMLElement | null = null;
let canExportOwner: number | undefined;
let canExportCancelBtn: HTMLButtonElement | null = null;
let canExportBtns: HTMLButtonElement[] = [];
let canRunBtn: HTMLButtonElement | null = null;
let canHostEl: HTMLElement | null = null;
// filter inputs (per-active-doc view filter)
let canFields: CanFilterBar | null = null;
// TabStrip focuses the next document before onActivate runs. A pending
// input change on blur still belongs to the document displayed in the dock.
let canFieldKey: number | undefined;

const tabsEl = document.createElement("div");
tabsEl.id = "tabs";
tabsEl.append(followActions.root);
const statusEl = document.createElement("div");
statusEl.id = "status";

// Shell panels, populated by layout(); the update helpers guard on null so
// they are safe before layout() runs.
let sidebarEl: HTMLElement | null = null;
let sidebarListEl: HTMLElement | null = null;
let sidebarCountEl: HTMLElement | null = null;
let sidebarHandleEl: HTMLElement | null = null;
let inspectorEl: HTMLElement | null = null;
let inspectorDetails: InspectorDetails | null = null;
let inspectorGit: InspectorGit | null = null;
let inspectorHandleEl: HTMLElement | null = null;
let sidebarCollapsed = false;
let inspectorCollapsed = false;
// Narrow windows can temporarily show either rail. Changing window size
// must never overwrite the user's persisted full-width layout.
const compactWindow = window.matchMedia("(max-width: 879px)");
let compactPane: "sidebar" | "inspector" | null = null;

const tabs = new TabStrip(tabsEl, {
  beforeSwitch: id => navigation.remember(id),
  onActivate: (id) => {
    editors.get(id)?.revealRestoredCursor();
    aiPanel?.cancelPreparation("切换了文档，取样已取消，未发送");
    if (bookmarkDialog && bookmarkDialog.id !== id) bookmarkDialog.close();
    if (editBar && editBar.id !== id) editBar.close();
    if (replaceDialog && replaceDialog.id !== id) replaceDialog.close();
    document.getElementById("jump-panel")?.remove();
    if (extBarDocId !== null) hideExtBar(extBarDocId);
    const changed = modifiedDocs.get(id);
    if (changed) showExtBar(id, changed);
    queries?.activate(id);
    for (const [owner, panel] of alertPanels) panel.activate(owner === id);
    for (const [owner, bar] of logFindBars) bar.activate(owner === id);
    for (const [owner, bar] of editorFindBars) bar.activate(owner === id);
    timingDialog?.activate(id);
    pendingSourceLines.resume(id);
    if (parserOwner !== null && id !== parserOwner) clearParser("文档已切换，请重新解析");
    issues?.activate(id);
    tables?.activate(id);
    saveSession();
    if (id >= 0 && blfView) {
      invalidateCan(BLF_KEY);
      blfView = null; // switching to a real document leaves the BLF view
      canFilters.delete(BLF_KEY);
    }
    if (id < 0) status.clear();
    else syncStatus(id);
    refreshPanels();
  },
  onOrderChange: () => { refreshSidebar(); saveSession(); updateStartPage(); },
  onClose: (id) => void handleClose(id),
  onNew: () => void newDraft(),
  onDirtyChanged: (id, dirty) => {
    if (id === tabs.active()?.info.docId) status.setDirty(dirty);
  },
});
const navigation = new Navigation({
  active: () => tabs.active()?.info.docId,
  editor: id => editors.get(id),
  list: id => lists.get(id),
  enabled: () => (!restoringSession || startupInteracted) && !savingAll,
  label: id => [basenameOf(docStates.get(id)?.path ?? ""), tabs.context(id)].filter(Boolean).join(" · "),
  activate: id => {
    pendingSourceLines.delete(id);
    if (id !== tabs.active()?.info.docId) tabs.activate(id);
  },
  showLine: (id, line) => queries?.showSourceLine(id, line),
  notify: toastMsg,
});
const status = new Statusbar(statusEl, {
  onEncoding: (label) => void changeEncoding(label),
  onJump: openJumpPrompt,
  onEol: (eol) => {
    const a = tabs.active();
    const handle = a && editors.get(a.info.docId);
    if (a && handle) {
      handle.setEol(eol.toUpperCase());
      docStates.get(a.info.docId)!.eol = eol.toUpperCase();
      tabs.refreshDirty(a.info.docId);
    }
  },
  onMode: (mode) => {
    const a = tabs.active();
    if (a) applyMode(a.info.docId, mode);
  },
  onFollow: (on) => setFollow(on),
  onStopMonitor: () => void toggleMonitor(),
  onAlerts: toggleAlertPanel,
});

// Status bar: right-click copies the current document's shell-visible state.
// <select> keeps its native menu (the dropdown itself is the control).
statusEl.addEventListener("contextmenu", (e) => {
  const target = e.target as Element | null;
  if (target?.closest("select, input")) return;
  e.preventDefault();
  e.stopPropagation();
  const a = tabs.active();
  const ds = a ? docStates.get(a.info.docId) : undefined;
  const valueOf = (cls: string): string =>
    (statusEl.querySelector(`select.${cls}`) as HTMLSelectElement | null)?.value ?? "";
  const position = status.positionText();
  const pos = statusEl.querySelector(".doc-pos")?.textContent ?? "";
  const summary = [
    valueOf("encoding") && `编码 ${valueOf("encoding")}`,
    valueOf("eol") && `行尾 ${valueOf("eol")}`,
    valueOf("mode") && `语法 ${valueOf("mode")}`,
    pos,
  ]
    .filter(Boolean)
    .join(" · ");
  const rows: CtxRow[] = [
    {
      label: "复制文件路径",
      disabled: !ds || isDraft(ds.path),
      run: () => copyText(ds?.path ?? "", "已复制路径"),
    },
    {
      label: "复制状态摘要",
      disabled: !summary,
      run: () => copyText(summary, "已复制状态摘要"),
    },
    {
      label: "复制光标位置",
      disabled: !position,
      run: () => copyText(position, "已复制光标位置"),
    },
    "sep",
    { label: "全部命令…", hint: "Ctrl+Shift+P", run: () => openPalette() },
  ];
  showContextMenu(e.clientX, e.clientY, rows, "状态栏");
});

function layout(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.textContent = "";

  const bar = document.createElement("div");
  bar.className = "appbar";
  // Toolbar — with `decorations:false` this doubles as the window titlebar:
  // app name + actions on the left, a draggable filler, window buttons on the
  // right (buttons are only revealed when running under Tauri — see detectChrome).
  const appName = document.createElement("span");
  appName.className = "app-name";
  appName.textContent = "LogLume";

  // Toolbar hierarchy: NoteLume's Windows bar is app name + icon-only category
  // buttons + spacer + window controls, with no dividers between groups. Labels
  // live in tooltips/aria-labels so the bar stays a strip of 26px ghost icons.
  // macOS: the native application menu (menu.rs) already covers every action
  // below, so the bar degrades to app name + drag region + window buttons.
  const primary = document.createElement("div");
  primary.className = "appbar-group";
  // Industrial features (CAN / MF4 / plugin parsing) live behind one dropdown
  // so the bar stays generic-only: open / query / view / script. The trigger
  // stays icon-only like NoteLume's menubar, with the label in its tooltip.
  const menuBtn = mkBtn("", "工控工具（报文 / 测量 / 解析）", () => toggleAppMenu(menuBtn, industrialRows()), "i-menu");
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!menuEl) toggleAppMenu(menuBtn, industrialRows(), e.key === "ArrowUp");
    }
  });
  aiBtn = mkBtn("", "AI 助手（默认关闭）", () => toggleAiPanel(), "i-spark");
  const viewerBtn = mkBtn("", "查看 xlsx / docx / pdf 文档", () => void openViewerFile(), "i-doc");
  const scriptBtn = mkBtn("", "打开脚本管理器（QuickJS 逐行变换）", () => openScriptManager(), "i-script");
  for (const button of [viewerBtn, scriptBtn, aiBtn]) button.classList.add("appbar-extra");
  primary.append(
    mkBtn("", "打开文件（Ctrl+O）", () => void openFile(), "i-open"),
    mkBtn("", "保存（Ctrl+S）", () => void saveActive(), "i-save"),
    mkBtn("", "行过滤 / 高亮命中", () => openQueryPanel(), "i-search"),
    viewerBtn,
    // Scripts are a general per-line transform, not an industrial tool, so they
    // keep a direct button instead of a submenu (one extra hop for a daily use).
    scriptBtn,
    aiBtn,
    menuBtn,
  );
  const toggles = document.createElement("div");
  toggles.className = "appbar-group";
  toggles.append(
    mkBtn("", "显示 / 隐藏侧栏", () => toggleSidebar(), "i-sidebar"),
    mkBtn("", "显示 / 隐藏文档信息栏", () => toggleInspector(), "i-info"),
    mkBtn("", "切换主题（浅色 / 暗黑 / 吸血鬼 / 跟随系统）", () => theme.cycle(), "i-theme"),
  );
  if (isMacTauri()) {
    bar.append(appName);
  } else {
    bar.append(appName, primary, toggles);
  }

  const drag = document.createElement("div");
  drag.className = "titlebar-drag";
  drag.setAttribute("data-tauri-drag-region", "");

  // Windows-style controls only on the frameless Windows/Linux shells; macOS
  // keeps the native traffic lights (tauri.macos.conf.json: Overlay titlebar).
  if (isMacTauri()) {
    bar.append(drag);
  } else {
    const winBtns = document.createElement("div");
    winBtns.className = "win-btns";
    winBtns.append(
      mkWinBtn("i-win-min", "最小化", () => winAction("min")),
      mkWinBtn("i-win-max", "最大化 / 还原", () => winAction("max")),
      mkWinBtn("i-win-close", "关闭", () => winAction("close"), "close"),
    );
    bar.append(drag, winBtns);
  }

  // Left sidebar: the set of open documents (live from the tab strip).
  const aside = document.createElement("aside");
  aside.className = "sidebar";
  sidebarEl = aside;
  const asideTitle = document.createElement("div");
  asideTitle.className = "panel-title";
  asideTitle.append(document.createTextNode("已打开文档"));
  sidebarCountEl = document.createElement("span");
  sidebarCountEl.className = "count";
  asideTitle.append(sidebarCountEl);
  sidebarListEl = document.createElement("div");
  sidebarListEl.className = "side-list";
  const recoveryOption = document.createElement("label");
  recoveryOption.className = "side-option";
  recoveryChk = document.createElement("input");
  recoveryChk.type = "checkbox";
  recoveryChk.id = "recovery-enabled";
  recoveryChk.checked = true;
  recoveryChk.addEventListener("change", () => void onRecoveryToggle(recoveryChk!.checked));
  recoveryOption.append(recoveryChk, document.createTextNode("崩溃恢复"));
  // A shortcut-free entry: the palette itself may be unbound/cleared.
  const keymapBtn = mkBtn("快捷键设置…", "自定义快捷键", () => openKeymapSettings());
  keymapBtn.className = "side-action";
  const sideFoot = document.createElement("div");
  sideFoot.className = "side-foot";
  sideFoot.append(recoveryOption, keymapBtn);
  aside.append(asideTitle, sidebarListEl, sideFoot);

  // Right inspector: metadata for the active document + the ⚠ detail.
  const insp = document.createElement("aside");
  insp.className = "inspector";
  inspectorEl = insp;
  const inspTitle = document.createElement("div");
  inspTitle.className = "panel-title";
  inspTitle.textContent = "文档信息";
  const scroll = document.createElement("div");
  scroll.className = "insp-body";
  inspectorDetails = new InspectorDetails(buildTagBlock, summary => copyText(summary, "已复制文档属性"));
  inspectorGit = new InspectorGit({
    toast: toastMsg,
    error: reportError,
    dirtyDocs: () => tabs.list().filter(t => editors.get(t.docId)?.isDirty()).map(t => t.docId),
    openFile: async (path, line) => {
      if (!await openPath(path)) return;
      const id = tabs.active()?.info.docId;
      if (id === undefined) return;
      const editor = editors.get(id);
      if (line && !editor?.isDirty()) locateRecord(id, line);
      else editor?.focus();
    },
  });
  scroll.append(inspectorDetails.root, inspectorGit.root);
  insp.append(inspTitle, scroll);

  const center = document.createElement("div");
  center.className = "center";
  const panel = document.createElement("div");
  panel.id = "search-panel";
  panel.className = "search-panel";
  panel.style.display = "none";
  const tableDock = document.createElement("div");
  tableDock.id = "table-dock";
  tableDock.hidden = true;
  const issueDock = document.createElement("div");
  issueDock.id = "issue-dock";
  issueDock.hidden = true;
  center.append(tabsEl, panel, buildCanDock(), buildMf4Dock(), buildParserDock(), buildViewerDock(), tableDock, issueDock);

  sidebarHandleEl = document.createElement("div");
  sidebarHandleEl.className = "pane-resizer";
  inspectorHandleEl = document.createElement("div");
  inspectorHandleEl.className = "pane-resizer";
  makeResizable(aside, sidebarHandleEl, {
    min: MIN_SIDEBAR,
    max: MAX_SIDEBAR,
    storageKey: "lumelog.ui.sidebar.w",
    edge: "left",
    collapsed: () => sidebarCollapsed,
  });
  makeResizable(insp, inspectorHandleEl, {
    min: MIN_INSPECTOR,
    max: MAX_INSPECTOR,
    storageKey: "lumelog.ui.inspector.w",
    edge: "right",
    collapsed: () => inspectorCollapsed,
  });

  const workspace = document.createElement("div");
  workspace.className = "workspace";
  aiPanel = new AiPanel({
    getConfig: () => aiConfig,
    openSettings: () => openAiSettings(),
    runScenario: (kind, note) => void runAiScenario(kind, note),
  });
  // AI is a section of the existing inspector (NoteLume parity): same column,
  // same width/resizer, below the document metadata.
  insp.append(aiPanel.root);
  workspace.append(aside, sidebarHandleEl, center, inspectorHandleEl, insp);

  const toast = document.createElement("div");
  toast.id = "toast";
  toast.className = "toast";

  sidebarCollapsed = loadFlag("lumelog.ui.sidebar", false);
  inspectorCollapsed = loadFlag("lumelog.ui.inspector", false);
  compactWindow.addEventListener("change", () => {
    compactPane = null;
    updatePaneVisibility();
  });
  updatePaneVisibility();

  root.append(bar, workspace, statusEl, toast, dropOverlay());
  refreshPanels();
}

/** Build an inline SVG icon from the sprite in index.html. */
function icon(id: string): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(NS, "use");
  use.setAttribute("href", "#" + id);
  svg.append(use);
  return svg;
}

function mkBtn(
  label: string,
  title: string,
  on: () => void,
  iconId?: string,
): HTMLButtonElement {
  const b = document.createElement("button");
  if (iconId) b.append(icon(iconId));
  if (label) b.append(document.createTextNode(label));
  else if (iconId) {
    b.classList.add("icon-only");
    if (title) b.setAttribute("aria-label", title);
  }
  if (title) b.title = title;
  b.addEventListener("click", on);
  return b;
}

function mkWinBtn(
  iconId: string,
  title: string,
  on: () => void,
  extra = "",
): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = "win-btn" + (extra ? " " + extra : "");
  b.append(icon(iconId));
  b.title = title;
  b.setAttribute("aria-label", title);
  b.addEventListener("click", on);
  return b;
}

// ---- Appbar dropdown (industrial tools) -------------------------------------
// NoteLume ships no dropdown of its own, so this is derived from its floating
// layers: --bg fill, 1px --border, --r-md radius, --shadow-2, 26px item rows
// with --hover, 1px --border separators, and a right-aligned muted hint slot.
// Keyboard is explicit (↑/↓/Home/End/Enter/Esc) because it is not a <select>.

type MenuRow = { label: string; hint?: string; run: () => void } | "sep";
let menuEl: HTMLElement | null = null;
let menuAnchor: HTMLButtonElement | null = null;

/** The industrial groups: 报文 (CAN) → 测量 (MF4) → 插件解析. */
function industrialRows(): MenuRow[] {
  const extra: MenuRow[] = window.matchMedia("(max-width: 414px)").matches ? [
    { label: "查看 xlsx / docx / pdf 文档", run: () => void openViewerFile() },
    { label: "打开脚本管理器", run: () => openScriptManager() },
    { label: "AI 助手", run: () => toggleAiPanel() },
    "sep",
  ] : [];
  return [
    ...extra,
    {
      label: canDockVisible ? "隐藏报文面板" : "报文面板（过滤 / 导出）",
      run: () => toggleCanDock(),
    },
    { label: "CAN 正则试跑与规则…", run: () => void editCanPattern() },
    { label: "CAN 趋势图…", run: openCurrentTrace },
    { label: "CAN 周期检查…", hint: "日志 / BLF", run: () => void openTiming() },
    { label: "CAN 信号越界检查…", hint: "DBC", run: () => void openTiming(true) },
    { label: "打开 BLF…", run: () => void openBlfFile() },
    { label: "导入 DBC…", run: () => void importDbc() },
    { label: "DBC 浏览器与导入告警…", run: () => void browseDbc() },
    { label: "解析当前文档为报文", run: () => void onCanRunClick() },
    { label: "识别选中为报文", run: () => void decodeSelection() },
    { label: "导出报文 CSV…", run: () => void onCanExport("csv") },
    { label: "导出报文 JSONL…", run: () => void onCanExport("jsonl") },
    "sep",
    { label: "打开 MF4 测量文件…", run: () => void openMf4File() },
    { label: "打开并监控日志…", hint: "实时跟随", run: () => void openFile(true) },
    { label: monitorTitle(monitoring()), run: () => void toggleMonitor() },
    { label: "日志实时提醒…", hint: "关键词 / 错误", run: () => void openAlerts() },
    { label: "日志监控总览…", hint: "跨文件", run: () => void openMonitorOverview() },
    "sep",
    { label: "分隔符表格…", hint: "CSV / TSV", run: () => void openTable() },
    { label: "离线错误汇总…", hint: "告警 / 错误", run: () => void openIssues() },
    {
      label: parserDockVisible ? "隐藏解析面板" : "日志和插件解析为表格…", hint: "JSONL / 正则",
      run: () => toggleParserDock(),
    },
    { label: "自定义正则解析为表格…", hint: "试跑 / 规则", run: openRegexParser },
    { label: "重载解析插件", run: () => void loadParserPlugins(true) },
    { label: "图片转文字…", hint: "本地 OCR", run: () => void openImageOcr() },
    "sep",
    { label: "全部命令…", hint: "Ctrl+Shift+P", run: () => openPalette() },
  ];
}

function closeAppMenu(refocus = false): void {
  if (!menuEl) return;
  menuEl.remove();
  menuEl = null;
  if (menuAnchor) {
    menuAnchor.setAttribute("aria-expanded", "false");
    if (refocus) menuAnchor.focus();
    menuAnchor = null;
  }
  document.removeEventListener("mousedown", onMenuOutside, true);
  window.removeEventListener("resize", onMenuDismiss);
}

function onMenuDismiss(): void {
  closeAppMenu();
}

function onMenuOutside(e: MouseEvent): void {
  const t = e.target as Node | null;
  if (!t) return;
  if (menuEl && !menuEl.contains(t) && !(menuAnchor && menuAnchor.contains(t))) {
    closeAppMenu();
  }
}

function toggleAppMenu(anchor: HTMLButtonElement, rows: MenuRow[], last = false): void {
  if (menuEl) {
    const same = menuAnchor === anchor;
    closeAppMenu();
    if (same) return;
  }
  const menu = document.createElement("div");
  menu.id = "app-menu";
  menu.className = "app-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "工控工具");
  const items: HTMLButtonElement[] = [];
  for (const row of rows) {
    if (row === "sep") {
      const s = document.createElement("div");
      s.className = "menu-sep";
      s.setAttribute("role", "separator");
      menu.append(s);
      continue;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.className = "menu-item";
    b.setAttribute("role", "menuitem");
    b.tabIndex = -1;
    const label = document.createElement("span");
    label.className = "menu-label";
    label.textContent = row.label;
    b.append(label);
    if (row.hint) {
      const hint = document.createElement("span");
      hint.className = "menu-hint";
      hint.textContent = row.hint;
      b.append(hint);
    }
    b.addEventListener("click", () => {
      closeAppMenu();
      row.run();
    });
    items.push(b);
    menu.append(b);
  }
  menu.addEventListener("keydown", (e) => {
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeAppMenu(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(at + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      closeAppMenu();
    }
  });
  menu.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus on items

  document.getElementById("app")?.append(menu);
  const r = anchor.getBoundingClientRect();
  const top = Math.max(8, r.bottom + 4);
  menu.style.maxHeight = Math.max(0, window.innerHeight - top - 8) + "px";
  const left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menuEl = menu;
  menuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  document.addEventListener("mousedown", onMenuOutside, true);
  window.addEventListener("resize", onMenuDismiss);
  items[last ? items.length - 1 : 0]?.focus();
}

/** Drive the frameless window; guarded so a plain-browser `vite dev` (no Tauri
 *  host, `getCurrentWindow()` throws) degrades to a toast instead of a crash. */
function winAction(kind: "min" | "max" | "close"): void {
  try {
    const w = getCurrentWindow();
    void (kind === "min" ? w.minimize() : kind === "max" ? w.toggleMaximize() : w.close());
  } catch {
    toastMsg("窗口控制不可用（非 Tauri 环境）");
  }
}

/** Reveal the custom window buttons only under a real Tauri host, and tag the
 *  platform so CSS can tune the titlebar chrome. */
function detectChrome(): void {
  const el = document.documentElement;
  const inTauri =
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ ===
    "object";
  if (inTauri) el.classList.add("has-custom-titlebar");
  const ua = navigator.userAgent;
  const plat = ua.includes("Windows")
    ? "windows"
    : ua.includes("Mac")
      ? "mac"
      : ua.includes("Linux")
        ? "linux"
        : "";
  if (plat) el.dataset.tauriPlatform = plat;
}

/** True only under a real Tauri host on macOS, where the native application
 *  menu (Rust menu.rs) replaces the in-window toolbar buttons. */
function isMacTauri(): boolean {
  const inTauri =
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ ===
    "object";
  return inTauri && /Mac/.test(navigator.userAgent);
}

function inspectorVisible(): boolean {
  return compactWindow.matches ? compactPane === "inspector" : !inspectorCollapsed;
}

function updatePaneVisibility(): void {
  const small = compactWindow.matches;
  const left = small ? compactPane === "sidebar" : !sidebarCollapsed;
  const right = inspectorVisible();
  sidebarEl?.classList.toggle("collapsed", !left);
  inspectorEl?.classList.toggle("collapsed", !right);
  inspectorGit?.setVisible(right);
  if (sidebarHandleEl) sidebarHandleEl.style.display = left && !small ? "" : "none";
  if (inspectorHandleEl) inspectorHandleEl.style.display = right && !small ? "" : "none";
}

function toggleSidebar(): void {
  if (compactWindow.matches) compactPane = compactPane === "sidebar" ? null : "sidebar";
  else {
    sidebarCollapsed = !sidebarCollapsed;
    storeFlag("lumelog.ui.sidebar", sidebarCollapsed);
  }
  updatePaneVisibility();
}

function toggleInspector(): void {
  if (compactWindow.matches) compactPane = compactPane === "inspector" ? null : "inspector";
  else {
    inspectorCollapsed = !inspectorCollapsed;
    storeFlag("lumelog.ui.inspector", inspectorCollapsed);
  }
  updatePaneVisibility();
}

function basenameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Rebuild the sidebar's open-document list from the live tab strip. */
function refreshSidebar(): void {
  const list = sidebarListEl;
  if (!list) return;
  list.textContent = "";
  const infos = tabs.list();
  if (sidebarCountEl) sidebarCountEl.textContent = infos.length ? String(infos.length) : "";
  const activeId = tabs.active()?.info.docId ?? null;
  if (infos.length === 0) {
    const empty = document.createElement("div");
    empty.className = "insp-empty";
    empty.textContent = "尚无打开的文档";
    list.append(empty);
    return;
  }
  for (const info of infos) {
    const row = document.createElement("div");
    row.className = "side-item";
    row.dataset.docId = String(info.docId);
    row.title = documentTitle(info.path);
    if (info.docId === activeId) row.classList.add("active");
    const enc = docStates.get(info.docId)?.encoding;
    if (enc) {
      const m = document.createElement("span");
      m.className = "side-meta";
      m.textContent = enc;
      row.append(m);
    }
    const label = document.createElement("span");
    label.className = "side-name";
    label.textContent = basenameOf(info.path);
    const context = tabs.context(info.docId);
    if (context) {
      const dir = document.createElement("span");
      dir.className = "side-dir";
      dir.textContent = context;
      label.append(dir);
    }
    row.append(label);
    row.addEventListener("click", () => tabs.activate(info.docId));
    list.append(row);
  }
}

// ---- Context menus (NoteLume `.cv-menu` parity) -----------------------------
// One document-level listener decides the menu by region. Areas that own a
// custom menu preventDefault in the same handler; everything else suppresses
// the WebView2 native menu without opening our own (NoteLume's global fallback).

let contextMenusInstalled = false;

function copyText(text: string, okMsg?: string): void {
  void navigator.clipboard
    .writeText(text)
    .then(() => {
      if (okMsg) toastMsg(okMsg);
    })
    .catch(() => toastMsg("复制失败：剪贴板不可用"));
}

function docPathOf(docId: number): string | null {
  const info = tabs.list().find((t) => t.docId === docId);
  const path = info?.path ?? docStates.get(docId)?.path;
  return path && !isDraft(path) ? path : null;
}

function revealDocPath(path: string | null): void {
  if (!path) {
    toastMsg("这个文档没有可显示的路径");
    return;
  }
  void revealInFolder(path).catch(reportError);
}

function closeOtherDocs(keep: number): void {
  void requestCloseDocuments(tabs.list().map((t) => t.docId).filter((id) => id !== keep));
}

function closeAllDocs(): void {
  void requestCloseDocuments(tabs.list().map((t) => t.docId));
}

function aiMenuItems(isLog: boolean, canExplain: boolean): CtxRow[] {
  const rows: CtxRow[] = [
    {
      label: isLog ? "解释选中行" : "解释选中内容",
      icon: "i-spark",
      disabled: !canExplain,
      run: () => void runAiScenario("explain"),
    },
  ];
  if (isLog) {
    rows.push(
      { label: "归纳错误模式", icon: "i-spark", run: () => void runAiScenario("errors") },
      { label: "总结查询结果", icon: "i-spark", run: () => void runAiScenario("query") },
    );
  }
  rows.push("sep", { label: "AI 设置…", run: () => openAiSettings() });
  return rows;
}

function openEditorContextMenu(e: MouseEvent, handle: EditorHandle): void {
  const view = handle.view;
  const contextPos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  const contextLine = contextPos === null ? undefined : view.state.doc.lineAt(contextPos).number;
  const hasSel = !view.state.selection.main.empty;
  const logDoc = isLogDocument(tabs.active()?.info.path ?? null);
  const rows: CtxRow[] = [
    ...handle.clipboardRows(() => activeEditor() === handle, toastMsg),
    "sep",
    { label: "查找 / 替换…", hint: "Ctrl+F", icon: "i-search", run: () => openDocumentFind() },
    { label: "替换预览…", hint: keymapState.bindings["replace-preview"], run: () => void openReplacePreview() },
    { label: "文件对比…", hint: keymapState.bindings.compare, run: () => void openCompare() },
    { label: hasSel ? "用选中文字查询整行" : "打开行查询", icon: "i-search", run: () => {
      const { from, to } = view.state.selection.main;
      openQueryPanel(to - from <= 32_768 ? singleLineSelection(view.state.sliceDoc(from, to)) : undefined);
    } },
    { label: hasSel ? "在文件中查找所选文字…" : "在文件中查找…", hint: keymapState.bindings.fif, run: () => {
      const { from, to } = view.state.selection.main;
      openFindInFiles(to - from <= 32_768 ? singleLineSelection(view.state.sliceDoc(from, to)) : undefined);
    } },
    "sep",
    {
      label: "行操作",
      icon: "i-sort",
      items: [
        { label: "行操作预览…", run: () => previewLines(handle) },
        "sep",
        { label: "排序（升序）", run: () => handle.lineOp("sort-asc") },
        { label: "排序（降序）", run: () => handle.lineOp("sort-desc") },
        { label: "自然排序（升序）", run: () => handle.lineOp("sort-natural-asc") },
        { label: "自然排序（降序）", run: () => handle.lineOp("sort-natural-desc") },
        { label: "数值排序（升序）", run: () => handle.lineOp("sort-number-asc") },
        { label: "数值排序（降序）", run: () => handle.lineOp("sort-number-desc") },
        "sep",
        { label: "去重", run: () => handle.lineOp("dedupe") },
        { label: "连续行去重", run: () => handle.lineOp("dedupe-adjacent") },
        { label: "反转", run: () => handle.lineOp("reverse") },
        "sep",
        { label: "转大写", run: () => handle.lineOp("upper") },
        { label: "转小写", run: () => handle.lineOp("lower") },
        { label: "Trim 首尾空格", run: () => handle.lineOp("trim") },
        { label: "删除空行", run: () => handle.lineOp("drop-empty") },
        { label: "合并为一行", run: () => handle.lineOp("join") },
        "sep",
        { label: "全部行操作…", run: () => chooseLines(handle) },
      ],
    },
    {
      label: "格式化",
      icon: "i-format",
      items: [
        { label: "JSON：格式化", run: () => applyFormatter("json") },
        { label: "JSON：压缩", run: () => applyFormatter("json-min") },
        { label: "JSON：校验并定位错误", run: () => applyFormatter("json-check") },
        { label: "JSON Lines：逐行压缩", run: () => applyFormatter("jsonl-min") },
        { label: "JSON Lines：逐行校验并定位错误", run: () => applyFormatter("jsonl-check") },
        { label: "XML：格式化", run: () => applyFormatter("xml") },
        { label: "XML：校验并定位错误", run: () => applyFormatter("xml-check") },
        { label: "SQL：排版", run: () => applyFormatter("sql") },
      ],
    },
    navigationMenu(),
    bookmarkMenu(handle, contextLine),
    {
      label: "AI",
      icon: "i-spark",
      items: aiMenuItems(logDoc, hasSel),
    },
    "sep",
    {
      label: "视图",
      icon: "i-sidebar",
      items: [
        { label: "切换自动换行", checked: editorWrapOn, run: () => toggleEditorWrap() },
        { label: "放大字体", run: () => handle.zoomFont(1) },
        { label: "缩小字体", run: () => handle.zoomFont(-1) },
        { label: "重置字体", run: () => handle.fontReset() },
      ],
    },
  ];
  showContextMenu(e.clientX, e.clientY, rows);
}

interface SelectedRecords {
  name: string;
  selection: RecordSelection;
  count: number;
}

function recordSnapshot(docId: number, ranges: [number, number][], count: number): SelectedRecords | null {
  const ds = docStates.get(docId);
  if (!ds) return null;
  return {
    name: basenameOf(ds.path), count,
    selection: { docId, revision: ds.revision, encoding: ds.encoding, ranges },
  };
}

function listSnapshot(list: ListView): SelectedRecords | null {
  const sel = list.selectionRanges();
  if (sel && !sel.ranges) toastMsg("选区超过 10 万个分散区间，请缩小范围或使用查询面板导出");
  return sel?.ranges ? recordSnapshot(list.docId, sel.ranges, sel.count) : null;
}

async function recordAction(
  job: SelectedRecords | null, action: "copy" | "numbered" | "extract" | "export" | "inspect",
): Promise<void> {
  if (!job) return;
  const { selection, name, count } = job;
  try {
    if (action === "copy" || action === "numbered") {
      copyText(await docSelectionText(selection, action === "numbered"), `已复制 ${count.toLocaleString()} 行`);
      return;
    }
    const { recordName, saveRecords, showRecord } = await import("./recordview");
    if (action === "inspect") showRecord(selection, name);
    else if (action === "export") {
      const message = await saveRecords(selection, name);
      if (message) toastMsg(message);
    } else {
      const text = await docSelectionText(selection, false);
      await newDraft(text, recordName(name, selection));
    }
  } catch (err) { reportError(err); }
}

function openListContextMenu(e: MouseEvent, list: ListView, docId: number): void {
  const row = (e.target as Element).closest<HTMLElement>(".list-row");
  const line = row?.dataset.line !== undefined ? Number(row.dataset.line) : null;
  const cur = list.selectedLines();
  if (line !== null && (!cur || line < cur.from || line > cur.to)) list.selectLine(line);
  const sel = listSnapshot(list);
  const target = line ?? sel?.selection.ranges[0][0];
  const one = target !== undefined ? recordSnapshot(docId, [[target, target]], 1) : null;
  const logDoc = isLogDocument(docStates.get(docId)?.path ?? null);
  const followOn = followStates.get(docId)?.on === true;
  const text = window.getSelection();
  const selectedText = text && list.root.contains(text.anchorNode) ? text.toString() : "";
  const rows: CtxRow[] = [
    ...(selectedText ? [{ label: "复制选中文字", icon: "i-copy", run: () => copyText(selectedText, "已复制") }] : []),
    {
      label: sel && sel.count > 1 ? `复制选中行（${sel.count.toLocaleString()} 行）` : "复制该行",
      icon: "i-copy", hint: "Ctrl+C", disabled: !sel, run: () => void recordAction(sel, "copy"),
    },
    {
      label: "复制行号 + 内容", hint: "Ctrl+Shift+C", icon: "i-copy", disabled: !sel,
      run: () => void recordAction(sel, "numbered"),
    },
    {
      label: "查看完整行", hint: "Enter", disabled: !one,
      run: () => void recordAction(one, "inspect"),
    },
    {
      label: "提取选中行到新文档", disabled: !sel,
      run: () => void recordAction(sel, "extract"),
    },
    {
      label: "导出选中行…", icon: "i-save", disabled: !sel,
      run: () => void recordAction(sel, "export"),
    },
    "sep",
    navigationMenu(),
    bookmarkMenu(list, target === undefined ? undefined : target + 1),
    {
      label: "AI",
      icon: "i-spark",
      items: aiMenuItems(logDoc, !!sel),
    },
    "sep",
    { label: selectedText ? "在日志中查找所选文字…" : "在当前日志中查找…", hint: "Ctrl+F", icon: "i-search", run: () => openDocumentFind(singleLineSelection(selectedText)) },
    { label: "在文件中查找…", hint: keymapState.bindings.fif, run: () => openFindInFiles(singleLineSelection(selectedText)) },
    { label: singleLineSelection(selectedText) ? "用选中文字查询整行" : "打开行查询", icon: "i-search", run: () => openQueryPanel(singleLineSelection(selectedText)) },
    {
      label: "跟随尾部",
      icon: "i-follow",
      checked: followOn,
      run: () => setFollow(!followOn),
    },
    { label: monitorTitle(monitoring(docId)), run: () => void toggleMonitor(docId) },
    { label: singleLineSelection(selectedText) ? "用选中文字设置实时提醒…" : "日志实时提醒…",
      run: () => void openAlerts(singleLineSelection(selectedText)) },
  ];
  showContextMenu(e.clientX, e.clientY, rows);
}

function openTableContextMenu(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const signalCell = target.closest(".can-signals td") as HTMLElement | null;
  const row = target.closest(".can-row") as HTMLElement | null;
  const cell = target.closest(".can-cell") as HTMLElement | null;
  if (!row && !signalCell) return;
  const viewer = !!row?.closest("#viewer-dock");
  const cellText = signalCell?.textContent ?? (viewer ? cell?.title : cell?.textContent) ?? "";
  const rowText = signalCell
    ? Array.from(signalCell.parentElement?.querySelectorAll("td") ?? [])
        .map((td) => td.textContent ?? "")
        .join("\t")
    : Array.from(row?.querySelectorAll(".can-cell") ?? [])
        .map((c) => viewer ? (c as HTMLElement).title : c.textContent ?? "")
        .join("\t");
  const first = row?.querySelector(".can-cell")?.textContent ?? "";
  const lineNumber = Number(row?.dataset.lineNumber ?? first);
  const isFrame = !!row?.closest(".can-frames");
  const summary = row?.dataset.summary === "true";
  const rows: CtxRow[] = [
    {
      label: "复制单元格",
      icon: "i-copy",
      disabled: cellText === "",
      run: () => copyText(cellText, "已复制单元格"),
    },
    {
      label: "复制整行",
      icon: "i-copy",
      disabled: rowText === "",
      run: () => copyText(rowText, "已复制整行"),
    },
  ];
  if (signalCell && canPanel) rows.push("sep", ...canPanel.signalActions(signalCell));
  if (!viewer && !signalCell) rows.push("sep", {
    label: "在日志中定位",
    icon: "i-target",
    disabled: !row || summary || !Number.isInteger(lineNumber) || blfView !== null,
    run: () => revealSourceLine(lineNumber),
  });
  if (isFrame && row) {
    const index = Number(row.dataset.frameIndex);
    if (canPanel) rows.push(...canPanel.groupActions(index));
  }
  showContextMenu(e.clientX, e.clientY, rows);
}

function openMf4ContextMenu(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const td = target.closest(".mf4-table-el td") as HTMLTableCellElement | null;
  if (!td) return;
  const tr = td.parentElement as HTMLTableRowElement | null;
  const cellText = td.textContent ?? "";
  const rowText = tr ? Array.from(tr.cells).map((c) => c.textContent ?? "").join("\t") : "";
  const rows: CtxRow[] = [
    { label: "复制单元格", icon: "i-copy", run: () => copyText(cellText, "已复制单元格") },
    { label: "复制整行", icon: "i-copy", run: () => copyText(rowText, "已复制整行") },
  ];
  showContextMenu(e.clientX, e.clientY, rows);
}

function reopenItem(): CtxRow {
  return {
    label: "重新打开关闭的标签", hint: keymapState.bindings.reopen,
    disabled: !closedFiles.last, run: () => void reopenTab(),
  };
}

function openTabContextMenu(e: MouseEvent, side = false): void {
  const target = (e.target as Element).closest<HTMLElement>(side ? ".side-item" : ".tab");
  const docId = Number(target?.dataset.docId);
  const path = docPathOf(docId);
  const order = tabs.list().map(t => t.docId);
  const index = order.indexOf(docId);
  if (index < 0) return;
  const right = order.slice(index + 1);
  const rows: CtxRow[] = [];
  if (side) rows.push({ label: "切换到该文档", icon: "i-doc", run: () => tabs.activate(docId) }, "sep");
  rows.push(
    { label: "保存", disabled: !editors.has(docId), run: () => void saveDocument(docId) },
    { label: "另存为…", disabled: !editors.has(docId), run: () => void saveDocument(docId, true) },
    { label: tabs.active()?.info.docId === docId ? "文件对比…" : "与当前文档对比…",
      hint: keymapState.bindings.compare, run: () => void openCompare(docId) },
    { label: monitorTitle(monitoring(docId)), disabled: !path, icon: "i-follow", run: () => {
      tabs.activate(docId);
      void toggleMonitor(docId);
    } },
    { label: "从磁盘重新加载", disabled: !path, run: () => {
      tabs.activate(docId);
      reloadActive();
    } },
    "sep",
    { label: "关闭", icon: "i-close", run: () => tabs.requestClose(docId) },
    { label: "关闭右侧", disabled: !right.length, run: () => void requestCloseDocuments(right) },
    reopenItem(),
    { label: "关闭其他", disabled: order.length < 2, run: () => closeOtherDocs(docId) },
    { label: "关闭全部", run: closeAllDocs },
    { label: "移动标签", disabled: order.length < 2, items: [
      { label: "移到最左侧", disabled: index === 0, run: () => tabs.moveTo(docId, 0) },
      { label: "向左移动", disabled: index === 0, run: () => tabs.moveTo(docId, index - 1) },
      { label: "向右移动", disabled: !right.length, run: () => tabs.moveTo(docId, index + 1) },
      { label: "移到最右侧", disabled: !right.length, run: () => tabs.moveTo(docId, order.length - 1) },
    ] },
    "sep",
    pinFileRow(path),
    { label: "复制路径", icon: "i-copy", disabled: !path, run: () => path && copyText(path, "已复制路径") },
    { label: "复制文件名", disabled: !path, run: () => path && copyText(basenameOf(path), "已复制文件名") },
    { label: "在文件管理器中显示", icon: "i-external", disabled: !path, run: () => revealDocPath(path) },
    "sep",
    { label: "全部命令…", hint: keymapState.bindings.palette, run: () => openPalette() },
  );
  showContextMenu(e.clientX, e.clientY, rows);
}

function installContextMenus(): void {
  if (contextMenusInstalled) return;
  contextMenusInstalled = true;
  document.addEventListener("contextmenu", (e) => {
    const target = e.target;
    if (!(target instanceof Element) || target.closest("dialog[open]")) return;
    closeAppMenu();
    // A search or replace field can live inside the editor's own DOM.
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      const rows = fieldClipboardRows(target, toastMsg);
      if (rows) {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, rows, "输入框");
      }
      return;
    }
    if (target.closest(".cm-editor")) {
      e.preventDefault();
      const handle = activeEditor();
      if (handle) openEditorContextMenu(e, handle);
      return;
    }
    if (target.closest(".listview")) {
      e.preventDefault();
      const a = tabs.active();
      const list = a ? lists.get(a.info.docId) : undefined;
      if (a && list) openListContextMenu(e, list, a.info.docId);
      return;
    }
    if (target.closest(".canpanel")) {
      e.preventDefault();
      openTableContextMenu(e);
      return;
    }
    if (target.closest(".mf4-table-el")) {
      e.preventDefault();
      openMf4ContextMenu(e);
      return;
    }
    if (target.closest(".pdf-page-wrap")) {
      e.preventDefault();
      const selected = window.getSelection()?.toString() ?? "";
      showContextMenu(e.clientX, e.clientY, [
        {
          label: "复制选中文本",
          icon: "i-copy",
          disabled: selected.trim() === "",
          run: () => copyText(selected, "已复制"),
        },
      ]);
      return;
    }
    if (target.closest(".tab")) {
      e.preventDefault();
      openTabContextMenu(e);
      return;
    }
    if (target.closest(".tabbar")) {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, [
        { label: "新建文档", hint: keymapState.bindings.new, run: () => void newDraft() },
        { label: "快速打开…", hint: keymapState.bindings["quick-open"], run: () => void quickOpen() },
        reopenItem(),
      ], "标签栏");
      return;
    }
    if (target.closest(".side-item")) {
      e.preventDefault();
      openTabContextMenu(e, true);
      return;
    }
    if (target.closest("[contenteditable='true']")) return;
    e.preventDefault();
  });
}

function bufferInfo(handle: EditorHandle) {
  const doc = handle.view.state.doc;
  return { lines: doc.lines, length: doc.length, eol: handle.eol(), dirty: handle.isDirty() };
}

function updateInspector(docId: number | null, refreshGit = false): void {
  const ds = docId !== null ? docStates.get(docId) : undefined;
  const path = ds && !isDraft(ds.path) ? ds.path : null;
  inspectorGit?.setFile(path, refreshGit);
  if (!ds || docId === null) {
    inspectorDetails?.show();
    return;
  }
  const handle = editors.get(docId);
  inspectorDetails?.show({
    id: docId, path, size: ds.size, mtime: ds.mtime, encoding: ds.encoding, invalid: ds.invalid,
    eol: ds.eol, totalLines: ds.totalLines, indexed: indexed.get(docId) ?? ds.totalLines,
    indexing: indexing.has(docId), incomplete: ds.partialIndex, monitor: ds.monitor,
    buffer: handle ? bufferInfo(handle) : undefined,
  });
}

/** Chips + input for one document's tags; add/remove re-renders the block. */
function buildTagBlock(path: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "insp-tags";
  const rerender = (): void => {
    const next = buildTagBlock(path);
    wrap.replaceWith(next);
    next.querySelector("input")?.focus();
  };
  for (const tag of tagStore[path] ?? []) {
    const chip = document.createElement("span");
    chip.className = "insp-tag";
    const label = document.createElement("span");
    label.textContent = tag;
    const x = document.createElement("button");
    x.className = "insp-tag-x";
    x.title = `删除标签 ${tag}`;
    x.textContent = "×";
    x.addEventListener("click", () => {
      tagStore = removeTag(tagStore, path, tag);
      persistTags();
      rerender();
    });
    chip.append(label, x);
    wrap.append(chip);
  }
  const input = document.createElement("input");
  input.type = "text";
  input.className = "insp-tag-input";
  input.placeholder = "加标签，回车确认";
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || isIMEEvent(e)) return;
    e.preventDefault();
    const r = addTag(tagStore, path, input.value);
    if (r.tag) {
      tagStore = r.store;
      persistTags();
      rerender();
    } else {
      if (r.reason === "dup") toastMsg("标签已存在");
      else if (r.reason === "full") toastMsg(`每个文档最多 ${TAGS_PER_DOC_MAX} 个标签`);
      input.value = "";
    }
  });
  wrap.append(input);
  return wrap;
}

function refreshPanels(refreshGit = false): void {
  updateStartPage();
  refreshSidebar();
  updateInspector(tabs.active()?.info.docId ?? null, refreshGit);
  aiPanel?.setDocKind(isLogDocument(tabs.active()?.info.path ?? null));
  switchCanView();
}

// ---- CAN decode dock (spec §7.4) --------------------------------------------

/** Build (once) and return the message dock: source/DBC controls, a filter row,
 *  and the CanPanel host. Hidden until `toggleCanDock` reveals it. */
function buildCanDock(): HTMLElement {
  if (canDockEl) return canDockEl;
  const dock = document.createElement("div");
  dock.id = "can-dock";
  dock.className = "can-dock";
  dock.style.display = "none";

  const bar = document.createElement("div");
  bar.className = "can-dockbar";

  canSrcSel = document.createElement("select");
  canSrcSel.className = "can-src";
  canSrcSel.setAttribute("aria-label", "报文源");
  for (const [v, t] of [
    ["candump", "candump"],
    ["asc", "ASC"],
    ["regex", "正则"],
  ]) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = t;
    canSrcSel.append(o);
  }
  canSrcSel.addEventListener("change", rememberCanSource);

  canRegexRow = document.createElement("span");
  canRegexRow.className = "can-regex-row";
  canRegexRow.style.display = "none";
  canRegexInput = document.createElement("input");
  canRegexInput.type = "text";
  canRegexInput.spellcheck = false;
  canRegexInput.setAttribute("aria-label", "CAN 报文正则表达式");
  canRegexInput.placeholder = "命名组 (?<id>...) 和 (?<data>...)";
  canRegexInput.title = CAN_REGEX_TITLE;
  canRegexInput.addEventListener("input", rememberCanSource);
  canRegexRow.append(canRegexInput, mkBtn("试跑与规则…", "预览当前日志的 CAN 正则，管理本机规则",
    () => void editCanPattern()));

  const importBtn = mkBtn("导入 DBC", "导入 .dbc 信号数据库", () => void importDbc());
  canDbcLine = mkBtn("DBC 浏览器", "浏览 DBC 定义与告警", () => void browseDbc());
  canDbcLine.className = "can-dbc-line";
  canDbcLine.hidden = true;

  canRunBtn = mkBtn("解析报文", "解码当前文档为报文表格", () => void onCanRunClick());
  canRunBtn.classList.add("can-run");
  const decodeBtn = mkBtn("识别选中", "识别选中文本、光标所在行或只读日志选中行", () => void decodeSelection());
  const timingBtn = mkBtn("周期检查", "扫描日志或 BLF，检查周期和异常间隔", () => void openTiming());
  const limitsBtn = mkBtn("越界检查", "按 DBC 或自定义限值检查日志或 BLF 的信号", () => void openTiming(true));
  const blfBtn = mkBtn("打开 BLF…", "打开 Vector BLF 二进制日志（压缩/未压缩）", () => void openBlfFile());
  const csvBtn = mkBtn("导出 CSV", "把当前过滤的报文导出为宽表 CSV", () => void onCanExport("csv"));
  const jsonlBtn = mkBtn("导出 JSONL", "把当前过滤的报文导出为 JSONL", () => void onCanExport("jsonl"));
  canExportBtns = [csvBtn, jsonlBtn];
  canExportCancelBtn = mkBtn("取消导出", "停止正在进行的导出", () => cancelCanExport());
  canExportCancelBtn.style.display = "none";
  canExportStatus = document.createElement("span");
  canExportStatus.className = "can-export-status";

  const leaveBlf = mkBtn("返回日志", "关闭 BLF 并返回当前文档的报文", () => {
    if (canJob || canExportJob) return toastMsg("请等待当前任务完成，或先停止任务");
    blfView = null;
    canFilters.delete(BLF_KEY);
    switchCanView();
  });
  leaveBlf.className = "can-leave-blf";
  const expand = mkBtn("放大", "切换报文面板大小", () => {
    const expanded = dock.classList.toggle("is-large");
    expand.textContent = expanded ? "还原" : "放大";
    expand.setAttribute("aria-pressed", String(expanded));
  });
  expand.className = "can-expand";
  const close = mkBtn("×", "关闭报文面板", () => toggleCanDock());
  close.classList.add("can-close");
  close.setAttribute("aria-label", "关闭报文面板");
  bar.append(
    leaveBlf,
    canSrcSel,
    canRegexRow,
    canRunBtn,
    timingBtn,
    limitsBtn,
    importBtn,
    canDbcLine,
    blfBtn,
    csvBtn,
    jsonlBtn,
    decodeBtn,
    canExportCancelBtn,
    canExportStatus,
  );

  const controls = document.createElement("div");
  controls.className = "can-controls";
  controls.append(bar, expand, close);
  dock.append(controls, buildCanFilterRow(), (canHostEl = mkHost()));
  canDockEl = dock;
  return dock;
}

// ---- MF4 measurement dock (Roadmap-4 increment 1) ---------------------------

let mf4DockEl: HTMLElement | null = null;
let mf4View: Mf4View | null = null;
let mf4SessionId: number | null = null;
let mf4Path = "";
let mf4Token = 0;
let mf4Opening = false;
let mf4ExportReq: number | null = null;
let mf4SeriesToken = 0;

function buildMf4Dock(): HTMLElement {
  if (mf4DockEl) return mf4DockEl;
  const dock = document.createElement("div");
  dock.id = "mf4-dock";
  dock.className = "mf4-dock";
  dock.style.display = "none";
  mf4DockEl = dock;
  return dock;
}

async function openMf4File(): Promise<void> {
  const picked = await open({
    multiple: false,
    filters: [{ name: "MF4 测量文件", extensions: ["mf4"] }],
  });
  if (typeof picked !== "string") return;
  if (mf4Opening) return;
  mf4Opening = true;
  let opened: number | null = null;
  try {
    const info = await mf4Open(picked);
    opened = info.id;
    const [channels, summary] = await Promise.all([
      mf4Channels({ id: info.id, limit: 2000 }),
      mf4Summary(info.id),
    ]);
    if (mf4SessionId !== null) void mf4Close(mf4SessionId).catch(() => {});
    mf4SessionId = info.id;
    opened = null; // the session now belongs to mf4SessionId/closeMf4
    mf4Path = picked;
    tables?.hide();
    issues?.hide();
    if (canDockVisible) toggleCanDock();
    if (parserDockVisible) toggleParserDock();
    if (viewerDockVisible) toggleViewerDock();
    const host = buildMf4Dock();
    host.style.display = "";
    mf4View = new Mf4View(host, {
      info,
      summary,
      channels: channels.items,
      hasTimeAxis: channels.items.some((c) => c.master),
      onQuery: (q) => void runMf4Query(q),
      onSeriesQuery: (q) => void runMf4Series(info.id, q),
      onExport: (a) => void exportMf4Csv(info.id, a),
      onCancelExport: () => {
        if (mf4ExportReq !== null) {
          void mf4ExportCancel(mf4ExportReq).catch(() => {});
          mf4View?.setStatus("取消导出…");
        }
      },
      onClose: () => closeMf4(),
    });
    const loaded = channels.items.length;
    mf4View.setStatus(
      channels.total > loaded
        ? `共 ${channels.total} 个通道，仅加载前 ${loaded}，请用搜索缩小范围`
        : `已打开 ${basenameOf(picked)}`,
    );
  } catch (err) {
    // A failed follow-up call must not burn one of the four session slots.
    if (opened !== null) void mf4Close(opened).catch(() => {});
    reportError(err);
  } finally {
    mf4Opening = false;
  }
}

/** Fetch one page; a newer query invalidates an in-flight one (later wins). */
async function runMf4Query(q: Mf4Query): Promise<void> {
  if (mf4SessionId === null || !mf4View) return;
  const token = ++mf4Token;
  mf4View.setBusy(true);
  mf4View.setStatus("读取中…");
  try {
    const rows = await mf4Records({ id: mf4SessionId, ...q });
    if (token !== mf4Token) return;
    mf4View.setRows(rows);
    mf4View.setStatus(rows.timeMs.length === 0 ? "该区间无样本" : "");
  } catch (err) {
    if (token !== mf4Token) return;
    reportError(err);
    mf4View.setStatus("读取失败");
  } finally {
    if (token === mf4Token) mf4View?.setBusy(false);
  }
}

/** Fetch the waveform envelope; a newer query invalidates an in-flight one. */
async function runMf4Series(
  id: number,
  q: { channels: number[]; fromSec: number | null; toSec: number | null; buckets: number },
): Promise<void> {
  if (!mf4View) return;
  const token = ++mf4SeriesToken;
  mf4View.setBusy(true);
  try {
    const data = await mf4Series({
      id,
      channels: q.channels,
      fromSec: q.fromSec,
      toSec: q.toSec,
      buckets: q.buckets,
    });
    if (token !== mf4SeriesToken) return;
    mf4View.setSeries(data);
    mf4View.setStatus(data.hasTimeAxis ? "" : "该文件无时间轴，无法绘制波形");
  } catch (err) {
    if (token !== mf4SeriesToken) return;
    reportError(err);
    mf4View.setStatus("波形读取失败");
  } finally {
    if (token === mf4SeriesToken) mf4View?.setBusy(false);
  }
}

async function exportMf4Csv(
  id: number,
  a: { channels: number[]; fromSec: number | null; toSec: number | null },
): Promise<void> {
  const dest = await save({
    defaultPath: `${basenameOf(mf4Path).replace(/\.mf4$/i, "")}.csv`,
    filters: [{ name: "CSV", extensions: ["csv"] }],
  });
  if (typeof dest !== "string") return;
  mf4View?.setBusy(true);
  mf4View?.setStatus("导出中…");
  mf4View?.setExporting(true);
  try {
    mf4ExportReq = await mf4ExportCsv({
      id,
      channels: a.channels,
      fromSec: a.fromSec,
      toSec: a.toSec,
      targetPath: dest,
      onProgress: (p) => mf4View?.setStatus(`导出 ${p.written} 行…`),
      onDone: (s) => {
        mf4ExportReq = null;
        mf4View?.setExporting(false);
        mf4View?.setStatus(exportResult(s, "行"));
        mf4View?.setBusy(false);
      },
    });
  } catch (err) {
    mf4ExportReq = null;
    mf4View?.setExporting(false);
    reportError(err);
    mf4View?.setBusy(false);
    mf4View?.setStatus("导出失败");
  }
}

function closeMf4(): void {
  mf4Token++;
  mf4SeriesToken++;
  mf4View?.destroy();
  if (mf4ExportReq !== null) {
    void mf4ExportCancel(mf4ExportReq).catch(() => {});
    mf4ExportReq = null;
  }
  if (mf4SessionId !== null) {
    void mf4Close(mf4SessionId).catch(() => {});
    mf4SessionId = null;
  }
  mf4View = null;
  if (mf4DockEl) {
    mf4DockEl.style.display = "none";
    mf4DockEl.textContent = "";
  }
}

let tables: import("./tableview").TableWorkspace | undefined;
let issues: import("./issueview").IssueWorkspace | undefined;
const pendingSourceLines = new SourcePositions({
  ready: (id, line) => tabs.active()?.info.docId === id && (!indexing.has(id) || (indexed.get(id) ?? 0) > line),
  restore: (id, line) => lists.get(id)?.scrollToLine(line - 1),
  jump: (id, pending) => {
    const jump = () => locateRecord(id, pending.line, pending.point, pending.current);
    if (pending.record === false) navigation.withoutRecording(jump);
    else jump();
  },
});

function invalidateDocumentTools(id: number, change: SourceChange = "replace"): void {
  const state = docStates.get(id);
  if (change !== "append" && state) delete state.searchVersion;
  if (editBar?.id === id) editBar.close();
  aiPanel?.cancelPreparation("文档已变化，未发送", id);
  scriptModal?.invalidateSource(id);
  if (bookmarkDialog?.id === id && (change !== "append" || !bookmarkDialog.fromAlerts)) bookmarkDialog.invalidate();
  if (change !== "append") replaceDialog?.invalidate(id);
  compareDialog?.invalidate(id);
  timingDialog?.invalidate(id);
  pendingSourceLines.invalidate(id, change);
  invalidateCan(id);
  logFindBars.get(id)?.invalidate();
  queries?.invalidate(id, change === "edit");
  tables?.invalidate(id);
  issues?.invalidate(id);
  if (fieldExport?.docId === id) fieldExport.invalidate();
  if (parserOwner === id) clearParser("文档已变化，请重新解析");
}

function locateRecord(id: number, line: number, point?: RecordPoint, current?: () => boolean): void {
  if (current && !current()) return;
  if (tabs.active()?.info.docId !== id || !Number.isSafeInteger(line) || line < 1) return;
  // The final indexed row can still be incomplete until the next newline.
  if (indexing.has(id) && (indexed.get(id) ?? 0) <= line) {
    pendingSourceLines.set(id, { line, point, current, record: navigation.recording });
    toastMsg(`原文第 ${line} 行仍在索引，完成后将自动定位`);
    return;
  }
  pendingSourceLines.delete(id);
  const list = lists.get(id);
  if (list) {
    if (line > (indexed.get(id) ?? 0)) {
      toastMsg("目标行超出实际文件范围，请重新定位");
      return;
    }
    navigation.remember(id);
    queries?.showSourceLine(id, line);
    const paged = !!point && (point.column > 4096 || point.length > 4096);
    list.revealLine(line - 1, 2, paged ? undefined : point);
    list.selectLine(line - 1);
    if (point && paged) {
      const job = recordSnapshot(id, [[line - 1, line - 1]], 1);
      if (job) void import("./recordview").then(({ showRecord }) => {
        if ((!current || current()) && tabs.active()?.info.docId === id && lists.get(id) === list &&
            docStates.get(id)?.revision === job.selection.revision && !document.querySelector("dialog[open]")) {
          showRecord(job.selection, job.name, point);
        }
      }).catch(reportError);
    }
  } else {
    const editor = editors.get(id);
    if (!editor) return;
    if (!point || line > editor.view.state.doc.lines) return editor.revealLine(line);
    const row = editor.view.state.doc.line(line);
    const anchor = Math.min(row.to, row.from + point.column - 1);
    editor.view.dispatch({ selection: { anchor, head: Math.min(row.to, anchor + point.length) },
      userEvent: "navigate.record", scrollIntoView: true });
    editor.focus();
  }
}

function showAnalysisDock(): void {
  if (mf4SessionId !== null) closeMf4();
  if (canDockVisible) toggleCanDock();
  if (parserDockVisible) toggleParserDock();
  if (viewerDockVisible) toggleViewerDock();
}

async function openIssues(matches?: number): Promise<void> {
  try {
    if (!tabs.active() && matches === undefined) {
      const path = await open({ multiple: false, filters: [
        { name: "日志和文本", extensions: ["log", "txt", "jsonl", "csv", "asc"] },
        { name: "所有文件", extensions: ["*"] },
      ] });
      if (typeof path !== "string" || !await openPath(path)) return;
    }
    const id = matches ?? tabs.active()?.info.docId;
    if (id === undefined) return;
    const { IssueWorkspace } = await import("./issueview");
    if (tabs.active()?.info.docId !== id || !docStates.has(id)) return;
    issues ??= new IssueWorkspace({
      panel: document.getElementById("issue-dock")!,
      doc: key => {
        const state = docStates.get(key);
        return state ? { ...state, editor: editors.get(key) } : null;
      },
      query: key => queries?.result(key)?.spec,
      show: showAnalysisDock, reveal: locateRecord, create: newDraft,
      copy: text => navigator.clipboard.writeText(text), toast: toastMsg,
    });
    tables?.hide();
    queries?.collapse(id);
    issues.open(id, matches !== undefined);
  } catch (err) { reportError(err); }
}

async function openTable(): Promise<void> {
  try {
    if (!tabs.active()) {
      const path = await open({ multiple: false, filters: [
        { name: "分隔符表格", extensions: ["csv", "tsv", "txt", "log"] },
        { name: "所有文件", extensions: ["*"] },
      ] });
      if (typeof path !== "string" || !await openPath(path)) return;
    }
    const id = tabs.active()?.info.docId;
    if (id === undefined) return;
    const { TableWorkspace } = await import("./tableview");
    if (tabs.active()?.info.docId !== id || !docStates.has(id)) return;
    tables ??= new TableWorkspace({
      panel: document.getElementById("table-dock")!,
      doc: key => {
        const state = docStates.get(key);
        return state ? { ...state, editor: editors.get(key) } : null;
      },
      show: showAnalysisDock,
      reveal: locateRecord, create: newDraft, copy: text => navigator.clipboard.writeText(text), toast: toastMsg,
    });
    issues?.hide();
    tables.open(id);
  } catch (err) { reportError(err); }
}

// ---- Parser plugin dock ----------------------------------------------------

let parserDockEl: HTMLElement | null = null;
let parserDockVisible = false;
let parserPanel: ParserPanel | null = null;
let parserHostEl: HTMLElement | null = null;
let parserSel: HTMLSelectElement | null = null;
let parserRunBtn: HTMLButtonElement | null = null;
let parserConsoleEl: HTMLElement | null = null;
let parserStore: RowStore | null = null;
let parserList: ParserPluginInfo[] = [];
let parserOwner: number | null = null;
interface ParserJob { request?: number; stopped: boolean }
let parserJob: ParserJob | undefined;
let parserToken = 0;
let loadingParsers: ReturnType<typeof parserPluginsList> | undefined;
let parserReloadBtn: HTMLButtonElement | undefined;
let parserFields: ParserFields | undefined;
let fieldExport: ReturnType<typeof import("./field-export").openFieldExport> | undefined;
let parserInteracted = false;

function buildParserDock(): HTMLElement {
  if (parserDockEl) return parserDockEl;
  const dock = document.createElement("div");
  dock.id = "parser-dock";
  dock.className = "can-dock";
  dock.style.display = "none";
  const bar = document.createElement("div");
  bar.className = "can-dockbar";
  parserSel = document.createElement("select");
  parserSel.className = "can-src";
  parserSel.addEventListener("change", () => {
    parserInteracted = true;
    applyParserColumns();
  });
  parserFields = new ParserFields(() => void onParserRunClick(), editFieldPattern, exportAllFields);
  parserRunBtn = mkBtn("解析", "用选中的格式解析当前文档", () => void onParserRunClick());
  parserReloadBtn = mkBtn("重载插件", "重新扫描 plugins 目录", () => void loadParserPlugins(true));
  const clearBtn = mkBtn("清空", "清空解析结果", () => clearParser("已清空"));
  const expand = mkBtn("放大", "放大或还原解析面板", () => {
    expand.textContent = dock.classList.toggle("is-large") ? "还原" : "放大";
  });
  const close = mkBtn("×", "关闭解析面板", toggleParserDock);
  close.setAttribute("aria-label", "关闭解析面板");
  close.className = "parser-close";
  parserSel.setAttribute("aria-label", "解析格式或插件");
  bar.append(parserSel, parserRunBtn, ...parserFields.controls, parserReloadBtn, clearBtn, expand, close);
  const consoleBox = document.createElement("div");
  consoleBox.className = "parser-console";
  consoleBox.style.display = "none";
  parserConsoleEl = consoleBox;
  dock.append(bar, (parserHostEl = mkHost()), consoleBox);
  parserDockEl = dock;
  return dock;
}

function toggleParserDock(): void {
  parserDockVisible = !parserDockVisible;
  if (parserDockEl) parserDockEl.style.display = parserDockVisible ? "" : "none";
  if (parserDockVisible) {
    tables?.hide();
    issues?.hide();
    if (mf4SessionId !== null) closeMf4();
    if (canDockVisible) toggleCanDock();
    if (viewerDockVisible) toggleViewerDock();
    ensureParserPanel();
    void loadParserPlugins(false);
  } else {
    parserToken++;
    clearParser("已停止");
  }
}

function ensureParserPanel(): void {
  if (parserPanel || !parserHostEl) return;
  parserPanel = new ParserPanel(parserHostEl, {
    onRowActivate: lineNumber => {
      if (parserOwner !== null) locateRecord(parserOwner, lineNumber);
    },
    onError: e => toastMsg(e),
    actions: {
      source: () => {
        if (parserOwner === null) return;
        const ds = docStates.get(parserOwner);
        if (ds) return { docId: parserOwner, revision: ds.revision, name: basenameOf(ds.path) };
      },
      copy: text => navigator.clipboard.writeText(text),
      draft: text => newDraft(text, "解析结果.tsv"),
      toast: toastMsg,
    },
  });
}

function setParserLoading(busy: boolean): void {
  if (parserReloadBtn) {
    parserReloadBtn.disabled = busy;
    parserReloadBtn.textContent = busy ? "加载中…" : "重载插件";
  }
}

async function loadParserPlugins(report: boolean): Promise<void> {
  const token = ++parserToken;
  const sel = parserSel;
  if (!sel) return;
  const current = sel.value;
  stopParserRun();
  parserInteracted = false;
  const ext = () => extOf(tabs.active()?.info.path ?? "");
  if (!report || !sel.options.length) {
    parserChoices(sel, parserList, ext());
    applyParserColumns();
  }
  setParserLoading(true);
  try {
    // Closing and reopening the dock can race an expensive sandbox listing.
    loadingParsers ??= parserPluginsList().finally(() => { loadingParsers = undefined; });
    const reply = await loadingParsers;
    if (token !== parserToken) return;
    const selected = sel.value;
    // Keep the displayed schema bound to its original plugin version if the
    // user has already selected or started a parser while the list was loading.
    if (parserInteracted && !selected.startsWith("builtin:")) return;
    parserList = reply.parsers;
    parserChoices(sel, parserList, ext(), parserInteracted ? selected : report ? current : undefined);
    if (!parserInteracted) applyParserColumns();
    for (const text of reply.errors) appendParserConsole({ level: "warn", text });
  } catch (err) {
    if (token === parserToken) reportError(err);
  } finally {
    if (token === parserToken) setParserLoading(false);
  }
}

function clearParser(statusText: string, keepOptions = false): void {
  stopParserRun();
  if (!keepOptions) {
    parserFields?.select(parserSel?.value ?? "");
    parserPanel?.setColumns(parserList.find(p => p.id === parserSel?.value)?.columns ?? []);
  }
  parserOwner = null;
  parserStore?.clear();
  parserPanel?.resetRows();
  parserPanel?.setStatus(statusText);
  if (parserConsoleEl) {
    parserConsoleEl.replaceChildren();
    parserConsoleEl.style.display = "none";
  }
}

function applyParserColumns(): void {
  const plugin = parserList.find(p => p.id === parserSel?.value);
  const help = parserFields?.select(parserSel?.value ?? "");
  clearParser(plugin ? `已选插件：${plugin.name}，点「解析」开始` : help ?? "点击解析打开分隔符表格", true);
  parserStore = new RowStore();
  parserPanel?.attachStore(parserStore);
  parserPanel?.setColumns(plugin?.columns ?? []);
  parserPanel?.render();
}

function parserSource(expected: string) {
  const id = tabs.active()?.info.docId;
  const state = id === undefined ? undefined : docStates.get(id);
  if (id === undefined || !state) { toastMsg("请先打开一个文档"); return; }
  parserInteracted = true;
  const editor = editors.get(id)?.view.state;
  const list = lists.get(id);
  const { revision, encoding, path } = state;
  const current = () => {
    const now = docStates.get(id);
    return parserDockVisible && parserSel?.value === expected && tabs.active()?.info.docId === id &&
      now?.revision === revision && now.encoding === encoding && now.path === path &&
      editors.get(id)?.view.state.doc === editor?.doc && lists.get(id) === list;
  };
  return { id, state, editor, list, current, path };
}

function exportAllFields(initial: import("./ipc").FieldOptions, known: string[]): void {
  const source = parserSource("builtin:" + initial.builtin);
  if (!source) return;
  const { id, path } = source;
  const request = parserFields?.request;
  const current = () => source.current() && request === parserFields?.request && !parserJob;
  const edit = editors.get(id);
  const useEditor = isDraft(path) || edit?.isDirty() || edit?.normalizedLines();
  const label = (parserSel?.selectedOptions[0]?.textContent ?? initial.builtin) +
    (useEditor ? " · 当前编辑内容" : " · 源文件");
  void import("./field-export").then(({ openFieldExport }) => {
    if (!current() || document.querySelector("dialog[open]")) return;
    fieldExport = openFieldExport({
      docId: id, name: basenameOf(path), label, current,
      input: () => lineInput(docStates.get(id), editors.get(id)),
      closed: () => { fieldExport = undefined; },
    }, initial, known);
  }).catch(reportError);
}

function trialSource(id: number, valid: () => boolean): import("./pattern-rules").TrialSource {
  const state = docStates.get(id)!;
  const { path, revision, encoding } = state;
  const editor = editors.get(id)?.view.state;
  const list = lists.get(id);
  const cursor = editor ? editor.doc.lineAt(editor.selection.main.head).number : list?.findStartLine() ?? 1;
  return {
    id, name: basenameOf(path), cursor, doc: editor?.doc,
    current: () => valid() && tabs.active()?.info.docId === id && docStates.get(id) === state &&
      state.path === path && state.revision === revision && state.encoding === encoding &&
      editors.get(id)?.view.state.doc === editor?.doc && lists.get(id) === list,
    available: () => ({ lines: editor?.doc.lines ?? indexed.get(id) ?? state.totalLines,
      indexing: indexing.has(id) }),
  };
}

async function editCanPattern(): Promise<void> {
  if (document.querySelector("dialog[open]")) return;
  const id = tabs.active()?.info.docId;
  if (id === undefined || !docStates.has(id)) return toastMsg("请先打开一个文档");
  if (canJob || canExportJob) return toastMsg("请先停止正在进行的 CAN 任务");
  const source = trialSource(id, () => !canJob && !canExportJob);
  const initial = canSources.get(id);
  try {
    const { openCanPattern } = await import("./can-regex-dialog");
    if (!source.current() || document.querySelector("dialog[open]")) return;
    openCanPattern(source, initial?.regex ?? "", "panel", (regex, run) => {
      if (blfView) {
        blfView = null;
        canFilters.delete(BLF_KEY);
      }
      if (initial?.kind !== "regex" || initial.regex !== regex) invalidateCan(id);
      canSources.set(id, { kind: "regex", regex });
      if (!canDockVisible) toggleCanDock();
      else switchCanView();
      if (run) void parseActive();
      else {
        canRegexInput?.focus();
        toastMsg("已应用到当前文档，可解析报文、识别选中或检查周期");
      }
    });
  } catch (e) { reportError(e); }
}

function editFieldPattern(initial: import("./ipc").FieldOptions, apply: import("./pattern-dialog").ApplyPattern): void {
  const source = parserSource(REGEX_PARSER);
  if (!source) return;
  const trial = trialSource(source.id, source.current);
  void import("./pattern-dialog").then(({ openPatternDialog }) => {
    if (!trial.current() || document.querySelector("dialog[open]")) return;
    openPatternDialog(trial, initial, apply);
  }).catch(reportError);
}

function openRegexParser(): void {
  const id = tabs.active()?.info.docId;
  if (id === undefined || !docStates.has(id)) { toastMsg("请先打开一个文档"); return; }
  if (parserJob) { toastMsg("请先停止当前解析"); return; }
  if (!parserDockVisible) toggleParserDock();
  if (!parserSel) return;
  parserInteracted = true;
  if (parserSel.value !== REGEX_PARSER) {
    parserSel.value = REGEX_PARSER;
    applyParserColumns();
  }
  parserFields?.openPattern();
}

async function onParserRunClick(): Promise<void> {
  if (parserJob) { stopParserRun(); return; }
  const pluginId = parserSel?.value;
  if (pluginId === CSV_PARSER) { await openTable(); return; }
  const a = tabs.active();
  if (!a) { toastMsg("请先打开一个文档"); return; }
  const plugin = parserFields?.request ?? parserList.find(p => p.id === pluginId);
  if (!plugin) { toastMsg("没有可用的解析插件"); return; }
  if ("builtin" in plugin && plugin.builtin === "regex" && !plugin.pattern) { parserFields?.openPattern(); return; }
  parserInteracted = true;
  clearParser("解析中…", true);
  if ("builtin" in plugin) parserPanel?.setColumns([]);
  let columnCount = 0;
  const job: ParserJob = { stopped: false };
  parserJob = job;
  parserOwner = a.info.docId;
  setParserBusy(true);
  try {
    const request = await parserRun({
      docId: parserOwner, plugin,
      onColumns: columns => {
        if (parserJob !== job || columns.length === columnCount) return;
        columnCount = columns.length;
        parserPanel?.setColumns(columns);
      },
      input: lineInput(docStates.get(parserOwner), editors.get(parserOwner)),
      onBatch: rows => {
        if (parserJob !== job) return;
        parserStore?.push(rows);
        parserPanel?.render();
      },
      onConsole: m => { if (parserJob === job) appendParserConsole(m); },
      onDone: s => {
        if (parserJob !== job) return;
        parserJob = undefined;
        setParserBusy(false);
        if (s.error) {
          parserStore?.clear();
          parserPanel?.resetRows();
          appendParserConsole({ level: "error", text: s.error });
        }
        const note = s.truncatedCells ? ` · ${s.truncatedCells} 个单元格已截短至 4096 字符` : "";
        if (note && !s.error) appendParserConsole({ level: "warn", text: note.slice(3) + "，复制和导出也使用截短后的值" });
        const detail = s.error || s.cancelled ? undefined :
          parserFields?.complete(s, text => appendParserConsole({ level: "warn", text }));
        parserPanel?.setStatus(s.error ? `解析失败：${s.error}` : s.cancelled ? "已取消" :
          (detail ?? `已解析 ${s.rows} 行 · 跳过 ${s.skipped} 行 · 共扫描 ${s.lines} 行`) + note);
      },
    });
    // Completion, stop and clearing may all beat the reply carrying the id.
    job.request = request;
    if (job.stopped) void parserCancel(request).catch(() => {});
  } catch (err) {
    if (parserJob !== job) return;
    parserJob = undefined;
    setParserBusy(false);
    parserStore?.clear();
    parserPanel?.resetRows();
    parserPanel?.setStatus("解析失败");
    reportError(err);
  }
}

function stopParserRun(): void {
  const job = parserJob;
  if (!job) return;
  job.stopped = true;
  parserJob = undefined;
  if (job.request !== undefined) void parserCancel(job.request).catch(() => {});
  setParserBusy(false);
  parserPanel?.setStatus(`已停止 · 保留已收到的 ${parserStore?.length ?? 0} 行`);
}

function setParserBusy(busy: boolean): void {
  parserPanel?.setRunning(busy);
  parserFields?.setBusy(busy);
  if (parserRunBtn) parserRunBtn.textContent = busy ? "停止" : "解析";
}

function appendParserConsole(m: { level: string; text: string }): void {
  if (!parserConsoleEl) return;
  parserConsoleEl.style.display = "";
  const line = document.createElement("div");
  line.textContent = `[${m.level}] ${m.text}`;
  parserConsoleEl.append(line);
  // Same 200-line cap as the script console.
  while (parserConsoleEl.childElementCount > 200) parserConsoleEl.firstElementChild?.remove();
  parserConsoleEl.scrollTop = parserConsoleEl.scrollHeight;
}

// ---- document viewer dock (doc-viewer increment 1) ---------------------------

let viewerDockEl: HTMLElement | null = null;
let viewerDockVisible = false;
let viewerPanel: ParserPanel | null = null;
let viewerHostEl: HTMLElement | null = null;
let viewerSheetSel: HTMLSelectElement | null = null;
let viewerMoreBtn: HTMLButtonElement | null = null;
let viewerInfo: ViewerInfo | null = null;
let viewerStore: RowStore | null = null;
let viewerLoaded = 0;
let viewerToken = 0;
// pdf 两态（Plan 22）：kind==="pdf" 时表格路径整体让位给 canvas 渲染。
let viewerPdfBar: HTMLElement | null = null;
let viewerPdfHost: HTMLElement | null = null;
let viewerPdf: PdfView | null = null;
let viewerPdfPage = 1;
let viewerPdfTotal = 0;
let viewerPdfZoom = 1;
let viewerPdfBaseWidth: number | null = null;
let viewerPdfPrev: HTMLButtonElement | null = null;
let viewerPdfNext: HTMLButtonElement | null = null;
let viewerPdfPageInput: HTMLInputElement | null = null;
let viewerPdfPageLabel: HTMLElement | null = null;
let viewerPdfZoomSel: HTMLSelectElement | null = null;
let viewerExportBtn: HTMLButtonElement | null = null;
let viewerPdfSearchInput: HTMLInputElement | null = null;
let viewerPdfSearchLabel: HTMLElement | null = null;
let viewerPdfSearchIndex = 0;
let viewerPdfLastQuery: string | null = null;
let viewerThumbsRail: HTMLElement | null = null;
let viewerThumbsOn = true;

const VIEWER_WINDOW = 1000;
const PDF_ZOOMS = ["0.5", "0.75", "1", "1.25", "1.5", "2", "3", "4"];

function buildViewerDock(): HTMLElement {
  if (viewerDockEl) return viewerDockEl;
  const dock = document.createElement("div");
  dock.id = "viewer-dock";
  dock.className = "can-dock";
  dock.style.display = "none";

  const bar = document.createElement("div");
  bar.className = "can-dockbar";
  viewerSheetSel = document.createElement("select");
  viewerSheetSel.className = "can-src";
  viewerSheetSel.addEventListener("change", () => void loadViewerRows(true));
  viewerMoreBtn = mkBtn("加载后续 1000 行", "继续取下一页行", () => void loadViewerRows(false));
  viewerMoreBtn.style.display = "none";
  viewerExportBtn = mkBtn("导出 CSV", "把当前工作表导出为 CSV（docx/pdf 为 TXT）", () => void exportViewer());
  bar.append(document.createTextNode("工作表 "), viewerSheetSel, viewerMoreBtn, viewerExportBtn!);

  // pdf 工具条：默认隐藏，kind==="pdf" 时替换表格控件。
  viewerPdfBar = document.createElement("div");
  viewerPdfBar.className = "can-dockbar";
  viewerPdfBar.style.display = "none";
  viewerPdfPrev = mkBtn("◀", "上一页", () => {
    viewerPdfPage = clampPage(viewerPdfPage - 1, viewerPdfTotal);
    void renderViewerPdf();
  });
  viewerPdfNext = mkBtn("▶", "下一页", () => {
    viewerPdfPage = clampPage(viewerPdfPage + 1, viewerPdfTotal);
    void renderViewerPdf();
  });
  viewerPdfPageInput = document.createElement("input");
  viewerPdfPageInput.type = "text";
  viewerPdfPageInput.className = "can-fnum";
  viewerPdfPageInput.style.width = "56px";
  viewerPdfPageInput.addEventListener("change", () => {
    viewerPdfPage = clampPage(Number(viewerPdfPageInput!.value), viewerPdfTotal);
    void renderViewerPdf();
  });
  viewerPdfPageLabel = document.createElement("span");
  viewerPdfPageLabel.className = "can-status";
  viewerPdfZoomSel = document.createElement("select");
  viewerPdfZoomSel.className = "can-src";
  for (const z of PDF_ZOOMS) {
    const o = document.createElement("option");
    o.value = z;
    o.textContent = `${Math.round(Number(z) * 100)}%`;
    viewerPdfZoomSel.append(o);
  }
  viewerPdfZoomSel.value = "1";
  viewerPdfZoomSel.addEventListener("change", () => {
    viewerPdfZoom = Number(viewerPdfZoomSel!.value);
    void renderViewerPdf();
  });
  const fitBtn = mkBtn("适应宽度", "缩放到当前面板宽度", () => {
    if (viewerPdfBaseWidth && viewerPdfHost) {
      viewerPdfZoom = Math.max(0.5, Math.min(4, (viewerPdfHost.clientWidth - 24) / viewerPdfBaseWidth));
      viewerPdfZoomSel!.value = String(viewerPdfZoom);
    }
    void renderViewerPdf();
  });
  const zoomIn = mkBtn("＋", "放大（×1.25）", () => {
    viewerPdfZoom = stepZoom(viewerPdfZoom, "in");
    viewerPdfZoomSel!.value = String(viewerPdfZoom);
    void renderViewerPdf();
  });
  const zoomOut = mkBtn("－", "缩小（×0.8）", () => {
    viewerPdfZoom = stepZoom(viewerPdfZoom, "out");
    viewerPdfZoomSel!.value = String(viewerPdfZoom);
    void renderViewerPdf();
  });
  // 文本搜索（Plan 24）：Enter 全文档搜索并跳到第一条，上下条循环，Esc 清除。
  viewerPdfSearchInput = document.createElement("input");
  viewerPdfSearchInput.type = "text";
  viewerPdfSearchInput.className = "can-ftxt";
  viewerPdfSearchInput.placeholder = "在 PDF 中查找";
  viewerPdfSearchInput.addEventListener("keydown", (e) => {
    if (isIMEEvent(e)) return;
    if (e.key === "Enter") {
      void onPdfSearch(e.shiftKey ? "prev" : "next");
    } else if (e.key === "Escape") {
      clearPdfSearch();
    }
  });
  viewerPdfSearchLabel = document.createElement("span");
  viewerPdfSearchLabel.className = "can-status";
  const searchPrev = mkBtn("◀", "上一处命中", () => void onPdfSearch("prev"));
  const searchNext = mkBtn("▶", "下一处命中", () => void onPdfSearch("next"));
  const searchClear = mkBtn("✕", "清除搜索高亮", () => clearPdfSearch());
  const thumbsBtn = mkBtn("缩略图", "显示 / 隐藏页面缩略图", () => {
    viewerThumbsOn = !viewerThumbsOn;
    if (viewerThumbsRail) viewerThumbsRail.style.display = viewerThumbsOn ? "" : "none";
  });
  viewerPdfBar.append(
    viewerPdfPrev!,
    viewerPdfPageInput!,
    viewerPdfPageLabel!,
    viewerPdfNext!,
    document.createTextNode(" 缩放 "),
    zoomOut,
    viewerPdfZoomSel!,
    zoomIn,
    fitBtn,
    document.createTextNode(" 查找 "),
    viewerPdfSearchInput!,
    searchPrev,
    searchNext,
    searchClear,
    viewerPdfSearchLabel!,
    thumbsBtn,
  );

  const pdfHost = document.createElement("div");
  pdfHost.className = "pdf-host";
  viewerPdfHost = pdfHost;
  viewerThumbsRail = document.createElement("div");
  viewerThumbsRail.className = "pdf-thumbs";
  viewerThumbsRail.style.display = "none";
  // 缩略图栏与渲染区横向并列（dock 本体是纵向 flex）。
  const pdfBody = document.createElement("div");
  pdfBody.className = "pdf-body";
  pdfBody.style.display = "none";
  pdfBody.append(viewerThumbsRail, pdfHost);

  dock.append(bar, viewerPdfBar, (viewerHostEl = mkHost()), pdfBody);
  viewerDockEl = dock;
  return dock;
}

function toggleViewerDock(): void {
  viewerDockVisible = !viewerDockVisible;
  if (viewerDockEl) viewerDockEl.style.display = viewerDockVisible ? "" : "none";
  if (viewerDockVisible) {
    tables?.hide();
    issues?.hide();
    // One bottom dock at a time.
    if (mf4SessionId !== null) closeMf4();
    if (canDockVisible) toggleCanDock();
    if (parserDockVisible) toggleParserDock();
    ensureViewerPanel();
  }
  if (!viewerDockVisible && viewerInfo !== null) {
    void viewerClose(viewerInfo.id).catch(() => {});
    viewerInfo = null;
    viewerPdf?.destroy();
    viewerPdf = null;
    viewerPdfTotal = 0;
  }
}

function ensureViewerPanel(): void {
  if (viewerPanel || !viewerHostEl) return;
  viewerPanel = new ParserPanel(viewerHostEl, {
    // xlsx 行号可跳转没有任何意义（本文件不是文本源），不接线。
    onRowActivate: () => {},
    onError: (e) => toastMsg(e),
  });
}

async function openViewerFile(): Promise<void> {
  const picked = await open({
    multiple: false,
    filters: [
      {
        name: "文档（xlsx/xlsm/docx/pdf/pptx）",
        extensions: ["xlsx", "xlsm", "docx", "pdf", "pptx"],
      },
    ],
  });
  if (typeof picked !== "string") return;
  try {
    const info = await viewerOpen(picked);
    if (viewerInfo !== null) void viewerClose(viewerInfo.id).catch(() => {});
    viewerInfo = info;
    if (!viewerDockVisible) toggleViewerDock();
    setViewerMode(info.kind === "pdf" ? "pdf" : "table");
    if (info.kind === "pdf") {
      // 渲染在前端：后端只出字节。换文档即重置搜索状态。
      clearPdfSearch();
      const bytes = await viewerPdfBytes(info.id);
      viewerPdfTotal = (await viewerPdf?.load(bytes)) ?? 0;
      viewerPdfPage = 1;
      viewerPdfBaseWidth = null;
      if (viewerPdfSearchInput) viewerPdfSearchInput.value = "";
      viewerPdf?.initThumbs(viewerThumbsRail!, (p) => {
        viewerPdfPage = p;
        void renderViewerPdf();
      });
      viewerThumbsRail!.style.display = viewerThumbsOn ? "" : "none";
      await renderViewerPdf();
      return;
    }
    const sel = viewerSheetSel;
    if (sel) {
      sel.textContent = "";
      for (const s of info.sheets) {
        const o = document.createElement("option");
        o.value = s;
        o.textContent = s;
        sel.append(o);
      }
    }
    await loadViewerRows(true);
  } catch (err) {
    reportError(err);
  }
}

/** Switch the viewer dock between the table path (xlsx/docx) and pdf render. */
function setViewerMode(mode: "table" | "pdf"): void {
  const pdf = mode === "pdf";
  if (viewerSheetSel) viewerSheetSel.style.display = pdf ? "none" : "";
  if (viewerMoreBtn) viewerMoreBtn.style.display = "none";
  if (viewerHostEl) viewerHostEl.style.display = pdf ? "none" : "";
  if (viewerPdfBar) viewerPdfBar.style.display = pdf ? "" : "none";
  const pdfBody = viewerPdfHost?.parentElement;
  if (pdfBody) pdfBody.style.display = pdf ? "" : "none";
  if (viewerExportBtn) viewerExportBtn.textContent = pdf ? "导出 TXT" : "导出 CSV";
  if (pdf && viewerPanel) {
    // detach the table so its scroll window stops painting behind the canvas
    viewerPanel.setStatus("");
  }
  if (!pdf) {
    viewerPdf?.destroy();
    viewerPdf = null;
    viewerPdfTotal = 0;
  }
}

async function renderViewerPdf(): Promise<void> {
  if (!viewerPdf || viewerPdfTotal === 0) return;
  const page = clampPage(viewerPdfPage, viewerPdfTotal);
  viewerPdfPage = page;
  if (viewerPdfPageInput) viewerPdfPageInput.value = String(page);
  if (viewerPdfPageLabel) viewerPdfPageLabel.textContent = `/ ${viewerPdfTotal} 页`;
  const width = await viewerPdf.render(page, viewerPdfZoom);
  if (width !== null) viewerPdfBaseWidth = width / viewerPdfZoom;
}

/** Full-document search (Enter) / hit cycling (◀▶). A changed query
 *  re-searches; the same query just cycles hits. */
async function onPdfSearch(dir: "next" | "prev"): Promise<void> {
  if (!viewerPdf || viewerPdfTotal === 0) return;
  const query = (viewerPdfSearchInput?.value ?? "").trim();
  if (!query) {
    clearPdfSearch();
    return;
  }
  if (query !== viewerPdfLastQuery) {
    if (viewerPdfSearchLabel) viewerPdfSearchLabel.textContent = "搜索中…";
    const count = await viewerPdf.searchAll(query);
    viewerPdfLastQuery = query;
    viewerPdfSearchIndex = 0;
    if (viewerPdfSearchLabel) {
      viewerPdfSearchLabel.textContent = count === 0 ? "无命中" : `命中 ${count} 处`;
    }
    if (count === 0) return;
  }
  viewerPdfSearchIndex =
    dir === "next"
      ? (viewerPdfSearchIndex + 1) % viewerPdf.hitCount
      : (viewerPdfSearchIndex - 1 + viewerPdf.hitCount) % viewerPdf.hitCount;
  await viewerPdf.gotoHit(viewerPdfSearchIndex);
}

function clearPdfSearch(): void {
  viewerPdf?.clearSearch();
  viewerPdfLastQuery = null;
  viewerPdfSearchIndex = 0;
  if (viewerPdfSearchLabel) viewerPdfSearchLabel.textContent = "";
}

/** Pull one window of rows; `reset` restarts from row 1 (sheet switch/open). */
async function loadViewerRows(reset: boolean): Promise<void> {
  if (!viewerInfo) return;
  const token = ++viewerToken;
  try {
    const page = await viewerRows({
      id: viewerInfo.id,
      sheetIndex: viewerSheetSel?.selectedIndex ?? 0,
      fromRow: reset ? 0 : viewerLoaded,
      limit: VIEWER_WINDOW,
    });
    if (token !== viewerToken) return; // sheet switched / doc replaced
    if (reset) {
      viewerStore = new RowStore();
      viewerPanel?.attachStore(viewerStore);
    }
    viewerPanel?.setColumns(page.columns.map((label, i) => ({ key: `c${i}`, label })));
    viewerStore?.push(page.rows);
    viewerLoaded = reset ? page.rows.length : viewerLoaded + page.rows.length;
    viewerPanel?.render();
    viewerPanel?.setStatus(
      `${basenameOf(viewerInfo.path)} · ${viewerLoaded}/${page.total} 行` +
        (viewerInfo.truncated ? " · 内容已截断" : ""),
    );
    if (viewerMoreBtn) viewerMoreBtn.style.display = viewerLoaded < page.total ? "" : "none";
  } catch (err) {
    reportError(err);
  }
}

async function exportViewer(): Promise<void> {
  const info = viewerInfo;
  if (!info) return;
  const isCsv = info.kind === "xlsx"; // docx/pdf export as plain text
  const dest = await save({
    defaultPath: basenameOf(info.path) + (isCsv ? ".csv" : ".txt"),
    filters: [isCsv ? { name: "CSV", extensions: ["csv"] } : { name: "文本", extensions: ["txt"] }],
  });
  if (typeof dest !== "string") return;
  try {
    const stats = await viewerExportCsv({
      id: info.id,
      sheetIndex: viewerSheetSel?.selectedIndex ?? 0,
      targetPath: dest,
    });
    toastMsg(`已导出 ${stats.written} 行 → ${dest}`);
  } catch (err) {
    reportError(err);
  }
}

let timingDialog: import("./can-timing").TimingDialog | undefined;

async function openTiming(signals = false): Promise<void> {
  if (document.querySelector("dialog[open]")) return;
  if (timingDialog?.signals === signals) { timingDialog.resume(); return; }
  try {
    if (signals && !activeDbc) await importDbc();
    const { TimingDialog } = await import("./can-timing");
    if (document.querySelector("dialog[open]") || (signals && !activeDbc)) return;
    if (timingDialog?.signals === signals) { timingDialog.resume(); return; }
    timingDialog?.dismiss();
    const id = tabs.active()?.info.docId;
    const ds = id === undefined ? undefined : docStates.get(id);
    let doc;
    if (ds && id !== undefined) {
      const origin = editors.get(id);
      const before = origin?.snapshot();
      const { path, revision, encoding } = ds;
      const saved = canSources.get(id);
      const current = () => tabs.active()?.info.docId === id && docStates.get(id) === ds
        && ds.revision === revision && ds.encoding === encoding && ds.path === path
        && editors.get(id) === origin && (!before || !!origin?.unchanged(before));
      doc = {
        id, name: basenameOf(path) + (origin?.isDirty() || isDraft(path) ? "（未保存）" : ""),
        filter: canFilters.get(id) ?? {}, selection: selectedLineRange(id),
        kind: saved?.kind ?? (extOf(path) === "asc" ? "asc" : "candump"), regex: saved?.regex ?? "",
        current, trial: trialSource(id, current), input: () => lineInput(ds, origin),
        reveal: (line: number) => {
          if (canDockVisible && canDockEl?.classList.contains("is-large")) {
            canDockEl.querySelector<HTMLButtonElement>(".can-expand")?.click();
          }
          navigation.arrive(id, () => locateRecord(id, line, undefined, current));
        },
      };
    }
    timingDialog = new TimingDialog({
      catalog: signals ? activeDbc : undefined,
      doc, blf: blfView ? { path: blfView.path, filter: canFilters.get(BLF_KEY) ?? {} } : undefined,
      closed: () => { timingDialog = undefined; },
    });
  } catch (e) { reportError(e); }
}

function rememberCanSource(): void {
  const id = tabs.active()?.info.docId;
  if (id === undefined || blfView || !canSrcSel || !canRegexInput) return;
  canSources.set(id, { kind: canSrcSel.value, regex: canRegexInput.value });
  if (canRegexRow) canRegexRow.style.display = canSrcSel.value === "regex" ? "" : "none";
}

function syncCanSource(): void {
  if (!canSrcSel || !canRegexInput || !canRegexRow) return;
  const active = tabs.active()?.info;
  const saved = active && canSources.get(active.docId);
  canSrcSel.value = saved?.kind ?? (extOf(active?.path ?? "") === "asc" ? "asc" : "candump");
  canRegexInput.value = saved?.regex ?? "";
  canSrcSel.hidden = !!blfView;
  canRegexRow.style.display = !blfView && canSrcSel.value === "regex" ? "" : "none";
  const back = canDockEl?.querySelector<HTMLButtonElement>(".can-leave-blf");
  if (back) {
    back.hidden = !blfView;
    if (blfView) back.title = "当前 BLF 文件 " + blfView.path + "，点击返回日志";
  }
}

function saveCanFilter(filter: CanFilter): void {
  if (canFieldKey !== undefined) canFilters.set(canFieldKey, filter);
}

function buildCanFilterRow(): HTMLElement {
  canFields = new CanFilterBar((filter) => {
    saveCanFilter(filter);
    canPanel?.setFilter(filter);
  });
  return canFields.element;
}

function mkHost(): HTMLElement {
  const host = document.createElement("div");
  host.className = "can-host";
  return host;
}

function restoreFilterInputs(filter: CanFilter | undefined): void {
  canFieldKey = blfView ? BLF_KEY : tabs.active()?.info.docId;
  canFields?.restore(filter);
}

function toggleCanDock(): void {
  canDockVisible = !canDockVisible;
  if (canDockEl) {
    canDockEl.style.display = canDockVisible ? "" : "none";
    canDockEl.classList.toggle("is-open", canDockVisible);
  }
  if (canDockVisible) {
    tables?.hide();
    issues?.hide();
    if (mf4SessionId !== null) closeMf4(); // one bottom dock at a time
    if (parserDockVisible) toggleParserDock();
    if (viewerDockVisible) toggleViewerDock();
    ensurePanel();
    switchCanView();
  }
}

function openCurrentTrace(): void {
  const store = blfView?.store ?? canStores.get(tabs.active()?.info.docId ?? -1);
  if (!store?.length) return toastMsg("请先解析 CAN 报文或打开 BLF，收到报文后再查看趋势图");
  if (!canDockVisible) toggleCanDock();
  if (canFields && !canFields.commit(true)) return toastMsg("请先修正报文筛选条件");
  void canPanel?.openTrace();
}

/** Create the shared panel on first use, wiring row-activate → source jump. */
function ensurePanel(): void {
  if (canPanel || !canHostEl) return;
  canPanel = new CanPanel(canHostEl, {
    dbc: () => activeDbc?.info,
    onCompare: (reference, sample, current) => {
      const catalog = activeDbc;
      if (!catalog || !current()) return;
      void import("./can-compare").then(({ matchingDefinition }) => {
        if (catalog !== activeDbc || !current()) return;
        const target = matchingDefinition(catalog.info, reference, sample);
        if (!target) return toastMsg("两帧无法匹配同一条 DBC 定义");
        return showDbcBrowser(catalog, target, sample, reference, current);
      }).catch(reportError);
    },
    onDefinition: (frame, position) => {
      const catalog = activeDbc;
      if (!catalog) return;
      void import("./dbc-model").then(({ frameDefinition }) => {
        if (catalog !== activeDbc) return;
        const target = frameDefinition(catalog.info, frame, position);
        if (!target) return toastMsg("当前 DBC 与解码结果不匹配，请重新解析报文");
        return showDbcBrowser(catalog, target, frame.isRemote ? undefined : frame);
      }).catch(reportError);
    },
    traceFile: () => {
      if (blfView) return { name: basenameOf(blfView.path), source: { kind: "blf", path: blfView.path } };
      const docId = tabs.active()?.info.docId;
      if (docId === undefined) return;
      const ds = docStates.get(docId);
      if (ds) return { name: basenameOf(ds.path), source: { kind: "document", docId, revision: ds.revision } };
    },
    onRowActivate: (lineNumber, fromTrace) => {
      if (blfView) return;
      if (fromTrace && canDockEl?.classList.contains("is-large")) {
        canDockEl.querySelector<HTMLButtonElement>(".can-expand")?.click();
      }
      revealSourceLine(lineNumber);
    },
    onFilterChange: (filter) => {
      saveCanFilter(filter);
      restoreFilterInputs(filter);
      if (filter.signalName) canFields?.showSignal();
    },
    onCopy: copyText,
    onError: (e) => toastMsg(e),
  });
}

/** Show the active document's store+filter in the shared panel. */
function switchCanView(): void {
  syncCanSource();
  const current = blfView ? BLF_KEY : tabs.active()?.info.docId;
  if (canExportOwner !== current) clearCanExportMessage();
  if (!canPanel) return;
  if (blfView) {
    canPanel.attachStore(blfView.store);
    const f = canFilters.get(BLF_KEY) ?? {};
    canPanel.setFilter(f);
    restoreFilterInputs(f);
    if (canRunBtn && !canJob) canRunBtn.textContent = "重新解析 BLF";
    return;
  }
  const a = tabs.active();
  const docId = a?.info.docId ?? -1;
  // Reuse the doc's existing store (registered on first parse) instead of
  // minting a fresh empty one every switch, so re-attaching shows real frames.
  let store = docId >= 0 ? canStores.get(docId) : undefined;
  if (!store) {
    store = new FrameStore();
    if (docId >= 0) canStores.set(docId, store);
  }
  canPanel.attachStore(store);
  canPanel.setFilter((docId >= 0 && canFilters.get(docId)) || {});
  restoreFilterInputs(docId >= 0 ? canFilters.get(docId) : undefined);
  if (canRunBtn && !canJob) canRunBtn.textContent = "解析报文";
}

/** Frame row click → jump the matching source line (list 0-based, CM 1-based). */
function revealSourceLine(lineNumber: number): void {
  if (blfView) {
    toastMsg("BLF 无源文本，无法跳转到行");
    return;
  }
  const a = tabs.active();
  if (!a) return;
  locateRecord(a.info.docId, lineNumber);
}

function updateDbcBadge(): void {
  if (!canDbcLine) return;
  if (canRunBtn) canRunBtn.disabled = dbcLoading && !canJob;
  updateCanExportUi(canExportJob);
  const data = activeDbc;
  canDbcLine.hidden = !data && !dbcLoading;
  if (dbcLoading) {
    canDbcLine.textContent = "正在导入 DBC…";
    return;
  }
  if (!data) return;
  const warnings = data.info.errors.length;
  canDbcLine.classList.toggle("has-warnings", !!warnings);
  canDbcLine.textContent = (warnings ? `${warnings} 告警 · ` : "DBC：") + data.name +
    `（${data.info.messages.length} 报文）`;
  canDbcLine.title = `浏览 DBC 定义与导入告警 · ${data.path}`;
}

/** Reset decoded rows only after a valid replacement was imported. */
function replaceDbc(next?: import("./dbc-model").Catalog): boolean {
  const previous = activeDbc;
  if (timingDialog?.signals) timingDialog.dismiss();
  activeDbc = next;
  const hadFrames = (blfView?.store.length ?? 0) > 0 ||
    Array.from(canStores.values()).some(store => store.length > 0) || !!canJob;
  if (canJob) invalidateCan(canJob.owner);
  for (const id of canStores.keys()) invalidateCan(id);
  blfView?.store.clear();
  // Declaration numbers are local to one version of the DBC. Keep the
  // name on reload, and discard every DBC predicate on removal.
  for (const [key, old] of canFilters) {
    if (next && old.signalPosition === undefined) continue;
    const filter = { ...old };
    delete filter.signalPosition;
    if (!next) {
      delete filter.msgName;
      delete filter.signalName;
      delete filter.signalOp;
      delete filter.signalValue;
      delete filter.signalEnum;
      delete filter.signalEnumCode;
      delete filter.signalRaw;
    }
    canFilters.set(key, filter);
  }
  switchCanView();
  updateDbcBadge();
  if (previous) void dbcRelease(previous.info.dbcId).catch(reportError);
  return hadFrames;
}

async function importDbc(browse = false): Promise<void> {
  if (dbcLoading) return toastMsg("正在导入 DBC，请稍候");
  try {
    const picked = await open({ multiple: false, filters: [{ name: "DBC", extensions: ["dbc"] }] });
    if (typeof picked === "string") await loadDbc(picked, browse);
  } catch (e) { reportError(e); }
}

async function loadDbc(path: string, browse: boolean): Promise<void> {
  if (dbcLoading) return;
  dbcLoading = true;
  updateDbcBadge();
  try {
    const info = await dbcImport(path);
    const name = basenameOf(path);
    const data = { path, name, info };
    if (!info.messages.length) {
      await showDbcBrowser(data);
      return;
    }
    const hint = replaceDbc(data) ? "，请重新解析报文" : "";
    if (browse) await showDbcBrowser(data);
    else toastMsg(info.errors.length
      ? `已导入 ${name}，${info.errors.length} 处告警，点击 DBC 名称查看${hint}`
      : `已导入 ${name}${hint}`);
  } catch (e) {
    reportError(e);
  } finally {
    dbcLoading = false;
    updateDbcBadge();
  }
}

async function browseDbc(): Promise<void> {
  if (dbcLoading) return toastMsg("正在导入 DBC，请稍候");
  if (!activeDbc) return importDbc(true);
  return showDbcBrowser(activeDbc);
}

async function showDbcBrowser(
  data: import("./dbc-model").Catalog, target?: import("./dbc-model").FrameDefinition,
  sample?: import("./dbc-trial-model").Sample,
  reference?: import("./dbc-trial-model").Sample, current?: () => boolean,
): Promise<void> {
  const preview = !data.info.messages.length;
  const previous = activeDbc;
  const id = tabs.active()?.info.docId, blf = blfView;
  const discard = () => { if (preview) void dbcRelease(data.info.dbcId).catch(reportError); };
  try {
    const { DbcBrowser } = await import("./dbc-browser");
    if (dbcBrowser || document.querySelector("dialog[open]") || previous !== activeDbc || (current && !current())) {
      discard();
      return;
    }
    dbcBrowser = new DbcBrowser({
      catalog: data, target, sample, reference, active: !preview, binary: !!blf,
      current: () => previous === activeDbc,
      closed: () => { dbcBrowser = undefined; discard(); },
      reload: () => void loadDbc(data.path, true),
      release: () => {
        const reset = replaceDbc();
        toastMsg(reset ? "已移除 DBC，请重新解析报文" : "已移除 DBC");
      },
      filter: filter => {
        if (blf !== blfView || id !== tabs.active()?.info.docId) return toastMsg("当前文档已切换，请重新选择筛选条件");
        if (!blf && id === undefined) return toastMsg("请先打开日志或 BLF 文件");
        if (!canDockVisible) toggleCanDock();
        restoreFilterInputs(filter);
        saveCanFilter(filter);
        canPanel?.showFrames(filter);
        if (filter.signalName) canFields?.showSignal();
        if (!(blf?.store ?? canStores.get(id!))?.length && !canJob) toastMsg("已设置筛选，请点击解析报文");
      },
      jump: line => void openDbcLine(data.path, line),
    });
  } catch (e) {
    discard();
    reportError(e);
  }
}

async function openDbcLine(path: string, line: number): Promise<void> {
  const previous = tabs.active()?.info.docId;
  if (!await openPath(path)) return;
  const id = tabs.active()?.info.docId;
  if (id === undefined) return;
  if (canDockVisible && canDockEl?.classList.contains("is-large")) {
    canDockEl.querySelector<HTMLButtonElement>(".can-expand")?.click();
  }
  navigation.arrive(previous, () => locateRecord(id, line));
  if (editors.get(id)?.isDirty()) toastMsg("已按导入时的行号定位，当前 DBC 有未保存的修改");
}

/** Pick a .blf and stream it into the dock (replacing any previous BLF table). */
async function openBlfFile(): Promise<void> {
  const picked = await open({
    multiple: false,
    filters: [{ name: "BLF", extensions: ["blf"] }],
  });
  if (typeof picked !== "string") return;
  await startBlfParse(picked);
}

async function startBlfParse(path: string): Promise<void> {
  if (dbcLoading) return toastMsg("正在导入 DBC，请稍候");
  if (canJob || canExportJob) {
    toastMsg(canJob ? "解析进行中，请稍候…" : "导出进行中，请稍候…");
    return;
  }
  if (!canDockVisible) toggleCanDock();
  ensurePanel();
  const store = new FrameStore();
  if (blfView?.path !== path) canFilters.delete(BLF_KEY);
  blfView = { path, store };
  syncCanSource();
  store.clear();
  canPanel!.attachStore(store);
  const f = canFilters.get(BLF_KEY) ?? {};
  canPanel!.setFilter(f);
  restoreFilterInputs(f);
  const job = new StreamJob(BLF_KEY, canCancel);
  setCanJob(job);
  try {
    job.bind(await canParseBlf({
      path,
      dbcId: activeDbc?.info.dbcId ?? null,
      onBatch: frames => {
        if (canJob !== job || job.stopped || blfView?.store !== store) return;
        store.push(frames);
        canPanel?.render();
      },
      onDone: s => {
        if (canJob !== job) return;
        job.finish();
        setCanJob(undefined);
        if (blfView?.store !== store) return;
        if (s.error) toastMsg(`BLF 解析中断：${s.error}`);
        else if (job.stopped || s.cancelled) toastMsg(`已停止，保留 ${store.length} 帧`);
        else toastMsg(`BLF 解码 ${s.decoded} 帧，跳过 ${s.skipped} 个对象`);
        canPanel?.render();
      },
    }));
  } catch (err) {
    if (canJob !== job) return;
    blfView = null;
    reportError(err);
    setCanJob(undefined);
    switchCanView();
  }
}

function onCanRunClick(): void {
  if (canJob) {
    canJob.stop();
    if (canRunBtn) canRunBtn.textContent = "停止中…";
  } else if (blfView) void startBlfParse(blfView.path);
  else void parseActive();
}

function setCanJob(job: StreamJob | undefined): void {
  canJob = job;
  if (canRunBtn) canRunBtn.textContent = job ? "停止" : blfView ? "重新解析 BLF" : "解析报文";
  updateCanExportUi(canExportJob);
}

function clearCanExportMessage(): void {
  if (!canExportStatus || canExportJob) return;
  canExportStatus.textContent = "";
  canExportStatus.title = "";
  canExportOwner = undefined;
}

function invalidateCan(id: number): void {
  if (canExportOwner === id) clearCanExportMessage();
  if (canJob?.owner === id) {
    canJob.stop();
    setCanJob(undefined);
  }
  const store = canStores.get(id);
  if (store?.length) {
    store.clear();
    if (id === tabs.active()?.info.docId && !blfView) {
      canPanel?.attachStore(store);
      canPanel?.setFilter(canFilters.get(id) ?? {});
    }
  }
}

function updateCanExportUi(job: StreamJob | undefined): void {
  canExportJob = job;
  for (const b of canExportBtns) b.disabled = dbcLoading || !!job || !!canJob;
  if (canExportCancelBtn) canExportCancelBtn.style.display = job ? "" : "none";
}

function exportResult(
  s: { written: number; errored: boolean; cancelled: boolean; outputMessage?: string },
  unit: "行" | "帧", path?: string,
): string {
  if (s.errored) return s.outputMessage ?? "导出失败，未保存结果";
  if (s.cancelled) {
    const note = s.outputMessage ?? `已保留 ${s.written} ${unit}`;
    return "已取消，" + note;
  }
  return `已导出 ${s.written} ${unit}` + (path ? " → " + basenameOf(path) : "");
}

/** Export the active view's CAN frames (document re-decode or BLF, spec §7.5). */
async function onCanExport(format: "csv" | "jsonl"): Promise<void> {
  if (dbcLoading) return toastMsg("正在导入 DBC，请稍候");
  const blf = blfView;
  const a = tabs.active();
  if (!blf && !a) {
    toastMsg("请先打开一个文档");
    return;
  }
  if (canExportJob || canJob) {
    toastMsg("CAN 任务进行中，请稍候…");
    return;
  }
  if (canFields && !canFields.commit(true)) {
    if (!canDockVisible) toggleCanDock();
    toastMsg("请先修正报文筛选条件");
    return;
  }
  const docId = a ? a.info.docId : null;
  const filter = canFilters.get(blf ? BLF_KEY : docId!) ?? {};
  const dbcId = activeDbc?.info.dbcId ?? null;
  const sourceKind = canSrcSel!.value;
  const regex = sourceKind === "regex" ? canRegexInput!.value : null;
  const ds = docId !== null ? docStates.get(docId) : undefined;
  const origin = docId === null || blf ? undefined : editors.get(docId);
  const before = origin?.snapshot();
  const revision = ds?.revision;
  const encoding = ds?.encoding;
  const base = blf ? basenameOf(blf.path) : ds ? basenameOf(ds.path) : "can";
  const path = await save({
    defaultPath: `${base}.${format}`,
    filters: [{ name: format === "csv" ? "CSV" : "JSONL", extensions: [format] }],
  });
  if (typeof path !== "string") return;
  if (canJob || canExportJob) return toastMsg("CAN 任务进行中，请稍候…");
  if (dbcId !== (activeDbc?.info.dbcId ?? null)) return toastMsg("DBC 已变化，请重新导出");
  if (blf ? blfView !== blf : !ds || docStates.get(docId!) !== ds ||
      ds.revision !== revision || ds.encoding !== encoding || (before && !origin?.unchanged(before))) {
    return toastMsg("源文档已变化，请重新导出");
  }
  const job = new StreamJob(blf ? BLF_KEY : docId!, exportCanCancel);
  canExportOwner = job.owner;
  updateCanExportUi(job);
  if (canExportStatus) canExportStatus.textContent = "导出中…";
  const onProgress = (p: { written: number }): void => {
    if (canExportJob !== job || job.stopped) return;
    if (canExportStatus) canExportStatus.textContent = `导出中… ${p.written} 帧`;
  };
  const onDone = (s: CanExportStats): void => {
    if (canExportJob !== job) return;
    job.finish();
    updateCanExportUi(undefined);
    const msg = exportResult(s, "帧", path);
    if (canExportStatus) {
      canExportStatus.textContent = msg;
      canExportStatus.title = msg;
    }
    if (job.owner !== (blfView ? BLF_KEY : tabs.active()?.info.docId)) clearCanExportMessage();
    toastMsg(msg);
  };
  try {
    if (blf) {
      const args = { path: blf.path, dbcId, filter, targetPath: path, onProgress, onDone };
      job.bind(format === "csv" ? await exportBlfCsv(args) : await exportBlfJsonl(args));
    } else {
      const args = {
        docId: docId!,
        input: lineInput(ds, origin),
        dbcId,
        sourceKind,
        regex,
        filter,
        targetPath: path,
        onProgress,
        onDone,
      };
      job.bind(format === "csv" ? await exportCsv(args) : await exportJsonl(args));
    }
  } catch (err) {
    if (canExportJob !== job) return;
    updateCanExportUi(undefined);
    if (canExportStatus) canExportStatus.textContent = "导出失败";
    reportError(err);
  }
}

function cancelCanExport(): void {
  canExportJob?.stop();
  if (canExportStatus) canExportStatus.textContent = "正在取消导出…";
}

async function parseActive(): Promise<void> {
  if (dbcLoading) return toastMsg("正在导入 DBC，请稍候");
  // Re-entrancy guard lives here (not only in the button handler) so the command
  // palette's `can-parse` entry can't start a second run that double-fills the
  // table while one is already streaming. Shares the dock's single-flight with export.
  if (canJob || canExportJob) {
    toastMsg(canJob ? "解析进行中，请稍候…" : "导出进行中，请稍候…");
    return;
  }
  const a = tabs.active();
  if (!a) {
    toastMsg("请先打开一个文档");
    return;
  }
  if (!canDockVisible) toggleCanDock();
  ensurePanel();
  if (blfView) {
    blfView = null;
    canFilters.delete(BLF_KEY);
    switchCanView();
  }
  const docId = a.info.docId;

  // Validate inputs BEFORE touching the store: a rejected launch (empty regex)
  // must leave the previous table intact rather than clear it and stream nothing.
  const sourceKind = canSrcSel!.value;
  const regex = sourceKind === "regex" ? canRegexInput!.value : null;
  if (sourceKind === "regex" && regex === "") {
    toastMsg("正则源需填写含命名组 id/data 的正则");
    return;
  }

  const store = new FrameStore();
  const job = new StreamJob(docId, canCancel);
  setCanJob(job);
  // Keep the last table if validation rejects this request. A new stream
  // takes ownership only on its first batch or a successful empty result.
  const attach = () => {
    if (canStores.get(docId) === store) return;
    canStores.set(docId, store);
    if (tabs.active()?.info.docId === docId && !blfView) {
      canPanel?.attachStore(store);
      canPanel?.setFilter(canFilters.get(docId) ?? {});
    }
  };
  try {
    const input = lineInput(docStates.get(docId), editors.get(docId));
    job.bind(await canParse({
      docId, input, dbcId: activeDbc?.info.dbcId ?? null, sourceKind, regex,
      onBatch: frames => {
        if (canJob !== job || job.stopped) return;
        store.push(frames);
        attach();
        if (tabs.active()?.info.docId === docId) canPanel?.render();
      },
      onDone: s => {
        if (canJob !== job) return;
        job.finish();
        setCanJob(undefined);
        if (s.error) {
          if (canStores.get(docId) === store) invalidateCan(docId);
          toastMsg(`解析失败：${s.error}`);
        } else if (job.stopped || s.cancelled) {
          toastMsg(store.length ? `已停止，保留 ${store.length} 帧` : "已停止解析");
        } else {
          attach();
          const source = input.text !== null ? "编辑器内容 · " : "";
          toastMsg(`${source}解码 ${s.decoded} 帧，跳过 ${s.skipped} 行`);
        }
        if (tabs.active()?.info.docId === docId) canPanel?.render();
      },
    }));
  } catch (err) {
    if (canJob !== job) return;
    reportError(err);
    setCanJob(undefined);
  }
}

/** Use the document's own source even if the dock is hidden or showing BLF. */
async function decodeSelection(): Promise<void> {
  if (dbcLoading) return toastMsg("正在导入 DBC，请稍候");
  const active = tabs.active()?.info;
  if (!active) return toastMsg("请先打开一个文档");
  const { docId, path } = active;
  const source = canSources.get(docId);
  const sourceKind = source?.kind ?? (extOf(path) === "asc" ? "asc" : "candump");
  const regex = sourceKind === "regex" ? source?.regex : undefined;
  if (sourceKind === "regex" && !regex?.trim()) return toastMsg(CAN_REGEX_HINT);
  const handle = editors.get(docId);
  const dbcId = activeDbc?.info.dbcId ?? null;
  try {
    let text: string;
    if (handle) {
      const { state } = handle.view;
      const sel = state.selection.main;
      const { from, to } = sel.empty ? state.doc.lineAt(sel.from) : sel;
      if (to - from > SNIPPET_LIMIT) return toastMsg(SNIPPET_TOO_LARGE);
      text = state.sliceDoc(from, to);
    } else {
      const selected = lists.get(docId)?.selectionRanges(1);
      if (selected?.count !== 1 || !selected.ranges) return toastMsg("请在只读日志中选中一行报文");
      const record = recordSnapshot(docId, selected.ranges, 1);
      if (!record) return;
      const page = await docLinePage(record.selection, 0);
      if (page.pages > 1) return toastMsg(SNIPPET_TOO_LARGE);
      text = page.text;
    }
    if (tabs.active()?.info.docId !== docId || dbcId !== (activeDbc?.info.dbcId ?? null)) return;
    const f = await canDecodeSnippet({ text: snippetLine(text), dbcId, sourceKind, regex });
    if (tabs.active()?.info.docId !== docId || dbcId !== (activeDbc?.info.dbcId ?? null)) return;
    const sig = f.signals.length ? `，${f.signals.length} 信号` : "";
    const length = f.isRemote ? `请求 ${f.dlc} 字节` : `${f.dlc} 字节`;
    toastMsg(`通道 ${f.channel} · ${kindLabel(f)} ${f.canIdHex}${f.msgName ? " " + f.msgName : ""} · ${length}${sig}`);
  } catch (err) {
    if (tabs.active()?.info.docId === docId) {
      toastMsg(err instanceof IpcError ? err.zh : err instanceof Error ? err.message : String(err));
    }
  }
}

async function openFile(monitor = false): Promise<void> {
  const picked = await open({
    title: monitor ? "打开并监控日志" : undefined,
    multiple: true,
    filters: [{ name: "日志/文本", extensions: ["*"] }],
  });
  const paths = typeof picked === "string" ? [picked] : picked;
  if (Array.isArray(paths)) await openPaths(paths, monitor);
}

/** The review loads on demand. Recognition never blocks regular file I/O. */
let ocrReview: import("./ocrreview").OcrReview | undefined;
let pickingImage = false;

async function openImageOcr(): Promise<void> {
  if (ocrReview || pickingImage) return;
  pickingImage = true;
  try {
    const picked = await open({
      multiple: false,
      filters: [
        { name: "图片", extensions: ["png", "jpg", "jpeg", "bmp", "webp", "tif", "tiff"] },
      ],
    });
    if (typeof picked !== "string") return;
    const { showOcrReview } = await import("./ocrreview");
    const name = basenameOf(picked);
    const stem = name.replace(/\.[^.]+$/, "") || "图片";
    ocrReview = showOcrReview({
      name,
      recognize: (engine, language, tick, signal) => ocrImage(picked, engine, language, tick, signal),
      extract: (text, ext) => newDraft(text, `${stem}-OCR.${ext}`),
      copy: (text) => navigator.clipboard.writeText(text),
      confirmDiscard: (question) => ask(question, {
        title: "图片转文字", kind: "warning", okLabel: "继续", cancelLabel: "取消",
      }),
      onClose: () => {
        ocrReview = undefined;
        tabs.active()?.view.focus();
      },
    });
  } catch (err) {
    reportError(err);
  } finally {
    pickingImage = false;
  }
}

async function newDraft(text = "", name?: string, restore?: RecoveryEntry): Promise<boolean> {
  preserveStartupFocus();
  // Cancel before waiting for IPC. Otherwise a completed worker can still
  // write to the old tab while the new tab is being constructed.
  if (editBar instanceof LineBar) editBar.close();
  while (busy) await nextIdle();
  const key = restore && isDraft(restore.path)
    ? restore.path
    : draftKey(name ?? nextDraftName(tabs.list().map((t) => t.path)));
  const existing = tabs.list().find((t) => t.path === key);
  if (existing) {
    tabs.activate(existing.docId);
    return true;
  }
  setBusy(true);
  let opened: number | undefined;
  try {
    const info = await docNew(text);
    opened = info.docId;
    await mountDoc(info, key);
    if (restore) {
      // If the source disappeared, keep its recovery key until the first
      // successful Save As. A second crash must not lose the only copy.
      ownedShadows.set(info.docId, restore.path);
      const ds = docStates.get(info.docId)!;
      const h = editors.get(info.docId)!;
      ds.encoding = restore.encoding || ds.encoding;
      ds.eol = restore.eol || ds.eol;
      h.setEol(ds.eol);
      syncStatus(info.docId);
      updateInspector(info.docId);
    }
    return true;
  } catch (err) {
    if (opened !== undefined && !tabs.get(opened)) void docClose(opened).catch(() => {});
    reportError(err);
    return false;
  } finally {
    setBusy(false);
  }
}

async function openPaths(paths: string[], monitor = false): Promise<void> {
  let failed = 0;
  for (const path of paths) {
    if (!(await openPath(path, monitor ? { monitor: "follow" } : undefined))) failed++;
  }
  if (paths.length > 1 && failed) toastMsg(`已处理 ${paths.length} 个文件，${failed} 个无法打开`);
}

interface OpenOptions {
  monitor?: MonitorMode;
  quiet?: boolean;
  restoring?: boolean;
  startup?: StartupPlan;
  location?: FileLocation;
  index?: number;
}

// Compute this at the point of insertion. A foreground open, tab drag or
// keyboard command may have arrived while the file was being decoded.
function tabPlacement(path: string, opts?: OpenOptions): TabPlacement {
  if (!opts?.startup) return { index: opts?.index };
  return {
    index: opts.startup.index(path, tabs.list()),
    background: opts.restoring || startupInteracted,
    focus: !startupInteracted,
  };
}

async function openPath(path: string, opts?: OpenOptions): Promise<boolean> {
  if (!opts?.startup) {
    preserveStartupFocus();
    if (editBar instanceof LineBar) editBar.close();
  }
  while (busy || (opts?.startup && (savingAll || closePending))) await nextIdle();
  const existing = tabs.list().find((t) => t.path === path);
  if (existing) {
    closedFiles.forget(path);
    if (!tabPlacement(path, opts).background) tabs.activate(existing.docId);
    if (opts?.monitor) await changeMonitor(existing.docId, true);
    return true;
  }
  openingStartupFile = !!opts?.startup;
  setBusy(true);
  let opened: number | undefined;
  try {
    // A small number of very long lines can finish indexing before the open
    // response gets back. Replay the latest early tick after mounting the list.
    let mounted = false;
    let early: IndexProgress | undefined;
    const info = await docOpen(path, (progress) => {
      if (mounted) onIndexProgress(progress);
      else early = progress;
    }, tabs.list().map(({ docId }) => docId), opts?.restoring, opts?.location?.encoding,
      !!(opts?.monitor || opts?.location?.monitor));
    if (tabs.get(info.docId)) {
      closedFiles.forget(path);
      if (!tabPlacement(path, opts).background) tabs.activate(info.docId);
      if (opts?.monitor) await changeMonitor(info.docId, true);
      return true;
    }
    opened = info.docId;
    mountingDocs.add(opened);
    // The shell also sends small logs directly to the list when monitoring.
    if (info.mode === "readonly") mountList(info, path, opts);
    else await mountDoc(info, path, opts);
    mounted = true;
    closedFiles.forget(path);
    if (opts?.location) restoreLocation(info.docId, opts.location);
    if (early) onIndexProgress(early);
    // Install the baseline before releasing appends queued during mount.
    if (docStates.get(info.docId)?.alertPreset) {
      try { await ensureAlertPanel(info.docId, true); }
      catch (error) { reportError(error); }
    }
    void refreshWatchStatus(); // a new directory may have failed to watch
    if (!opts?.restoring) void refreshRecent();
    saveSession();
    return true;
  } catch (err) {
    if (opened !== undefined && !tabs.get(opened)) {
      monitorPoll.set(opened, false);
      docStates.delete(opened);
      indexed.delete(opened);
      void docClose(opened).catch(() => {});
    }
    if (!opts?.quiet) reportError(err); // startup restore skips missing files
    return false;
  } finally {
    if (opened !== undefined) {
      mountingDocs.delete(opened);
      externalEvents.flush(opened);
    }
    openingStartupFile = false;
    setBusy(false);
  }
}

let editBar: import("./format-view").FormatBar | import("./line-preview").LinePreview | LineBar | undefined;
let editRequest = 0;

function previewLines(h = activeEditor()): void {
  if (!h) { toastMsg("请先打开可编辑的文档"); return; }
  editBar?.close();
  h.focus();
  const request = ++editRequest;
  const { doc, selection } = h.view.state;
  const active = () => request === editRequest && activeEditor() === h;
  void import("./line-preview").then(({ LinePreview }) => {
    if (!active() || h.view.state.doc !== doc || !h.view.state.selection.eq(selection) ||
        document.querySelector("dialog[open], .modal-3way")) return;
    const bar = editBar = new LinePreview({
      editor: h, name: basenameOf(docStates.get(h.docId)!.path), active,
      create: newDraft, notify: toastMsg,
      closed: () => { if (editBar === bar) editBar = undefined; },
    });
  }).catch(reportError);
}

function chooseLines(h: EditorHandle | undefined): void {
  if (!h) { toastMsg("请先打开可编辑的文档"); return; }
  const { selection } = h.view.state;
  const scope = selection.ranges.length === 1 && selection.main.empty ? "全文" : "选区所在行";
  openCommandList(`搜索行操作 · ${scope}`, lineCommands(op => {
    if (activeEditor() === h) h.lineOp(op);
  }), "line-actions");
}

function startLineTask(h: EditorHandle, task: LineTask): void {
  if (activeEditor() !== h || !task.current()) return;
  editBar?.close();
  h.focus();
  const request = ++editRequest;
  const bar = editBar = new LineBar(h.docId, task, {
    active: () => request === editRequest && activeEditor() === h &&
      !document.querySelector("dialog[open], .palette-overlay, .modal-3way"),
    focus: h.focus, notify: toastMsg,
    closed: () => { if (editBar === bar) editBar = undefined; },
  });
  tabsEl.querySelector(".tabbar")!.after(bar.root);
  void bar.run();
}

function applyFormatter(kind: FormatCommand): void {
  const h = activeEditor();
  if (!h) { toastMsg("请先打开可编辑的文档"); return; }
  editBar?.close();
  h.focus();
  const request = ++editRequest;
  const { doc, selection } = h.view.state;
  const current = () => request === editRequest && activeEditor() === h && h.view.state.doc === doc &&
    !document.querySelector("dialog[open], .palette-overlay, .modal-3way");
  void import("./format-view").then(({ FormatBar }) => {
    if (!current() || !h.view.state.selection.eq(selection)) return;
    const bar = editBar = new FormatBar(h.docId, {
      view: h.view, current, notify: toastMsg,
      anchors: () => [...h.anchors(), ...navigation.anchors(h.docId)],
      closed: () => { if (editBar === bar) editBar = undefined; },
    });
    tabsEl.querySelector(".tabbar")!.after(bar.root);
    return bar.run(kind);
  }).catch(reportError);
}

/** Index progress tick (Plan 37): non-done ticks move the 待索引 boundary and
 *  refresh the active list (throttled); the done tick corrects the real total. */
let lastIndexRefresh = 0;
function onIndexProgress(p: IndexProgress): void {
  const ds = docStates.get(p.docId);
  if (!ds || !indexing.has(p.docId)) return;
  const previous = indexed.get(p.docId) ?? 0;
  indexed.set(p.docId, p.indexedLines);
  const list = lists.get(p.docId);
  if (!list) return;
  if (p.error) pendingSourceLines.delete(p.docId);
  if (!p.done && !p.error) pendingSourceLines.resume(p.docId);
  if (p.done || p.error) {
    indexing.delete(p.docId);
    ds.totalLines = p.indexedLines;
    ds.partialIndex = !!p.error;
    if (!p.error) alertPanels.get(p.docId)?.tracker.indexed();
    if (!p.error) list.loadBookmarkLines(list.bookmarkLines().filter(n => n <= p.indexedLines));
    if (bookmarkDialog?.id === p.docId) {
      if (p.error) bookmarkDialog.invalidate();
      else bookmarkDialog.indexed();
    }
    pendingSourceLines.resume(p.docId);
    if (p.docId === tabs.active()?.info.docId) {
      updateInspector(p.docId);
    }
    list.refreshTail(previous);
    const follow = followStates.get(p.docId);
    if (follow?.on && !follow.paused) list.scrollToBottom();
    if (p.error) {
      toastMsg("索引中断，已保留可读部分。请重新加载文件。");
      tabs.setExternalFlag(p.docId, true);
    }
    if (pendingTail.delete(p.docId)) {
      if (p.error) void reloadDocFromDisk(p.docId, ds.path);
      else void handleReadonlyAppend(p.docId, ds.path);
    }
    return;
  }
  ds.totalLines = Math.max(ds.totalLines, p.indexedLines);
  const now = Date.now();
  if (p.docId === tabs.active()?.info.docId && now - lastIndexRefresh >= 120) {
    lastIndexRefresh = now;
    updateInspector(p.docId);
    list.refreshTail(previous);
    if (bookmarkDialog?.id === p.docId) bookmarkDialog.indexed();
  }
}

/** Write an immutable payload after 2s idle. Preserve any previous run's
 * pending recovery if the file is edited before the user reviews it. */
function fireRecovery(docId: number): void {
  const ds = docStates.get(docId);
  const h = editors.get(docId);
  if (!recoveryOn || !ds || !h?.isDirty()) return;
  let path = ownedShadows.get(docId);
  if (!path) {
    const inUse = recoveryEntries.some((e) => e.path === ds.path) ||
      [...ownedShadows.values()].includes(ds.path);
    path = inUse ? draftKey(basenameOf(ds.path)) : ds.path;
    ownedShadows.set(docId, path);
  }
  const payload = { path, encoding: ds.encoding, eol: h.eol(), text: h.getText() };
  void recoveryWrites.run(path, () => recoverySave(payload)).catch(() => {
    if (ownedShadows.get(docId) === path) toastMsg(`无法写入 ${basenameOf(ds.path)} 的恢复副本，请及时保存`);
  });
}

function scheduleRecovery(docId: number): void {
  if (recoveryOn && editors.get(docId)?.isDirty()) recoveryDebounce.schedule(docId);
}

/** Only a restored shadow or one created in this editing session belongs to
 * this tab. A clean close/reload must leave unrelated crash data intact. */
function cancelRecovery(docId: number): void {
  recoveryDebounce.cancel(docId);
  const path = ownedShadows.get(docId);
  if (!path) return;
  ownedShadows.delete(docId);
  void recoveryWrites.run(path, () => recoveryDiscard(path)).catch(reportError);
}

// ---- crash recovery UI (spec §4.4/§10, M3 B1) -------------------------------

function removeRecoveryBanner(): void {
  recoveryBannerEl?.remove();
  recoveryBannerEl = null;
}

function renderRecoveryBanner(): void {
  removeRecoveryBanner();
  if (recoveryEntries.length === 0) return;
  const box = document.createElement("div");
  box.className = "recovery-banner";
  box.setAttribute("role", "status");
  const head = document.createElement("div");
  head.className = "recovery-head";
  head.textContent = `发现 ${recoveryEntries.length} 个未保存恢复项（崩溃恢复）`;
  const list = document.createElement("div");
  list.className = "recovery-list";
  for (const e of recoveryEntries) {
    const row = document.createElement("div");
    row.className = "recovery-row";
    const label = document.createElement("span");
    label.className = "recovery-label";
    label.textContent = `${basenameOf(e.path)} · ${formatSavedAt(e.savedAtMs)} · ${humanSize(e.sizeBytes)}`;
    label.title = documentTitle(e.path);
    const ok = mkBtn("恢复", "把影子内容恢复到编辑器（恢复后仍未保存）", () => void restoreRecovery(e));
    const no = mkBtn("丢弃", "删除该影子，不再提示", () => void discardRecovery(e.path));
    row.append(label, ok, no);
    list.append(row);
  }
  const foot = document.createElement("div");
  foot.className = "recovery-foot";
  foot.append(
    mkBtn("全部丢弃", "删除全部恢复项", () => void discardAllRecovery()),
    mkBtn("关闭", "暂时收起（影子保留，下次启动再问）", () => removeRecoveryBanner()),
  );
  box.append(head, list, foot);
  document.body.append(box);
  recoveryBannerEl = box;
}

async function checkRecovery(): Promise<void> {
  if (!recoveryOn) {
    removeRecoveryBanner();
    return;
  }
  try {
    const entries = await recoveryList();
    if (!recoveryOn) return;
    const owned = new Set(ownedShadows.values());
    recoveryEntries = entries.filter((e) => !owned.has(e.path));
  } catch {
    return; // a config/dir problem must never block startup
  }
  renderRecoveryBanner();
}

function forgetRecoveryEntry(path: string): void {
  recoveryEntries = recoveryEntries.filter((e) => e.path !== path);
  renderRecoveryBanner();
}

async function discardRecovery(path: string): Promise<void> {
  if (restoring.has(path)) return;
  restoring.add(path);
  try {
    await recoveryWrites.run(path, () => recoveryDiscard(path));
    forgetRecoveryEntry(path);
  } catch (err) {
    reportError(err);
  } finally {
    restoring.delete(path);
  }
}

async function discardAllRecovery(): Promise<void> {
  for (const e of [...recoveryEntries]) await discardRecovery(e.path);
}

/** Never replace a dirty editor or a file which is no longer editable.
 * In these cases use a separate draft so the two versions remain available. */
async function restoreRecovery(e: RecoveryEntry): Promise<void> {
  if (busy || restoring.has(e.path)) return;
  restoring.add(e.path);
  try {
    const c = await recoveryLoad(e.path);
    const name = basenameOf(e.path);
    if (!isDraft(e.path)) await openPath(e.path, { quiet: true });
    const tab = tabs.list().find((t) => t.path === e.path);
    const h = tab && editors.get(tab.docId);
    const ds = tab && docStates.get(tab.docId);
    if (!tab || !h || !ds || isDraft(e.path) || h.isDirty() || watchReloading.has(tab.docId)) {
      if (!await newDraft(c.text, name, e)) return;
      forgetRecoveryEntry(e.path);
      toastMsg(`已将 ${name} 恢复到未保存的文档`);
      return;
    }
    const docId = tab.docId;
    // Synchronous from here through the edit. The disk tab was just checked
    // to be clean, so a delayed recovery_load cannot clobber newer changes.
    h.replaceText(c.text);
    ds.encoding = c.encoding || ds.encoding;
    ds.eol = c.eol || ds.eol;
    h.setEol(ds.eol);
    ownedShadows.set(docId, e.path);
    forgetRecoveryEntry(e.path);
    if (h.isDirty()) scheduleRecovery(docId);
    else cancelRecovery(docId);
    syncStatus(docId);
    tabs.refreshDirty(docId);
    updateInspector(docId);
    refreshSidebar();
    toastMsg(h.isDirty() ? `已恢复 ${name}（仍未保存）` : `${name} 与磁盘内容一致`);
  } catch (err) {
    reportError(err);
  } finally {
    restoring.delete(e.path);
  }
}

async function onRecoveryToggle(want: boolean): Promise<void> {
  try {
    await recoverySetEnabled(want);
    recoveryOn = want;
    if (want) {
      await checkRecovery();
      for (const id of editors.keys()) scheduleRecovery(id);
    } else {
      recoveryDebounce.cancelAll();
      recoveryEntries = [];
      removeRecoveryBanner();
    }
  } catch (err) {
    if (recoveryChk) recoveryChk.checked = !want; // roll back the checkbox
    reportError(err);
  }
}

async function initRecovery(): Promise<void> {
  try {
    recoveryOn = await recoveryEnabled();
  } catch {
    recoveryOn = true; // default on when the config cannot be read
  }
  if (recoveryChk) recoveryChk.checked = recoveryOn;
  if (recoveryOn) await checkRecovery();
}

// ---- editor parity commands (Plan 27: line ops / wrap / font zoom) ----------

let editorWrapOn = loadFlag("lumelog.ui.wrap", true);

// ---- saved macros (Plan 30: cross-session persistence) -----------------------

const MACRO_KEY = "lumelog.macros.v1";
let savedMacros: NamedMacro[] = (() => {
  try {
    return parseMacros(localStorage.getItem(MACRO_KEY));
  } catch {
    return [];
  }
})();

function persistMacros(): void {
  try {
    localStorage.setItem(MACRO_KEY, serializeMacros(savedMacros));
  } catch {
    /* storage unavailable/over quota: keep the session copy, toast on save */
  }
}

// ---- document tags (Plan 33: inspector, keyed by path) -----------------------

const TAG_KEY = "lumelog.doc-tags.v1";
let tagStore: TagStore = (() => {
  try {
    return parseTagStore(localStorage.getItem(TAG_KEY));
  } catch {
    return {};
  }
})();

// ---- macro keyboard bindings (Plan 41) ---------------------------------------

const MACRO_BIND_KEY = "lumelog.keymap.macros.v1";
let macroBindings: MacroBindings = (() => {
  try {
    return parseMacroBindings(localStorage.getItem(MACRO_BIND_KEY));
  } catch {
    return {};
  }
})();

function persistMacroBindings(): void {
  try {
    localStorage.setItem(MACRO_BIND_KEY, serializeMacroBindings(macroBindings));
  } catch {
    /* storage unavailable: bindings stay session-only */
  }
}

function persistTags(): void {
  try {
    localStorage.setItem(TAG_KEY, serializeTagStore(tagStore));
  } catch {
    /* storage unavailable: session-only tags */
  }
}

// ---- workspace session restore (Plan 40) -------------------------------------

const SESSION_KEY = "lumelog.session.v1";

let directorySearch: import("./findfiles").FindFiles | undefined;

let searchVersion = 0;
function searchableTabs(): FifTab[] {
  const result: FifTab[] = [];
  for (const [i, { docId }] of tabs.list().entries()) {
    const state = docStates.get(docId);
    if (!state || (!editors.has(docId) && !lists.has(docId))) continue;
    const { revision, encoding, path, totalLines } = state;
    const kind = isDraft(path) ? "draft" : editors.get(docId)?.isDirty() ? "edited" : state.monitor ? "monitor" : "file";
    result.push({
      docId, revision, position: i + 1, encoding, kind, name: basenameOf(path),
      path: kind === "draft" ? "" : path, lines: totalLines, version: state.searchVersion ??= ++searchVersion,
    });
  }
  return result;
}

function currentSearchTab(tab: FifTab, line?: number): boolean {
  const state = docStates.get(tab.docId);
  if (!state || state.searchVersion !== tab.version || state.encoding !== tab.encoding ||
      (tab.kind === "draft" ? !isDraft(state.path) : state.path !== tab.path)) return false;
  if (state.revision === tab.revision) return true;
  return tab.kind === "monitor" && !!state.monitor && (line === undefined || line < tab.lines);
}

function openFindInFiles(initial?: string, inTabs = false): void {
  void import("./findfiles").then(({ FindFiles }) => {
    directorySearch ??= new FindFiles({
      currentPath: () => docPathOf(tabs.active()?.info.docId ?? -1) ?? "",
      tabs: {
        list: searchableTabs, current: currentSearchTab,
        input: tab => {
          if (!currentSearchTab(tab)) return;
          const state = docStates.get(tab.docId)!;
          // Queued logs can grow while a previous tab is being read.
          tab.revision = state.revision;
          tab.lines = state.totalLines;
          const editor = editors.get(tab.docId);
          const input = lineInput(state, editor);
          if (editor && input.text === null && modifiedDocs.has(tab.docId)) input.text = editor.snapshot().doc.toString();
          return input;
        },
      },
      copy: text => navigator.clipboard.writeText(text),
      create: newDraft,
      reveal: revealFileMatch,
      marks: resultBookmarkSource,
      extract: resultTextSource,
      replace: async range => {
        await openReplacePreview({ options: range.options }, true, range);
        return !!replaceDialog;
      },
    });
    directorySearch.show(initial, inTabs ? "open" : undefined);
  }).catch(reportError);
}

function resultTextSource(tab: FifTab): import("./find-extract").ExtractSource | undefined {
  const id = tab.docId;
  const state = docStates.get(id);
  if (!state || !currentSearchTab(tab)) return;
  const editor = editors.get(id);
  const doc = editor?.view.state.doc;
  const list = lists.get(id);
  if (!doc && (!list || indexing.has(id) || state.partialIndex)) return;
  const total = doc ? doc.lines - Number(!doc.line(doc.lines).length) : tab.prefix?.records ?? state.totalLines;
  return {
    doc, total,
    current: () => docStates.get(id) === state && currentSearchTab(tab) &&
      !watchReloading.has(id) && !switchingEncoding.has(id) &&
      (doc ? editors.get(id) === editor && editor?.view.state.doc === doc
        : lists.get(id) === list && (!!tab.prefix || state.revision === tab.revision)),
  };
}

function resultBookmarkSource(tab: FifTab): import("./find-result-marks").MarkSource | undefined {
  const id = tab.docId;
  const state = docStates.get(id);
  const editor = editors.get(id);
  const view = editor ?? lists.get(id);
  if (!view || !state) return;
  const path = state.path;
  const unsaved = isDraft(path) || view.isDirty();
  const set = editor?.bookmarkBatch() ?? (lines => view.loadBookmarkLines(lines));
  return {
    read: () => view.bookmarkLines(),
    anchors: () => editor?.bookmarkAnchorCount() ?? view.bookmarkLines().length,
    current: line => {
      if (!currentSearchTab(tab, line) || docStates.get(id) !== state || state.path !== path ||
          (editors.get(id) ?? lists.get(id)) !== view || (isDraft(path) || view.isDirty()) !== unsaved ||
          switchingEncoding.has(id) || watchReloading.has(id) || writingDocs.has(id)) return false;
      const total = editor?.view.state.doc.lines ?? ((indexed.get(id) ?? state.totalLines) - (indexing.has(id) ? 1 : 0));
      return line <= total;
    },
    set, save: unsaved ? undefined : lines => rememberBookmarks(path, lines),
  };
}

function stepDirectoryResult(step: number): void {
  if (!directorySearch) openFindInFiles();
  else void directorySearch.next(step).catch(reportError);
}

async function revealFileMatch(hit: FifHit): Promise<boolean> {
  const previous = tabs.active()?.info.docId;
  const opened = new Set(tabs.list().map(t => t.docId));
  if (hit.tab) {
    if (!currentSearchTab(hit.tab, hit.line)) throw new Error("原标签已关闭或内容已变化，请重新查找");
    tabs.activate(hit.tab.docId);
  } else if (!await openPath(hit.absolute, { quiet: true })) return false;
  const id = tabs.active()?.info.docId;
  if (id === undefined || (hit.tab && id !== hit.tab.docId)) return false;
  const state = docStates.get(id);
  if (!state) return false;
  const handle = editors.get(id);
  // Existing tabs can have a deliberate override or unsaved changes.
  if (!opened.has(id) && state.encoding !== hit.encoding && !handle?.isDirty()) {
    await changeEncoding(hit.encoding);
  }
  if (tabs.active()?.info.docId !== id || docStates.get(id) !== state) return true;
  if (state.encoding !== hit.encoding) {
    toastMsg(`查找时使用 ${hit.encoding}，当前文档保留 ${state.encoding}，请核对第 ${hit.line} 行`);
    return true;
  }
  if (!handle) {
    if (!indexing.has(id) && hit.line > state.totalLines) {
      toastMsg("文件内容已变化，请重新查找");
      return true;
    }
    const tab = hit.tab;
    const current = tab ? () => currentSearchTab(tab, hit.line) : undefined;
    if (state.monitor) pauseForLocation(id);
    navigation.arrive(previous, () => preserveFollow(id, () => locateRecord(id, hit.line, {
      column: hit.column, length: hit.length, expected: hit.text.slice(hit.mark[0], hit.mark[1]),
    }, current)));
    return true;
  }
  const { hitSpan } = await import("./findresults");
  if (tabs.active()?.info.docId !== id || editors.get(id) !== handle) return true;
  if (hit.tab && !currentSearchTab(hit.tab, hit.line)) throw new Error("原标签内容已变化，请重新查找");
  const view = handle.view;
  if (hit.line > view.state.doc.lines) {
    toastMsg("文档行数已变化，已保留当前内容，请重新查找");
    return true;
  }
  const line = view.state.doc.line(hit.line);
  const span = hitSpan(line.text, hit);
  if (span) {
    navigation.arrive(previous, () => view.dispatch({
      selection: { anchor: line.from + span[0], head: line.from + span[1] }, userEvent: "navigate.directory", scrollIntoView: true,
    }));
    view.focus();
  } else {
    navigation.arrive(previous, () => handle.revealLine(hit.line));
    toastMsg("此行内容与查找结果不同，已保留当前内容");
  }
  return true;
}

let compareDialog: import("./compare-view").CompareDialog | undefined;

function selectedLineRange(id: number): string | undefined {
  const editor = editors.get(id);
  const selection = editor?.view.state.selection.main;
  let selected: string | undefined;
  if (editor && selection && !selection.empty) {
    const text = editor.view.state.doc;
    selected = `${text.lineAt(selection.from).number}:${text.lineAt(selection.to - 1).number}`;
  } else if (!editor) {
    const ranges = lists.get(id)?.selectionRanges(1)?.ranges;
    if (ranges?.length === 1) selected = `${ranges[0][0] + 1}:${ranges[0][1] + 1}`;
  }
  return selected;
}

function compareSources(inspectDisk?: number): import("./compare-model").CompareSource[] {
  const sources: import("./compare-model").CompareSource[] = [];
  for (const { docId: id } of tabs.list()) {
    const state = docStates.get(id);
    if (!state) continue;
    const { path, revision, encoding } = state;
    const name = basenameOf(path);
    const editor = editors.get(id);
    const draft = isDraft(path);
    const dirty = editor?.isDirty();
    const withDisk = !!editor && !draft && (dirty || inspectDisk === id || modifiedDocs.has(id));
    const doc = editor && (draft || withDisk || editor.normalizedLines()) ? editor.view.state.doc : undefined;
    const selected = selectedLineRange(id);
    const context = tabs.context(id);
    const label = name + (context ? " · " + context : "");
    const large = state.size > 64 * 1024 * 1024 || state.totalLines > 1_000_000;
    const source = { id, name, path: documentTitle(path), revision, encoding, selected };
    sources.push({ ...source, key: String(id), large, saved: false, doc,
      label: withDisk ? (dirty ? "未保存 · " : "编辑区 · ") + label :
        label + (draft ? "（未保存）" : !editor ? "（只读）" : "") });
    if (withDisk) {
      sources.push({ ...source, key: `saved-${id}`, large, saved: true, selected: undefined,
        label: `磁盘 · ${encoding} · ${label}` });
    }
  }
  return sources;
}

async function openCompare(other?: number, inspectDisk?: number): Promise<void> {
  const active = inspectDisk ?? tabs.active()?.info.docId;
  if (compareDialog || document.querySelector("dialog[open]")) return;
  try {
    const { CompareDialog } = await import("./compare-view");
    if (compareDialog || document.querySelector("dialog[open]")) return;
    compareDialog = new CompareDialog({
      active, other, sources: () => compareSources(inspectDisk),
      editor: id => editors.get(id)?.view,
      merged: (id, count) => {
        tabs.activate(id);
        editors.get(id)?.focus();
        toastMsg(`合并完成，已更新 ${count.toLocaleString()} 个片段，可一步撤销`);
      },
      open: async () => {
        const path = await open({ multiple: false, filters: [{ name: "日志/文本", extensions: ["*"] }] });
        if (typeof path !== "string") return;
        if (!await openPath(path, { quiet: true })) throw new Error("无法打开所选文件，请检查路径和访问权限");
        return tabs.active()?.info.docId;
      },
      reveal: (id, line, column, length) => {
        const previous = tabs.active()?.info.docId;
        tabs.activate(id);
        navigation.arrive(previous, () => locateRecord(id, line, { column, length }));
      },
      closed: () => { compareDialog = undefined; },
    });
  } catch (e) { reportError(e); }
}

let replaceDialog: import("./replace-view").ReplaceDialog | undefined;
let lastReplacement: import("./replace-batch").BatchReceipt | undefined;

async function replayReplacement(direction: import("./replace-batch").HistoryDirection): Promise<void> {
  const receipt = lastReplacement;
  if (!receipt) { toastMsg("本次打开软件后还没有执行多文档替换"); return; }
  try {
    const [{ reviewHistory, applyHistory }, { confirmHistory }] = await Promise.all([
      import("./replace-batch"), import("./replace-documents"),
    ]);
    if (document.querySelector("dialog[open]") || lastReplacement !== receipt) return;
    const review = reviewHistory(receipt, replacementTargets(), direction);
    const result = await confirmHistory(review);
    if (result !== "apply" || lastReplacement !== receipt) return;
    applyHistory(review);
    const action = direction === "undo" ? "撤销" : "重做";
    const skipped = review.skipped.length ? `，已跳过 ${review.skipped.length} 份` : "";
    toastMsg(`已${action} ${review.items.length} 份文档的替换${skipped}，未写入磁盘`);
  } catch (e) { reportError(e); }
}

function replacementTargets(): import("./replace-batch").ReplaceTarget[] {
  const result: import("./replace-batch").ReplaceTarget[] = [];
  for (const [index, { docId: id }] of tabs.list().entries()) {
    const editor = editors.get(id);
    const state = docStates.get(id);
    if (!editor || !state || editor.isRecording() || documentBusy(id) || editor.view.state.readOnly) continue;
    const { path, revision } = state;
    const name = basenameOf(path);
    result.push({
      id, name, title: isDraft(path) ? `${name}（草稿 · 标签 ${index + 1}）` : path,
      dirty: editor.isDirty() || isDraft(path), view: editor.view, activate: () => tabs.activate(id),
      current: () => docStates.get(id) === state && editors.get(id) === editor && state.path === path &&
        state.revision === revision && !editor.isRecording() && !documentBusy(id),
    });
  }
  return result;
}

async function openReplacePreview(
  seed?: import("./editor-find").FindPreview, multiple = false, range?: import("./find-lines").FoundLines,
): Promise<void> {
  if (replaceDialog || document.querySelector("dialog[open]")) return;
  let list = replacementTargets;
  if (range) {
    const { editableLines } = await import("./find-lines");
    if (replaceDialog || document.querySelector("dialog[open]")) return;
    list = () => editableLines(range, replacementTargets(), currentSearchTab);
  }
  if (multiple) {
    const targets = list();
    if (range && !targets.length) return;
    if (!targets.length) { toastMsg("没有可编辑的文档，请检查只读状态、录制或文件读写进度"); return; }
    if (!targets.some(t => t.id === activeEditor()?.docId)) targets[0].activate();
  }
  const editor = activeEditor();
  if (!editor) { toastMsg("请先打开可编辑的文档"); return; }
  const id = editor.docId;
  const state = docStates.get(id);
  if (!state) return;
  const { view } = editor;
  const { doc, selection } = view.state;
  const revision = state.revision;
  const valid = () => activeEditor() === editor && view.state.doc === doc &&
    docStates.get(id)?.revision === revision;
  try {
    const initial = seed ?? editorFindBars.get(id)?.seed();
    const { ReplaceDialog } = await import("./replace-view");
    if (replaceDialog || document.querySelector("dialog[open]")) return;
    if (!valid() || !view.state.selection.eq(selection)) {
      toastMsg("原文或选区发生变化，请重新打开替换预览");
      return;
    }
    replaceDialog = new ReplaceDialog({
      id, view, name: basenameOf(state.path), valid, notify: toastMsg, create: newDraft,
      targets: list, multiple, applied: receipt => { lastReplacement = receipt; },
      results: range && { count: range.count, partial: range.partial, back: () => directorySearch?.show() },
      closed: () => { replaceDialog = undefined; },
    }, initial?.options, initial?.scope);
  } catch (e) { reportError(e); }
}

let savingSessionTimer = 0;
// From boot until the final mount, partial tab lists must never replace
// the previous session, including while recovery settings are still loading.
let restoringSession = true;
let startupInteracted = false;
function preserveStartupFocus(): void {
  if (restoringSession) startupInteracted = true;
}
const closedFiles = new ClosedFiles();

function locationOf(id: number): FileLocation | undefined {
  const ds = docStates.get(id);
  if (!ds || isDraft(ds.path)) return;
  const place: FileLocation = { path: ds.path, line: 1, column: 1 };
  if (ds.explicitEncoding) place.encoding = ds.explicitEncoding;
  const monitor = monitorMode(ds.monitor, followStates.get(id));
  if (monitor) {
    place.monitor = monitor;
    if (ds.alertPreset) place.alertPreset = ds.alertPreset;
  }
  if (ds.syntax && ds.syntax !== "auto") place.syntax = ds.syntax;
  const handle = editors.get(id);
  if (handle) {
    const { selection, doc } = handle.view.state;
    const line = doc.lineAt(selection.main.head);
    place.line = line.number;
    place.column = selection.main.head - line.from + 1;
  } else {
    const pending = pendingSourceLines.get(id);
    place.line = pending?.restore ? pending.line : (lists.get(id)?.topLine() ?? 0) + 1;
  }
  return place;
}

function restoreLocation(id: number, place: FileLocation): void {
  const ds = docStates.get(id);
  if (!ds || ds.path !== place.path) return;
  if (place.encoding) ds.explicitEncoding = ds.encoding;
  const h = editors.get(id);
  if (h) {
    const syntax = place.syntax;
    if (syntax && (syntaxModes().some(mode => mode.id === syntax) || /^plugin:[a-z0-9_-]{1,64}$/i.test(syntax))) {
      applyMode(id, syntax);
    }
    const doc = h.view.state.doc;
    const line = doc.line(Math.min(doc.lines, place.line));
    const at = line.from + columnOffset(line.text, place.column);
    h.restoreCursor(at);
  } else if (place.line > 1 && place.monitor !== "follow") {
    pendingSourceLines.set(id, { line: place.line, restore: true });
    pendingSourceLines.resume(id);
  }
}

function scheduleSession(): void {
  if (restoringSession) return;
  window.clearTimeout(savingSessionTimer);
  savingSessionTimer = window.setTimeout(saveSession, 400);
}

function notifyAlertSession(session?: SavedSession): void {
  if (!alertPanels.size) return;
  const saved = new Map(session?.locations?.map(place => [place.path, place.alertPreset]));
  for (const [id, panel] of alertPanels) {
    const ds = docStates.get(id);
    const missing = ds?.alertPreset && saved.get(ds.path) !== ds.alertPreset;
    panel.sessionStatus(!session ? "failed" : missing ? "full" : "saved");
  }
}

/** Structural changes and app exit flush immediately. Scrolling and caret
 * movement are coalesced. Skip interim writes while rebuilding the session. */
function saveSession(): boolean {
  window.clearTimeout(savingSessionTimer);
  if (restoringSession) return true; // deferred until the full tab list is ready
  let session: SavedSession;
  try {
    const opened = tabs.list();
    const locations: FileLocation[] = [];
    for (const { docId } of opened) {
      const place = locationOf(docId);
      if (place) locations.push(place);
    }
    session = normalizeSession({
      paths: opened.map(t => t.path),
      active: tabs.active()?.info.path ?? null,
      locations,
    });
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    notifyAlertSession();
    return false;
  }
  notifyAlertSession(session);
  return true;
}

const launches = new LaunchInbox({
  subscribe: wake => listen("second-instance-open", wake),
  read: launchArgs,
  handled: launchHandled,
  open: openPaths,
  error: reportError,
});

async function restoreSession(ready: Promise<void>): Promise<void> {
  let saved: string | null = null;
  try { saved = localStorage.getItem(SESSION_KEY); } catch { /* launch arguments still apply */ }
  const session = parseSession(saved);
  let restored = 0, missing = 0, failedArgs = 0;
  let completed = false;
  window.addEventListener("pointerdown", preserveStartupFocus, true);
  window.addEventListener("keydown", preserveStartupFocus, true);
  try {
    const [args] = await Promise.all([launches.initial(), ready.catch(() => {})]);
    const plan = new StartupPlan(session, args);
    for (const file of plan.files) {
      if (file.restoring) await launches.drain();
      if (file.location?.syntax?.startsWith("plugin:")) await syntaxReady;
      const ok = await openPath(file.path, {
        quiet: file.restoring, restoring: file.restoring, location: file.location, startup: plan,
      });
      if (file.restoring) {
        if (ok) restored++;
        else missing++;
      } else if (!ok) failedArgs++;
    }
    completed = true;
    if (startupInteracted) return;
    const parts: string[] = [];
    if (restored) parts.push(`已恢复 ${restored} 个文档`);
    if (missing) parts.push(`${missing} 个文件无法打开，已跳过`);
    if (failedArgs) parts.push(`${failedArgs} 个启动文件无法打开`);
    if (parts.length && !(args.length === 1 && failedArgs && !session.paths.length)) toastMsg(parts.join("，"));
  } finally {
    window.removeEventListener("pointerdown", preserveStartupFocus, true);
    window.removeEventListener("keydown", preserveStartupFocus, true);
    restoringSession = false;
    if (tabs.active() || restored) saveSession();
    void launches.resume(completed);
  }
}

let reopening = false;
async function reopenTab(): Promise<void> {
  if (reopening || closePending || savingAll) return;
  const location = closedFiles.pop();
  if (!location) {
    toastMsg("没有可重新打开的文件");
    return;
  }
  reopening = true;
  try {
    if (!await openPath(location.path, { location, index: location.index, quiet: true })) {
      toastMsg(`无法重新打开 ${basenameOf(location.path)}，请检查文件或访问权限`);
    }
  } finally {
    reopening = false;
    updateStartPage();
  }
}

// ---- bookmarks across sessions (Plan 38, per file path) ----------------------

const BOOKMARK_KEY = "lumelog.bookmarks.v1";
let bookmarkStore: BookmarkStore = (() => {
  try {
    return parseBookmarkStore(localStorage.getItem(BOOKMARK_KEY));
  } catch {
    return {};
  }
})();

function rememberBookmarks(path: string, lines: number[]): boolean {
  if (isDraft(path)) return false;
  const current = bookmarkStore[path] ?? [];
  if (lines.length === current.length && lines.every((value, i) => value === current[i])) return true;
  if (lines.length) bookmarkStore[path] = lines;
  else delete bookmarkStore[path];
  try {
    localStorage.setItem(BOOKMARK_KEY, serializeBookmarkStore(bookmarkStore));
    return true;
  } catch {
    toastMsg("本机存储不可用，书签更改仅在本次运行中保留");
    return false;
  }
}

async function openSymbols(): Promise<void> {
  const editor = activeEditor();
  if (!editor) { toastMsg("请先打开可编辑的源文件或文档"); return; }
  const { doc } = editor.view.state;
  const mode = editor.currentMode();
  const current = () => activeEditor() === editor && editor.view.state.doc === doc && editor.currentMode() === mode;
  const { symbolSearch } = await import("./symbol-search");
  if (!current() || document.querySelector("dialog[open]")) return;
  const search = symbolSearch(doc, mode, item => {
    if (!current()) { toastMsg("文档或语法已变化，请重新打开函数列表"); return; }
    editor.revealLine(item.line);
  });
  if (!search) { toastMsg("当前语法没有符号规则，可在状态栏切换语法"); return; }
  openCommandList("搜索函数、类型、章节或 #行号…", [], "symbols", { search });
}

function openNavigationList(): void {
  const commands = navigation.commands();
  if (!commands.length) { toastMsg("还没有跳转记录"); return; }
  openCommandList("搜索文件名、行号或列号…", commands, "navigation-list");
}

function navigationMenu(): CtxRow {
  return {
    label: "位置导航",
    items: (["nav-back", "nav-forward", "nav-edit", "nav-list", "jump", "symbol-list"] as const).map(id => ({
      label: actionTitle(id), hint: keymapState.bindings[id],
      run: () => ACTION_DEFS.find(d => d.id === id)?.run(),
    })),
  };
}

function activeBookmarkView(): EditorHandle | ListView | undefined {
  const id = tabs.active()?.info.docId;
  return id === undefined ? undefined : editors.get(id) ?? lists.get(id);
}

let bookmarkDialog: import("./bookmark-view").BookmarkDialog | undefined;

async function openBookmarkList(): Promise<void> {
  const view = activeBookmarkView();
  if (!view) { toastMsg("请先打开一个文档"); return; }
  const id = view.docId;
  const state = docStates.get(id);
  if (!state || bookmarkDialog) return;
  try {
    const { BookmarkDialog } = await import("./bookmark-view");
    if (view !== activeBookmarkView() || bookmarkDialog || document.querySelector("dialog[open]")) return;
    const editor = editors.get(id);
    const snapshot = editor?.snapshot();
    const update = editor?.bookmarkBatch();
    const list = lists.get(id);
    const visible = list?.visibleSubset();
    const revision = state.revision;
    const matches = queries?.result(id)?.hits.matches;
    bookmarkDialog = new BookmarkDialog({
      id, doc: snapshot?.doc, visible, revision, matches, encoding: state.encoding, eol: snapshot?.eol ?? state.eol,
      path: state.path, name: basenameOf(state.path), lines: view.bookmarkLines(),
      current: view instanceof ListView ? view.findStartLine()
        : view.view.state.doc.lineAt(view.view.state.selection.main.head).number,
      available: () => {
        const done = !indexing.has(id);
        return { count: snapshot?.doc.lines ?? Math.max(0, (indexed.get(id) ?? 0) - (done ? 0 : 1)), done };
      },
      valid: () => activeBookmarkView() === view && docStates.get(id)?.revision === revision &&
        (!snapshot || !!editor?.unchanged(snapshot)) && list?.visibleSubset() === visible &&
        queries?.result(id)?.hits.matches === matches,
      apply: lines => {
        if (update) update(lines);
        else view.loadBookmarkLines(lines);
        if (!view.isDirty()) rememberBookmarks(state.path, lines);
      },
      jump: line => {
        if (list) {
          locateRecord(id, line, { column: 1, length: 0 });
          list.root.focus({ preventScroll: true });
        } else editors.get(id)?.revealLine(line);
      },
      create: newDraft,
      closed: () => { bookmarkDialog = undefined; },
    });
  } catch (err) { reportError(err); }
}

function stepBookmark(back: boolean, view = activeBookmarkView()): void {
  if (!view) return;
  if (!(back ? view.prevBookmark() : view.nextBookmark())) {
    toastMsg(view.bookmarkLines().length ? "当前筛选范围内没有书签" : "当前文档还没有书签");
  }
}

function bookmarkMenu(view: EditorHandle | ListView, line?: number): CtxRow {
  const hints = keymapState.bindings;
  const empty = view.bookmarkLines().length === 0;
  return {
    label: "书签",
    icon: "i-bookmark",
    items: [
      { label: "书签列表…", hint: hints["bookmark-list"], run: () => void openBookmarkList() },
      { label: "切换当前行", hint: hints["bookmark-toggle"], run: () => view.toggleBookmark(line) },
      { label: "下一条", hint: hints["bookmark-next"], disabled: empty, run: () => stepBookmark(false, view) },
      { label: "上一条", hint: hints["bookmark-prev"], disabled: empty, run: () => stepBookmark(true, view) },
      "sep",
      { label: "清除全部", hint: hints["bookmark-clear"], disabled: empty, run: () => view.clearBookmarks() },
    ],
  };
}

function activeEditor() {
  const a = tabs.active();
  return a ? editors.get(a.info.docId) : undefined;
}

function toggleEditorWrap(): void {
  editorWrapOn = !editorWrapOn;
  try {
    localStorage.setItem("lumelog.ui.wrap", editorWrapOn ? "1" : "0");
  } catch {
    /* private mode: session-only */
  }
  activeEditor()?.setWrap(editorWrapOn);
  toastMsg(editorWrapOn ? "自动换行：开" : "自动换行：关");
}

// ---- syntax plugins (plugin interface, increment 1) -------------------------

/** Plugin loads replace the whole registry, so overlapping calls are merged. */
let pluginsInFlight: Promise<SyntaxReport> | undefined;
let lastSyntaxReport: SyntaxReport | undefined;

async function readSyntaxPlugins(): Promise<SyntaxReport> {
  const reply = await syntaxPluginsList();
  const warnings = registerPluginLanguages(reply.plugins);
  status.setSyntaxModes(syntaxModes());
  let refreshed = 0;
  for (const [id, editor] of editors) {
    const ds = docStates.get(id);
    if (ds && refreshSyntax(editor, ds.path, ds.syntax)) refreshed++;
  }
  const active = tabs.active()?.info.docId;
  if (active !== undefined) syncSyntax(active);
  const problems = [...reply.errors, ...warnings];
  return lastSyntaxReport = {
    directory: reply.directory, problems, refreshed,
    plugins: reply.plugins.map(({ id, name, extensions }) => ({ id, name, extensions })),
  };
}

function reloadSyntax(): Promise<SyntaxReport> {
  return pluginsInFlight ??= readSyntaxPlugins().finally(() => { pluginsInFlight = undefined; });
}

async function initSyntaxPlugins(manual = false): Promise<void> {
  try {
    const report = await reloadSyntax();
    if (report.problems.length) {
      if (manual) await showSyntaxReport(report);
      else toastMsg(`${report.problems.length} 条语法插件问题，可在命令面板查看「语法插件加载报告」`);
    } else if (manual) {
      toastMsg(`已重载 ${report.plugins.length} 个语法插件，更新 ${report.refreshed} 个文档`);
    }
  } catch (err) {
    // The optional plugin command can be missing on a web-only development server.
    if (manual) reportError(err);
    else console.warn("Syntax plugins unavailable", err);
  }
}

async function showSyntaxReport(report?: SyntaxReport): Promise<void> {
  const ui = await import("./syntax-report");
  ui.showSyntaxReport(report ?? await (pluginsInFlight ?? lastSyntaxReport ?? reloadSyntax()));
}

// ---- recent files + drag-drop open (M1 deferred debt) ------------------------

let recentEntries: RecentEntry[] = [];
let recentSeq = 0;
let sessionRestored = false;
let startPage: import("./startpage").StartPage | undefined;

function dropOverlay(): HTMLElement {
  const overlay = document.createElement("div");
  overlay.id = "drop-overlay";
  overlay.textContent = "松开以打开文件";
  overlay.style.display = "none";
  return overlay;
}

function updateStartPage(): void {
  if (startPage) startPage.update(recentEntries, tabs.list());
  else if (sessionRestored && !tabs.active()) void getStartPage().catch(reportError);
}

async function getStartPage(): Promise<import("./startpage").StartPage> {
  const { StartPage } = await import("./startpage");
  if (!startPage) {
    startPage = new StartPage({
      icon,
      shortcut: id => keymapState.bindings[id as ActionId] ?? "",
      run: id => ACTION_DEFS.find(action => action.id === id)?.run(),
      open: async item => {
        if (item.docId !== undefined && tabs.get(item.docId)) {
          tabs.activate(item.docId);
          return true;
        }
        return !isDraft(item.path) && await openPath(item.path);
      },
      change: changeRecent,
      clear: clearHistory,
      refocus: () => tabs.active()?.view.focus(),
      lastClosed: () => closedFiles.last?.path,
    });
    startPage.update(recentEntries, tabs.list());
    tabsEl.append(startPage.root);
  }
  return startPage;
}

async function quickOpen(): Promise<void> {
  closeAppMenu();
  document.getElementById("palette")?.remove();
  try {
    const page = await getStartPage();
    if (document.querySelector("dialog[open]")) return;
    page.update(recentEntries, tabs.list());
    page.quickOpen();
  } catch (e) { reportError(e); }
}

/** Discard startup / previous open responses that raced a later change. */
async function refreshRecent(strict = false): Promise<void> {
  const seq = ++recentSeq;
  try {
    const entries = await recentCatalog();
    if (seq !== recentSeq) return;
    recentEntries = entries;
    updateStartPage();
  } catch (e) {
    if (strict && seq === recentSeq) throw e;
  }
}

async function changeRecent(action: import("./startpage").PathAction, path: string): Promise<string> {
  switch (action) {
    case "copy":
      await navigator.clipboard.writeText(path);
      return "已复制路径";
    case "reveal":
      await revealInFolder(path);
      return "";
    case "remove":
      await recentRemove(path);
      closedFiles.forget(path);
      await refreshRecent(true);
      return recentEntries.some(i => historyKey(i.path) === historyKey(path) && i.pinned)
        ? "已移除最近记录，保留固定项" : "已移除最近记录，源文件保持原样";
    default:
      await recentPin(path, action === "pin");
      await refreshRecent(true);
      return action === "pin" ? "已固定到快速打开" : "已取消固定";
  }
}

function pinFileRow(path: string | null): CtxRow {
  const pinned = recentEntries.some(item => path && historyKey(item.path) === historyKey(path) && item.pinned);
  return {
    label: pinned ? "取消固定" : "固定到快速打开",
    icon: "i-bookmark",
    disabled: !path,
    run: () => {
      if (path) void changeRecent(pinned ? "unpin" : "pin", path).then(toastMsg, reportError);
    },
  };
}

async function clearHistory(): Promise<string> {
  if (!closedFiles.last && !recentEntries.some(entry => entry.recent)) return "没有需要清除的记录";
  if (!await ask("清空最近文件和最近关闭的标签记录？固定项和磁盘中的文件会保留。", {
    title: "清空最近文件记录", kind: "warning",
  })) return "";
  await recentClear();
  closedFiles.clear();
  await refreshRecent(true);
  return "已清空最近文件记录，保留固定项";
}

async function clearRecentList(): Promise<void> {
  try {
    const message = await clearHistory();
    if (message) toastMsg(message);
  } catch (e) { reportError(e); }
}

/** Full-window hint while files are dragged over the webview. The overlay
 *  element itself is created in `layout()` (`dropOverlay()`). */
function initDragDrop(): void {
  void (async () => {
    try {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      await getCurrentWebview().onDragDropEvent((ev) => {
        const overlay = document.getElementById("drop-overlay");
        if (!overlay) return;
        // Property narrowing does not survive into the nested async closure —
        // capture the dropped paths up front.
        const dropped = ev.payload.type === "drop" ? ev.payload.paths : null;
        if (ev.payload.type === "enter" || ev.payload.type === "over") {
          overlay.style.display = "flex";
        } else if (dropped !== null) {
          overlay.style.display = "none";
          void openPaths(dropped);
        } else {
          overlay.style.display = "none"; // leave
        }
      });
    } catch {
      // No Tauri webview (plain vite dev): dragging is not available.
    }
  })();
}

// ---- external modification watcher (spec §4.4/A10, M3 B2) -------------------

async function initWatch(): Promise<void> {
  try {
    const st = await watchSubscribe(event => externalEvents.receive(event));
    status.setWatch(st.degraded ? "degraded" : "ok", st.degraded ?? undefined);
  } catch {
    status.setWatch("degraded", "订阅外部监听失败");
  }
}

/** Re-read watcher health (degradation can appear when a new dir fails). */
async function refreshWatchStatus(): Promise<void> {
  try {
    const st = await watchStatus();
    status.setWatch(st.degraded ? "degraded" : "ok", st.degraded ?? undefined);
  } catch {
    // Status is advisory; a failure here must not disturb opening.
  }
}

function setMonitorProblem(id: number, problem?: MonitorProblem): void {
  const ds = docStates.get(id);
  if (!ds?.monitor || ds.monitorProblem === problem) return;
  ds.monitorProblem = problem;
  tabs.setExternalFlag(id, !!problem || !!ds.partialIndex, problem && monitorNotice(problem));
  if (tabs.active()?.info.docId === id) status.setMonitorProblem(problem);
}

function handleExternalEvent({ docId, path, kind }: ExternalEvent): void {
  monitorPoll.invalidate(docId);
  if (kind === "removed" && monitoring(docId)) {
    setMonitorProblem(docId, "missing");
  } else if (kind === "removed") {
    compareDialog?.invalidate(docId);
    modifiedDocs.delete(docId);
    hideExtBar(docId);
    tabs.setExternalFlag(docId, true);
    toastMsg(`文件已被外部删除：${basenameOf(path)}`);
  } else if (editors.get(docId)?.isDirty()) {
    compareDialog?.diskChanged(docId);
    tabs.setExternalFlag(docId, true);
    showExtBar(docId, path);
  } else if (lists.has(docId)) {
    void handleReadonlyAppend(docId, path);
  } else {
    void reloadDocFromDisk(docId, path);
  }
}

/** Non-blocking bar for a dirty doc whose file changed on disk. */
function showExtBar(docId: number, path: string): void {
  // Repeated notifications must not replace a focused action mid-click.
  if (extBarDocId === docId && extBarEl?.isConnected && modifiedDocs.get(docId) === path) return;
  modifiedDocs.set(docId, path);
  if (tabs.active()?.info.docId !== docId) return;
  if (extBarDocId !== null) hideExtBar(extBarDocId);
  const box = document.createElement("div");
  box.className = "ext-bar";
  box.setAttribute("role", "status");
  const label = document.createElement("span");
  label.className = "ext-label";
  label.textContent = `文件已被外部修改：${basenameOf(path)}`;
  label.title = path;
  const compareBtn = mkBtn("对比磁盘…", "查看并合并磁盘上的修改，暂不保存", () =>
    void openCompare(undefined, docId),
  );
  const reloadBtn = mkBtn("重新加载（丢弃我的修改）", "用磁盘内容覆盖当前编辑", () =>
    void reloadDirtyFromDisk(docId, path),
  );
  const keepBtn = mkBtn("保留我的修改", "黄点保留，保存时再决定", () => {
    modifiedDocs.delete(docId);
    hideExtBar(docId);
    if (tabs.active()?.info.docId === docId) editors.get(docId)?.focus();
  });
  box.append(label, compareBtn, keepBtn, reloadBtn);
  document.body.append(box);
  extBarEl = box;
  extBarDocId = docId;
}

function hideExtBar(docId: number): void {
  if (extBarDocId !== docId) return;
  extBarEl?.remove();
  extBarEl = null;
  extBarDocId = null;
}

function clearExternalWarning(docId: number): void {
  modifiedDocs.delete(docId);
  tabs.setExternalFlag(docId, false);
  hideExtBar(docId);
}

/** Dirty "重新加载": confirm discarding local edits, then reload from disk. */
async function reloadDirtyFromDisk(docId: number, path: string): Promise<void> {
  if (writingDocs.has(docId)) return;
  const before = editors.get(docId)?.snapshot();
  if (!before) return;
  const go = await ask("重新加载会丢弃当前未保存的修改，是否继续？", {
    title: "外部修改",
    kind: "warning",
    okLabel: "丢弃并重新加载",
    cancelLabel: "取消",
  });
  if (!go) return;
  await reloadDocFromDisk(docId, path, before);
}

/** Reload only the version that was clean, or the exact edit snapshot the
 * user explicitly agreed to discard. Check again after all text has arrived. */
async function reloadDocFromDisk(
  docId: number, path: string, discard?: EditorSnapshot, monitoring?: boolean, automatic = false,
): Promise<void> {
  const ds = docStates.get(docId);
  if (!ds || ds.path !== path || !tabs.get(docId)) return;
  if (watchReloading.has(docId) || switchingEncoding.has(docId) || tailReading.has(docId)) {
    watchPending.add(docId);
    return;
  }
  const handle = editors.get(docId);
  const list = lists.get(docId);
  const before = discard ?? handle?.snapshot();
  const monitor = monitoring ?? ds.monitor;
  const wasEmpty = ds.size === 0;
  const sameTab = () => docStates.get(docId) === ds && ds.path === path && !!tabs.get(docId);
  monitorPoll.invalidate(docId);
  watchReloading.add(docId);
  try {
    const applied = await receiveReload({
      docId, encoding: ds.explicitEncoding, editable: !!handle, monitor,
      current: () => sameTab() && (!handle || (!!before && handle.unchanged(before) && (!!discard || !handle.isDirty()))),
      accept: async (info, content) => {
        const total = info.totalLines ?? info.lineCountEstimate;
        navigation.drop(docId);
        if (info.mode !== ds.mode) {
          // Keep the same document id and tab even when crossing 200 MiB.
          if (info.mode === "readonly") {
            dropEditorFind(docId);
            editors.delete(docId);
            mountList(info, path, { monitor: monitor ? "follow" : undefined });
          } else {
            const line = list?.findStartLine() ?? 1;
            dropLogFind(docId);
            await mountDoc(info, path);
            lists.delete(docId);
            restoreLocation(docId, { path, line, column: 1, syntax: ds.syntax });
          }
          const current = docStates.get(docId);
          if (current) {
            current.explicitEncoding = ds.explicitEncoding;
            if (current.mode === "readonly") current.syntax = ds.syntax;
          }
        } else {
          ds.revision = info.revision;
          ds.monitor = monitor;
          ds.canEdit = info.canEdit;
          ds.encoding = info.encoding;
          ds.eol = info.eol;
          ds.totalLines = total;
          ds.invalid = content?.invalidCount ?? 0;
          ds.size = info.size;
          ds.mtime = info.mtimeMillis;
          indexed.set(docId, total);
          if (handle && content) {
            const scroll = handle.view.scrollDOM.scrollTop;
            const sel = handle.view.state.selection.main;
            handle.replaceText(content.text, bookmarkStore[ds.path] ?? []);
            handle.markSaved(handle.snapshot(), info.eol, content.text);
            const len = handle.view.state.doc.length;
            handle.view.dispatch({
              selection: { anchor: Math.min(sel.anchor, len), head: Math.min(sel.head, len) },
            });
            handle.view.scrollDOM.scrollTop = scroll;
            tabs.refreshDirty(docId);
          } else if (list) {
            const scroll = list.scrollTop();
            const follow = monitoring === false ? tailState() : followStates.get(docId);
            const pinned = follow?.on && !follow.paused;
            if (monitoring === false && follow) followStates.set(docId, follow);
            list.loadBookmarkLines((bookmarkStore[path] ?? []).filter(n => n <= total));
            if (follow) delete follow.changes;
            preserveFollow(docId, () => {
              list.invalidate(false);
              list.setView(null, false, false);
              list.clearSelection();
              if (pinned) list.scrollToBottom();
              else list.setScrollTop(scroll);
            });
          }
        }
      },
    });
    if (!applied) {
      if (sameTab() && handle) {
        tabs.setExternalFlag(docId, true);
        showExtBar(docId, path);
      }
      return;
    }
    const current = docStates.get(docId);
    if (!current || !tabs.get(docId)) return;
    current.partialIndex = false;
    delete current.monitorProblem;
    monitorPoll.set(docId, !!current.monitor);
    indexing.delete(docId);
    if (current.monitor) alertPanels.get(docId)?.tracker.replace(
      !automatic ? "reload" : wasEmpty && current.size > 0 ? "firstWrite" : "rotation",
    );
    else dropAlerts(docId);
    pendingTail.delete(docId);
    preserveFollow(docId, () => invalidateDocumentTools(docId));
    canStores.delete(docId);
    // An edit can land after accepting the new text, while the shell frees
    // the previous handle. Leave its recovery timer and shadow alone.
    if (!editors.get(docId)?.isDirty()) cancelRecovery(docId);
    clearExternalWarning(docId);
    syncStatus(docId);
    if (tabs.active()?.info.docId === docId) {
      refreshPanels(true);
    } else refreshSidebar();
    if (monitoring !== undefined) saveSession();
    if (automatic && current.monitor && tabs.active()?.info.docId !== docId) return;
    toastMsg(monitoring === true ? "已开启只读监控，上滚可暂停跟随"
      : monitoring === false ? (current.mode === "edit" ? "已结束监控，返回编辑" : "已结束监控，大文件保持只读")
      : `已重新加载：${basenameOf(path)}`);
  } catch (err) {
    if (docStates.get(docId) !== ds) return;
    if (automatic && ds.monitor) {
      setMonitorProblem(docId, "unavailable");
      return;
    }
    tabs.setExternalFlag(docId, true);
    if (handle?.isDirty()) showExtBar(docId, path);
    reportError(err);
  } finally {
    watchReloading.delete(docId);
    if (watchPending.delete(docId)) void reloadDocFromDisk(docId, path);
    externalEvents.flush(docId);
  }
}

function reloadActive(): void {
  const id = tabs.active()?.info.docId;
  if (id === undefined || busy) return;
  const ds = docStates.get(id);
  if (!ds) return;
  if (isDraft(ds.path)) {
    toastMsg("新建文档尚未保存到磁盘");
    return;
  }
  if (editors.get(id)?.isDirty()) void reloadDirtyFromDisk(id, ds.path);
  else void reloadDocFromDisk(id, ds.path);
}

async function mountDoc(info: DocInfo, path: string, opts?: OpenOptions): Promise<void> {
  const previous = docStates.get(info.docId);
  const total = info.totalLines ?? info.lineCountEstimate;
  const state: DocState = {
    path,
    revision: info.revision,
    encoding: info.encoding,
    eol: info.eol || "LF",
    totalLines: total,
    mode: "edit",
    invalid: 0,
    size: info.size,
    mtime: info.mtimeMillis,
  };
  // The cursor count arrives before `handle` exists on the first dispatch, so
  // the callback reads it through this holder instead of the const below.
  let editorRef: EditorHandle | null = null;
  // Empty and read-only sessions do not load CodeMirror. Start decoding
  // immediately so the first editable tab doesn't serialize I/O and import.
  const [{ openEditable }, content] = await Promise.all([import("./editor"), loadAllText(info.docId, total)]);
  if (docStates.get(info.docId) !== previous) return;
  const handle = await openEditable({
    parent: tabsEl,
    info,
    ext: extOf(path),
    path,
    wrap: editorWrapOn,
    unsaved: isDraft(path),
    onDirty: () => {
      tabs.refreshDirty(info.docId);
      if (editorRef && !editorRef.isDirty()) rememberBookmarks(state.path, editorRef.bookmarkLines());
    },
    onEdit: () => {
      if (!editorRef) return;
      invalidateDocumentTools(info.docId, "edit");
      state.totalLines = editorRef.view.state.doc.lines;
      inspectorDetails?.edit(info.docId, bufferInfo(editorRef));
      if (editorRef.isDirty()) scheduleRecovery(info.docId);
      else cancelRecovery(info.docId);
    },
    onLineTask: task => { if (editorRef) startLineTask(editorRef, task); },
    // Includes programmatic jumps, selection changes and edits.
    onCursors: () => {
      if (editBar?.id === info.docId && "selectionChanged" in editBar) editBar.selectionChanged();
      if (editorRef && info.docId === tabs.active()?.info.docId) updatePos(editorRef);
    },
    onLanguageError: (error) => {
      console.warn("Syntax highlighting failed", error);
      toastMsg(`${basenameOf(state.path)} 语法高亮加载失败，已用纯文本显示，可切换语法重试`);
    },
    onInvalid: (n) => {
      // Persistent ⚠ beside the encoding (spec §5.4), not a transient toast —
      // a wrong-encoding file must stay discoverable while it is open.
      state.invalid = n;
    },
    // Dirty-buffer line numbers only apply to disk once that version is saved.
    onBookmarksChanged: (lines) => {
      if (editorRef && !editorRef.isDirty()) rememberBookmarks(state.path, lines);
    },
    onBookmarkLimit: () => toastMsg(BOOKMARK_LIMIT_MESSAGE),
  }, content);
  if (docStates.get(info.docId) !== previous) {
    handle.destroy();
    return;
  }
  followStates.delete(info.docId);
  monitorPoll.set(info.docId, false);
  indexed.set(info.docId, total);
  docStates.set(info.docId, state);
  handle.loadBookmarkLines(bookmarkStore[path] ?? []);
  editorRef = handle;
  // A registry reload can finish while the editor import is in flight.
  refreshSyntax(handle, path, state.syntax);
  editors.set(info.docId, handle);
  tabs.add({ docId: info.docId, path }, handle, tabPlacement(path, opts));
  navigation.watchEditor(info.docId, handle);
  tabs.refreshDirty(info.docId);
  if (handle.isDirty()) scheduleRecovery(info.docId);
  syncStatus(info.docId);
}

/** Mount the read-only virtual list (spec §4.3). No full load — windows on demand. */
function mountList(info: DocInfo, path: string, opts?: OpenOptions): void {
  const monitor = opts?.monitor ?? opts?.location?.monitor;
  const total = info.totalLines ?? info.lineCountEstimate;
  // Deferred open (Plan 37): totalLines is null until the done tick — start
  // with nothing indexed so rows render as 待索引 while offsets stream in.
  indexed.set(info.docId, info.totalLines ?? 0);
  docStates.set(info.docId, {
    path,
    revision: info.revision,
    encoding: info.encoding,
    eol: info.eol || "LF",
    totalLines: total,
    mode: "readonly",
    monitor: !!monitor,
    alertPreset: monitor ? opts?.location?.alertPreset : undefined,
    canEdit: info.canEdit,
    syntax: opts?.location?.syntax,
    invalid: 0,
    size: info.size,
    mtime: info.mtimeMillis,
  });
  const list: ListView = new ListView({
    docId: info.docId,
    totalLines: () => docStates.get(info.docId)?.totalLines ?? 0,
    indexedLines: () => indexed.get(info.docId) ?? docStates.get(info.docId)?.totalLines ?? 0,
    loadWindow: (start, count) => loadWindow(info.docId, start, count),
    loadLines: (indices) => docLinesAt(info.docId, indices),
    onInvalidCount: (n) => {
      // §5.4: every fetched window reports its unmappable count; keep the
      // status-bar ⚠ in sync (only repaint if this doc is the shown one).
      const d = docStates.get(info.docId);
      if (d) d.invalid = n;
      if (info.docId === tabs.active()?.info.docId) {
        status.setInvalidCount(n);
        updateInspector(info.docId);
      }
    },
    onBookmarksChanged: (lines) => rememberBookmarks(path, lines),
    onBookmarkHint: toastMsg,
    onBookmarkJump: (line) => locateRecord(info.docId, line, { column: 1, length: 0 }, () => {
      const subset = list.visibleSubset();
      return lists.get(info.docId) === list && list.bookmarkLines().includes(line) &&
        (!subset || subset.has(line - 1));
    }),
    onSubsetChange: () => {
      logFindBars.get(info.docId)?.scopeChanged();
      if (bookmarkDialog?.id === info.docId && !bookmarkDialog.fromAlerts) bookmarkDialog.invalidate();
    },
    onLocationMismatch: () => toastMsg("此行内容与查找结果不同，请重新查找"),
    onInspectLine: (line) => void recordAction(recordSnapshot(info.docId, [[line, line]], 1), "inspect"),
    onCopySelection: (numbered) => void recordAction(listSnapshot(list), numbered ? "numbered" : "copy"),
    onPositionChange: () => updateListPos(info.docId),
    onScrollTop: (top, maxScroll) => onListScroll(info.docId, top, maxScroll),
    followEnd: () => {
      const state = followStates.get(info.docId);
      return !!state?.on && !state.paused;
    },
  });
  followStates.set(info.docId, tailState(monitor));
  monitorPoll.set(info.docId, !!monitor);
  if (info.totalLines === null) indexing.add(info.docId);
  list.loadBookmarkLines((bookmarkStore[path] ?? []).filter(n => info.totalLines === null || n <= total));
  lists.set(info.docId, list);
  tabs.add({ docId: info.docId, path }, list, tabPlacement(path, opts));
  syncStatus(info.docId);
}

function updateListPos(id: number): void {
  if (tabs.active()?.info.docId !== id) return;
  const list = lists.get(id);
  const ds = docStates.get(id);
  if (!list || !ds) return;
  status.setReadonly(ds.totalLines, {
    line: list.hasVisibleLines() ? list.findStartLine() : undefined,
    selected: list.selectionCount(),
    filtered: list.visibleSubset()?.length,
    indexed: indexing.has(id) ? indexed.get(id) : undefined,
  });
}

function updatePos(handle: EditorHandle): void {
  if (tabs.active()?.info.docId !== handle.docId) return;
  const state = handle.view.state;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  status.setPos(line.number, head - line.from + 1, state.doc.lines, state.selection.ranges.length, selectionSize(state));
  scheduleSession();
}

async function saveActive(saveAs = false): Promise<boolean> {
  const active = tabs.active();
  if (!active) return false;
  return saveDocument(active.info.docId, saveAs);
}

/** Save an immutable snapshot. Changes while the dialog or disk write is
 * pending belong to the next save and must keep their dirty dot and recovery. */
async function saveDocument(docId: number, saveAs = false): Promise<boolean> {
  const handle = editors.get(docId);
  const ds = docStates.get(docId);
  // A restored tab yields the file lock to a requested save before starting
  // the next open. Do not redirect a delayed save to a newly active document.
  if (openingStartupFile) await nextIdle();
  if (!ds || docStates.get(docId) !== ds || editors.get(docId) !== handle || busy || writingDocs.has(docId)) return false;
  if (!handle) {
    toastMsg("只读视图不支持编辑或保存");
    return false;
  }
  if (watchReloading.has(docId)) {
    toastMsg("文件正在重新加载，请稍后再保存");
    return false;
  }
  const prevPath = ds.path;
  writingDocs.add(docId);
  setBusy(true);
  try {
    let target = prevPath;
    if (saveAs || isDraft(prevPath)) {
      const dest = await save({
        defaultPath: isDraft(prevPath) ? basenameOf(prevPath) : prevPath,
        filters: [{ name: "日志/文本", extensions: ["*"] }],
      });
      if (typeof dest !== "string") return false;
      target = dest;
    }
    const { writeSnapshot, savedSnapshot } = await import("./save-flow");
    if (docStates.get(docId) !== ds || editors.get(docId) !== handle) return false;
    const snapshot = handle.snapshot();
    const marks = handle.bookmarkLines();
    const { revision, encoding } = ds;
    const result = await writeSnapshot({
      handle, snapshot, target, encoding, revision,
      openDocs: path => path === prevPath ? [] : tabs.list().map(tab => tab.docId),
      current: () => docStates.get(docId) === ds && editors.get(docId) === handle &&
        ds.revision === revision && ds.encoding === encoding,
      conflict: () => tabs.setExternalFlag(docId, true),
      compare: target === prevPath && !isDraft(prevPath) && !document.querySelector("dialog[open]")
        ? () => openCompare(undefined, docId) : undefined,
      reload: () => reloadDocFromDisk(docId, prevPath, snapshot),
      activate: () => tabs.activate(docId),
      chooseCopy: defaultPath => save({ defaultPath, filters: [{ name: "日志/文本", extensions: ["*"] }] }),
    });
    if (!result || docStates.get(docId) !== ds || editors.get(docId) !== handle) return false;
    const written = savedSnapshot(handle, snapshot, result.placeholders);
    afterSave(docId, handle, ds, written, result.report, result.target, marks);
    return !handle.isDirty();
  } catch (err) {
    reportError(err);
    return false;
  } finally {
    writingDocs.delete(docId);
    setBusy(false);
    externalEvents.flush(docId);
  }
}

function afterSave(
  docId: number,
  handle: EditorHandle,
  ds: DocState,
  snapshot: EditorSnapshot,
  report: SaveReportJson,
  target: string,
  marks: number[],
): void {
  const prevPath = ds.path;
  const info = report.info;
  ds.path = target;
  ds.revision = info.revision;
  const converted = ds.encoding !== info.encoding;
  if (converted || ds.explicitEncoding || isDraft(prevPath)) ds.explicitEncoding = info.encoding;
  ds.encoding = info.encoding;
  ds.size = info.size;
  ds.mtime = info.mtimeMillis;
  ds.invalid = 0;
  // A one-line file has no detectable EOL. Keep the user's choice for typing.
  const applied = snapshot.eol.toUpperCase() === "MIXED" ? "CRLF" : snapshot.eol;
  handle.markSaved(snapshot, applied);
  invalidateDocumentTools(docId);
  ds.eol = handle.eol();
  ds.totalLines = handle.view.state.doc.lines;
  indexed.set(docId, info.totalLines ?? info.lineCountEstimate);
  rememberBookmarks(target, handle.isDirty() ? marks : handle.bookmarkLines());
  if (prevPath !== target) {
    closedFiles.forget(target);
    tabs.rename(docId, target);
    if ((ds.syntax ?? "auto") === "auto") applyMode(docId, "auto");
    saveSession();
    void refreshRecent();
    cancelRecovery(docId);
  }
  if (converted && prevPath === target) saveSession();
  tabs.refreshDirty(docId);
  clearExternalWarning(docId);
  if (handle.isDirty()) {
    scheduleRecovery(docId);
    toastMsg(report.replaceCount > 0 ? `磁盘有 ${report.replaceCount} 处写为 ?，已保留当前编辑，仍待保存` : "已保存提交时的版本，后续编辑仍待保存");
  } else {
    cancelRecovery(docId);
    if (report.replaceCount > 0) toastMsg(`已保存，${report.replaceCount} 处已写为 ?，可撤销找回原文`);
    else if (converted) toastMsg(`已按 ${ds.encoding} 保存到 ${basenameOf(target)}`);
    else if (report.conflict) toastMsg("检测到外部修改，已按你的选择强制覆盖");
    else if (prevPath !== target) toastMsg(`已另存为 ${basenameOf(target)}`);
  }
  if (docId === tabs.active()?.info.docId) {
    syncStatus(docId);
    refreshPanels(true);
  } else refreshSidebar();
  void refreshWatchStatus();
}

/**
 * Switch the active document's encoding for real (C2): re-declare the label on
 * the shell (`doc_set_encoding`, which clears the cache + re-reads the head),
 * then re-fetch the whole text decoded under the new label and re-render. The
 * saved label always equals what the text was actually decoded as — never a
 * relabel that would corrupt a later `doc_save`.
 */
async function changeEncoding(label: string): Promise<void> {
  const a = tabs.active();
  if (!a) return;
  const docId = a.info.docId;
  const ds = docStates.get(docId);
  if (!ds || ds.encoding === label) return;
  if (busy || watchReloading.has(docId) || tailReading.has(docId)) {
    status.setEncoding(ds.encoding);
    toastMsg("文件操作尚未结束，请稍后再切换编码");
    return;
  }
  if (isDraft(ds.path)) {
    ds.encoding = label;
    if (editors.get(docId)?.isDirty()) scheduleRecovery(docId);
    syncStatus(docId);
    updateInspector(docId);
    return;
  }
  const handle = editors.get(docId); // undefined for a read-only doc
  const list = lists.get(docId);
  const before = handle?.snapshot();
  if (handle && handle.isDirty()) {
    const keep = await ask("切换编码会丢弃未保存的改动，是否继续？", {
      title: "未保存改动",
      kind: "warning",
      okLabel: "继续",
      cancelLabel: "取消",
    });
    if (!keep) {
      status.setEncoding(ds.encoding); // revert the dropdown selection
      return;
    }
  }
  if (busy || watchReloading.has(docId) || tailReading.has(docId) || docStates.get(docId) !== ds || (before && !handle?.unchanged(before))) {
    if (docId === tabs.active()?.info.docId) status.setEncoding(ds.encoding);
    return;
  }
  setBusy(true);
  monitorPoll.invalidate(docId);
  switchingEncoding.add(docId);
  let revert = true;
  try {
    const updated = await docSetEncoding(docId, label);
    if (docStates.get(docId) !== ds) return;
    const total = updated.totalLines ?? updated.lineCountEstimate;
    const content = handle ? await loadAllText(docId, total) : null;
    if (docStates.get(docId) !== ds) return;
    if (before && !handle?.unchanged(before)) {
      // A background re-index must never overwrite edits made while it ran.
      revert = false;
      await docSetEncoding(docId, ds.encoding);
      if (docId === tabs.active()?.info.docId) status.setEncoding(ds.encoding);
      toastMsg("切换期间文档有新改动，已保留编辑内容并取消切换");
      return;
    }
    revert = false;
    navigation.drop(docId);
    ds.revision = updated.revision;
    ds.encoding = updated.encoding;
    ds.explicitEncoding = updated.encoding;
    scheduleSession();
    ds.eol = updated.eol || ds.eol;
    ds.totalLines = total;
    ds.invalid = content?.invalidCount ?? 0;
    ds.partialIndex = false;
    indexing.delete(docId);
    indexed.set(docId, total);
    if (handle && content) {
      const selection = handle.view.state.selection.main;
      const scroll = handle.view.scrollDOM.scrollTop;
      handle.replaceText(content.text, bookmarkStore[ds.path] ?? []);
      handle.setEol(ds.eol);
      handle.markSaved(handle.snapshot(), ds.eol, content.text);
      const len = handle.view.state.doc.length;
      handle.view.dispatch({ selection: {
        anchor: Math.min(selection.anchor, len), head: Math.min(selection.head, len),
      } });
      handle.view.scrollDOM.scrollTop = scroll;
      tabs.refreshDirty(docId);
      cancelRecovery(docId);
    } else if (list) {
      list.loadBookmarkLines((bookmarkStore[ds.path] ?? []).filter(n => n <= total));
      const follow = followStates.get(docId);
      if (follow) delete follow.changes;
      preserveFollow(docId, () => {
        list.invalidate(false);
        list.setView(null, false, false);
        list.clearSelection();
      });
    }
    alertPanels.get(docId)?.tracker.replace("reload");
    preserveFollow(docId, () => invalidateDocumentTools(docId));
    if (docId === tabs.active()?.info.docId) {
      syncStatus(docId);
      updateInspector(docId);
    }
    refreshSidebar();
    if (pendingTail.delete(docId)) {
      externalEvents.receive({ docId, path: ds.path, revision: ds.revision, kind: "changed" });
    }
  } catch (err) {
    if (revert && docStates.get(docId) === ds) {
      await docSetEncoding(docId, ds.encoding).catch(() => tabs.setExternalFlag(docId, true));
    }
    reportError(err);
    if (docId === tabs.active()?.info.docId) status.setEncoding(ds.encoding);
  } finally {
    switchingEncoding.delete(docId);
    setBusy(false);
    if (watchPending.delete(docId)) void reloadDocFromDisk(docId, ds.path);
    externalEvents.flush(docId);
  }
}

function syncSyntax(docId: number): void {
  if (docId !== tabs.active()?.info.docId) return;
  const ds = docStates.get(docId);
  if (!ds) return;
  const editor = editors.get(docId);
  status.setMode(ds.syntax ?? "auto", !!editor, editor?.currentMode());
}

function applyMode(docId: number, mode: string): void {
  const ds = docStates.get(docId);
  const handle = editors.get(docId);
  if (!ds || !handle) return;
  ds.syntax = mode;
  handle.setMode(selectedSyntax(ds.path, mode));
  syncSyntax(docId);
  scheduleSession();
}

async function saveAll(ids = tabs.list().map((t) => t.docId), announce = true): Promise<boolean> {
  if (openingStartupFile) await nextIdle();
  if (savingAll || busy) return false;
  const dirty = ids.filter((id) => editors.get(id)?.isDirty());
  if (!dirty.length) {
    if (announce) toastMsg("没有待保存的改动");
    return true;
  }
  const active = tabs.active()?.info.docId;
  savingAll = true;
  try {
    for (const id of dirty) {
      if (isDraft(docStates.get(id)?.path ?? "")) tabs.activate(id);
      if (!await saveDocument(id)) return false;
    }
    if (active !== undefined) tabs.activate(active);
    if (ids.some((id) => editors.get(id)?.isDirty())) {
      toastMsg("保存期间还有新改动，请再次保存");
      return false;
    }
    if (announce) toastMsg(`已保存 ${dirty.length} 个文档`);
    return true;
  } finally {
    savingAll = false;
    wakeIdleWaiters();
  }
}

function handleClose(docId: number): Promise<boolean> {
  return requestCloseDocuments([docId]);
}

/** One prompt for close, close others, close all or quit. Keep all tabs
 * mounted through the last save prompt, including Save As cancellations. */
async function requestCloseDocuments(ids: number[], exiting = false): Promise<boolean> {
  if (!exiting && openingStartupFile) await nextIdle();
  if (closePending || document.querySelector(".modal-3way")) return false;
  if (savingAll || busy || restoring.size || ids.some((id) => writingDocs.has(id))) {
    toastMsg("文件操作正在进行，请稍后再关闭");
    return false;
  }
  if (editBar instanceof LineBar && ids.includes(editBar.id)) editBar.close();
  closePending = true;
  try {
    const pending = new Map<number, { h: EditorHandle; before: EditorSnapshot; path: string }>();
    for (const id of ids) {
      const h = editors.get(id);
      const ds = docStates.get(id);
      if (h?.isDirty() && ds) pending.set(id, { h, before: h.snapshot(), path: ds.path });
    }
    const choice = await confirmUnsaved([...pending.values()].map((d) => d.path));
    if (choice === "cancel") return false;
    if (choice === "save" && !await saveAll(ids, false)) return false;
    const approved = () => {
      if (busy || savingAll || restoring.size) return false;
      if (exiting && tabs.list().some((tab) => !ids.includes(tab.docId))) return false;
      return ids.every((id) => {
        const h = editors.get(id);
        if (!h?.isDirty()) return true;
        const old = pending.get(id);
        return choice === "discard" && old?.h === h && docStates.get(id)?.path === old.path &&
          h.unchanged(old.before);
      });
    };
    if (approved()) {
      if (!exiting) {
        for (const id of ids) removeDocument(id);
        return true;
      }
      // Leave saved tabs in the session. Wait for older writes and discards
      // before letting Tauri destroy the webview, then check for new edits.
      for (const id of ids) cancelRecovery(id);
      await recoveryWrites.drain();
      if (approved()) {
        saveSession();
        return true;
      }
      for (const id of ids) scheduleRecovery(id);
    }
    toastMsg("关闭期间文档有新改动，已取消关闭");
    return false;
  } catch (err) {
    reportError(err);
    return false;
  } finally {
    closePending = false;
    wakeIdleWaiters();
  }
}

function registerCloseGuard(): void {
  if (!("__TAURI_INTERNALS__" in window)) return;
  void getCurrentWindow().onCloseRequested(async (event) => {
    try {
      if (scriptModalOpen && !await scriptModal?.requestClose()) {
        event.preventDefault();
        return;
      }
      if (ocrReview && !await ocrReview.requestClose()) {
        event.preventDefault();
        return;
      }
      const ids = tabs.list().map((t) => t.docId);
      if (!await requestCloseDocuments(ids, true)) event.preventDefault();
    } catch (err) {
      event.preventDefault();
      reportError(err);
    }
  }).catch(reportError);
}

function removeDocument(docId: number): void {
  if (editBar?.id === docId) editBar.close();
  const where = locationOf(docId);
  if (where) closedFiles.remember(where, tabs.list().findIndex(t => t.docId === docId));
  cancelRecovery(docId);
  if (parserOwner === docId) clearParser("文档已关闭");
  scriptModal?.invalidateSource(docId);
  clearExternalWarning(docId);
  watchPending.delete(docId);
  externalEvents.forget(docId);
  monitorPoll.set(docId, false);
  dropAlerts(docId);
  followStates.delete(docId);
  tailToast.delete(docId);
  indexing.delete(docId);
  pendingTail.delete(docId);
  followActions.hide(docId);
  dropLogFind(docId);
  dropEditorFind(docId);
  invalidateCan(docId);
  navigation.drop(docId);
  tabs.remove(docId);
  inspectorDetails?.forget(docId);
  docStates.delete(docId);
  compareDialog?.invalidate(docId);
  timingDialog?.invalidate(docId);
  editors.delete(docId);
  lists.delete(docId);
  indexed.delete(docId);
  canStores.delete(docId);
  canSources.delete(docId);
  canFilters.delete(docId); // a closed doc drops its table; the panel is rebuilt on demand
  queries?.drop(docId);
  tables?.drop(docId);
  issues?.drop(docId);
  aiPanel?.cancelPreparation("文档已关闭，未发送", docId);
  pendingSourceLines.delete(docId);
  refreshPanels(); // after the maps drop, so a closed doc leaves the sidebar
  void docClose(docId).catch(() => {}); // release the shell-side doc (I5)
  saveSession();
}

function syncStatus(docId: number): void {
  const ds = docStates.get(docId);
  if (!ds || docId !== tabs.active()?.info.docId) return;
  status.setEncoding(ds.encoding);
  syncSyntax(docId);
  status.setEol(ds.eol);
  status.setInvalidCount(ds.invalid); // §5.4 — per-doc, restored on tab switch
  const view = tabs.get(docId);
  if (view) status.setDirty(view.isDirty());
  const handle = editors.get(docId); // line/col only for editable docs
  if (handle) updatePos(handle);
  else updateListPos(docId);
  // Follow UI belongs to the ACTIVE doc only (syncStatus also runs for
  // background reloads); a hidden tab may be followed but its chip stays hidden.
  if (handle) {
    status.setFollowAvailable(false);
    followActions.hide();
    return;
  }
  const st = followStates.get(docId);
  status.setFollowAvailable(true, ds.monitor, ds.canEdit);
  status.setMonitorProblem(ds.monitorProblem);
  syncAlerts(docId);
  status.setFollow(st?.on ?? false);
  if (st?.on && st.paused) {
    followActions.show(docId, st);
  } else {
    followActions.hide();
    if (st?.on) lists.get(docId)?.scrollToBottom();
  }
}

// ---- tail follow (Roadmap: 监控 tail 与滚动截断) ---------------------------

function monitoring(id = tabs.active()?.info.docId): boolean {
  return id !== undefined && !!docStates.get(id)?.monitor;
}

async function toggleMonitor(id = tabs.active()?.info.docId): Promise<void> {
  if (id === undefined) return openFile(true);
  if (busy || closePending || savingAll) return toastMsg("请等待当前文件操作完成");
  await changeMonitor(id, !monitoring(id));
}

async function changeMonitor(docId: number, start: boolean): Promise<void> {
  const ds = docStates.get(docId);
  if (!ds || isDraft(ds.path)) return toastMsg("请先保存文档，再开启日志监控");
  if (documentBusy(docId)) {
    return toastMsg("请等待当前文件操作完成");
  }
  const handle = editors.get(docId);
  if (handle?.isDirty()) return toastMsg("当前文档有未保存的修改，请先保存再监控");
  if (start && lists.has(docId)) {
    setFollow(true, docId);
    return;
  }
  if (!start && !ds.canEdit) {
    ds.monitor = false;
    dropAlerts(docId);
    if (ds.monitorProblem) {
      delete ds.monitorProblem;
      tabs.setExternalFlag(docId, true);
    }
    setFollow(false, docId);
    toastMsg("已结束监控，大文件保持只读");
    return;
  }
  if (start && handle?.hasHistory()) {
    const snapshot = handle.snapshot();
    const accepted = await ask("切换到只读监控会重新读取磁盘，并清空当前标签的撤销记录。是否继续？", {
      title: "监控日志", kind: "warning", okLabel: "开始监控", cancelLabel: "取消",
    });
    if (!accepted || docStates.get(docId) !== ds || editors.get(docId) !== handle ||
        !handle.unchanged(snapshot) || watchReloading.has(docId) || switchingEncoding.has(docId) ||
        writingDocs.has(docId)) return;
  }
  await reloadDocFromDisk(docId, ds.path, undefined, start);
}

function setFollow(on: boolean, docId = tabs.active()?.info.docId): void {
  if (docId === undefined || !lists.has(docId)) return;
  if (on) pendingSourceLines.delete(docId);
  const st = tailState(on ? "follow" : "browse");
  followStates.set(docId, st);
  const ds = docStates.get(docId);
  // Keep a followed log in the list if rotation replaces it with a small file.
  if (ds && on) ds.monitor = true;
  monitorPoll.set(docId, !!ds?.monitor);
  syncStatus(docId);
  if (tabs.active()?.info.docId === docId) updateInspector(docId);
  saveSession();
}

function onListScroll(docId: number, top: number, maxScroll: number): void {
  if (docId !== tabs.active()?.info.docId) return;
  scheduleSession();
  if (!pendingSourceLines.manual(docId, top)) return;
  const st = followStates.get(docId);
  if (!st?.on) return;
  if (isNearBottom(top, maxScroll)) {
    if (st.paused) {
      resumeTail(st);
      followActions.hide();
    }
  } else if (!st.paused) {
    st.paused = true;
    followActions.show(docId, st);
  }
}

/** Refreshing a view or locating the first change can move it within one
 * screen of the bottom. Only a separate scroll should resume the tail. */
function preserveFollow(docId: number, move: () => void): void {
  pendingSourceLines.preserving(docId, move);
}

function jumpToTailChange(docId: number): void {
  const first = followStates.get(docId)?.changes?.first;
  if (!first || tabs.active()?.info.docId !== docId) return;
  preserveFollow(docId, () => locateRecord(docId, first));
  lists.get(docId)?.root.focus();
}

function resumeFollow(docId: number): void {
  const st = followStates.get(docId);
  if (!st?.on || tabs.active()?.info.docId !== docId) return;
  pendingSourceLines.delete(docId);
  resumeTail(st);
  followActions.hide(docId);
  const list = lists.get(docId);
  list?.scrollToBottom();
  list?.root.focus();
  scheduleSession();
}

/** Read-only external change: extend in place, falling back to a full reload. */
async function handleReadonlyAppend(docId: number, path: string): Promise<void> {
  if (indexing.has(docId)) {
    pendingTail.add(docId);
    return;
  }
  const ds = docStates.get(docId);
  const list = lists.get(docId);
  if (!ds || !list || ds.path !== path) return;
  if (documentBusy(docId)) {
    externalEvents.receive({ docId, path, revision: ds.revision, kind: "changed" });
    return;
  }
  if (ds.partialIndex) return reloadDocFromDisk(docId, path, undefined, undefined, true);
  let rotated = false;
  monitorPoll.invalidate(docId);
  tailReading.add(docId);
  try {
    const r = await docTailAppend(docId);
    if (docStates.get(docId) !== ds || lists.get(docId) !== list || ds.path !== path) return;
    if (r.rotated) {
      rotated = true;
      return;
    }
    setMonitorProblem(docId);
    if (r.size <= ds.size) {
      if (r.revision === ds.revision) ds.mtime = r.mtimeMillis;
      const tracker = alertPanels.get(docId)?.tracker;
      if (tracker?.error) tracker.append();
      return;
    }
    const previous = ds.totalLines;
    const firstWrite = ds.size === 0;
    const encodingChanged = r.encoding !== ds.encoding;
    const st = followStates.get(docId);
    trackAppend(st, ds, r);
    ds.size = r.size;
    ds.encoding = r.encoding;
    if (encodingChanged) ds.invalid = 0;
    ds.canEdit = r.canEdit;
    ds.revision = r.revision;
    ds.mtime = r.mtimeMillis;
    ds.eol = r.eol;
    ds.totalLines = r.totalLines;
    indexed.set(docId, r.totalLines);
    const tracker = alertPanels.get(docId)?.tracker;
    if (firstWrite || encodingChanged) tracker?.replace("firstWrite");
    else tracker?.append();
    if (encodingChanged) refreshSidebar();
    preserveFollow(docId, () => {
      invalidateDocumentTools(docId, "append");
      list.refreshTail(previous);
    });
    if (st?.on && !st.paused) list.scrollToBottom();
    if (docId === tabs.active()?.info.docId) {
      if (st?.paused) followActions.show(docId, st);
      if (encodingChanged) {
        status.setEncoding(r.encoding);
        status.setInvalidCount(ds.invalid);
      }
      status.setEol(r.eol);
      status.setFollowAvailable(true, ds.monitor, ds.canEdit);
      updateInspector(docId);
    }
    if (ds.monitor || docId !== tabs.active()?.info.docId || !r.linesAdded) return;
    const t = tailToast.get(docId) ?? { pending: 0, at: 0 };
    t.pending += r.linesAdded;
    const now = Date.now();
    if (now - t.at >= 1000) {
      toastMsg(`已追加 ${t.pending} 行：${basenameOf(path)}`);
      t.at = now;
      t.pending = 0;
    }
    tailToast.set(docId, t);
  } catch (err) {
    if (docStates.get(docId) !== ds) return;
    if (ds.monitor) setMonitorProblem(docId, "unavailable");
    else reportError(err);
  } finally {
    tailReading.delete(docId);
    // A rotation and a manual reload requested during the same read share
    // one reload. It claims ownership before deferred watcher events flush.
    const manual = watchPending.delete(docId);
    if (manual || rotated) void reloadDocFromDisk(docId, path, undefined, undefined, !manual);
    externalEvents.flush(docId);
  }
}

// ---- live log alerts --------------------------------------------------------

function monitoredLogs(): MonitorEntry[] {
  const entries: MonitorEntry[] = [];
  const active = tabs.active()?.info.docId;
  for (const { docId: id, path } of tabs.list()) {
    const ds = docStates.get(id);
    const state = followStates.get(id);
    const mode = monitorMode(ds?.monitor, state);
    if (!ds || !mode || !lists.has(id)) continue;
    const panel = alertPanels.get(id);
    const t = panel?.tracker;
    const h = t?.history;
    entries.push({
      id, path, active: id === active, mode, changes: state?.changes, problem: ds.monitorProblem,
      encoding: ds.encoding, lines: indexed.get(id) ?? ds.totalLines, size: ds.size, modified: ds.mtime,
      indexing: indexing.has(id), incomplete: ds.partialIndex,
      alerts: t?.enabled && t.rule && h ? {
        rule: t.rule, matched: h.matched, rows: h.rows, skipped: h.skipped, invalid: h.invalid,
        scanning: t.scanning, waiting: t.progress?.waiting,
      } : undefined,
      error: t?.error || panel?.bindingError || t?.validationError,
      batchBlock: panel?.batchBlock,
      restoring: t?.validating || (!!ds.alertPreset && !panel),
    });
  }
  return entries;
}

function visitMonitor(row: MonitorRow, action: import("./monitor-overview").MonitorAction): void {
  const { id } = row;
  if (!monitoring(id) || docStates.get(id)?.path !== row.path || !lists.has(id)) return;
  tabs.activate(id);
  if (action === "alerts") return void openAlerts();
  if (action === "latest" && row.latest) alertPanels.get(id)?.locate(row.latest);
  if (action === "change") jumpToTailChange(id);
  if (action === "follow") {
    if (row.mode === "paused") resumeFollow(id);
    else setFollow(true, id);
  }
  lists.get(id)?.root.focus({ preventScroll: true });
}

function batchTails(rows: MonitorRow[], action: import("./monitor-batch").BatchAction): string {
  const pause = action === "pause";
  let count = 0;
  const active = tabs.active()?.info.docId;
  let refresh = false;
  for (const { id, path, changeOrigin } of rows) {
    const ds = docStates.get(id);
    const state = followStates.get(id);
    if (!ds?.monitor || ds.path !== path || !lists.has(id) || ds.partialIndex || indexing.has(id) ||
        !state?.on || state.paused === pause || (changeOrigin && changeOrigin !== state.changes)) continue;
    if (pause) {
      state.paused = true;
      // Hidden tabs have no viewport. Capture the last source line now so
      // later writes cannot move the paused log before it is made visible.
      if (active !== id) pendingSourceLines.set(id, { line: Math.max(1, ds.totalLines), restore: true });
    } else {
      pendingSourceLines.delete(id);
      resumeTail(state);
    }
    if (id === active) refresh = true;
    count++;
  }
  if (refresh && active !== undefined) syncStatus(active);
  const saved = !count || saveSession();
  return [`已${pause ? "暂停" : "恢复"} ${count} 份日志的跟随`,
    rows.length > count && `跳过 ${rows.length - count} 份状态已变化的日志`,
    !saved && "会话写入失败"].filter(Boolean).join("，");
}

const prepareBatchAlerts: import("./monitor-batch").PrepareAlerts = async (rows, preset) => {
  await monitorAlertValidate(preset.rule);
  const panels = await Promise.all(rows.map(row => ensureAlertPanel(row.id, true)));
  return remember => {
    let count = 0;
    const enabled: import("./alert-view").AlertPanel[] = [];
    for (const [i, row] of rows.entries()) {
      const { id, path } = row;
      const ds = docStates.get(id);
      const panel = panels[i];
      if (!panel || panel !== alertPanels.get(id) || !ds?.monitor || ds.path !== path || ds.alertPreset ||
          ds.monitorProblem || ds.partialIndex || indexing.has(id) || !lists.has(id)) continue;
      if (!panel.startBatch(preset, remember)) continue;
      count++;
      if (remember && panel.rememberedPreset) {
        ds.alertPreset = panel.rememberedPreset;
        enabled.push(panel);
        if (restoringSession) panel.sessionStatus("waiting");
      }
    }
    if (enabled.length) saveSession();
    const saved = enabled.filter(p => !p.bindingError).length;
    return [`已为 ${count} 份日志启用“${preset.name}”`,
      count < rows.length && `跳过 ${rows.length - count} 份状态已变化的日志`,
      remember && count > 0 && `已保存 ${saved} 份恢复设置`,
      remember && saved < count && `${count - saved} 份暂未保存`].filter(Boolean).join("，");
  };
};

async function openMonitorOverview(): Promise<void> {
  try {
    const { MonitorOverview } = await import("./monitor-overview");
    if (document.querySelector("dialog[open]")) return;
    new MonitorOverview({
      read: monitoredLogs, go: visitMonitor, batch: batchTails, prepare: prepareBatchAlerts,
      add: () => void openFile(true),
      copy: text => navigator.clipboard.writeText(text),
      export: async text => {
        const target = await save({
          title: "导出监控日志命中预览",
          defaultPath: "monitor-alerts.tsv",
          filters: [{ name: "TSV", extensions: ["tsv"] }],
        });
        if (!target) return;
        await exportText(target, "\ufeff" + text);
        return basenameOf(target);
      },
    }).open();
  } catch (error) { reportError(error); }
}

function syncAlerts(id: number): void {
  const panel = alertPanels.get(id);
  const tracker = panel?.tracker;
  const count = tracker?.enabled ? tracker.history.matched : 0;
  const failed = !!tracker?.error;
  const warning = panel?.bindingError;
  tabs.setAlerts(id, count, failed, warning);
  if (tabs.active()?.info.docId === id) status.setAlerts(!!tracker?.enabled, count, !!panel?.open, failed, warning);
}

function dropAlerts(id: number): void {
  const ds = docStates.get(id);
  if (ds) delete ds.alertPreset;
  alertPanels.get(id)?.destroy();
  alertPanels.delete(id);
  tabs.setAlerts(id, 0);
}

async function exportAlerts(path: string, text: string): Promise<void> {
  try {
    const target = await save({
      title: "导出实时提醒预览",
      defaultPath: basenameOf(path) + ".alerts.tsv",
      filters: [{ name: "TSV", extensions: ["tsv"] }],
    });
    if (!target) return;
    await exportText(target, "\ufeff" + text);
    toastMsg(`已导出提醒预览至 ${basenameOf(target)}`);
  } catch (error) { reportError(error); }
}

async function extractAlerts(id: number, current?: number): Promise<void> {
  const list = lists.get(id);
  const panel = alertPanels.get(id);
  const ds = docStates.get(id);
  if (!list || !panel || !ds || bookmarkDialog) return;
  const { history, prefix } = panel.tracker;
  const hits = history.rows;
  if (!prefix || !hits.length) return;
  const encoding = ds.encoding;
  const valid = () => activeBookmarkView() === list && docStates.get(id) === ds && ds.encoding === encoding &&
    alertPanels.get(id) === panel && panel.tracker.history === history;
  try {
    const { BookmarkDialog } = await import("./bookmark-view");
    if (!valid() || bookmarkDialog || document.querySelector("dialog[open]")) return;
    bookmarkDialog = BookmarkDialog.fromAlerts({
      id, name: basenameOf(ds.path), path: ds.path, encoding, current: current ?? hits[0].line,
      hits, prefix, valid, create: newDraft,
      mark: selected => {
        const existing = list.bookmarkLines();
        const lines = mergeBookmarks(existing, selected);
        const added = lines.length - existing.length;
        if (!added) return "所选命中行都已有书签";
        list.loadBookmarkLines(lines);
        const saved = rememberBookmarks(ds.path, lines);
        return `新增 ${added} 条书签，共 ${lines.length.toLocaleString()} 条` + (saved ? "" : "，更改仅在本次运行中保留");
      },
      jump: line => {
        const hit = hits.find(h => h.line === line);
        if (!hit || !valid()) return;
        if (history.rows.includes(hit)) panel.locate(hit);
        else {
          jumpToAlert(id, hit, undefined, valid);
          toastMsg("命中预览已更新，已定位到原行号");
        }
        list.root.focus({ preventScroll: true });
      },
      closed: () => { bookmarkDialog = undefined; },
    });
  } catch (error) { reportError(error); }
}

function jumpToAlert(id: number, hit: AlertHit, point?: RecordPoint,
  owns = () => !!alertPanels.get(id)?.tracker.history.rows.includes(hit)): void {
  if (id !== tabs.active()?.info.docId || !owns()) return;
  pauseForLocation(id);
  preserveFollow(id, () => locateRecord(id, hit.line, point, owns));
}

function pauseForLocation(id: number): void {
  const state = followStates.get(id);
  if (state?.on && !state.paused) {
    state.paused = true;
    followActions.show(id, state);
    scheduleSession();
  }
}

function toggleAlertPanel(): void {
  const id = tabs.active()?.info.docId;
  if (id === undefined) return;
  const panel = alertPanels.get(id);
  if (panel?.open) panel.hide();
  else void openAlerts();
}

function refreshAlertPresets(): void {
  for (const panel of alertPanels.values()) panel.presetsChanged();
}

window.addEventListener("storage", event => {
  if (event.key === ALERT_PRESET_KEY || event.key === null) refreshAlertPresets();
});

async function ensureAlertPanel(docId: number, restoring = false): Promise<import("./alert-view").AlertPanel | undefined> {
  const ds = docStates.get(docId);
  const { AlertPanel } = await import("./alert-view");
  const active = tabs.active()?.info.docId === docId;
  if (!ds?.monitor || docStates.get(docId) !== ds || !lists.has(docId) || (!restoring && !active)) return;
  const existing = alertPanels.get(docId);
  if (existing) return existing;
  const panel = new AlertPanel(docId, {
    source: () => {
      if (docStates.get(docId) !== ds || !ds.monitor || ds.partialIndex || indexing.has(docId)) return;
      return { revision: ds.revision, encoding: ds.encoding, totalLines: ds.totalLines };
    },
    remember: id => {
      if (docStates.get(docId) !== ds || !ds.monitor) return false;
      ds.alertPreset = id;
      if (id && restoringSession) alertPanels.get(docId)?.sessionStatus("waiting");
      if (saveSession()) return true;
      delete ds.alertPreset;
      return false;
    },
    changed: () => syncAlerts(docId),
    presetsChanged: refreshAlertPresets,
    validate: monitorAlertValidate,
    scan: monitorAlertScan,
    copy: text => copyText(text, "已复制提醒预览"),
    export: text => void exportAlerts(ds.path, text),
    extract: current => void extractAlerts(docId, current),
    jump: (hit, point) => jumpToAlert(docId, hit, point),
    clearPoint: point => lists.get(docId)?.clearPoint(point),
    focusLog: () => lists.get(docId)?.root.focus(),
  });
  alertPanels.set(docId, panel);
  tabsEl.querySelector(".tabbar")!.after(panel.root);
  if (ds.alertPreset) panel.restore(ds.alertPreset, active);
  else if (restoring) panel.background(active);
  return panel;
}

async function openAlerts(seed?: string): Promise<void> {
  try {
    if (busy || closePending || savingAll) return toastMsg("请等待当前文件操作完成");
    let id = tabs.active()?.info.docId;
    if (id === undefined) {
      await openFile(true);
      id = tabs.active()?.info.docId;
      if (id === undefined) return;
    } else if (!monitoring(id)) {
      await changeMonitor(id, true);
    }
    if (!monitoring(id) || tabs.active()?.info.docId !== id) return;
    const panel = await ensureAlertPanel(id);
    if (!panel || tabs.active()?.info.docId !== id || alertPanels.get(id) !== panel) return;
    panel.show(seed);
  } catch (error) { reportError(error); }
}

const editorFindBars = new Map<number, import("./editor-find").EditorFindBar>();

function dropEditorFind(id: number): void {
  editorFindBars.get(id)?.destroy();
  editorFindBars.delete(id);
}

async function openEditorFind(id: number, initial?: string, repeat?: 1 | -1): Promise<void> {
  const editor = editors.get(id);
  if (!editor) return;
  try {
    const { EditorFindBar } = await import("./editor-find");
    if (tabs.active()?.info.docId !== id || editors.get(id) !== editor || document.querySelector("dialog[open]")) return;
    let bar = editorFindBars.get(id);
    if (!bar) {
      bar = new EditorFindBar(editor.view, seed => {
        if (activeEditor() === editor) void openReplacePreview(seed);
      }, {
        docId: id, create: newDraft,
        bookmarks: () => editor.bookmarkLines(),
        apply: lines => {
          editor.bookmarkBatch()(lines);
          const state = docStates.get(id);
          if (state && !editor.isDirty()) rememberBookmarks(state.path, lines);
        },
      });
      editorFindBars.set(id, bar);
      tabsEl.querySelector(".tabbar")!.after(bar.root);
    }
    bar.open(initial, repeat);
  } catch (e) { reportError(e); }
}

function handleEditorFind(e: KeyboardEvent, accel: string | null): boolean {
  if (!accel || !["Ctrl+F", "F3", "Shift+F3", "Escape", "Ctrl+Shift+G"].includes(accel)) return false;
  const editor = activeEditor();
  if (!editor || document.querySelector(".palette-overlay")) return false;
  const id = editor.docId;
  const bar = editorFindBars.get(id);
  const target = e.target instanceof Element ? e.target : undefined;
  const inside = !!target && (editor.root.contains(target) || bar?.root.contains(target));
  if (!inside && target?.closest("input,textarea,select,[contenteditable=true],.line-query")) return false;
  if (accel === "Ctrl+F") openDocumentFind();
  else if (accel === "Escape") {
    if (!inside || !bar || bar.root.hidden) return false;
    bar.escape();
  } else {
    if (accel === "Ctrl+Shift+G" && (keymapState.accelToAction[accel] || macroForAccel(accel, macroBindings))) return false;
    const direction = e.shiftKey ? -1 : 1;
    if (bar && !bar.root.hidden) bar.step(direction);
    else if (accel === "Ctrl+Shift+G" || !queries?.cycle(id, direction)) void openEditorFind(id, undefined, direction);
  }
  return true;
}

const logFindBars = new Map<number, import("./logfind").LogFindBar>();

function dropLogFind(id: number): void {
  logFindBars.get(id)?.destroy();
  logFindBars.delete(id);
}

function openDocumentFind(initial?: string): void {
  const id = tabs.active()?.info.docId;
  if (id === undefined) { toastMsg("请先打开一个文档"); return; }
  const list = lists.get(id);
  if (!list) { void openEditorFind(id, initial); return; }
  const sel = window.getSelection();
  const text = initial ?? (sel && list.root.contains(sel.anchorNode) && list.root.contains(sel.focusNode)
    ? singleLineSelection(sel.toString()) : undefined);
  void import("./logfind").then(({ LogFindBar }) => {
    if (tabs.active()?.info.docId !== id || lists.get(id) !== list) return;
    let bar = logFindBars.get(id);
    if (!bar) {
      bar = new LogFindBar({
        id, doc: () => docStates.get(id), startLine: () => list.findStartLine(),
        subset: () => list.visibleSubset(), focus: () => list.focus(),
        reveal: hit => locateRecord(id, hit.line, hit, () => !!bar?.owns(hit)),
        clear: hit => {
          if (pendingSourceLines.get(id)?.point === hit) pendingSourceLines.delete(id);
          list.clearPoint(hit);
        },
      });
      logFindBars.set(id, bar);
      tabsEl.querySelector(".tabbar")!.after(bar.root);
    }
    bar.open(text);
  }).catch(reportError);
}

function handleLogFind(e: KeyboardEvent, accel: string | null): boolean {
  const id = tabs.active()?.info.docId;
  if (id === undefined || !lists.has(id) || document.querySelector(".palette-overlay")) return false;
  const bar = logFindBars.get(id);
  const target = e.target instanceof Element ? e.target : undefined;
  if (!target?.closest(".log-find") && target?.closest("input,textarea,select,[contenteditable=true],.line-query")) return false;
  if (accel === "Ctrl+F") openDocumentFind();
  else if (bar && !bar.root.hidden && (accel === "F3" || accel === "Shift+F3")) bar.step(e.shiftKey ? -1 : 1);
  else if (bar && !bar.root.hidden && accel === "Escape" && target?.closest(".listview")) bar.close();
  else return false;
  return true;
}

// Load the line-query controls and editor marks on first use.
let queries: import("./querypanel").QueryWorkspace | undefined;

function openQueryPanel(initial?: string): void {
  const id = tabs.active()?.info.docId;
  if (id === undefined || !docStates.has(id)) {
    toastMsg("请先打开一个文档");
    return;
  }
  void import("./querypanel").then(({ QueryWorkspace }) => {
    if (tabs.active()?.info.docId !== id || !docStates.has(id)) return;
    queries ??= new QueryWorkspace({
      panel: document.getElementById("search-panel")!,
      doc: (key) => {
        const state = docStates.get(key);
        return state ? { ...state, editor: editors.get(key), list: lists.get(key) } : null;
      },
      create: newDraft,
      copy: (text) => navigator.clipboard.writeText(text),
      toast: toastMsg,
      confirm: (question) => ask(question, { title: "行查询", kind: "warning" }),
      summarize: id => void openIssues(id),
      changed: id => issues?.queryChanged(id),
      beforeListJump: id => navigation.remember(id),
    });
    queries.open(id, initial);
  }).catch(reportError);
}

function singleLineSelection(text: string): string | undefined {
  return text.length <= 32_768 && !/[\r\n]/.test(text) ? text : undefined;
}

// ---- Local preparation and review before sending a file excerpt --------------

async function runAiScenario(kind: AiScenario, note?: string): Promise<void> {
  showAiPanel();
  const panel = aiPanel;
  if (!panel || panel.isBusy) return;
  if (!aiConfig?.enabled) {
    panel.reportBlocked("AI 未启用：请先在 AI 设置中开启并填写接口");
    return;
  }
  const docId = tabs.active()?.info.docId;
  const st = docId === undefined ? undefined : docStates.get(docId);
  if (!st || docId === undefined) {
    panel.reportBlocked("请先打开一个文档");
    return;
  }
  if (kind !== "explain" && !isLogDocument(st.path)) {
    panel.reportBlocked("归纳错误与总结查询适用于日志文件");
    return;
  }
  const editor = editors.get(docId);
  const list = lists.get(docId);
  const query = queries?.result(docId);
  const doc = editor?.view.state.doc;
  const range = editor?.view.state.selection.main;
  const selected = list?.selectedLines();
  const subset = list?.visibleSubset();
  const source = {
    docId, editor, list, query, path: st.path, revision: st.revision, encoding: st.encoding,
    totalLines: indexing.has(docId) ? null : st.totalLines,
  };
  const current = () => {
    const now = docStates.get(docId);
    if (tabs.active()?.info.docId !== docId || !now || now.path !== source.path ||
        now.revision !== source.revision || now.encoding !== source.encoding ||
        editors.get(docId) !== editor || lists.get(docId) !== list || editor?.view.state.doc !== doc) return false;
    if (kind === "query") return query === queries?.result(docId);
    if (kind !== "explain") return true;
    if (editor && range) return editor.view.state.selection.main.eq(range);
    const sel = list?.selectedLines();
    return subset === list?.visibleSubset() && selected?.from === sel?.from && selected?.to === sel?.to;
  };
  await panel.prepareScenario(docId, async (signal, status) => {
    const { prepareExcerpt } = await import("./aiscenario");
    if (!current()) throw new Error("文档或选区已变化，未发送");
    return prepareExcerpt(source, kind, note, signal, status);
  }, current, note);
}

/** Inline Ctrl+G box shared by the editable and virtual views. */
function openJumpPrompt(): void {
  const active = tabs.active();
  if (!active) {
    toastMsg("请先打开一个文档");
    return;
  }
  const existing = document.querySelector<HTMLInputElement>("#jump-panel input");
  if (existing) {
    existing.focus();
    existing.select();
    return;
  }
  const id = active.info.docId;
  const handle = editors.get(id);
  const list = lists.get(id);
  const position = () => {
    const state = handle?.view.state;
    return state
      ? { current: state.doc.lineAt(state.selection.main.head).number, total: state.doc.lines }
      : { current: list?.findStartLine() ?? 1, total: docStates.get(id)?.totalLines ?? 0 };
  };
  const panel = document.createElement("div");
  panel.id = "jump-panel";
  panel.className = "jump-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "跳转到行");
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = handle ? "行号或行:列" : "原始行号或行:列";
  input.setAttribute("aria-label", "跳转位置");
  input.setAttribute("aria-describedby", "jump-hint");
  const hint = document.createElement("div");
  hint.id = "jump-hint";
  hint.setAttribute("aria-live", "polite");
  const showHint = () => {
    const { current, total } = position();
    input.removeAttribute("aria-invalid");
    hint.textContent = `当前 ${current} / ${total} 行 · 可输入 +20、-5、50% 或末行`;
  };
  showHint();
  input.addEventListener("input", showHint);
  const close = () => {
    panel.remove();
    if (tabs.active()?.info.docId !== id) return;
    if (handle) handle.view.focus();
    else list?.root.focus({ preventScroll: true });
  };
  const submit = () => {
    if (tabs.active()?.info.docId !== id) return close();
    const { current, total } = position();
    const target = parseJump(input.value, current, total);
    const specificColumn = /[:：]/.test(input.value);
    if (!target || (list && !specificColumn && !list.hasVisibleLines())) {
      input.setAttribute("aria-invalid", "true");
      hint.textContent = list && !list.hasVisibleLines() ? "没有可见行，请调整查询或使用原始行:列"
        : `请输入 1 至 ${total} 的行号、行:列、相对行数或 0% 至 100%`;
      input.focus();
      input.select();
      return;
    }
    if (handle) {
      const line = handle.view.state.doc.line(target.line);
      const pos = line.from + columnOffset(line.text, target.column);
      handle.view.dispatch({ selection: { anchor: pos }, userEvent: "navigate.line", scrollIntoView: true });
    } else if (specificColumn) {
      locateRecord(id, target.line, { column: target.column, length: 0 });
    } else {
      pendingSourceLines.delete(id);
      navigation.remember(id);
      list?.revealLine(target.line - 1);
      list?.selectLine(target.line - 1);
    }
    close();
  };
  panel.addEventListener("keydown", (e) => {
    if (isIMEEvent(e)) return;
    if (e.key === "Enter" && e.target === input) submit();
    else if (e.key === "Escape") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  panel.append(input, mkBtn("跳转", "转到指定位置", submit), mkBtn("取消", "关闭跳转框", close), hint);
  document.getElementById("app")?.append(panel);
  input.focus();
}

/** Single action source: palette rows, the keymap modal and dispatch all use it. */
type ActionDef = { id: ActionId; title: string; run: () => void };
const ACTION_DEFS: ActionDef[] = [
  { id: "new", title: "新建文档", run: () => void newDraft() },
  { id: "open", title: "打开文件…", run: () => void openFile() },
  { id: "quick-open", title: "快速打开文档和最近文件…", run: () => void quickOpen() },
  { id: "reopen", title: "重新打开关闭的标签", run: () => void reopenTab() },
  { id: "tab-next", title: "下一个标签", run: () => tabs.cycle(1) },
  { id: "tab-prev", title: "上一个标签", run: () => tabs.cycle(-1) },
  { id: "tab-left", title: "向左移动标签", run: () => tabs.shiftActive(-1) },
  { id: "tab-right", title: "向右移动标签", run: () => tabs.shiftActive(1) },
  { id: "save", title: "保存", run: () => void saveActive(false) },
  { id: "save-as", title: "另存为…", run: () => void saveActive(true) },
  { id: "save-all", title: "全部保存", run: () => void saveAll() },
  { id: "query", title: "行过滤 / 高亮命中…", run: () => openQueryPanel() },
  { id: "replace-preview", title: "查找并替换（预览）…", run: () => void openReplacePreview() },
  { id: "replace-tabs", title: "在多个文档中替换（预览）…", run: () => void openReplacePreview(undefined, true) },
  { id: "replace-undo", title: "撤销上次多文档替换…", run: () => void replayReplacement("undo") },
  { id: "replace-redo", title: "重做上次多文档替换…", run: () => void replayReplacement("redo") },
  { id: "compare", title: "文件对比：并排查看差异…", run: () => void openCompare() },
  { id: "fif", title: "在文件中查找…", run: () => openFindInFiles() },
  { id: "fif-tabs", title: "在已打开文档中查找…", run: () => openFindInFiles(undefined, true) },
  { id: "fif-next", title: "下一处文件查找结果", run: () => stepDirectoryResult(1) },
  { id: "fif-prev", title: "上一处文件查找结果", run: () => stepDirectoryResult(-1) },
  { id: "jump", title: "跳转到行…", run: () => openJumpPrompt() },
  { id: "nav-back", title: "后退到上一个位置", run: () => navigation.go("back") },
  { id: "nav-forward", title: "前进到下一个位置", run: () => navigation.go("forward") },
  { id: "nav-edit", title: "回到上次编辑位置", run: () => navigation.lastEdit() },
  { id: "nav-list", title: "跳转历史…", run: () => openNavigationList() },
  { id: "symbol-list", title: "函数列表…", run: () => void openSymbols().catch(reportError) },
  { id: "bookmark-list", title: "书签列表：查找、复制与提取…", run: () => void openBookmarkList() },
  { id: "bookmark-toggle", title: "书签：切换当前行", run: () => activeBookmarkView()?.toggleBookmark() },
  { id: "bookmark-next", title: "书签：下一条", run: () => stepBookmark(false) },
  { id: "bookmark-prev", title: "书签：上一条", run: () => stepBookmark(true) },
  { id: "bookmark-clear", title: "书签：清除全部", run: () => activeBookmarkView()?.clearBookmarks() },
  { id: "palette", title: "命令面板", run: () => openPalette() },
  {
    id: "close",
    title: "关闭当前文档",
    run: () => {
      const a = tabs.active();
      if (a) void handleClose(a.info.docId);
    },
  },
  { id: "sidebar", title: "显示 / 隐藏侧栏", run: () => toggleSidebar() },
  { id: "inspector", title: "显示 / 隐藏文档信息栏", run: () => toggleInspector() },
  { id: "can-regex", title: "CAN 正则试跑与规则…", run: () => void editCanPattern() },
  { id: "open-blf", title: "打开 BLF…", run: () => void openBlfFile() },
  { id: "open-monitor", title: "打开并监控日志…", run: () => void openFile(true) },
  { id: "toggle-monitor", title: "切换当前日志监控", run: () => void toggleMonitor() },
  { id: "monitor-alerts", title: "日志实时提醒…", run: () => void openAlerts() },
  { id: "monitor-overview", title: "日志监控总览…", run: () => void openMonitorOverview() },
  { id: "open-mf4", title: "打开 MF4 测量数据…", run: () => void openMf4File() },
  { id: "viewer", title: "查看文档（XLSX / XLSM / DOCX / PDF / PPTX）…", run: () => void openViewerFile() },
  { id: "can-trace", title: "CAN 趋势图（选中报文或首个可见组）…", run: openCurrentTrace },
  { id: "can-export-csv", title: "导出报文 CSV…", run: () => void onCanExport("csv") },
  { id: "can-export-jsonl", title: "导出报文 JSONL…", run: () => void onCanExport("jsonl") },
  { id: "csv-view", title: "分隔符表格（CSV/TSV）…", run: () => void openTable() },
  { id: "issue-summary", title: "离线错误汇总（告警 / 错误 / 致命）…", run: () => void openIssues() },
  { id: "can-timing", title: "CAN 周期检查（日志 / BLF）…", run: () => void openTiming() },
  { id: "can-limits", title: "CAN 信号越界检查（DBC / 日志 / BLF）…", run: () => void openTiming(true) },
  { id: "can-panel", title: "报文面板：显示 / 隐藏", run: () => toggleCanDock() },
  { id: "parser-panel", title: "日志和插件解析为表格：JSONL / 键值对 / 时间与级别 / 正则", run: () => toggleParserDock() },
  { id: "regex-table", title: "自定义正则解析为表格：试跑与保存规则", run: openRegexParser },
  { id: "can-import", title: "导入 DBC…", run: () => void importDbc() },
  { id: "dbc-browser", title: "DBC 浏览器与导入告警：报文 / 信号 / 枚举", run: () => void browseDbc() },
  { id: "can-parse", title: "解析当前文档为报文", run: () => void parseActive() },
  { id: "can-snippet", title: "识别选中为报文", run: () => void decodeSelection() },
  { id: "ocr-image", title: "图片转文字…（本地 OCR）", run: () => void openImageOcr() },
];

function actionTitle(id: string): string {
  return ACTION_DEFS.find((d) => d.id === id)?.title ?? id;
}

/** Load `[keymap]` overrides once at startup and surface conflicts/unknown ids. */
async function initKeymap(): Promise<void> {
  try {
    keymapOverrides = await keymapGet();
  } catch {
    keymapOverrides = {};
    toastMsg("快捷键配置读取失败，已使用默认值");
    keymapState = mergeBindings({});
    return;
  }
  applyKeymapState();
}

/** Recompute the dispatch tables from the current overrides (default defaults). */
function applyKeymapState(): void {
  keymapState = mergeBindings(keymapOverrides);
  startPage?.updateShortcuts();
  const notes: string[] = [];
  const c = keymapState.conflicts[0];
  if (c) {
    notes.push(
      `快捷键冲突：${c.accel} 已绑给《${actionTitle(c.other)}》，《${actionTitle(c.action)}》未生效`,
    );
  }
  if (keymapState.unknown.length) {
    notes.push(`配置文件含未知动作：${keymapState.unknown.join("、")}`);
  }
  if (keymapState.invalid.length) {
    const hasDefault = keymapState.invalid.filter((id) => DEFAULT_BINDINGS[id as ActionId]);
    const unbound = keymapState.invalid.filter((id) => !DEFAULT_BINDINGS[id as ActionId]);
    const parts: string[] = [];
    if (hasDefault.length) parts.push(`已用默认：${hasDefault.map(actionTitle).join("、")}`);
    if (unbound.length) parts.push(`已置未绑定：${unbound.map(actionTitle).join("、")}`);
    notes.push(`配置文件中的快捷键无效（${parts.join("；")}）`);
  }
  if (notes.length) toastMsg(notes.join("；"));
}

/** Persist one binding and return the freshly merged table (modal redraws). */
async function applyKeymap(
  action: ActionId,
  accel: string | null,
): Promise<Partial<Record<ActionId, string>>> {
  try {
    await keymapSet(action, accel);
  } catch (err) {
    reportError(err);
    throw err; // the modal keeps showing the old value
  }
  if (accel === null) delete keymapOverrides[action];
  else keymapOverrides[action] = accel;
  applyKeymapState();
  return keymapState.bindings;
}

/** Drop every override (back to defaults). */
async function resetKeymapAll(): Promise<Partial<Record<ActionId, string>>> {
  try {
    await keymapReset();
  } catch (err) {
    reportError(err);
    throw err;
  }
  keymapOverrides = {};
  applyKeymapState();
  return keymapState.bindings;
}

function openKeymapSettings(): void {
  if (document.querySelector(".keymap-modal") || document.querySelector(".script-modal")) return;
  keymapModalOpen = true;
  openKeymapModal({
    actions: ACTION_DEFS.map((d) => ({ id: d.id, title: d.title })),
    bindings: keymapState.bindings,
    onSet: applyKeymap,
    onResetAll: resetKeymapAll,
    macros: savedMacros.map((m) => ({ name: m.name, accel: macroBindings[m.name] ?? "" })),
    onMacroSet: async (name, accel) => {
      if (accel === null || accel === "") delete macroBindings[name];
      else macroBindings[name] = accel;
      persistMacroBindings();
      return { ...macroBindings };
    },
    onClose: () => {
      keymapModalOpen = false;
    },
  });
}

/** Open the inspector and expand its AI section (shared by button/palette/scenes). */
function showAiPanel(): void {
  if (!aiPanel) return;
  if (!inspectorVisible()) toggleInspector();
  if (!aiPanel.isExpanded) aiPanel.setExpanded(true);
  aiBtn?.classList.add("active");
  aiBtn?.setAttribute("aria-expanded", "true");
}

/** Appbar toggle: collapsed → open + focus; open → collapse the AI section. */
function toggleAiPanel(): void {
  if (!aiPanel) return;
  if (!inspectorVisible() || !aiPanel.isExpanded) {
    showAiPanel();
    aiPanel.focusInput();
    return;
  }
  aiPanel.setExpanded(false);
  aiBtn?.classList.remove("active");
  aiBtn?.setAttribute("aria-expanded", "false");
}

/** Read the opt-in AI config once; failures keep AI off and surface a toast. */
async function initAiConfig(): Promise<void> {
  try {
    aiConfig = await aiConfigGet();
  } catch (err) {
    aiConfig = null;
    toastMsg(`AI 设置读取失败：${err instanceof IpcError ? err.zh : String(err)}`);
  }
  if (aiBtn) {
    aiBtn.title = aiConfig?.enabled
      ? `AI 助手：${aiConfig.model}`
      : "AI 助手（默认关闭）";
  }
  aiPanel?.refresh();
}

/** Open the AI settings modal (the only place AI can be enabled). */
function openAiSettings(): void {
  if (document.querySelector(".keymap-modal") || document.querySelector(".script-modal")) return;
  aiModalOpen = true;
  openAiSettingsModal({
    onSaved: (cfg) => {
      aiPanel?.cancelPreparation("AI 设置已变化，未发送");
      aiConfig = cfg;
      if (aiBtn) {
        aiBtn.title = cfg.enabled ? `AI 助手：${cfg.model}` : "AI 助手（默认关闭）";
      }
      aiPanel?.refresh();
    },
    onClose: () => {
      aiModalOpen = false;
    },
  });
}

/** Keep script shortcuts and input bound to the document that opened the manager. */
function openScriptManager(): void {
  if (scriptModalOpen || document.querySelector(".keymap-modal, .modal-3way, dialog[open]")) return;
  const id = tabs.active()?.info.docId;
  const source = () => id === undefined ? undefined : docStates.get(id);
  scriptModalOpen = true;
  void import("./script-ui").then(({ openScriptModal, scriptSample }) => {
    scriptModal = openScriptModal({
      owner: id,
      hasDocument: () => !!source(),
      defaultOutputBase: () => basenameOf(source()?.path ?? "script"),
      list: scriptList,
      read: scriptRead,
      write: scriptWrite,
      remove: scriptDelete,
      selected: id !== undefined && (!!editors.get(id)?.view.state.selection.ranges.some(s => !s.empty)
        || !!lists.get(id)?.selectedLines()),
      preview: (code, selected, count, done) => {
        const ds = source();
        if (id === undefined || !ds) throw new Error("预览文档已关闭");
        const sample = scriptSample(editors.get(id)?.view.state, lists.get(id), selected, count);
        return scriptPreview({ docId: id, revision: ds.revision, encoding: ds.encoding, code, sample }, done);
      },
      copy: (text) => navigator.clipboard.writeText(text),
      extract: (text) => newDraft(text, `${basenameOf(source()?.path ?? "script")}-预览.txt`),
      reveal: (line) => {
        if (id === undefined || !source()) return;
        const previous = tabs.active()?.info.docId;
        tabs.activate(id);
        navigation.arrive(previous, () => locateRecord(id, line, { column: 1, length: 0 }));
      },
      chooseTarget: async (base) => {
        const picked = await save({
          defaultPath: `${base}.out.txt`,
          filters: [{ name: "文本", extensions: ["txt"] }],
        });
        return typeof picked === "string" ? picked : null;
      },
      run: (a) => {
        if (id === undefined || !source()) throw new Error("请先打开一个文档");
        return scriptRun({ ...a, docId: id, input: lineInput(source(), editors.get(id)) });
      },
      cancel: scriptCancel,
      onClose: () => {
        scriptModalOpen = false;
        scriptModal = undefined;
      },
    });
  }).catch((err) => {
    scriptModalOpen = false;
    reportError(err);
  });
}

/** The command set offered by the palette, rebuilt per open so it reflects
 *  live state (e.g. hints). Titles are what `fuzzyScore` matches. */
function buildCommands(): Command[] {
  const bound: Command[] = ACTION_DEFS.map((d) => ({
    id: d.id,
    title: d.id === "toggle-monitor" ? monitorTitle(monitoring()) : d.title,
    hint: keymapState.bindings[d.id],
    run: d.run,
  }));
  const id = tabs.active()?.info.docId;
  if (id !== undefined && followStates.get(id)?.changes) {
    bound.push({ id: "tail-first-change", title: "跳到暂停后的首处更新", run: () => jumpToTailChange(id) });
  }
  // Recent files at the top: filename as the searchable title, full path as
  // the hint. Ids use a `recent-` prefix — outside the keymap action space.
  const recents: Command[] = recentEntries
    .slice(0, 10)
    .map(({ path: p, pinned }, i) => ({
      id: `recent-${i}`,
      title: `${pinned ? "固定" : "最近"}：${basenameOf(p)}`,
      hint: p, detail: p,
      run: () => void openPath(p),
    }));
  return [
    ...recents,
    ...bound,
    { id: "reload-current", title: "从磁盘重新加载当前文件", run: reloadActive },
    { id: "recent-clear", title: "清除最近文件记录", run: () => void clearRecentList() },
    { id: "keymap", title: "快捷键设置…", run: () => openKeymapSettings() },
    { id: "ai-panel", title: "AI 助手（打开 / 聚焦）", run: () => showAiPanel() },
    { id: "ai-explain", title: "AI：解释选中日志行", run: () => void runAiScenario("explain") },
    { id: "ai-errors", title: "AI：归纳错误模式", run: () => void runAiScenario("errors") },
    { id: "ai-query", title: "AI：总结查询结果", run: () => void runAiScenario("query") },
    { id: "ai-settings", title: "AI 设置（默认关闭）…", run: () => openAiSettings() },
    { id: "script", title: "脚本…", run: () => openScriptManager() },
    { id: "reload-plugins", title: "重载语法插件", run: () => void initSyntaxPlugins(true) },
    { id: "syntax-report", title: "语法插件加载报告…", run: () => void showSyntaxReport().catch(reportError) },
    { id: "wrap", title: "切换自动换行", run: toggleEditorWrap },
    { id: "font-in", title: "放大编辑器字体", run: () => activeEditor()?.zoomFont(1) },
    { id: "font-out", title: "缩小编辑器字体", run: () => activeEditor()?.zoomFont(-1) },
    { id: "font-reset", title: "重置编辑器字体", run: () => activeEditor()?.fontReset() },
    { id: "line-preview", title: "行操作预览…", run: () => previewLines() },
    { id: "line-actions", title: "全部行操作…", run: () => chooseLines(activeEditor()) },
    ...lineCommands(op => {
      const h = activeEditor();
      if (h) h.lineOp(op);
      else toastMsg("请先打开可编辑的文档");
    }),
    // Plan 42: selection (or whole doc) formatters; failures toast, no rewrite.
    {
      id: "fmt-json",
      title: "JSON：格式化",
      run: () => applyFormatter("json"),
    },
    { id: "fmt-json-min", title: "JSON：压缩", run: () => applyFormatter("json-min") },
    { id: "check-json", title: "JSON：校验并定位错误", run: () => applyFormatter("json-check") },
    { id: "fmt-jsonl", title: "JSON Lines：逐行压缩", run: () => applyFormatter("jsonl-min") },
    { id: "check-jsonl", title: "JSON Lines：逐行校验并定位错误", run: () => applyFormatter("jsonl-check") },
    { id: "fmt-xml", title: "XML：格式化", run: () => applyFormatter("xml") },
    { id: "check-xml", title: "XML：校验并定位错误", run: () => applyFormatter("xml-check") },
    { id: "fmt-sql", title: "SQL：排版", run: () => applyFormatter("sql") },
    { id: "nav-clear", title: "清空跳转历史和上次编辑位置", run: () => {
      navigation.drop();
      toastMsg("已清空跳转历史和上次编辑位置");
    } },
    { id: "find-current", title: "在当前文档中查找…", hint: "Ctrl+F", run: () => openDocumentFind() },
    {
      id: "macro-start",
      title: "宏：开始录制",
      run: () => {
        const h = activeEditor();
        if (!h) return;
        if (editBar instanceof LineBar) editBar.close();
        toastMsg(h.startRecording() ? "开始录制宏" : "已在录制中");
      },
    },
    {
      id: "macro-stop",
      title: "宏：停止录制",
      run: () => {
        const h = activeEditor();
        if (!h) return;
        const n = h.stopRecording();
        toastMsg(`已停止录制（${n} 个操作）`);
      },
    },
    { id: "macro-play", title: "宏：播放", run: () => activeEditor()?.playMacro(1) },
    // Plan 41: each saved macro as a palette command, hint = bound key (if any).
    ...savedMacros.map((m) => ({
      id: `macro-cmd-${m.name}`,
      title: `宏：${m.name}`,
      hint: macroBindings[m.name],
      run: () => activeEditor()?.playMacro(1, m.ops),
    })),
    {
      id: "macro-play-times",
      title: "宏：重复播放 N 次…",
      run: () => {
        const h = activeEditor();
        if (!h) return;
        openCommandList("输入重复次数后回车（1–10000）", [], "macro-play-times-list", {
          onFreeText: (raw) => {
            const n = parseRepeatCount(raw);
            if (n === null) {
              toastMsg("次数需为 1–10000 的整数");
              return;
            }
            h.playMacro(n);
          },
        });
      },
    },
    {
      id: "macro-run-to-end",
      title: "宏：运行到文件尾（无进展即停）",
      run: () => {
        const h = activeEditor();
        if (!h) return;
        const runs = h.playMacroToEnd();
        toastMsg(runs === 0 ? "没有已录制的宏" : `已连续播放 ${runs} 次`);
      },
    },
    {
      id: "macro-save",
      title: "宏：保存为…",
      run: () => {
        const h = activeEditor();
        const ops = h?.macroOps() ?? [];
        if (ops.length === 0) {
          toastMsg("没有已录制的宏");
          return;
        }
        openCommandList("输入宏名称后回车保存", [], "macro-save-list", {
          onFreeText: (raw) => {
            const name = raw.trim();
            if (!name) return;
            const i = savedMacros.findIndex((m) => m.name === name);
            if (i >= 0) savedMacros[i] = { name, ops };
            else savedMacros.push({ name, ops });
            if (savedMacros.length > MACRO_STORE_MAX) {
              savedMacros = savedMacros.slice(-MACRO_STORE_MAX);
            }
            persistMacros();
            toastMsg(`已保存宏「${name}」（${ops.length} 个操作）`);
          },
        });
      },
    },
    {
      id: "macro-run",
      title: "宏：运行已保存宏",
      run: () => {
        if (savedMacros.length === 0) {
          toastMsg("还没有保存的宏");
          return;
        }
        openCommandList(
          "选择要运行的宏…",
          savedMacros.map((m) => ({
            id: `macro-run-${m.name}`,
            title: m.name,
            hint: `${m.ops.length} 个操作`,
            run: () => activeEditor()?.playMacro(1, m.ops),
          })),
          "macro-run-list",
        );
      },
    },
    {
      id: "macro-delete",
      title: "宏：删除已保存宏",
      run: () => {
        if (savedMacros.length === 0) {
          toastMsg("还没有保存的宏");
          return;
        }
        openCommandList(
          "选择要删除的宏…",
          savedMacros.map((m) => ({
            id: `macro-del-${m.name}`,
            title: m.name,
            run: () => {
              savedMacros = savedMacros.filter((x) => x.name !== m.name);
              if (macroBindings[m.name]) {
                delete macroBindings[m.name];
                persistMacroBindings();
              }
              persistMacros();
              toastMsg(`已删除宏「${m.name}」`);
            },
          })),
          "macro-del-list",
        );
      },
    },
    {
      id: "minimap",
      title: "切换概览条（文档地图）",
      run: () => {
        const h = activeEditor();
        if (h) toastMsg(h.setMinimap(!h.isMinimap()) ? "概览条：开" : "概览条：关");
      },
    },
    { id: "theme-light", title: "主题：浅色", run: () => theme.set("light") },
    { id: "theme-dark", title: "主题：暗黑", run: () => theme.set("dark") },
    { id: "theme-vampire", title: "主题：吸血鬼 (Dracula)", run: () => theme.set("vampire") },
    { id: "theme-auto", title: "主题：跟随系统", run: () => theme.set("auto") },
  ];
}

/** Ctrl+Shift+P palette: a fuzzy-filtered, keyboard-navigable command list. */
function openPalette(): void {
  closeAppMenu();
  openCommandList("搜索命令、快捷键或最近文件路径…", buildCommands(), "palette");
}

function reportError(err: unknown): void {
  const msg = err instanceof IpcError ? err.zh : String(err);
  toastMsg(msg);
  console.error(err);
}

let toastTimer = 0;
function toastMsg(msg: string): void {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 4000);
}

function setBusy(b: boolean): void {
  busy = b;
  status.setBusy(b);
  wakeIdleWaiters();
}

function wakeIdleWaiters(): void {
  if (!busy && idleWaiters.size) {
    const waiting = [...idleWaiters];
    idleWaiters.clear();
    for (const resolve of waiting) resolve();
  }
}

function registerShortcuts(): void {
  // Take precedence over CodeMirror's own bindings only for configured
  // actions or a live line query. Otherwise F3 still uses ordinary Find.
  window.addEventListener("keydown", (e) => {
    if (keymapModalOpen || scriptModalOpen || aiModalOpen || ocrReview || document.querySelector(".modal-3way, dialog[open]") || isIMEEvent(e)) return;
    const accel = eventToAccel(e);
    const action = accel ? keymapState.accelToAction[accel] : undefined;
    if (action?.startsWith("nav-") && (document.querySelector(".palette-overlay") ||
        (e.target instanceof Element && e.target.closest("input,textarea,select,[contenteditable=true]") &&
        !e.target.closest(".cm-content")))) return;
    if (handleLogFind(e, accel) || handleEditorFind(e, accel)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (action === "jump") openJumpPrompt();
    else if (action === "symbol-list") void openSymbols().catch(reportError);
    else if (action === "query") openQueryPanel();
    else if (action === "replace-preview") void openReplacePreview();
    else if (action === "replace-tabs") void openReplacePreview(undefined, true);
    else if (action === "replace-undo" || action === "replace-redo") void replayReplacement(action === "replace-undo" ? "undo" : "redo");
    else if (action === "compare") void openCompare();
    else if (action === "quick-open") void quickOpen();
    else if (action === "reopen") void reopenTab();
    else if (action?.startsWith("tab-") || action?.startsWith("bookmark-") || action?.startsWith("nav-")) {
      if (document.querySelector(".palette-overlay")) return;
      ACTION_DEFS.find(def => def.id === action)?.run();
    }
    else if (action === "fif") openFindInFiles();
    else if (action === "fif-tabs") openFindInFiles(undefined, true);
    else if (action === "fif-next" || action === "fif-prev") stepDirectoryResult(action === "fif-next" ? 1 : -1);
    else if (action || e.key !== "F3" || e.altKey || e.metaKey || e.ctrlKey ||
        !queries?.cycle(tabs.active()?.info.docId ?? -1, e.shiftKey ? -1 : 1)) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  window.addEventListener("keydown", (e) => {
    if (keymapModalOpen || scriptModalOpen || aiModalOpen || ocrReview || document.querySelector(".modal-3way, dialog[open]") || isIMEEvent(e)) return;
    if (e.defaultPrevented) return;
    const accel = eventToAccel(e);
    if (!accel) return;
    const action = keymapState.accelToAction[accel];
    // Navigation is handled on capture. Leave text-field editing shortcuts
    // (especially Ctrl+Shift+Backspace) and the palette to their own controls.
    if (action?.startsWith("nav-")) return;
    if (!action) {
      // Plan 41: a macro binding is the last dispatcher after the fixed actions.
      const macroName = macroForAccel(accel, macroBindings);
      const macro = macroName ? savedMacros.find((m) => m.name === macroName) : undefined;
      if (macro) {
        e.preventDefault();
        activeEditor()?.playMacro(1, macro.ops);
      }
      return;
    }
    const def = ACTION_DEFS.find((d) => d.id === action);
    if (!def) return;
    e.preventDefault();
    def.run();
  });
}

layout();
detectChrome();
installContextMenus();
registerShortcuts();
registerCloseGuard();
// First-interaction probe (spec P1/P2): the app_ping round-trip is the wired
// timing endpoint for the manual GUI cold-start measurement. A headless CI
// cannot observe real first-paint, so §2 records P1/P2 as human smoke items.
void appPing().catch(() => {});
void workspaceBegin().catch(reportError);
const recoveryReady = initRecovery();
void initWatch();
const syntaxReady = initSyntaxPlugins();
void initKeymap();
void initAiConfig();
void refreshRecent();
void restoreSession(recoveryReady).catch(reportError).finally(() => {
  sessionRestored = true;
  updateStartPage();
});
initDragDrop();

// Native app menu (macOS): Rust menu items forward their `menu:` ids here.
// ACTION_DEFS first (shared with the keymap), then the extended commands.
void listen<string>("menu://action", (e) => runMenuAction(e.payload));

function runMenuAction(raw: string): void {
  if (document.querySelector(".modal-3way") || ((ocrReview || scriptModalOpen || keymapModalOpen || aiModalOpen || document.querySelector("dialog[open]")) && raw !== "menu:quit")) return;
  const id = raw.replace(/^menu:/, "");
  const def = ACTION_DEFS.find((d) => d.id === id);
  if (def) {
    def.run();
    return;
  }
  switch (id) {
    case "quit":
      winAction("close");
      break;
    case "recent-clear":
      void clearRecentList();
      break;
    case "wrap":
      toggleEditorWrap();
      break;
    case "font-in":
      activeEditor()?.zoomFont(1);
      break;
    case "font-out":
      activeEditor()?.zoomFont(-1);
      break;
    case "font-reset":
      activeEditor()?.fontReset();
      break;
    case "script":
      openScriptManager();
      break;
    case "keymap":
      openKeymapSettings();
      break;
    case "theme-light":
      theme.set("light");
      break;
    case "theme-dark":
      theme.set("dark");
      break;
    case "theme-vampire":
      theme.set("vampire");
      break;
    case "theme-auto":
      theme.set("auto");
      break;
  }
}
