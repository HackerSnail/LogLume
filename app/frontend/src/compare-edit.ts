import { isolateHistory } from "@codemirror/commands";
import type { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CompareBlock, ComparePart } from "./ipc";
import type { CompareSource, Side } from "./compare-model";
import { saveDecision } from "./save-dialog";

export const MAX_MERGE = 10_000;
type Target = { view: EditorView; doc: Text };
export type Targets = Partial<Record<Side, Target>>;
export interface Edit { from: number; to: number; insert: string }

function changed(): Error { return new Error("目标文档已变化或只读，请重新对比"); }

export function target(view?: EditorView): Target | undefined {
  if (!view || view.state.readOnly || !view.state.facet(EditorView.editable)) return;
  return { view, doc: view.state.doc };
}

function checkedSpan(doc: Text, part: ComparePart, records: number): [number, number] {
  const { line, count } = part;
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(count) || line < 1 ||
      count < 0 || line + count > records + 1) throw changed();
  const offset = (n: number) => n > records ? doc.length : doc.line(n).from;
  const from = offset(line), to = offset(line + count);
  if (to - from !== part.text.length || doc.sliceString(from, to) !== part.text) throw changed();
  return [from, to];
}

/** Work in the original coordinates until every preimage has matched.
 * Combine adjacent edits first so a final newline change and a neighboring
 * insertion stay in the same order even at a shared insertion point. */
export function planMerge(doc: Text, side: Side, blocks: CompareBlock[]): Edit[] {
  if (!blocks.length || blocks.length > MAX_MERGE) throw new Error("请选择 1 至 10,000 处差异");
  const records = doc.lines - Number(doc.line(doc.lines).length === 0);
  const edits: Edit[] = [];
  for (const block of blocks) {
    const [from, to] = checkedSpan(doc, block[side], records);
    const insert = block[side === "left" ? "right" : "left"].text;
    const prev = edits[edits.length - 1];
    if (prev && prev.to > from) throw changed();
    if (prev && prev.to === from) {
      prev.to = to;
      prev.insert += insert;
    } else edits.push({ from, to, insert });
  }
  // A range may end before unselected records on the target. Do not let
  // an unterminated source line swallow its unselected neighbor.
  for (const edit of edits) {
    if (!edit.insert) continue;
    if (edit.from > 0 && doc.sliceString(edit.from - 1, edit.from) !== "\n") edit.insert = "\n" + edit.insert;
    if (edit.to < doc.length && !edit.insert.endsWith("\n")) edit.insert += "\n";
  }
  const effective = edits.filter(e => doc.sliceString(e.from, e.to) !== e.insert);
  if (!effective.length) throw new Error("保留范围外的相邻行需要换行，没有可应用的变化");
  return effective;
}

export function applyMerge(destination: Target, side: Side, blocks: CompareBlock[]): number {
  const { view, doc } = destination;
  if (target(view)?.doc !== doc) throw changed();
  const changes = planMerge(doc, side, blocks);
  const anchor = changes[0].from;
  view.dispatch({
    changes, selection: { anchor },
    annotations: isolateHistory.of("full"), userEvent: "input.merge",
    effects: EditorView.scrollIntoView(anchor, { y: "center" }),
  });
  return changes.length;
}

export function chooseDestination(pair: Record<Side, CompareSource>, targets: Targets, blocks: CompareBlock[],
  checked: boolean): Promise<Side | "cancel"> {
  const box = document.createElement("div");
  box.id = "cmp-merge-files";
  for (const side of ["left", "right"] as const) {
    const line = document.createElement("div");
    const total = blocks.reduce((n, block) => n + block[side].count, 0);
    const source = pair[side];
    const label = document.createElement("strong");
    label.textContent = `${side === "left" ? "左" : "右"}侧 · ${source.label} · ${total.toLocaleString()} 行`;
    const path = document.createElement("span");
    const ranges = blocks.slice(0, 4).map(b => {
      const { line, count } = b[side];
      if (!count) return `第 ${line} 行前插入`;
      return count === 1 ? `第 ${line} 行` : `${line}–${line + count - 1} 行`;
    });
    if (blocks.length > ranges.length) ranges.push("…");
    const locations = document.createElement("div");
    locations.textContent = ranges.join("、");
    path.textContent = source.path;
    line.append(label, locations, path);
    box.append(line);
  }
  const buttons: { id: Side | "cancel"; label: string }[] = [];
  if (targets.left) buttons.push({ id: "left", label: "用右侧更新左侧" });
  if (targets.right) buttons.push({ id: "right", label: "用左侧更新右侧" });
  buttons.push({ id: "cancel", label: "取消" });
  const scope = checked ? `勾选的 ${blocks.length.toLocaleString()} 处差异` : "当前整处差异";
  return saveDecision("cmp-merge", `合并${scope}`,
    "将替换目标中对应的完整行，包括新增和删除。只修改编辑器内容，可用 Ctrl+Z 一步撤销。", buttons, "cancel", box);
}
