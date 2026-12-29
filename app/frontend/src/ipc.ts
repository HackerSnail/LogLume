//! IPC boundary types + helpers (spec §9). DTO field names are camelCase to
//! match the Rust serde `rename_all = "camelCase"` structs in `app/src-tauri/
//! src/dto.rs`. The error-code table is the one pure module the front end owns:
//! the shell returns stable lowercase-snake codes, we map them to Chinese copy.

import { invoke, Channel } from "@tauri-apps/api/core";
import type { CanFilter } from "./canfilter";

/** Summary returned by `doc_open` (Rust `DocInfo`). */
export interface DocInfo {
  docId: number;
  revision: number;
  size: number;
  mtimeMillis: number;
  encoding: string;
  /** Dominant EOL the core detected on open — save back with this (spec §4.4). */
  eol: string;
  /** Which view to mount: `"edit"` (≤200MB) or `"readonly"` (virtual list). */
  mode: string;
  /** The shell may open an otherwise editable file in a read-only monitor. */
  canEdit?: boolean;
  lineCountEstimate: number;
  totalLines: number | null;
}

/** One decoded block streamed over a channel (Rust `ChunkPayload`). */
export interface ChunkPayload {
  startLine: number;
  text: string;
  invalidCount: number;
  /** Absolute line and original byte count for clipped previews. */
  clipped?: [number, number][];
}

/** Background index progress tick (Rust `IndexProgress`). */
export interface IndexProgress {
  docId: number;
  indexedBytes: number;
  /** Lines visible in the (partial) index at tick time (Plan 37). */
  indexedLines: number;
  done: boolean;
  error?: string;
}

/** A single search hit (Rust `MatchJson`). */
export interface MatchJson {
  line: number;
  byteInLine: number;
  len: number;
  snippet: string;
}

/** Terminal search tally (Rust `SearchStatsJson`). */
export interface SearchStatsJson {
  matches: number;
  scannedBytes: number;
  cancelled: boolean;
}

/** Outcome of `doc_save` (Rust `SaveReportJson`). */
export interface SaveReportJson {
  info: DocInfo;
  replaceCount: number;
  conflict: boolean;
}

/** A currently-open document row (Rust `DocEntry`). */
export interface DocEntry {
  docId: number;
  path: string;
  encoding: string;
  size: number;
  totalLines: number;
}

/** A decoded signal within a frame (Rust `SignalValueJson`). */
export interface SignalValueJson {
  /** DBC declaration number (zero-based) if it differs from this array position. */
  dbcIndex?: number;
  name: string;
  raw: number;
  /** Supplied for integers that cannot safely round-trip through Number. */
  rawExact?: string;
  /** For IEEE signals raw/rawExact contain unsigned bits. The value before
   * scaling is text so that -0, infinities and NaN survive JSON. */
  floatType?: "f32" | "f64";
  rawFloat?: string;
  /** null for non-finite IEEE measurements and scale or offset overflow. */
  physical: number | null;
  enumText?: string;
  /** A matched float uses its unscaled integer as VAL_ key, not its IEEE bits. */
  enumCode?: string;
  /** Only true for decoded readings absent from a nonempty VAL_ table. */
  enumMissing?: boolean;
  unit: string;
}

/** One frame + optional DBC decode, streamed by `can_parse` (Rust `FrameJson`). */
export interface FrameJson {
  lineNumber: number;
  timestampMs?: number;
  channel: number;
  canId: number;
  canIdHex: string;
  dlc: number;
  dataHex: string;
  isExtended?: boolean;
  isRemote: boolean;
  isFd: boolean;
  brs?: boolean;
  esi?: boolean;
  errorFrame: boolean;
  msgName?: string;
  signals: SignalValueJson[];
}

/** A message row of the `dbc_import` summary (Rust `DbcMsgSummary`). */
export interface DbcMsgSummary {
  id: number;
  line: number;
  transmitter: string;
  name: string;
  dlc: number;
  signalCount: number;
}

/** A lenient-parse warning row (Rust `DbcErrorJson`). */
export interface DbcErrorJson {
  line: number;
  context: string;
  kind: string;
}

/** Outcome of `dbc_import` (Rust `DbcInfo`). */
export interface DbcInfo {
  dbcId: number;
  version: string;
  nodeCount: number;
  messages: DbcMsgSummary[];
  errors: DbcErrorJson[];
}

/** A present text value, including "", refers to the unsaved editor buffer. */
export interface LineInput {
  revision: number;
  encoding: string;
  text: string | null;
}

/** Terminal `can_parse` tally (Rust `CanStatsJson`). */
export interface CanStatsJson {
  decoded: number;
  skipped: number;
  cancelled: boolean;
  error: string | null;
}

// ---- M3 filter DTOs (spec §6.4 / §9). camelCase to match dto.rs -------------

/** One query-panel condition (`filter_run`). */
export interface FilterCondition {
  mode: "include" | "exclude";
  kind: "literal" | "regex";
  text: string;
}

/** A highlight span in UTF-16 code units within a line (JS `String.slice`). */
export interface Cu16Range {
  cu16Start: number;
  cu16Len: number;
}

/** One kept line + its include-match highlight ranges, batched by `filterRun`. */
export interface LineHit {
  line: number;
  ranges: Cu16Range[];
}

/** Terminal `filterRun` tally. `truncated` = range output was capped. */
export interface FilterStats {
  kept: number;
  scanned: number;
  selected: number;
  truncated: boolean;
  batches: number;
  cancelled: boolean;
}

/** One requested line's decoded text (Rust `IndexedText`, from `doc_lines_at`). */
export interface IndexedText {
  index: number;
  text: string;
  sourceBytes?: number;
}

/** Structured IPC error shape as it crosses the boundary (Rust `IpcError`). */
export interface IpcErrorPayload {
  code: string;
  message: string;
  detail?: string;
  confirmation?: string;
  loss?: SaveLoss;
}

export interface SaveLoss {
  count: number;
  characters: string;
  utf8Confirmation: string;
}

/**
 * A recognized IPC error code. Mirrors the codes emitted by the Rust shell:
 * the 8 engine codes pinned by plan Task 9 Step 3, plus the pre-open and
 * dispatch-level codes the shell can also surface.
 */
export type IpcErrorCode =
  | "io"
  | "too_large"
  | "conflict"
  | "unmappable"
  | "locked"
  | "line_out_of_range"
  | "encoding_unsupported"
  | "invalid_pattern"
  | "not_found"
  | "is_directory"
  | "permission_denied"
  | "unknown_doc"
  | "monitor_stale"
  | "unknown_request"
  | "invalid_argument"
  | "invalid_config"
  | "indexing"
  | "dbc_syntax"
  | "bad_regex"
  | "regex_compile"
  | "source_format"
  | "plugin_not_found"
  | "plugin_bad_manifest"
  | "viewer_unsupported"
  | "ai_disabled"
  | "ai_not_configured"
  | "ai_bad_url"
  | "ai_auth"
  | "ai_rate_limited"
  | "ai_http"
  | "ai_network"
  | "git"
  | "git_dirty"
  | "git_unconfirmed"
  | "git_changed"
  | "git_conflict"
  | "git_identity"
  | "git_no_remote"
  | "git_detached"
  | "git_invalid_name"
  | "git_invalid_url"
  | "git_exists"
  | "no_upstream"
  | "non_fast_forward"
  | "auth"
  | "network"
  | "unknown";

/**
 * Chinese copy for each IPC error code (Global Constraints: user-facing text is
 * Chinese). Keys cover every code the shell emits; `${code}_zh` in the table
 * below is the exhaustive set the vitest `ipc_error_code_maps_to_zh_text`
 * case asserts against. `%s` is substituted with `payload.detail` when present.
 */
const IPC_ERROR_ZH: Record<IpcErrorCode, string> = {
  io: "读写文件时发生错误",
  too_large: "文件大小、行数或读取范围超出支持的上限%s",
  conflict: "文件已被外部修改，保存会与磁盘改动冲突%s",
  unmappable: "当前编码无法表示文本中的部分字符%s",
  locked: "文件正被其他程序占用，无法写入",
  line_out_of_range: "请求的行号超出范围",
  encoding_unsupported: "不支持的编码格式",
  invalid_pattern: "搜索模式无效（空或正则语法错误）",
  not_found: "文件不存在",
  is_directory: "所选路径是目录，请选择文件",
  permission_denied: "没有权限访问该文件",
  unknown_doc: "文档已关闭或不存在",
  monitor_stale: "日志版本或编码已变化，请重试",
  unknown_request: "该搜索请求已结束或不存在",
  invalid_argument: "参数无效",
  invalid_config: "配置文件格式错误，设置未保存%s",
  indexing: "文档索引尚未完成，请稍后重试",
  dbc_syntax: "DBC 解析出错%s",
  bad_regex: "报文正则需含命名组 id、data，时间组最多一个。%s",
  regex_compile: "正则编译失败%s",
  source_format: "日志源格式无法识别%s",
  plugin_not_found: "解析插件不存在（可能已被删除）%s",
  plugin_bad_manifest: "解析插件缺少必要定义%s",
  viewer_unsupported: "不支持的查看格式（支持 xlsx/xlsm/docx）%s",
  ai_disabled: "AI 未启用，请先在设置中开启%s",
  ai_not_configured: "AI 尚未配置完整%s",
  ai_bad_url: "接口地址无效%s",
  ai_auth: "AI 服务认证失败，请检查 API Key%s",
  ai_rate_limited: "AI 服务限流或额度不足，请稍后再试%s",
  ai_http: "AI 服务返回错误%s",
  ai_network: "无法连接 AI 服务%s",
  git: "Git 操作失败%s",
  git_dirty: "工作区有未提交改动%s",
  git_unconfirmed: "此 Git 操作需要确认%s",
  git_changed: "Git 操作已停止%s",
  git_conflict: "存在未解决的冲突%s",
  git_identity: "缺少提交者身份%s",
  git_no_remote: "未配置 Git 远端%s",
  git_detached: "分离 HEAD 状态限制%s",
  git_invalid_name: "名称不合 Git 规则%s",
  git_invalid_url: "远端地址格式不受支持%s",
  git_exists: "名称已被占用%s",
  no_upstream: "当前分支没有上游分支%s",
  non_fast_forward: "推送被拒绝，请先拉取远端更新%s",
  auth: "Git 认证失败%s",
  network: "无法连接 Git 远端%s",
  unknown: "调用失败%s",
};

