import type { AiScenario } from "./aipanel";
import {
  buildErrorMessages, buildExplainMessages, buildQueryMessages,
  MAX_LINES, type AiContext, type LogLine,
} from "./aitasks";
import { isLogDocument } from "./docKind";
import type { EditorHandle } from "./editor";
import { docLinesAt, issueSample, type QuerySpec } from "./ipc";
import { lineInput } from "./lineinput";
import type { ListView } from "./listview";
import type { QueryResult } from "./querypanel";

const PAD = 3;

interface Source {
  docId: number;
  path: string;
  revision: number;
  encoding: string;
  totalLines: number | null;
  editor?: EditorHandle;
  list?: ListView;
  query?: QueryResult;
}

async function sparse(id: number, indices: number[]): Promise<LogLine[]> {
  const res = await docLinesAt(id, indices);
  return res.lines.map(l => ({ line: l.index + 1, text: l.text, clipped: l.sourceBytes != null }));
}

/** Human-readable description of the applied query's conditions. */
function describeQuery(q: QuerySpec): string[] {
  const out = q.conditions.map((c) => {
    const mode = c.mode === "exclude" ? "排除" : "包含";
    const kind = c.kind === "regex" ? "（正则）" : "";
    return `${mode}${kind}「${c.text}」`;
  });
  if (q.matchAny) out.unshift("包含条件只需满足任一项，排除条件均生效");
  const t = q.time;
  if (t) {
    const bounds = [t.from ? `从 ${t.from}` : "", t.to ? `到 ${t.to}` : ""].filter(Boolean).join("，");
    out.push(
      `时间轴：提取「${t.extractPattern}」（${t.format}）${bounds ? "，" + bounds : ""}${
        t.keepWhenNoTs ? "，无时间戳行保留" : ""
      }`,
    );
  }
  if (q.lineFrom !== undefined || q.lineTo !== undefined) {
    out.push(`行号范围：${q.lineFrom ?? 1}–${q.lineTo ?? "末行"}`);
  }
  return out;
}


export async function prepareExcerpt(
  source: Source, kind: AiScenario, note: string | undefined, signal: AbortSignal, status: (text: string) => void,
): Promise<AiContext> {
  const { docId, editor, path, list } = source;
  const doc = editor?.view.state.doc;
  const common = { path, totalLines: doc?.lines ?? source.totalLines, note };
  signal.throwIfAborted();
  if (kind === "errors") {
    const sample = await issueSample(docId, lineInput(source, editor), p => {
      const percent = p.total ? Math.min(100, Math.floor(100 * p.bytes / p.total)) : 0;
      status(`本机扫描 ${percent}% · 已读 ${p.scanned.toLocaleString()} 行 · 候选 ${p.written} 行`);
    }, signal);
    signal.throwIfAborted();
    if (sample.cancelled) throw new Error("取样已停止，未发送");
    if (sample.lines.length !== Math.min(MAX_LINES, sample.hitCount) ||
        sample.truncated !== (sample.hitCount > MAX_LINES) || sample.hitCount > sample.scanned ||
        sample.lines.some((l,i) => !Number.isSafeInteger(l.line) || l.line < 1 || l.line > sample.scanned ||
          (i > 0 && l.line <= sample.lines[i - 1].line))) {
      throw new Error("未取得完整样例，请重新取样");
    }
    if (!sample.lines.length) throw new Error("未扫描到错误或告警行");
    return buildErrorMessages({ ...common, ...sample });
  }
  if (kind === "query") {
    const result = source.query;
    if (!result?.hits.matches.length) throw new Error("尚无查询命中，请先在查询面板应用条件");
    const { spec, hits: { matches: hits } } = result;
    const indices = Array.from({ length: Math.min(MAX_LINES, hits.length) }, (_, i) => hits.at(i));
    const lines = doc ? indices.map(i => ({ line: i + 1, text: doc.line(i + 1).text })) : await sparse(docId, indices);
    signal.throwIfAborted();
    return buildQueryMessages({
      ...common, lines, conditions: describeQuery(spec), caseSensitive: spec.caseSensitive, hitCount: hits.length,
    });
  }

  const isLog = isLogDocument(path);
  if (editor && doc) {
    const sel = editor.view.state.selection.main;
    if (sel.empty) throw new Error("请先在编辑器中选中要解释的内容");
    const from = doc.lineAt(sel.from).number;
    // A selection ending at column one excludes the new line itself.
    const to = doc.lineAt(sel.to - 1).number;
    const first = Math.max(1, from - PAD);
    const last = Math.min(doc.lines, to + PAD, from + MAX_LINES);
    const lines: LogLine[] = [];
    for (let line = first; line <= last; line++) lines.push({ line, text: doc.line(line).text });
    return buildExplainMessages({ ...common, isLog, from, to, lines });
  }
  const sel = list?.selectedLines();
  if (!list || !sel) throw new Error("请先点击列表中的日志行（Shift+点击可扩选）");
  const indices = list.sampleSelection(PAD, MAX_LINES + PAD + 1);
  const lines = await sparse(docId, indices);
  signal.throwIfAborted();
  if (!lines.length) throw new Error("选中行尚未索引完成，请稍后再试");
  return buildExplainMessages({ ...common, isLog, from: sel.from + 1, to: sel.to + 1, lines });
}
