import { ChangeSet, type Text } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import type { EditorHandle, EditorSnapshot } from "./editor";
import type { SaveLoss } from "./ipc";

/** Preserve individual edits for normal documents. Group dense edits in
 * bounded runs so millions of missing glyphs don't create millions of nodes. */
const SPARSE_LIMIT = 4096;
const RUN_SIZE = 16 * 1024;

export function lossSummary(doc: Text, text: string, loss: SaveLoss) {
  const samples: string[] = [];
  const first = String.fromCodePoint(loss.characters.codePointAt(0)!);
  const from = text.indexOf(first);
  if (from < 0) throw new Error("待保存文本与编码提示不一致，请重新保存");
  const line = doc.lineAt(from);
  for (const c of loss.characters) {
    if (samples.length === 5) {
      samples.push("…");
      break;
    }
    const code = c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    // Also name invisible controls and avoid bidi formatting moving the prompt.
    const glyph = /[\p{C}\p{Z}]/u.test(c) ? "" : `${c} `;
    samples.push(`${glyph}U+${code}`);
  }
  return {
    from, to: from + first.length,
    description: `共 ${loss.count} 处，首处在第 ${line.number} 行第 ${from - line.from + 1} 列\n${samples.join("  ·  ")}`,
  };
}

export function planPlaceholders(text: string, loss: SaveLoss, anchors: number[] = []): ChangeSet {
  const grouped = loss.count > SPARSE_LIMIT;
  const cuts = grouped ? [...new Set(anchors)].sort((a, b) => a - b) : [];
  let cut = 0;
  const edits: { from: number; to: number; insert: string }[] = [];
  let count = 0;
  let start = -1;
  let end = -1;
  const parts: string[] = [];
  const flush = () => {
    if (start >= 0) edits.push({ from: start, to: end, insert: parts.join("") });
    start = -1;
    parts.length = 0;
  };
  const replace = (from: number, width: number) => {
    count++;
    if (!grouped) {
      edits.push({ from, to: from + width, insert: "?" });
      return;
    }
    if (start >= 0 && (from - start >= RUN_SIZE || cuts[cut] <= from)) flush();
    while (cuts[cut] <= from) cut++;
    if (start < 0) start = from;
    else if (end < from) parts.push(text.slice(end, from));
    parts.push("?");
    end = from + width;
  };
  if (loss.characters.length <= 512) {
    // Emit only code point escapes. Characters such as ']' never enter the
    // expression literally. The 'u' flag consumes a surrogate pair as one unit.
    const set = Array.from(loss.characters, c => `\\u{${c.codePointAt(0)!.toString(16)}}`).join("");
    const pattern = new RegExp(`[${set}]`, "gu");
    for (let m; (m = pattern.exec(text));) replace(m.index, m[0].length);
  } else {
    const missing = new Set(loss.characters);
    let pos = 0;
    for (const c of text) {
      if (missing.has(c)) replace(pos, c.length);
      pos += c.length;
    }
  }
  flush();
  if (!count || count !== loss.count) throw new Error("编码提示与保存文本不一致，已停止写入");
  return ChangeSet.of(edits, text.length);
}

/** Only reflect a confirmed lossy save in a buffer that still contains the
 * submitted text. A newer buffer remains editable against the actual save point. */
export function savedSnapshot(
  handle: EditorHandle, before: EditorSnapshot, changes?: ChangeSet,
): EditorSnapshot {
  if (!changes) return before;
  if (handle.view.state.doc !== before.doc) return { ...before, doc: changes.apply(before.doc) };
  handle.view.dispatch({ changes, annotations: isolateHistory.of("full"), userEvent: "save.encoding" });
  return { ...before, doc: handle.view.state.doc };
}
