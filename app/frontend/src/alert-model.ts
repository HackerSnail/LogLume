import type { AlertBatch, AlertHit, AlertRequest, AlertRule, AlertProgress, RecordPrefix } from "./ipc";
import { labels } from "./issuemodel";

export const ALERT_LIMIT = 200;
export type AlertScope = "new" | "recent" | "all";
export interface AlertSource { revision: number; encoding: string; totalLines: number }
interface PendingRule {
  source?: AlertSource;
  replacement?: "rotation" | "firstWrite" | "reload";
}

export interface AlertHost {
  source(): AlertSource | undefined;
  validate(rule: AlertRule): Promise<void>;
  scan(request: AlertRequest, progress: (p: AlertProgress) => void, signal: AbortSignal): Promise<AlertBatch | null>;
  changed(): void;
}

export function isPattern(mode: AlertRule["mode"]): boolean {
  return mode === "literal" || mode === "regex";
}

export function sameRule(a: AlertRule, b: AlertRule): boolean {
  return a.mode === b.mode && (!isPattern(a.mode) ||
    (a.pattern === b.pattern && a.word === b.word && a.caseSensitive === b.caseSensitive));
}

function check(batch: AlertBatch, first: number, end: number): void {
  const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const bad = () => new Error("提醒结果不完整，请重试");
  if (batch.firstLine !== first || !natural(first) || first < 1 || first > end || batch.lastLine !== end || ![batch.scanned, batch.matched, batch.skipped].every(natural) ||
      batch.scanned < end - first || batch.scanned > end - first + 1 ||
      batch.matched + batch.skipped > batch.scanned || (batch.skippedTail && !batch.skipped) ||
      batch.rows.length !== Math.min(ALERT_LIMIT + 1, batch.matched)) throw bad();
  const p = batch.prefix;
  const bytes = (data: number[], length: number) =>
    Array.isArray(data) && data.length === length && data.every(n => natural(n) && n <= 255);
  if (p !== undefined && (!p || !natural(p.origin) || !p.origin || !natural(p.size) ||
      !natural(p.revision) || p.records !== first + batch.scanned - 1 ||
      !bytes(p.head, 8) || (p.tail !== null && !bytes(p.tail, 8)) ||
      (p.digest !== null && !bytes(p.digest, 32)))) throw bad();
  let prev = first - 1;
  for (const row of batch.rows) {
    if (!natural(row.line) || row.line <= prev || row.line >= first + batch.scanned ||
        !natural(row.column) || row.column < 1 || !natural(row.length) ||
        typeof row.text !== "string" || !Array.isArray(row.mark) || row.mark.length !== 2 ||
        !row.mark.every(natural) || row.mark[0] > row.mark[1] || row.mark[1] > row.text.length ||
        (row.level !== null && !Object.prototype.hasOwnProperty.call(labels, row.level))) throw bad();
    prev = row.line;
  }
  if (batch.skippedTail && (prev === end || batch.scanned !== end - first + 1)) throw bad();
}

/** Keep completed rows separate from a provisional EOF match. A suffix
 * which changes "ERROR" to "ERRORS" can invalidate an anchored match. */
export class AlertHistory {
  private completed: AlertHit[] = [];
  private tail?: AlertHit;
  private skippedTail = false;
  private invalidTail = false;
  private hadInvalid = false;
  matched = 0;
  skipped = 0;
  rows: AlertHit[] = [];

  constructor(public first: number) {}

  get invalid(): boolean { return this.hadInvalid || this.invalidTail; }

  apply(batch: AlertBatch, end: number): void {
    check(batch, this.first, end);
    this.matched += batch.matched - Number(!!this.tail);
    this.skipped += batch.skipped - Number(this.skippedTail);
    this.skippedTail = batch.skippedTail;
    this.hadInvalid ||= batch.invalid;
    this.invalidTail = batch.invalidTail;
    this.first = end;
    if (!this.tail && !batch.rows.length) return;
    const last = batch.rows[batch.rows.length - 1];
    this.tail = last?.line === end ? last : undefined;
    const closed = this.tail ? batch.rows.slice(0, -1) : batch.rows;
    if (closed.length) this.completed = [...this.completed, ...closed].slice(-ALERT_LIMIT);
    this.rows = (this.tail ? [...this.completed, this.tail] : [...this.completed]).slice(-ALERT_LIMIT).reverse();
  }
}