/** All codes the shell can surface — exported so the test can pin full coverage. */
export const IPC_ERROR_CODES = Object.keys(IPC_ERROR_ZH) as IpcErrorCode[];

/** Map an IPC error code (+ optional detail) to a Chinese user-facing message. */
export function ipcErrorZh(code: string, detail?: string): string {
  const template = (IPC_ERROR_ZH as Record<string, string | undefined>)[code];
  const hasDetail = detail !== undefined && detail !== "";
  const suffix = hasDetail ? `：${detail}` : "";
  if (template === undefined) return `发生未知错误${suffix}`;
  if (template.includes("%s")) return template.replace("%s", suffix);
  return template;
}

/** Normalize whatever `invoke` rejected with into an `IpcErrorPayload`. */
export function toIpcError(err: unknown): IpcErrorPayload {
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    "message" in err
  ) {
    const e = err as IpcErrorPayload;
    const payload: IpcErrorPayload = { code: e.code, message: e.message, detail: e.detail };
    if (typeof e.confirmation === "string" && e.confirmation) payload.confirmation = e.confirmation;
    const loss = e.loss;
    if (loss && Number.isSafeInteger(loss.count) && loss.count > 0 &&
        typeof loss.characters === "string" && loss.characters &&
        typeof loss.utf8Confirmation === "string" && loss.utf8Confirmation) payload.loss = loss;
    return payload;
  }
  return { code: "unknown", message: String(err) };
}

/** A rejected IPC call, carrying the structured payload for the UI. */
export class IpcError extends Error {
  readonly payload: IpcErrorPayload;
  readonly zh: string;
  constructor(payload: IpcErrorPayload) {
    super(payload.message);
    this.name = "IpcError";
    this.payload = payload;
    // Surface actionable messages from file dialogs and export guards. Keep
    // the localized fallback for raw OS errors and all structured codes.
    const specific = (payload.code === "invalid_argument" || payload.code === "io" ||
      payload.code === "invalid_config" || (payload.code === "conflict" && !payload.detail)) &&
      /^(?:[\u4e00-\u9fff]|config\.toml )/.test(payload.message);
    this.zh = specific ? payload.message : ipcErrorZh(payload.code, payload.detail);
  }
}

/**
 * Thin `invoke` wrapper that rethrows any rejection as a typed `IpcError`, so
 * callers get `.zh` for display and `.payload.code` for branching (e.g. the
 * save conflict / unmappable three-choice dialogs).
 */
export async function call<T>(
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw new IpcError(toIpcError(err));
  }
}

// ---- Command wrappers (spec §9 names; channel params are the last arg) --------

export function appPing(): Promise<string> {
  return call<string>("app_ping");
}

/** Reveal a file in the OS file manager (right-click menu). */
export function revealInFolder(path: string): Promise<void> {
  return call<void>("reveal_in_folder", { path });
}

/** Progress tick of a running OCR job. */
export interface OcrProgress {
  requestId: number;
  stage: string;
  pct: number;
}

/** One recognized word, in image pixel coordinates. */
export interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  conf: number | null;
}

/** The reconstructed table of an OCR run. */
export interface OcrTable {
  rows: string[][];
  word_indices: number[][][];
  column_count: number;
  text: string;
  tsv: string;
}

/** Result of one OCR run. */
export interface OcrOutcome {
  engine: string;
  language: string;
  image_width: number;
  image_height: number;
  preview: string;
  words: OcrWord[];
  table: OcrTable;
}

/**
 * Recognize an image and rebuild its table (spec §8). The work runs on a
 * blocking thread in the shell; progress arrives over the channel.
 */
export function ocrImage(
  path: string,
  engine: "auto" | "system" | "onnx",
  language: "auto" | "zh" | "en",
  onProgress: (p: OcrProgress) => void,
  signal?: AbortSignal,
): Promise<OcrOutcome> {
  return runWithProgress<OcrOutcome, OcrProgress>(
    "ocr_image", { path, engine, language }, onProgress, signal,
  );
}

/** Some jobs start on a worker before their first progress message reaches
 * the webview. Remember early cancellation until the request id is known. */
export function runWithProgress<R, P extends { requestId: number }>(
  command: string,
  args: Record<string, unknown>,
  onProgress: (progress: P) => void,
  signal?: AbortSignal,
  abortJob: (id: number) => Promise<void> = searchCancel,
): Promise<R> {
  const ch = new Channel<P>();
  let requestId: number | undefined;
  let sent = false;
  let settled = false;
  const cancel = () => {
    if (!sent && requestId !== undefined) {
      sent = true;
      void abortJob(requestId).catch(() => {});
    }
  };
  ch.onmessage = (progress) => {
    if (settled) return;
    requestId = progress.requestId;
    if (signal?.aborted) cancel();
    else onProgress(progress);
  };
  signal?.addEventListener("abort", cancel);
  return call<R>(command, { ...args, onProgress: ch }).finally(() => {
    settled = true;
    signal?.removeEventListener("abort", cancel);
  });
}

export interface LogFindRequest {
  docId: number;
  revision: number;
  encoding: string;
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  word: boolean;
  rows: [number, number][] | null;
  startLine: number;
  backwards: boolean;
}

export interface LogHit { line: number; column: number; length: number }
export interface LogPage { first: number; items: LogHit[] }
export interface LogFindProgress {
  requestId: number;
  bytes: number;
  total: number;
  matches: number;
  first: LogHit | null;
  nearby: { initial: number; items: LogHit[] } | null;
}
export interface LogResult {
  requestId: number;
  matches: number;
  initial: number | null;
  page: LogPage | null;
}

export function logFind(
  request: LogFindRequest,
  onProgress: (progress: LogFindProgress) => void,
  signal: AbortSignal,
): Promise<LogResult | null> {
  return runWithProgress("log_find", { request }, onProgress, signal);
}

export function logFindPage(docId: number, requestId: number, ordinal: number): Promise<LogPage> {
  return call("log_find_page", { docId, requestId, ordinal });
}

export function logFindClose(docId: number, requestId: number): Promise<void> {
  return call("log_find_close", { docId, requestId });
}

/** Indexed byte boundary of a completed monitor scan. Kept in memory only. */
export interface RecordPrefix {
  origin: number;
  revision: number;
  size: number;
  records: number;
  head: number[];
  tail: number[] | null;
  digest: number[] | null;
}

export interface RecordSelection {
  prefix?: RecordPrefix;
  docId: number;
  revision: number;
  encoding: string;
  /** Inclusive, zero-based intervals in original file order. */
  ranges: [number, number][];
}

export interface RecordPage {
  text: string;
  page: number;
  pages: number;
  start: number;
  end: number;
  length: number;
  fileOffset: number;
  invalidCount: number;
}

export interface RecordProgress {
  requestId: number;
  bytes: number;
  total: number;
}

/** Only pages containing a match are sent, regardless of the number of hits. */
export interface RecordBucket {
  page: number;
  /** One-based UTF-16 column of the first character on this page. */
  column: number;
  first: number;
  last: number;
  count: number;
}

export function docLineLocate(
  selection: RecordSelection,
  target: { literal: string } | { column: number },
  onProgress: (progress: RecordProgress) => void,
  signal?: AbortSignal,
): Promise<RecordBucket[] | null> {
  return runWithProgress("doc_line_locate", { selection, target }, onProgress, signal);
}

export function docLinePage(selection: RecordSelection, page: number): Promise<RecordPage> {
  return call("doc_line_page", { selection, page });
}

export function docSelectionText(selection: RecordSelection, numbered: boolean): Promise<string> {
  return call("doc_selection_text", { selection, numbered });
}

/** A bounded UTF-8 result from the editor or a local tool. */
export function exportText(path: string, text: string): Promise<void> {
  return call("export_text", { path, text });
}

export function docSelectionExport(
  selection: RecordSelection,
  targetPath: string,
  onProgress: (progress: RecordProgress) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  return runWithProgress("doc_selection_export", { selection, targetPath }, onProgress, signal);
}

// One generation per page. All simultaneous opens share the same handshake.
// Retry a failed setup on the next user action, never an expired open itself.
let workspaceReady: Promise<number> | undefined;
export function workspaceBegin(): Promise<number> {
  return workspaceReady ??= call<number>("workspace_begin").catch(error => {
    workspaceReady = undefined;
    throw error;
  });
}

/** Create an anonymous document. The first save always supplies a path. */
export async function docNew(text = ""): Promise<DocInfo> {
  return call<DocInfo>("doc_new", { text, workspace: await workspaceBegin() });
}

export async function docOpen(
  path: string,
  onProgress: (p: IndexProgress) => void,
  openDocs: number[] = [],
  restoring = false,
  encoding?: string,
  monitor = false,
): Promise<DocInfo> {
  const ch = new Channel<IndexProgress>();
  ch.onmessage = onProgress;
  return call<DocInfo>("doc_open", { path, workspace: await workspaceBegin(), onProgress: ch, openDocs, restoring, encoding, monitor });
}

export function docChunk(
  docId: number,
  lineStart: number,
  lineCount: number,
  onData: Channel<ChunkPayload>,
  preview = false,
): Promise<void> {
  return call<void>("doc_chunk", { docId, lineStart, lineCount, preview, onData });
}

export function docSave(args: {
  docId: number;
  text: string;
  path?: string | null;
  encoding: string;
  eol: string;
  expectedRevision: number;
  openDocs: number[];
  preservePath?: string;
} & ({ force: false } | { force: true; confirmation: string })): Promise<SaveReportJson> {
  return call<SaveReportJson>("doc_save", args);
}

