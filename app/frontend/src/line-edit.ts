import { EditorSelection, Text, type EditorState, type SelectionRange } from "@codemirror/state";
import { transformRows, type LineOp } from "./editorops";

interface Block {
  first: number;
  last: number;
  selected: boolean;
  backwards: boolean;
  main: boolean;
  endsWithBreak: boolean;
  members: SelectionRange[];
}

function blocks(state: EditorState): Block[] {
  const { doc, selection } = state;
  const out: Block[] = [];
  // The empty line that CodeMirror exposes after a final LF is a position,
  // not a row to move to the front on sort/reverse.
  const last = doc.lines > 1 && doc.line(doc.lines).length === 0 ? doc.lines - 1 : doc.lines;
  if (selection.ranges.length === 1 && selection.main.empty) {
    return [{ first: 1, last, selected: false, backwards: false, main: true,
      endsWithBreak: false, members: [selection.main] }];
  }
  for (const r of selection.ranges) {
    const first = doc.lineAt(r.from).number;
    const end = doc.lineAt(r.empty ? r.to : r.to - 1);
    const prev = out[out.length - 1];
    const main = r === selection.main;
    if (prev && first <= prev.last + 1) {
      prev.last = Math.max(prev.last, end.number);
      prev.main ||= main;
      if (main || !prev.selected) prev.backwards = r.head < r.anchor;
      prev.selected ||= !r.empty;
      prev.endsWithBreak = r.to > end.to;
      prev.members.push(r);
    } else {
      out.push({ first, last: end.number, selected: !r.empty, backwards: r.head < r.anchor,
        main, endsWithBreak: r.to > end.to, members: [r] });
    }
  }
  // Several carets can include the final placeholder. Keep it out of any
  // block of real rows while retaining its cursor in the output.
  for (const group of out) group.last = Math.min(group.last, last);
  return out;
}

/** Row numbers are one-based in both document versions. */
export interface RowMove {
  first: number;
  next: number;
  count: number;
  size: number;
  targets: Int32Array | null;
}

export function inverseRows(moves: readonly RowMove[]): RowMove[] {
  return moves.map(({ first, next, count, size, targets }) => {
    const inverse = targets && new Int32Array(size).fill(-1);
    if (targets && inverse) {
      for (let i = count - 1; i >= 0; i--) {
        if (targets[i] >= 0) inverse[targets[i]] = i;
      }
    }
    return { first: next, next: first, count: size, size: count, targets: inverse };
  });
}

function targetLine(moves: readonly RowMove[], line: number): number {
  let lo = 0, hi = moves.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (moves[mid].first <= line) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return line;
  const move = moves[lo - 1];
  const index = line - move.first;
  if (index >= move.count) return move.next + move.size + index - move.count;
  const target = move.targets ? move.targets[index] : index;
  return target < 0 ? -1 : move.next + target;
}

export function mapRowPosition(
  from: Text, to: Text, moves: readonly RowMove[], position: number,
): number | null {
  const line = from.lineAt(position);
  const target = targetLine(moves, line.number);
  if (target < 1 || target > to.lines) return null;
  const dest = to.line(target);
  let column = Math.min(position - line.from, dest.length);
  // Don't put a cursor in the middle of a surrogate pair after trimming.
  if (column && /[\uDC00-\uDFFF]/.test(dest.text.charAt(column))) column--;
  return dest.from + column;
}

/** All affected ranges become one isolated change. A terminal separator is
 * left outside replacements. Empty blocks also remove their own separator. */
export function lineEdit(state: EditorState, op: LineOp) {
  const { doc, selection } = state;
  const groups = blocks(state);
  const moves: RowMove[] = [];
  const edits: { from: number; to: number; insert: Text }[] = [];
  let delta = 0;
  for (const group of groups) {
    const { first, last } = group;
    if (first > last) continue;
    const lines = Array.from(doc.iterLines(first, last + 1));
    const result = transformRows(lines, op);
    if (lines.length === result.lines.length && lines.every((l, i) => l === result.lines[i])) continue;
    let from = doc.line(first).from, to = doc.line(last).to;
    const size = result.lines.length;
    if (!size) {
      if (to < doc.length) to++;
      else if (from) from--;
    }
    const insert = size ? Text.of(result.lines) : Text.empty;
    edits.push({ from, to, insert });
    moves.push({ first, next: first + delta, count: lines.length, size, targets: result.targets });
    delta += size - lines.length;
  }
  if (!edits.length) return null;
  const changes = state.changes(edits);
  const next = changes.apply(doc);
  const ranges: SelectionRange[] = [];
  let main = 0;
  for (const group of groups) {
    if (group.main) main = ranges.length;
    if (group.selected) {
      const from = changes.mapPos(doc.line(group.first).from, -1);
      const end = doc.line(group.last).to + Number(group.endsWithBreak);
      const to = changes.mapPos(Math.min(end, doc.length), 1);
      ranges.push(group.backwards ? EditorSelection.range(to, from) : EditorSelection.range(from, to));
    } else {
      for (const r of group.members) {
        if (r === selection.main) main = ranges.length;
        const pos = mapRowPosition(doc, next, moves, r.head) ?? changes.mapPos(r.head, -1);
        ranges.push(EditorSelection.cursor(pos));
      }
    }
  }
  return { changes, selection: EditorSelection.create(ranges, main), moves };
}