export function alertError(error: unknown): string {
  if (error && typeof error === "object" && "zh" in error) return String(error.zh);
  return error instanceof Error ? error.message : String(error);
}

/** A separate queue per monitored log. Growth during a scan queues one
 * catch-up pass. Reset/stop invalidate late progress, failures and results. */
export class AlertTracker {
  history = new AlertHistory(1);
  rule?: AlertRule;
  scope: AlertScope = "new";
  enabled = false;
  private pending?: PendingRule;
  private revision?: number;
  prefix?: RecordPrefix;
  staleTail?: number;
  validationError = "";
  error = "";
  note = "";
  progress?: AlertProgress;
  private job?: AbortController;
  private queued = false;
  private closed = false;
  private waitingForIndex?: { scope: AlertScope; note: string };
  private recent = false;

  constructor(readonly docId: number, private host: AlertHost) {}

  get scanning(): boolean { return !!this.job; }
  get validating(): boolean { return !!this.pending; }

  async start(input: AlertRule, scope: AlertScope): Promise<void> {
    if (this.closed) return;
    const rule = { ...input };
    const pending: PendingRule = { source: this.host.source() };
    this.pending = pending;
    this.validationError = "";
    this.host.changed();
    try {
      await this.host.validate(rule);
      if (this.pending !== pending) return;
      this.activate(rule, scope, pending);
    } catch (error) {
      if (this.pending !== pending) return;
      // A malformed replacement rule leaves the old session running.
      this.pending = undefined;
      this.validationError = alertError(error);
      this.host.changed();
    }
  }

  /** A reviewed batch validates one immutable rule for all selected logs.
   * Take each initial source only after that shared check succeeds. */
  startValidated(rule: AlertRule, scope: AlertScope): void {
    if (!this.closed && !this.pending && !this.enabled) {
      this.activate({ ...rule }, scope, { source: this.host.source() });
    }
  }

  private activate(rule: AlertRule, scope: AlertScope, pending: PendingRule): void {
    this.pending = undefined;
    this.validationError = "";
    this.rule = rule;
    this.scope = scope;
    this.enabled = true;
    const { source, replacement } = pending;
    if (replacement && replacement !== "reload") {
      this.reset(this.host.source(), "all", this.replacementNote(replacement));
    } else {
      this.reset(source ?? this.host.source(), scope);
      if (scope === "new" && source && source.revision !== this.host.source()?.revision) this.append();
    }
  }

  private cancel(): void {
    this.job?.abort();
    this.job = undefined;
    this.progress = undefined;
    this.queued = false;
    this.error = "";
    this.waitingForIndex = undefined;
  }

  private reset(source: AlertSource | undefined, scope: AlertScope, note = ""): void {
    this.cancel();
    const last = source?.totalLines ?? 1;
    this.recent = scope === "recent";
    this.history = new AlertHistory(scope === "new" ? last : 1);
    this.revision = undefined;
    this.prefix = undefined;
    this.staleTail = undefined;
    this.waitingForIndex = this.enabled && !source ? { scope, note } : undefined;
    this.note = this.waitingForIndex ? "等待索引完成" : note;
    if (this.enabled && source && scope !== "new") this.append();
    else this.host.changed();
  }

  private replacementNote(kind: NonNullable<PendingRule["replacement"]>): string {
    if (!this.enabled) return "";
    if (kind === "firstWrite") return "日志已有内容，已从首行开始统计";
    if (kind === "rotation") return "日志已轮转，已从首行重新统计";
    return "文档已重载，已重置统计";
  }