export function docList(): Promise<DocEntry[]> {
  return call<DocEntry[]>("doc_list");
}

export function searchRun(args: {
  docId: number;
  pattern: string;
  mode: string;
  caseSensitive: boolean;
  onBatch: (m: MatchJson[]) => void;
  onDone: (s: SearchStatsJson) => void;
}): Promise<number> {
  const batchCh = new Channel<MatchJson[]>();
  batchCh.onmessage = args.onBatch;
  const doneCh = new Channel<SearchStatsJson>();
  doneCh.onmessage = args.onDone;
  return call<number>("search_run", {
    docId: args.docId,
    pattern: args.pattern,
    mode: args.mode,
    caseSensitive: args.caseSensitive,
    onBatch: batchCh,
    onDone: doneCh,
  });
}

export function searchCancel(requestId: number): Promise<void> {
  return call<void>("search_cancel", { requestId });
}

/**
 * `doc_chunk` / `doc_set_encoding` deliver their payload over a Tauri
 * `Channel`. The channel callback runs separately from the invoke response and
 * can land a tick later, so callers wait for the payload instead of reading it
 * immediately after `await`. A lost chunk must never become an editable
 * partial document that could later overwrite the original file.
 */
function oneShotChannel<T>(): {
  ch: Channel<T>;
  receive: (invokeDone: Promise<unknown>) => Promise<T>;
} {
  const ch = new Channel<T>();
  const arrived = new Promise<T>((resolve) => {
    ch.onmessage = resolve;
  });
  return {
    ch,
    receive: async (invokeDone) => {
      await invokeDone;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          arrived,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new IpcError({
              code: "io", message: "等待文档数据超时，未载入不完整内容，请重试",
            })), 10_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

async function readChunk(docId: number, start: number, count: number, preview = false): Promise<ChunkPayload> {
  const { ch, receive } = oneShotChannel<ChunkPayload>();
  const result = await receive(docChunk(docId, start, count, ch, preview));
  if (!preview && result.clipped?.length) {
    throw new IpcError({ code: "io", message: "文档分块不完整，无法载入编辑器" });
  }
  if (result.startLine !== start) {
    throw new IpcError({ code: "io", message: "文档分块位置已变化，请重新加载" });
  }
  return result;
}

/** Concatenate every `doc_chunk` block for `[0, totalLines)` — edit-mode full load. */
export async function loadAllText(
  docId: number,
  totalLines: number,
  blockLines = 20000,
): Promise<{ text: string; invalidCount: number }> {
  if (!Number.isSafeInteger(blockLines) || blockLines <= 0) throw new RangeError("无效的分块行数");
  let text = "";
  let invalid = 0;
  for (let start = 0; start < totalLines; start += blockLines) {
    const count = Math.min(blockLines, totalLines - start);
    const chunk = await readChunk(docId, start, count);
    text += chunk.text;
    invalid += chunk.invalidCount;
  }
  return { text, invalidCount: invalid };
}

/**
 * Re-decode with a fresh line index when required. Callers that only need
 * the new metadata skip the preview, which can be very large for long lines.
 */
export function docSetEncoding(
  docId: number,
  encoding: string,
  totalLines = 0,
  onData: (c: ChunkPayload) => void = () => {},
): Promise<DocInfo> {
  const { ch, receive } = oneShotChannel<ChunkPayload>();
  const pending = call<DocInfo>("doc_set_encoding", {
    docId,
    encoding,
    lineStart: 0,
    lineCount: Math.max(0, Math.min(20000, totalLines)),
    onData: ch,
  });
  return receive(pending).then((chunk) => {
    onData(chunk);
    return pending;
  });
}

/** Release the shell-side document (closes handle + frees index/cache, I5). */
export function docClose(docId: number): Promise<void> {
  return call<void>("doc_close", { docId });
}

/**
 * Fetch one contiguous window `[start, start+count)` of decoded lines for the
 * read-only virtual list (spec §4.3). Unlike `loadAllText` this is bounded to
 * the requested window — the whole file is never resident. `first` is the
 * absolute line index of `lines[0]` (the shell echoes `startLine`).
 */
export async function loadWindow(
  docId: number,
  start: number,
  count: number,
): Promise<{ first: number; lines: string[]; invalidCount: number; clipped?: [number, number][] }> {
  const p = await readChunk(docId, start, count, true);
  // The core keeps each line's raw terminator in the chunk text, so a CRLF
  // file arrives with a `\r` before every `\n`. Split on `\r\n`/`\n` only — a
  // bare trailing `\r` (no LF) is line *content* in a mixed-EOL log and must
  // survive. `pre`-rendered rows and copy-paste must not carry stray CRs
  // (CodeMirror normalises internally, a raw list does not).
  const body = p.text.endsWith("\r\n")
    ? p.text.slice(0, -2)
    : p.text.endsWith("\n")
      ? p.text.slice(0, -1)
      : p.text;
  const lines = count === 0 ? [] : body.split(/\r\n|\n/);
  // A final LF may be followed by the indexed empty editor row. Retain
  // that slot when requested so the cached range reaches the actual EOF.
  if (lines.length + 1 === count && p.text.endsWith("\n")) lines.push("");
  return { first: p.startLine, lines, invalidCount: p.invalidCount, clipped: p.clipped };
}

// ---- CAN commands (spec §7.4 / §9) -----------------------------------------

/** Import a DBC file; returns the cached `dbcId` + message summary + warnings. */
export function dbcRelease(dbcId: number): Promise<void> {
  return call<void>("dbc_release", { dbcId });
}

export async function dbcImport(path: string): Promise<DbcInfo> {
  return call<DbcInfo>("dbc_import", { path, workspace: await workspaceBegin() });
}

/** Two separate Tauri channels can deliver the completion tally before
 * the last large batch. Publish a success only after every row arrived. */
function batchChannels<T, S extends { cancelled: boolean; error: string | null }>(
  sink: { onBatch: (batch: T[]) => void; onDone: (stats: S) => void; onColumns?: (columns: ParserColumn[]) => void },
  count: (s: S) => number,
) {
  const batchCh = new Channel<T[] | { columns: ParserColumn[]; rows: T[] }>();
  const doneCh = new Channel<S>();
  let total: S | undefined;
  let received = 0;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (stats: S) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    sink.onDone(stats);
  };
  const check = (stats: S) => {
    const wanted = count(stats);
    if (stats.error || stats.cancelled || received === wanted) return finish(stats);
    const incomplete = () => finish({ ...stats, error: "解析结果传输不完整，请重新解析" });
    if (!Number.isSafeInteger(wanted) || received > wanted) return incomplete();
    clearTimeout(timer);
    timer = setTimeout(incomplete, 10_000);
  };
  batchCh.onmessage = frame => {
    if (ended) return;
    if (!Array.isArray(frame)) sink.onColumns?.(frame.columns);
    const batch = Array.isArray(frame) ? frame : frame.rows;
    received += batch.length;
    sink.onBatch(batch);
    if (total) check(total);
  };
  doneCh.onmessage = stats => {
    if (total || ended) return;
    total = stats;
    check(stats);
  };
  return { batchCh, doneCh };
}

/**
 * Stream a CAN decode of `docId`. Frames arrive in batches on `onBatch`; the
 * tally arrives once on `onDone`. Resolves with the job id for `canCancel`.
 * Mirrors `searchRun`'s dual-channel shape.
 */
export function canParse(args: {
  docId: number;
  input: LineInput;
  dbcId?: number | null;
  sourceKind: string;
  regex?: string | null;
  onBatch: (f: FrameJson[]) => void;
  onDone: (s: CanStatsJson) => void;
}): Promise<number> {
  const { batchCh, doneCh } = batchChannels(args, s => s.decoded);
  return call<number>("can_parse", {
    docId: args.docId,
    input: args.input,
    dbcId: args.dbcId ?? null,
    sourceKind: args.sourceKind,
    regex: args.regex ?? null,
    onBatch: batchCh,
    onDone: doneCh,
  });
}

/** Ask an in-flight `canParse` to stop. */
export function canCancel(requestId: number): Promise<void> {
  return call<void>("can_cancel", { requestId });
}

// ---- BLF (Roadmap-2: Vector binary logs) ------------------------------------

/** Terminal `canParseBlf` tally (Rust `BlfStatsJson`). */
export interface BlfStats {
  decoded: number;
  cancelled: boolean;
  skipped: number;
  /** Fatal parse error after the stream stopped (frames already shown stay). */
  error: string | null;
}

/** Stream a BLF file's frames (no source document). Cancel with `canCancel`. */
export function canParseBlf(args: {
  path: string;
  dbcId?: number | null;
  onBatch: (f: FrameJson[]) => void;
  onDone: (s: BlfStats) => void;
}): Promise<number> {
  const { batchCh, doneCh } = batchChannels(args, s => s.decoded);
  return call<number>("can_parse_blf", {
    path: args.path,
    dbcId: args.dbcId ?? null,
    onBatch: batchCh,
    onDone: doneCh,
  });
}

/** Decode a single editor selection as one frame ("识别为报文"). */
export function canDecodeSnippet(args: {
  text: string;
  dbcId?: number | null;
  sourceKind?: string | null;
  regex?: string | null;
}): Promise<FrameJson> {
  return call<FrameJson>("can_decode_snippet", {
    text: args.text,
    dbcId: args.dbcId ?? null,
    sourceKind: args.sourceKind ?? null,
    regex: args.regex ?? null,
  });
}

/** Timeline timestamp format (M3 spec §3.1). */
export type TimeFormat = "iso" | "clock" | "epoch_s" | "epoch_ms";

/** A timeline constraint: a regex with a named group `ts` + a format + an
 *  optional `[from,to]` window (strings parsed by `format`). */
export interface TimeSpec {
  extractPattern: string;
  format: TimeFormat;
  from?: string;
  to?: string;
  keepWhenNoTs: boolean;
}

/** Terminal `exportLines` tally (Rust `ExportStatsJson`). */
export interface ExportStats {
  outputMessage?: string;
  written: number;
  scanned: number;
  cancelled: boolean;
  errored: boolean;
}

export interface QuerySpec {
  conditions: FilterCondition[];
  matchAny: boolean;
  caseSensitive: boolean;
  before: number;
  after: number;
  time?: TimeSpec;
  lineFrom?: number;
  lineTo?: number;
}

export interface QueryRequest extends QuerySpec {
  docId: number;
  revision: number;
  encoding: string;
  /** Present for unsaved editor buffers only. */
  text?: string;
  eol?: string;
}

export interface QueryBatch {
  sequence: number;
  rows: [number, number][];
  matches: [number, number][] | null;
  highlights: LineHit[];
}

export interface QueryProgress extends RecordProgress {
  scanned: number;
  written: number;
}

/** Channel batches are ordered, but the terminal invoke can resolve before
 * the last channel callback. Never install an incomplete or stale result. */
async function orderedBatches<
  B extends { sequence: number },
  P extends { requestId: number },
  R extends { batches: number; cancelled: boolean },
>(
  command: string, args: Record<string, unknown>,
  batch: (part: B) => void, progress: (state: P) => void,
  signal?: AbortSignal, abortJob = searchCancel,
): Promise<R> {
  const ch = new Channel<B>();
  let next = 0;
  let expected: number | undefined;
  let failed = false;
  let closed = false;
  let finish!: () => void;
  const arrived = new Promise<void>((resolve) => { finish = resolve; });
  ch.onmessage = (part) => {
    if (closed || failed || signal?.aborted) return;
    if (part.sequence !== next) failed = true;
    else {
      try { batch(part); next++; } catch { failed = true; }
    }
    if (failed || (expected !== undefined && next >= expected)) finish();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const summary = await runWithProgress<R, P>(
      command, { ...args, onBatch: ch }, progress, signal, abortJob,
    );
    expected = summary.batches;
    if (!failed && !summary.cancelled && !signal?.aborted && next < expected) {
      signal?.addEventListener("abort", finish);
      timer = setTimeout(finish, 10_000);
      await arrived;
    }
    if (!summary.cancelled && !signal?.aborted && (failed || next !== expected)) {
      throw new IpcError({ code: "io", message: "查询结果传输不完整，请重试" });
    }
    return summary;
  } finally {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", finish);
  }
}

export function filterRun(
  query: QueryRequest,
  batch: (part: QueryBatch) => void,
  progress: (state: QueryProgress) => void,
  signal?: AbortSignal,
): Promise<FilterStats> {
  return orderedBatches("filter_run", { query }, batch, progress, signal, filterCancel);
}

export function filterCancel(requestId: number): Promise<void> {
  return call<void>("filter_cancel", { requestId });
}

export type IssueLevel = "warn" | "error" | "fatal";
export type IssueGrouping = "exact" | "message" | "fold";

export interface IssueGroup {
  level: IssueLevel;
  count: number;
  first: number;
  last: number;
  firstTime: string;
  lastTime: string;
  examples: number[];
  sample: string;
  clipped: boolean;
  column: number;
  length: number;
}

export interface IssueSummary {
  batches: number;
  groups: number;
  cancelled: boolean;
  scanned: number;
  considered: number;
  warnings: number;
  errors: number;
  fatal: number;
  invalidLines: number;
  ungrouped: number;
  firstUngrouped: number | null;
}

export function issueRun(
  query: QueryRequest, grouping: IssueGrouping,
  batch: (part: { sequence: number; groups: IssueGroup[] }) => void,
  progress: (state: QueryProgress) => void, signal: AbortSignal,
): Promise<IssueSummary> {
  return orderedBatches("issue_run", { query, grouping }, batch, progress, signal);
}

export function issueExport(docId: number, revision: number, groups: IssueGroup[], targetPath: string): Promise<void> {
  return call<void>("issue_export", { docId, revision, groups, targetPath });
}

export interface IssueSample {
  lines: { line: number; text: string; clipped: boolean }[];
  scanned: number;
  hitCount: number;
  invalidLines: number;
  truncated: boolean;
  cancelled: boolean;
}

/** A single bounded return value avoids racing a terminal event against
 * outstanding batches. This command only reads the local document. */
export function issueSample(docId: number, input: LineInput,
  progress: (state: QueryProgress) => void, signal: AbortSignal): Promise<IssueSample> {
  return runWithProgress("issue_sample", { docId, input }, progress, signal);
}

/** Read a sparse page, rejecting missing or reordered content. */
export async function docLinesAt(
  docId: number, indices: number[],
): Promise<{ lines: IndexedText[]; invalidCount: number }> {
  if (!indices.length) return { lines: [], invalidCount: 0 };
  const { ch, receive } = oneShotChannel<{ lines: IndexedText[]; invalidCount: number }>();
  const page = await receive(call<void>("doc_lines_at", { docId, indices, onData: ch }));
  if (page.lines.length !== indices.length || page.lines.some((line, i) => line.index !== indices[i])) {
    throw new IpcError({ code: "io", message: "查询行位置已变化，请重新加载" });
  }
  return page;
}

export function exportLines(
  query: QueryRequest,
  targetPath: string,
  progress: (state: QueryProgress) => void,
  signal?: AbortSignal,
): Promise<ExportStats> {
  return runWithProgress("export_lines", { query, targetPath }, progress, signal, exportCancel);
}

export function exportCancel(requestId: number): Promise<void> {
  return call<void>("export_cancel", { requestId });
}

// ---- CAN export (spec §7.5 / §9) ------------------------------------------

/** Terminal `exportCsv`/`exportJsonl` tally (Rust `CanExportStatsJson`). */
export interface CanExportStats {
  outputMessage?: string;
  written: number;
  scanned: number;
  cancelled: boolean;
  errored: boolean;
}

/**
 * Export the CanPanel-filtered frame set to `targetPath` as a wide CSV
 * (`exportCsv`) or JSONL (`exportJsonl`); the backend re-decodes + applies
 * `filter` (same shape as `canfilter.ts`). Resolves with the job id for
 * `exportCanCancel`.
 */
function exportCan(args: {
  cmd: "export_csv" | "export_jsonl";
  docId: number;
  input: LineInput;
  dbcId?: number | null;
  sourceKind: string;
  regex?: string | null;
  filter: CanFilter;
  targetPath: string;
  onProgress: (p: { written: number }) => void;
  onDone: (s: CanExportStats) => void;
}): Promise<number> {
  const progCh = new Channel<{ written: number }>();
  progCh.onmessage = args.onProgress;
  const doneCh = new Channel<CanExportStats>();
  doneCh.onmessage = args.onDone;
  return call<number>(args.cmd, {
    docId: args.docId,
    input: args.input,
    dbcId: args.dbcId ?? null,
    sourceKind: args.sourceKind,
    regex: args.regex ?? null,
    filter: args.filter,
    targetPath: args.targetPath,
    onProgress: progCh,
    onDone: doneCh,
  });
}

export function exportCsv(args: Omit<Parameters<typeof exportCan>[0], "cmd">): Promise<number> {
  return exportCan({ ...args, cmd: "export_csv" });
}

export function exportJsonl(args: Omit<Parameters<typeof exportCan>[0], "cmd">): Promise<number> {
  return exportCan({ ...args, cmd: "export_jsonl" });
}

/** Ask an in-flight CAN export to stop. */
export function exportCanCancel(requestId: number): Promise<void> {
  return call<void>("export_can_cancel", { requestId });
}

/** Shared wrapper for the two BLF export commands (`path`, not `docId`). */
function exportBlf(args: {
  cmd: "can_export_blf_csv" | "can_export_blf_jsonl";
  path: string;
  dbcId?: number | null;
  filter: CanFilter;
  targetPath: string;
  onProgress: (p: { written: number }) => void;
  onDone: (s: CanExportStats) => void;
}): Promise<number> {
  const progCh = new Channel<{ written: number }>();
  progCh.onmessage = args.onProgress;
  const doneCh = new Channel<CanExportStats>();
  doneCh.onmessage = args.onDone;
  return call<number>(args.cmd, {
    path: args.path,
    dbcId: args.dbcId ?? null,
    filter: args.filter,
    targetPath: args.targetPath,
    onProgress: progCh,
    onDone: doneCh,
  });
}

export function exportBlfCsv(args: Omit<Parameters<typeof exportBlf>[0], "cmd">): Promise<number> {
  return exportBlf({ ...args, cmd: "can_export_blf_csv" });
}

export function exportBlfJsonl(args: Omit<Parameters<typeof exportBlf>[0], "cmd">): Promise<number> {
  return exportBlf({ ...args, cmd: "can_export_blf_jsonl" });
}

// ---- MF4 measurement sessions (Roadmap-4) -----------------------------------

export type Mf4Kind = "number" | "text" | "bool" | "unknown";

export interface Mf4Info {
  id: number;
  version: string;
  path: string;
  channelCount: number;
  dataGroups: number;
  comment: string;
}

export interface Mf4Channel {
  index: number;
  name: string;
  unit: string;
  kind: Mf4Kind;
  master: boolean;
  group: number;
}

export interface Mf4ChannelsPage {
  items: Mf4Channel[];
  total: number;
}

/** Plain JSON cell: numbers/strings/bools, `null` for missing or invalid. */
export type Mf4Cell = number | string | boolean | null;

export interface Mf4Column {
  index: number;
  name: string;
  unit: string;
  values: Mf4Cell[];
  degraded: boolean;
}

export interface Mf4Rows {
  timeMs: (number | null)[];
  columns: Mf4Column[];
  totalRows: number;
  hasTimeAxis: boolean;
}

export interface Mf4Summary {
  version: string;
  path: string;
  comment: string;
  channelCount: number;
  dataGroups: number;
  events: number;
  attachments: number;
  groups: { index: number; dataGroup: number; channels: number }[];
}

export interface Mf4ExportStats {
  outputMessage?: string;
  written: number;
  cancelled: boolean;
  errored: boolean;
}

/** One downsampled series: per-bucket envelope plus first/last for hover. */
export interface Mf4SeriesEntry {
  index: number;
  name: string;
  unit: string;
  degraded: boolean;
  min: (number | null)[];
  max: (number | null)[];
  first: (number | null)[];
  last: (number | null)[];
}

export interface Mf4Series {
  hasTimeAxis: boolean;
  fromSec: number;
  toSec: number;
  bucketSec: number;
  /** Bucket midpoint in seconds; `null` when the bucket saw no sample. */
  times: (number | null)[];
  series: Mf4SeriesEntry[];
}

export async function mf4Open(path: string): Promise<Mf4Info> {
  return call<Mf4Info>("mf4_open", { path, workspace: await workspaceBegin() });
}

export function mf4Close(id: number): Promise<void> {
  return call<void>("mf4_close", { id });
}

export function mf4Channels(args: {
  id: number;
  query?: string | null;
  limit?: number;
  offset?: number;
}): Promise<Mf4ChannelsPage> {
  return call<Mf4ChannelsPage>("mf4_channels", {
    id: args.id,
    query: args.query ?? null,
    limit: args.limit ?? 500,
    offset: args.offset ?? 0,
  });
}

export function mf4Summary(id: number): Promise<Mf4Summary> {
  return call<Mf4Summary>("mf4_summary", { id });
}

export function mf4Records(args: {
  id: number;
  channels: number[];
  fromSec?: number | null;
  toSec?: number | null;
  sort?: string;
  limit?: number;
  offset?: number;
}): Promise<Mf4Rows> {
  return call<Mf4Rows>("mf4_records", {
    id: args.id,
    channels: args.channels,
    fromSec: args.fromSec ?? null,
    toSec: args.toSec ?? null,
    sort: args.sort ?? "timeAsc",
    limit: args.limit ?? 500,
    offset: args.offset ?? 0,
  });
}

export function mf4ExportCsv(args: {
  id: number;
  channels: number[];
  fromSec?: number | null;
  toSec?: number | null;
  targetPath: string;
  onProgress: (p: { written: number }) => void;
  onDone: (s: Mf4ExportStats) => void;
}): Promise<number> {
  const progCh = new Channel<{ written: number }>();
  progCh.onmessage = args.onProgress;
  const doneCh = new Channel<Mf4ExportStats>();
  doneCh.onmessage = args.onDone;
  return call<number>("mf4_export_csv", {
    id: args.id,
    channels: args.channels,
    fromSec: args.fromSec ?? null,
    toSec: args.toSec ?? null,
    targetPath: args.targetPath,
    onProgress: progCh,
    onDone: doneCh,
  });
}

export function mf4ExportCancel(requestId: number): Promise<void> {
  return call<void>("mf4_export_cancel", { requestId });
}

export function mf4Series(args: {
  id: number;
  channels: number[];
  fromSec?: number | null;
  toSec?: number | null;
  buckets?: number;
}): Promise<Mf4Series> {
  return call<Mf4Series>("mf4_series", {
    id: args.id,
    channels: args.channels,
    fromSec: args.fromSec ?? null,
    toSec: args.toSec ?? null,
    buckets: args.buckets ?? 2000,
  });
}

// ---- Syntax plugins (plugin interface, increment 1) --------------------------

export interface SyntaxPluginRule {
  regex: string;
  tag: string;
}

export interface SyntaxPlugin {
  id: string;
  name: string;
  extensions: string[];
  keywords: string[];
  lineComment: string | null;
  rules: SyntaxPluginRule[];
}

export interface SyntaxPluginsReply {
  directory: string;
  plugins: SyntaxPlugin[];
  /** `<file>: <reason>` for every manifest the shell rejected. */
  errors: string[];
}

export function syntaxPluginsList(): Promise<SyntaxPluginsReply> {
  return call<SyntaxPluginsReply>("syntax_plugins_list", {});
}

// ---- Parser plugins (plugin interface, increment 2: QuickJS parseLine) ------

export interface ParserColumn {
  key: string;
  label: string;
}

export interface ParserPluginInfo {
  /** Opaque file identity and content revision supplied by the backend. */
  source: string;
  version: string;
  id: string;
  name: string;
  extensions: string[];
  columns: ParserColumn[];
}

export interface ParserPluginsReply {
  parsers: ParserPluginInfo[];
  /** `<file>: <reason>` for every plugin the shell rejected. */
  errors: string[];
}

/** One parsed row: 1-based source line + cell strings in column order. */
export interface ParserRow {
  line: number;
  cells: string[];
}

export interface FieldOptions {
  builtin: "auto" | "jsonl" | "logfmt" | "text" | "regex";
  pattern?: string;
  ignoreCase?: boolean;
  keys: string[];
  prior?: string[];
  from: number;
  to: number | null;
  contains: string;
  errorsOnly: boolean;
}

export interface FieldExportRequest {
  docId: number;
  input: LineInput;
  options: FieldOptions;
  target: string;
  format: "csv" | "tsv" | "jsonl";
  strict: boolean;
}

export interface FieldExportProgress {
  requestId: number;
  bytes: number;
  total: number;
  scanned: number;
  written: number;
  discovering: boolean;
}

export interface PreparedFields {
  id: number;
  scanned: number;
  rows: number;
  parsed: number;
  malformed: number;
  invalid: number;
  blank: number;
  firstError: [number, string] | null;
  columns: number;
  moreKeys: boolean;
}

export function fieldExportPrepare(request: FieldExportRequest, progress: (p: FieldExportProgress) => void,
  signal: AbortSignal): Promise<PreparedFields> {
  return runWithProgress("field_export_prepare", { request }, progress, signal);
}

export function fieldExportFinish(id: number, publish: boolean): Promise<void> {
  return call("field_export_finish", { id, publish });
}

export function canRegexPreview(pattern: string, lines: string[]): Promise<{ frame: FrameJson | null; reason: string | null }[]> {
  return call("can_regex_preview", { pattern, lines });
}

export interface PatternTrial {
  keys: string[];
  rows: { cells: string[]; reason: string | null }[];
}

export function parserRegexPreview(pattern: string, ignoreCase: boolean, lines: string[]): Promise<PatternTrial> {
  return call("parser_regex_preview", { pattern, ignoreCase, lines });
}

export interface FieldReport {
  keys: string[];
  moreKeys: boolean;
  malformed: number;
  firstError: number | null;
  firstReason: string | null;
  nextLine: number | null;
  from: number;
}

export interface ParserStats {
  fields?: FieldReport;
  truncatedCells: number;
  rows: number;
  lines: number;
  skipped: number;
  cancelled: boolean;
  error: string | null;
}

export function parserPluginsList(): Promise<ParserPluginsReply> {
  return call<ParserPluginsReply>("parser_plugins_list", {});
}

/**
 * Stream-run a parser plugin over `docId`. Rows arrive in batches on
 * `onBatch`, the tally once on `onDone`; console output of the plugin flows
 * on `onConsole`. Resolves with the job id for `parserCancel`.
 */
export function parserRun(args: {
  docId: number;
  input: LineInput;
  plugin: ParserPluginInfo | FieldOptions;
  onColumns?: (columns: ParserColumn[]) => void;
  onBatch: (rows: ParserRow[]) => void;
  onConsole: (m: { level: string; text: string }) => void;
  onDone: (s: ParserStats) => void;
}): Promise<number> {
  const { batchCh, doneCh } = batchChannels(args, s => s.rows);
  const consoleCh = new Channel<{ level: string; text: string }>();
  consoleCh.onmessage = args.onConsole;
  return call<number>("parser_run", {
    docId: args.docId,
    input: args.input,
    plugin: args.plugin,
    onBatch: batchCh,
    onConsole: consoleCh,
    onDone: doneCh,
  });
}

/** Ask an in-flight `parserRun` to stop. */
export function parserCancel(requestId: number): Promise<void> {
  return call<void>("parser_cancel", { requestId });
}

// ---- Document viewers (doc-viewer increment 1: xlsx / docx) -----------------

export interface ViewerInfo {
  id: number;
  /** `"xlsx" | "docx"`. */
  kind: string;
  path: string;
  sheets: string[];
  /** docx: paragraph count (xlsx: null). */
  paragraphs: number | null;
  /** docx: true when extraction hit the paragraph/text cap. */
  truncated: boolean;
}

export interface ViewerRow {
  line: number;
  cells: string[];
}

export interface ViewerPage {
  total: number;
  /** Header letters ("A", "B", …) for xlsx; `["内容"]` for docx. */
  columns: string[];
  rows: ViewerRow[];
}

export interface ViewerExportStats {
  written: number;
}

export async function viewerOpen(path: string): Promise<ViewerInfo> {
  return call<ViewerInfo>("viewer_open", { path, workspace: await workspaceBegin() });
}

export function viewerRows(args: {
  id: number;
  sheetIndex: number;
  fromRow: number;
  limit: number;
}): Promise<ViewerPage> {
  return call<ViewerPage>("viewer_rows", {
    id: args.id,
    sheetIndex: args.sheetIndex,
    fromRow: args.fromRow,
    limit: args.limit,
  });
}

export function viewerClose(id: number): Promise<boolean> {
  return call<boolean>("viewer_close", { id });
}

export function viewerExportCsv(args: {
  id: number;
  sheetIndex: number;
  targetPath: string;
}): Promise<ViewerExportStats> {
  return call<ViewerExportStats>("viewer_export_csv", {
    id: args.id,
    sheetIndex: args.sheetIndex,
    targetPath: args.targetPath,
  });
}

/**
 * Raw PDF bytes for the frontend renderer. The shell answers with a binary
 * `Response` (ArrayBuffer), not a JSON number array; errors keep the same
 * `{ code, … }` shape `call` translates.
 */
export async function viewerPdfBytes(id: number): Promise<ArrayBuffer> {
  try {
    return (await invoke("viewer_pdf_bytes", { id })) as unknown as ArrayBuffer;
  } catch (err) {
    throw new IpcError(toIpcError(err));
  }
}

// ---- Recent files (M1 deferred debt) -----------------------------------------

/** Pinned entries lead the catalog. A pin can also belong to recent history.
 * No network volumes are touched until the user tries to open an entry. */
export interface RecentEntry {
  path: string;
  pinned: boolean;
  recent: boolean;
}

export function recentCatalog(): Promise<RecentEntry[]> {
  return call<RecentEntry[]>("recent_catalog", {});
}

export function recentPin(path: string, pinned: boolean): Promise<void> {
  return call<void>("recent_pin", { path, pinned });
}

export function recentRemove(path: string): Promise<void> {
  return call<void>("recent_remove", { path });
}

/** Most-recent-first paths that still exist on disk (cap 20, backend). */
export function recentList(): Promise<string[]> {
  return call<string[]>("recent_list", {});
}

/** Empty the recorded list. */
export function recentClear(): Promise<void> {
  return call<void>("recent_clear", {});
}

// ---- User scripts (Roadmap-3: QuickJS) --------------------------------------

export interface ScriptEntry {
  name: string;
  sizeBytes: number;
  modifiedMs: number;
}

export interface ScriptConsole {
  level: "log" | "info" | "warn" | "error";
  text: string;
}

export interface ScriptProgress {
  scanned: number;
  written: number;
}

export interface ScriptStats {
  outputMessage?: string;
  scanned: number;
  written: number;
  dropped: number;
  cancelled: boolean;
  truncatedConsole: boolean;
  error: string | null;
}

export function scriptList(): Promise<ScriptEntry[]> {
  return call<ScriptEntry[]>("script_list", {});
}

export interface ScriptSource {
  text: string;
  version: string;
  encoding: string;
}

export function scriptRead(name: string): Promise<ScriptSource> {
  return call<ScriptSource>("script_read", { name });
}

/** An absent expected version is always a create, including Save As. */
export function scriptWrite(name: string, text: string, expected: string | null): Promise<string> {
  return call<string>("script_write", { name, text, expected });
}

export function scriptDelete(name: string, expected: string): Promise<void> {
  return call<void>("script_delete", { name, expected });
}

export type ScriptSample =
  | { kind: "head"; count: number }
  | { kind: "editor"; rows: [number, string][] }
  | { kind: "selection"; indices: number[] };
export interface ScriptPreview {
  rows: { line: number; input: string; output: string | null }[];
  stats: ScriptStats;
  console: ScriptConsole[];
  failedLine: number | null;
}

export function scriptPreview(
  request: { docId: number; revision: number; encoding: string; code: string; sample: ScriptSample },
  done: (result: ScriptPreview) => void,
): Promise<number> {
  const onDone = new Channel<ScriptPreview>();
  onDone.onmessage = done;
  return call<number>("script_preview", { request, onDone });
}

/** Run `code` over a document's lines; cancel via `scriptCancel`. */
export function scriptRun(args: {
  docId: number;
  input: LineInput;
  code: string;
  targetPath: string;
  onConsole: (m: ScriptConsole) => void;
  onProgress: (p: ScriptProgress) => void;
  onDone: (s: ScriptStats) => void;
}): Promise<number> {
  const consoleCh = new Channel<ScriptConsole>();
  consoleCh.onmessage = args.onConsole;
  const progCh = new Channel<ScriptProgress>();
  progCh.onmessage = args.onProgress;
  const doneCh = new Channel<ScriptStats>();
  doneCh.onmessage = args.onDone;
  return call<number>("script_run", {
    docId: args.docId,
    input: args.input,
    code: args.code,
    targetPath: args.targetPath,
    onConsole: consoleCh,
    onProgress: progCh,
    onDone: doneCh,
  });
}

export function scriptCancel(requestId: number): Promise<void> {
  return call<void>("script_cancel", { requestId });
}

// ---- Crash recovery (spec §4.4/§10, M3 子项目 B1) --------------------------

/** One recoverable shadow (`recovery_list` row). */
export interface RecoveryEntry {
  path: string;
  encoding: string;
  eol: string;
  savedAtMs: number;
  sizeBytes: number;
}

/** A loaded shadow's text + the metadata needed to save it back losslessly. */
export interface RecoveryContent {
  path: string;
  encoding: string;
  eol: string;
  text: string;
}

/** Persist a dirty doc's shadow (backend no-ops when recovery is disabled). */
export function recoverySave(args: {
  path: string;
  encoding: string;
  eol: string;
  text: string;
}): Promise<void> {
  return call<void>("recovery_save", args);
}

export function recoveryList(): Promise<RecoveryEntry[]> {
  return call<RecoveryEntry[]>("recovery_list", {});
}

export function recoveryLoad(path: string): Promise<RecoveryContent> {
  return call<RecoveryContent>("recovery_load", { path });
}

export function recoveryDiscard(path: string): Promise<void> {
  return call<void>("recovery_discard", { path });
}

/** The minimal `config.toml` switch (defaults to true). */
export function recoveryEnabled(): Promise<boolean> {
  return call<boolean>("recovery_enabled", {});
}

export function recoverySetEnabled(enabled: boolean): Promise<void> {
  return call<void>("recovery_set_enabled", { enabled });
}

// ---- External watch (spec §4.4/A10, M3 子项目 B2) --------------------------

/** One external-change notification (`changed` | `removed`). */
export interface ExternalEvent {
  docId: number;
  revision: number;
  path: string;
  kind: "changed" | "removed";
}

/** A non-null `degraded` reason means watching fell back to save-time checks. */
export interface WatchStatus {
  degraded: string | null;
}

/** Subscribe once at startup; events arrive on the returned channel. */
export function watchSubscribe(
  onEvent: (e: ExternalEvent) => void,
): Promise<WatchStatus> {
  const ch = new Channel<ExternalEvent>();
  ch.onmessage = onEvent;
  return call<WatchStatus>("watch_subscribe", { onEvent: ch });
}

/** Reopen a document from disk after an external change (same doc id). */
export function docReload(
  docId: number,
  onProgress: (p: IndexProgress) => void,
  encoding?: string,
): Promise<DocInfo> {
  const ch = new Channel<IndexProgress>();
  ch.onmessage = onProgress;
  return call<DocInfo>("doc_reload", { docId, onProgress: ch, encoding: encoding ?? null });
}

/** Discard the saved baseline only after the complete reload was accepted. */
export function docReloadFinish(docId: number, revision: number, applied: boolean): Promise<void> {
  return call("doc_reload_finish", { docId, revision, applied });
}

/** Current watcher health (degradation can appear when a new dir fails). */
export function watchStatus(): Promise<WatchStatus> {
  return call<WatchStatus>("watch_status", {});
}

// ---- Keymap overrides (spec §8/§10, M3 子项目 C) ---------------------------

/** Raw `[keymap]` overrides; absent actions use the built-in defaults. */
export function keymapGet(): Promise<Record<string, string>> {
  return call<Record<string, string>>("keymap_get", {});
}

/** Set (`""` = unbound) or clear (`null` = back to default) one binding. */
export function keymapSet(action: string, accel: string | null): Promise<void> {
  return call<void>("keymap_set", { action, accel });
}

/** Drop the whole `[keymap]` table (all actions back to defaults). */
export function keymapReset(): Promise<void> {
  return call<void>("keymap_reset", {});
}

// ---- Tail follow (Roadmap: 监控 tail 与滚动截断) ----------------------------

/** Result of a tail poll; `rotated` means reopen with `docReload`. */
export interface TailAppend {
  encoding: string;
  canEdit: boolean;
  revision: number;
  rotated: boolean;
  linesAdded: number;
  totalLines: number;
  size: number;
  eol: string;
  mtimeMillis: number;
}

export interface MonitorProbe {
  docId: number;
  revision: number;
  status: "current" | "changed" | "missing" | "unavailable";
}

/** Compare file metadata and identity without scanning contents or advancing the index. */
export function docMonitorProbe(docIds: number[]): Promise<MonitorProbe[]> {
  return call<MonitorProbe[]>("doc_monitor_probe", { docIds });
}

export interface AlertRule {
  mode: IssueLevel | "literal" | "regex";
  pattern: string;
  caseSensitive: boolean;
  word: boolean;
}

export interface AlertHit {
  line: number;
  column: number;
  length: number;
  level: IssueLevel | null;
  text: string;
  mark: [number, number];
}

export interface AlertBatch {
  prefix?: RecordPrefix;
  firstLine: number;
  lastLine: number;
  scanned: number;
  matched: number;
  skipped: number;
  skippedTail: boolean;
  invalid: boolean;
  invalidTail: boolean;
  rows: AlertHit[];
}

export interface AlertRequest {
  docId: number;
  revision: number;
  encoding: string;
  first: number | null;
  rule: AlertRule;
}

export function monitorAlertValidate(rule: AlertRule): Promise<void> {
  return call("monitor_alert_validate", { rule });
}

export interface AlertProgress extends QueryProgress { waiting?: boolean }

export function monitorAlertScan(request: AlertRequest, progress: (p: AlertProgress) => void,
  signal: AbortSignal): Promise<AlertBatch | null> {
  return runWithProgress("monitor_alert_scan", { request }, progress, signal);
}

/** Incrementally pick up bytes appended to an open document. */
export function docTailAppend(docId: number): Promise<TailAppend> {
  return call<TailAppend>("doc_tail_append", { docId });
}

// ---- inspector git section (Plan 34) ------------------------------------------

export interface GitLastCommit {
  id: string;
  hash: string;
  subject: string;
  /** Unix seconds. */
  time: number;
}

export interface GitInfo {
  repo: boolean;
  root?: string;
  branch?: string;
  file_status?: string;
  relative_path?: string;
  last_commit?: GitLastCommit;
  identity?: { name: string; email: string };
  unavailable?: string;
}

export interface GitFileChange {
  path: string;
  /** "new" | "modified" | "deleted" | "renamed" | "untracked" | "conflicted" */
  kind: string;
  staged: boolean;
  worktree?: string | null;
  conflict?: Omit<GitConflictInfo, "path">;
}

export interface GitChanges {
  total: number;
  staged: number;
  conflicts: number;
  untracked: number;
  revision: string;
  all_revision: string;
  draft_key: string;
  merge?: { subject: string; incoming: string[] };
  rows: GitFileChange[];
}

export interface GitCommit {
  id: string;
  id_short: string;
  summary: string;
  author_name: string;
  author_email: string;
  /** Unix seconds. */
  time: number;
  parents: string[];
}

export interface GitCommitFile {
  path: string;
  /** "A" | "M" | "D" | "R" | "C" | "T" */
  kind: string;
}

/** Probe the git repo around `path` (read-only, built-in libgit2). */
export function gitProbe(path: string, history = false): Promise<GitInfo> {
  return call<GitInfo>("git_probe", { path, history });
}

/** Whole-repo change list for the inspector Git section. */
export function gitStatus(root: string): Promise<GitChanges> {
  return call<GitChanges>("git_status", { root });
}

/** Recent commits on HEAD, newest first. */
export function gitLog(root: string, limit = 30): Promise<GitCommit[]> {
  return call<GitCommit[]>("git_log", { root, limit });
}

/** Files touched by one commit (vs its first parent). */
export function gitCommitFiles(root: string, id: string): Promise<GitCommitFile[]> {
  return call<GitCommitFile[]>("git_commit_files", { root, id });
}

export interface GitDiffPreview {
  patch: string;
  notice: string | null;
  /** Conflict previews can only offer actions for the index they describe. */
  index_revision?: string;
}

/** Bounded working, staged, conflict or historical diff for one repository file. */
export function gitDiffFile(root: string, file: string, against: string): Promise<GitDiffPreview> {
  return call<GitDiffPreview>("git_diff_file", { root, file, against });
}

/** `git init` in the directory containing `path` (UI confirms first). */
export function gitInit(path: string): Promise<string> {
  return call<string>("git_init", { path });
}

/** Stage `path` and commit the whole index (Plan 35). */
export function gitCommit(
  path: string,
  message: string,
  name?: string,
  email?: string,
): Promise<string> {
  return call<string>("git_commit", { path, message, name, email });
}

/** A staged commit uses only the index, including for partially staged files. */
export function gitCommitChanges(
  root: string,
  message: string,
  scope: "staged" | "all",
  revision: string,
  name?: string,
  email?: string,
): Promise<string> {
  return call<string>("git_commit_all", { root, message, name, email, scope, revision });
}

/** One branch row (`git_branches`). */
export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
  /** Configured upstream shorthand (`origin/main`), local branches only. */
  upstream?: string;
}

