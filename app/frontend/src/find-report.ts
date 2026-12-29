import type { Text } from "@codemirror/state";
import { call, runWithProgress, searchCancel, type RecordSelection } from "./ipc";
import { checkExtract, reportTitle, type ExtractPlan, type ExtractSource, type Layout } from "./find-extract";

type Separator = "\n" | "\r\n";

interface TextSection {
  title: string;
  heading?: string;
  source: Pick<ExtractSource, "doc" | "current">;
  selection: RecordSelection;
  separator?: Separator;
}

interface Tick {
  requestId: number;
  phase: "pull" | "read" | "verify" | "commit";
  serial: number;
  index: number;
  bytes: number;
  total: number;
}

/** Compute the exact UTF-16 size independently of the chunk iterator.
 * Group line numbers by decimal width instead of visiting every row. */
export function expectedUnits(doc: Text, ranges: [number, number][], numbered: boolean, separator: Separator = "\n"): number {
  let units = Math.max(0, ranges.length - 1) * separator.length;
  for (const [a, b] of ranges) {
    units += doc.line(b + 1).to - doc.line(a + 1).from + (b - a) * (separator.length - 1);
    if (!numbered) continue;
    for (let n = a + 1; n <= b + 1;) {
      const digits = String(n).length;
      const next = Math.min(b + 2, 10 ** digits);
      units += (next - n) * (digits + 1);
      n = next;
    }
  }
  return units;
}

/** Slice large records without splitting a surrogate pair. Short disjoint
 * ranges share one IPC message. Numbering always uses source positions. */
export function* editorChunks(
  doc: Text, ranges: [number, number][], numbered: boolean, separator: Separator = "\n",
): Generator<string, void> {
  const pieces: string[] = [];
  let size = 0, first = true;
  for (const [a, b] of ranges) {
    let line = a + 1;
    const lead = (first ? "" : separator) + (numbered ? line + "\t" : "");
    first = false;
    pieces.push(lead);
    size += lead.length;
    let from = doc.line(line).from;
    const end = doc.line(b + 1).to;
    while (from < end) {
      let to = Math.min(end, from + (numbered ? 8192 : 65536));
      let block = doc.sliceString(from, to);
      if (to < end && /[\uD800-\uDBFF]$/.test(block)) {
        block = block.slice(0, -1);
        to--;
      }
      if (numbered) block = block.replace(/\n/g, () => separator + (++line) + "\t");
      else if (separator !== "\n") block = block.replaceAll("\n", separator);
      pieces.push(block);
      size += block.length;
      from = to;
      if (size >= 128 * 1024) {
        yield pieces.join("");
        pieces.length = size = 0;
      }
    }
    // A selection can consist entirely of isolated empty rows.
    if (size >= 128 * 1024) {
      yield pieces.join("");
      pieces.length = size = 0;
    }
  }
  if (size) yield pieces.join("");
}

export function streamReport(
  groups: ExtractPlan[], layout: Layout, path: string, signal: AbortSignal, progress: (tick: Tick) => void,
): Promise<boolean> {
  return streamSelections(groups.map(({ tab, title, range, source }) => ({
    title, source, heading: reportTitle(tab, layout.headings),
    selection: { docId: tab.docId, revision: tab.revision, encoding: tab.encoding,
      ranges: range.ranges, prefix: source.doc ? undefined : tab.prefix },
  })), layout.numbered, path, signal, progress);
}

/** The backend pulls one chunk per numbered request. An empty response
 * ends that section, null discards the report, and the final empty reply
 * authorizes publication only after rechecking every original snapshot. */
export async function streamSelections(
  groups: TextSection[], numbered: boolean, path: string, signal: AbortSignal, progress: (tick: Tick) => void,
): Promise<boolean> {
  if (signal.aborted) return false;
  checkExtract(groups);
  const sections = groups.map(({ heading, selection, source, separator }) => ({
    title: heading ?? "", selection,
    editorUnits: source.doc ? expectedUnits(source.doc, selection.ranges, numbered, separator) : undefined,
  }));
  const inputs = groups.map(({ source, selection, separator }) =>
    source.doc && editorChunks(source.doc, selection.ranges, numbered, separator));
  const sent = groups.map(() => 0);
  let error: unknown;
  let seen = 0;
  const notify = (tick: Tick) => {
    const { requestId, index, serial, phase } = tick;
    const stop = () => { void searchCancel(requestId).catch(() => {}); };
    let text: string | null = null;
    try {
      if (error || signal.aborted) { stop(); return; }
      if (phase === "pull" || phase === "commit") {
        if (serial !== ++seen) throw new Error("数据块顺序异常，已停止导出");
        if (phase === "commit") {
          if (inputs.some(Boolean)) throw new Error("仍有编辑器内容未传输，已停止导出");
          checkExtract(groups);
          text = "";
        } else {
          const input = inputs[index];
          if (!input) throw new Error("请求的编辑器内容不存在，已停止导出");
          checkExtract([groups[index]]);
          const next = input.next();
          text = next.done ? "" : next.value;
          if (next.done) inputs[index] = undefined;
        }
      }
      if (phase === "pull" && text !== null) {
        const total = sections[index].editorUnits ?? 0;
        sent[index] += text.length;
        if (sent[index] > total || (!text && sent[index] !== total)) throw new Error("编辑器内容长度不符，已停止导出");
        progress({ ...tick, bytes: sent[index], total });
      } else progress(tick);
    } catch (e) {
      error = e;
      text = null;
    }
    if (phase !== "pull" && phase !== "commit") {
      if (error) stop();
      return;
    }
    void call<boolean>("selection_report_reply", { requestId, serial, text })
      .then(ok => { if (!ok && !signal.aborted) { error ??= new Error("导出请求已过期"); stop(); } })
      .catch(e => { error ??= e; stop(); });
  };
  const result = await runWithProgress<boolean, Tick>("selection_report", {
    request: { sections, numbered, targetPath: path },
  }, notify, signal);
  if (error) throw error;
  return result;
}