  /** The user's pending rule belongs to the monitored path. A rotation
   * invalidates the old position but must not silently discard that rule. */
  replace(kind: NonNullable<PendingRule["replacement"]>): void {
    if (this.closed) return;
    const source = this.host.source();
    if (this.pending) {
      this.pending.source = source;
      this.pending.replacement = kind;
    }
    this.reset(source, kind === "reload" ? this.scope : "all", this.replacementNote(kind));
  }

  indexed(): void {
    if (this.pending) this.pending.source ??= this.host.source();
    const wait = this.waitingForIndex;
    if (wait) this.reset(this.host.source(), wait.scope, wait.note);
  }

  clear(): void {
    this.cancelValidation();
    this.reset(this.host.source(), "new", this.enabled ? "已清空，仅跟踪后续更新" : "");
  }

  private cancelValidation(): void {
    this.pending = undefined;
    this.validationError = "";
  }

  stop(): void {
    this.cancelValidation();
    this.cancel();
    this.enabled = false;
    this.checkStoppedTail();
    this.note = "";
    this.host.changed();
  }

  destroy(): void {
    this.closed = true;
    this.cancelValidation();
    this.cancel();
    this.enabled = false;
  }

  /** After stop the preview is a snapshot. Appends can change only
   * the unterminated row. Do not claim that its match is still valid. */
  private checkStoppedTail(): boolean {
    const row = this.history.rows[0];
    if (this.staleTail || row?.line !== this.history.first || this.revision === this.host.source()?.revision) return false;
    this.staleTail = row.line;
    return true;
  }

  append(): void {
    if (!this.rule || this.closed) return;
    if (!this.enabled) {
      if (this.checkStoppedTail()) this.host.changed();
      return;
    }
    if (this.job) {
      this.queued = true;
      return;
    }
    const source = this.host.source();
    if (!source) return;
    this.queued = false;
    const job = this.job = new AbortController();
    const request = {
      docId: this.docId, rule: this.rule, first: this.recent ? null : this.history.first,
      revision: source.revision, encoding: source.encoding,
    };
    this.error = "";
    this.host.changed();
    void this.run(job, request, source.totalLines);
  }

  private async run(job: AbortController, request: AlertRequest, end: number): Promise<void> {
    try {
      const result = await this.host.scan(request, p => {
        if (job !== this.job) return;
        const waited = this.progress?.waiting;
        this.progress = p;
        if (waited || p.waiting || p.total >= 1024 * 1024) this.host.changed();
      }, job.signal);
      if (job !== this.job) return;
      if (!result) throw new Error("扫描中断，请重试");
      if (result.prefix && (result.prefix.revision !== request.revision ||
          (this.prefix && (result.prefix.origin !== this.prefix.origin || result.prefix.size < this.prefix.size)))) {
        throw new Error("提醒结果与当前日志不符，请重新开始提醒");
      }
      if (request.first === null) {
        if (result.scanned > 1000 || result.scanned < Math.min(1000, end - 1)) {
          throw new Error("末尾提醒范围不完整，请重试");
        }
        const history = new AlertHistory(result.firstLine);
        history.apply(result, end);
        this.history = history;
        this.recent = false;
      } else this.history.apply(result, end);
      this.prefix = result.prefix;
      this.revision = request.revision;
    } catch (error) {
      if (job === this.job) this.error = alertError(error);
    } finally {
      if (job === this.job) {
        this.job = undefined;
        this.progress = undefined;
        if (this.queued) this.append();
        else this.host.changed();
      }
    }
  }
}

export function alertCell(value: string): string {
  const text = value.replace(/[\t\r\n]+/g, " ");
  return /^[=+\-@]/.test(text.trimStart()) ? "'" + text : text;
}

export function alertFields(row: AlertHit): string {
  return [row.line, row.column, row.level ? labels[row.level] : "匹配", alertCell(row.text)].join("\t");
}

export function alertTsv(rows: AlertHit[]): string {
  const data = rows.map(alertFields);
  return ["行号\t列号\t级别\t命中预览", ...data].join("\r\n");
}