/** Sync snapshot (`git_remote_status`); read-only, local refs only. */
export interface GitRemoteStatus {
  has_remote: boolean;
  remote?: string;
  url?: string;
  branch?: string;
  detached: boolean;
  /** Configured upstream shorthand; absent when there is none. */
  upstream?: string;
  has_upstream: boolean;
  ahead: number;
  behind: number;
}

/** Result of `git_pull`; `status` = up_to_date | fast_forward | merged | conflicts. */
export interface GitPullResult {
  status: string;
  message: string;
  conflicts: string[];
  ahead: number;
  behind: number;
}

/** One unmerged index entry (`git_conflicts`). */
export interface GitConflictInfo {
  path: string;
  ours: boolean;
  theirs: boolean;
  base: boolean;
}

/** Stage one repo-relative path. */
export function gitStagePath(root: string, path: string): Promise<void> {
  return call<void>("git_stage_path", { root, path });
}

/** Unstage one path (restore the index entry to HEAD). */
export function gitUnstagePath(root: string, path: string): Promise<void> {
  return call<void>("git_unstage_path", { root, path });
}

export interface GitDiscardPlan {
  revision: string;
  staged: boolean;
  worktree: boolean;
  bytes: number | null;
  effect: "index" | "head" | "remove" | "unstage";
}

/** Build the confirmation against the live disk and Git versions. */
export function gitDiscardPlan(root: string, path: string, workingOnly: boolean): Promise<GitDiscardPlan> {
  return call<GitDiscardPlan>("git_discard_plan", { root, path, workingOnly });
}

export function gitDiscardPath(
  root: string, path: string, confirmed: boolean, workingOnly: boolean, revision: string,
): Promise<void> {
  return call<void>("git_discard_path", { root, path, confirmed, workingOnly, revision });
}

/** Local + remote branches, current flagged. */
export function gitBranches(root: string): Promise<GitBranchInfo[]> {
  return call<GitBranchInfo[]>("git_branches", { root });
}

/** Switch branches; `force` (UI-confirmed) discards conflicting local edits. */
export function gitCheckoutBranch(
  root: string,
  name: string,
  force = false,
): Promise<string> {
  return call<string>("git_checkout_branch", { root, name, force });
}

/**
 * Create a branch at `startPoint` (commit id / rev, default HEAD) and switch to
 * it unless `checkout` is false. Name rules are validated by the dialog first;
 * the backend re-checks so a bad name never reaches the ref store.
 */
export function gitBranchCreate(
  root: string,
  name: string,
  startPoint?: string,
  checkout = true,
): Promise<string> {
  return call<string>("git_branch_create", {
    root,
    name,
    startPoint: startPoint ?? null,
    checkout,
  });
}

/** Configured remotes, for the add/edit dialogs. */
export interface GitRemoteInfo {
  name: string;
  url: string;
}

/** All configured remotes (config only). */
export function gitRemotes(root: string): Promise<GitRemoteInfo[]> {
  return call<GitRemoteInfo[]>("git_remotes", { root });
}

/** Add a remote (no network); name and URL are validated by the backend too. */
export function gitRemoteAdd(root: string, name: string, url: string): Promise<void> {
  return call<void>("git_remote_add", { root, name, url });
}

/** Change one remote's URL (the name is not renamed). */
export function gitRemoteSetUrl(root: string, name: string, url: string): Promise<void> {
  return call<void>("git_remote_set_url", { root, name, url });
}

/**
 * Remove one remote from this repository's config only — no network request,
 * the server-side repository and branches stay untouched. Resolves with the
 * remaining remotes so the caller can refresh its state.
 */
export function gitRemoteRemove(root: string, name: string): Promise<GitRemoteInfo[]> {
  return call<GitRemoteInfo[]>("git_remote_remove", { root, name });
}

/** Detached-HEAD checkout of a commit; the returned message says so. */
export function gitCheckoutCommit(
  root: string,
  id: string,
  force = false,
): Promise<string> {
  return call<string>("git_checkout_commit", { root, id, force });
}

/** Revert a commit as a new commit. */
export function gitRevertCommit(root: string, id: string): Promise<string> {
  return call<string>("git_revert_commit", { root, id });
}

/** Remote/upstream/ahead-behind snapshot for the sync block. */
export function gitRemoteStatus(root: string): Promise<GitRemoteStatus> {
  return call<GitRemoteStatus>("git_remote_status", { root });
}

/** Fetch the default remote (network; runs off the UI thread). */
export function gitFetch(root: string): Promise<string> {
  return call<string>("git_fetch", { root });
}

/** Fetch + fast-forward / merge; conflicts stay in the index for resolution. */
export function gitPull(root: string): Promise<GitPullResult> {
  return call<GitPullResult>("git_pull", { root });
}

/** Push the current branch; `setUpstream` is the confirmed first push. */
export function gitPush(root: string, setUpstream = false): Promise<string> {
  return call<string>("git_push", { root, setUpstream });
}

/** True while a merge is in progress (MERGE_HEAD present). */
export function gitMergeState(root: string): Promise<boolean> {
  return call<boolean>("git_merge_state", { root });
}

/** Commit the reviewed index and the parents in MERGE_HEAD order. */
export function gitMergeCommit(root: string, message: string, revision: string): Promise<string> {
  return call<string>("git_merge_commit", { root, message, revision });
}

export interface GitAbortPlan {
  revision: string;
  index_revision: string;
  restore: string[];
  remove: string[];
  index_only: string[];
  preserved: number;
}

export function gitMergeAbortPlan(root: string, dirtyDocs: number[]): Promise<GitAbortPlan> {
  return call<GitAbortPlan>("git_merge_abort_plan", { root, dirtyDocs });
}

export function gitMergeAbort(root: string, confirmed: boolean, revision: string, dirtyDocs: number[]): Promise<void> {
  return call<void>("git_merge_abort", { root, confirmed, revision, dirtyDocs });
}

/** Unmerged index entries for the conflict rows. */
export function gitConflicts(root: string): Promise<GitConflictInfo[]> {
  return call<GitConflictInfo[]>("git_conflicts", { root });
}

export interface GitWorkFile {
  absolute: string;
  marker_line: number | null;
}

export function gitWorktreeFile(root: string, path: string): Promise<GitWorkFile> {
  return call<GitWorkFile>("git_worktree_file", { root, path });
}

export type GitConflictSide = "ours" | "theirs";
export type GitResolution = GitConflictSide | "worktree";

export interface GitConflictPlan {
  revision: string;
  index_revision: string;
  bytes: number | null;
  target_id: string | null;
  target_bytes: number | null;
}

export function gitConflictPlan(
  root: string, path: string, side: GitResolution, dirtyDocs: number[],
): Promise<GitConflictPlan> {
  return call<GitConflictPlan>("git_conflict_plan", { root, path, side, dirtyDocs });
}

export function gitResolveConflict(
  root: string, path: string, side: GitResolution, confirmed: boolean, revision: string, dirtyDocs: number[],
): Promise<void> {
  return call<void>("git_resolve_conflict", { root, path, side, confirmed, revision, dirtyDocs });
}

// ---- launch args / single instance (Plan 43) -----------------------------------

/** Pending file requests in arrival order, including second instances. */
export function launchArgs(after: number): Promise<import("./launch").LaunchBatch[]> {
  return call("launch_args", { after });
}

export function launchHandled(through: number): Promise<void> {
  return call("launch_handled", { through });
}

// ---- Find in files -----------------------------------------------------------

export interface FifRequest {
  root: string;
  pattern: string;
  mode: "literal" | "regex";
  caseSensitive: boolean;
  word: boolean;
  include: string;
  exclude: string;
  recursive: boolean;
  hiddenDirs: boolean;
  encoding?: string;
  maxHits: number;
  maxMib?: number;
}

export interface FifRow {
  line: number;
  column: number;
  length: number;
  text: string;
  mark: [number, number];
}

/** Display and lifetime information only. Never retain an editor buffer
 * in result rows or a remembered query. */
export interface FifTab {
  /** Indexed disk boundary returned with an open-file search. */
  prefix?: RecordPrefix;
  docId: number;
  position: number;
  name: string;
  path: string;
  kind: "draft" | "edited" | "file" | "monitor";
  encoding: string;
  revision: number;
  version: number;
  lines: number;
}

interface FifSource {
  tab?: FifTab;
  path: string;
  absolute: string;
  encoding: string;
}

export interface FifHit extends FifSource, FifRow {}

export interface FifProgress {
  requestId: number;
  path: string;
  files: number;
  hits: number;
  bytes: number;
}

export interface FifStats {
  prefix?: RecordPrefix;
  files: number;
  matchedFiles: number;
  skipped: number;
  bytes: number;
  hits: number;
  truncated: boolean;
  cancelled: boolean;
  binary: number;
  oversized: number;
  invalidFiles: number;
  longLines: number;
  errors: number;
  issues: string[];
  batches: number;
}

export interface FifBatch {
  sequence: number;
  files: (FifSource & { rows: FifRow[] })[];
}

export function fifRun(
  request: FifRequest, batch: (part: FifBatch) => void,
  progress: (state: FifProgress) => void, signal?: AbortSignal,
): Promise<FifStats> {
  return orderedBatches("fif_run", { request }, batch, progress, signal);
}

export function fifDocument(
  request: FifRequest, document: { docId: number; name: string; input: LineInput; probe?: boolean },
  batch: (part: FifBatch) => void, progress: (state: FifProgress) => void, signal: AbortSignal,
): Promise<FifStats> {
  return orderedBatches("fif_run", { request, document }, batch, progress, signal);
}

// ---- Delimited records. All view offsets are zero-based and half-open. --------

export type TableOp = "contains" | "excludes" | "equals" | "regex" | "not-regex" |
  "empty" | "nonempty" | "lt" | "le" | "gt" | "ge" | "eq";

export interface TableFilter {
  column: number | null;
  op: TableOp;
  value: string;
  caseSensitive: boolean;
}

export interface TableSort {
  column: number;
  descending: boolean;
  text: boolean;
}

export interface TableSpec {
  delimiter: string | null;
  header: boolean;
  skipLines: number;
  conditions: TableFilter[];
  order: TableSort | null;
}

export interface TableRequest extends TableSpec {
  docId: number;
  revision: number;
  encoding: string;
  text?: string;
}

export interface TableInfo {
  sessionId: number;
  delimiter: string;
  header: string[] | null;
  columns: number;
  records: number;
  matched: number;
  lines: number;
  skipped: number;
  multiline: number;
  ragged: number;
  firstRagged: number | null;
  invalidLines: number;
  editor: boolean;
}

export interface TableProgress {
  requestId: number;
  completed: number;
  total: number;
  scanned: number;
  matched: number;
  sorting: boolean;
}

export interface TableWindow {
  sessionId: number;
  start: number;
  end: number;
  firstColumn: number;
  endColumn: number;
}

export interface TableRow {
  /** One-based physical source line, including header and skipped lines. */
  line: number;
  width: number;
  cells: string[];
  clipped: number[];
}

export interface TableSelection {
  sessionId: number;
  start: number;
  end: number;
  columns: number[];
  header: boolean;
  lineNumbers: boolean;
  format: "tsv" | "csv" | "cell";
}

export interface TableOutput {
  written: number;
  text: string | null;
}

export function tableOpen(request: TableRequest, progress: (p: TableProgress) => void, signal?: AbortSignal): Promise<TableInfo> {
  return runWithProgress("table_open", { request }, progress, signal);
}

export function tableRows(page: TableWindow): Promise<TableRow[]> {
  return call("table_rows", { page });
}

export function tableOutput(selection: TableSelection, targetPath: string | null,
  progress: (p: TableProgress) => void, signal?: AbortSignal): Promise<TableOutput> {
  return runWithProgress("table_output", { selection, targetPath }, progress, signal);
}

export function tableClose(sessionId: number): Promise<void> {
  return call("table_close", { sessionId });
}

// ---- Side-by-side text comparison ---------------------------------------------

export interface CompareSide {
  docId: number;
  currentDisk?: boolean;
  input: LineInput;
  name: string;
  first: number;
  last: number | null;
}

export interface CompareRequest {
  left: CompareSide;
  right: CompareSide;
  ignoreCase: boolean;
  ignoreSpace: boolean;
}

export interface CompareProgress {
  requestId: number;
  stage: "left" | "right" | "align" | "output";
  lines: number;
}

export interface CompareInfo {
  sessionId: number;
  leftLines: number;
  rightLines: number;
  blocks: number;
  rows: number;
  changedRows: number;
  inserted: number;
  deleted: number;
  modified: number;
  unchanged: number;
  ignored: number;
  coarse: boolean;
}

export interface CompareCell {
  line: number;
  text: string;
  newline: boolean;
  clippedStart: boolean;
  clippedEnd: boolean;
  mark: [number, number] | null;
  column: number;
}
export interface CompareRow {
  left: CompareCell | null;
  right: CompareCell | null;
  block: number | null;
  before: number;
  first: boolean;
  ignored: boolean;
}
export interface CompareWindow {
  sessionId: number;
  start: number;
  count: number;
  compact: boolean;
  block: number | null;
}

export interface ComparePage { start: number; anchor: number | null; rows: CompareRow[] }

export interface ComparePart { line: number; count: number; text: string }
export interface CompareBlock { left: ComparePart; right: ComparePart }

export function compareVerify(sessionId: number): Promise<void> {
  return call("compare_verify", { sessionId });
}

export function compareBlocks(sessionId: number, blocks: number[]): Promise<CompareBlock[]> {
  return call("compare_blocks", { sessionId, blocks });
}

export function compareOpen(request: CompareRequest, progress: (p: CompareProgress) => void,
  signal?: AbortSignal): Promise<CompareInfo> {
  return runWithProgress("compare_open", { request }, progress, signal);
}

export function compareRows(page: CompareWindow): Promise<ComparePage> {
  return call("compare_rows", { page });
}

export function compareOutput(sessionId: number, targetPath: string | null, context: number,
  progress: (p: CompareProgress) => void, signal?: AbortSignal): Promise<string | null> {
  return runWithProgress("compare_output", { sessionId, targetPath, context }, progress, signal);
}

export function compareClose(sessionId: number): Promise<void> {
  return call("compare_close", { sessionId });
}

// ---- AI assist (OpenAI-compatible, opt-in) ------------------------------------

/**
 * AI settings as exposed to the front end. `hasKey` only — the key itself is
 * held by the Rust shell and never crosses IPC back into the webview.
 */
export interface AiConfigView {
  enabled: boolean;
  baseUrl: string;
  model: string;
  temperature: number;
  hasKey: boolean;
  /** Loopback endpoint: the UI says "内容不出本机". */
  local: boolean;
}

export function aiConfigGet(): Promise<AiConfigView> {
  return call<AiConfigView>("ai_config_get", {});
}

/**
 * Save settings. `apiKey: null` reuses the same endpoint’s key, `""` clears it,
 * a string replaces it. Disabled is the default until the user opts in.
 */
export function aiConfigSet(args: {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  temperature?: number | null;
}): Promise<AiConfigView> {
  return call<AiConfigView>("ai_config_set", {
    enabled: args.enabled,
    baseUrl: args.baseUrl,
    model: args.model,
    apiKey: args.apiKey ?? null,
    temperature: args.temperature ?? null,
  });
}

/** One chat message. Roles are restricted by the Rust shell. */
export interface AiMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** One request-scoped event. Error and done are terminal. */
export interface AiStreamEvent {
  reqId: number;
  kind: "ready" | "chunk" | "reasoning" | "done" | "error";
  delta?: string;
  code?: string;
  error?: string;
}

export type AiDestination = Pick<AiConfigView, "baseUrl" | "model">;

/** Start a streamed completion. Pre-flight errors reject; remote errors arrive as events. */
export async function aiChatStream(args: {
  reqId: number;
  destination: AiDestination;
  messages: AiMessage[];
  temperature?: number | null;
}, receive: (event: AiStreamEvent) => void): Promise<void> {
  const channel = new Channel<AiStreamEvent>();
  let closed = false;
  let resolve!: () => void;
  const terminal = new Promise<void>((done) => { resolve = done; });
  channel.onmessage = (event) => {
    if (closed || event.reqId !== args.reqId) return;
    if (event.kind === "done" || event.kind === "error") {
      closed = true;
      resolve();
    }
    receive(event);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await call<void>("ai_chat_stream", {
      reqId: args.reqId,
      destination: args.destination,
      messages: args.messages,
      temperature: args.temperature ?? null,
      onEvent: channel,
    });
    // The invoke may finish before WebView has drained the ordered channel.
    if (!closed) await Promise.race([
      terminal,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new IpcError({
          code: "io", message: "未收到完整回复，已停止接收",
        })), 5000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    closed = true;
  }
}

/** Ask an in-flight stream to stop; false when the id is unknown. */
export function aiChatCancel(reqId: number): Promise<boolean> {
  return call<boolean>("ai_chat_cancel", { reqId });
}

/** `GET /models` using the saved (enabled) config, filtered to chat models. */
export function aiModelsList(destination: AiDestination): Promise<string[]> {
  return call<string[]>("ai_models_list", { destination });
}

/** Write an AI reply to a path chosen with the save dialog. */
export function aiSaveText(path: string, text: string): Promise<void> {
  return call<void>("ai_save_text", { path, text });
}
