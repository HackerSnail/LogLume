import { isolateHistory, undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { Text, Transaction } from "@codemirror/state";
import { MAX_CHANGES, MAX_INSERT, type ReplaceOptions, type ReplacePlan, type Replacement } from "./replacetools";
import { replaceJob } from "./replace-job";

export interface ReplaceTarget {
  id: number;
  title: string;
  name: string;
  dirty: boolean;
  view: EditorView;
  current(): boolean;
  activate(): void;
}

export interface DocumentPlan {
  target: ReplaceTarget;
  doc: Text;
  plan: ReplacePlan;
  checks: Uint8Array;
  selected: number;
  position: number;
}

export interface ReviewedDocument {
  target: ReplaceTarget;
  doc: Text;
  changes: Replacement[];
}

function ready({ target, doc }: Pick<ReviewedDocument, "target" | "doc">): void {
  const { view } = target;
  if (!target.current() || view.state.doc !== doc || view.state.readOnly || !view.state.facet(EditorView.editable)) {
    throw new Error(`${target.title} 已变化或不可编辑，请重新预览`);
  }
}

function requireUnique(targets: ReplaceTarget[]): void {
  if (!targets.length) throw new Error("请先勾选要处理的文档");
  if (new Set(targets.map(t => t.id)).size !== targets.length ||
      new Set(targets.map(t => t.view)).size !== targets.length) throw new Error("文档重复，请重新选择");
}

/** Freeze all references first, but only materialize one document at a
 * time in the worker. A regex cannot cross a document boundary. */
export async function planBatch(
  targets: ReplaceTarget[], options: ReplaceOptions, signal: AbortSignal,
  progress: (target: ReplaceTarget, index: number, sent: number, total: number) => void,
): Promise<DocumentPlan[]> {
  requireUnique(targets);
  const snapshots = targets.map(target => ({ target, doc: target.view.state.doc }));
  snapshots.forEach(ready);
  const result: DocumentPlan[] = [];
  let changes = MAX_CHANGES;
  let insert = MAX_INSERT;
  for (const [index, item] of snapshots.entries()) {
    if (signal.aborted) throw new DOMException("已停止", "AbortError");
    ready(item);
    const { doc, target } = item;
    let plan: ReplacePlan;
    try {
      plan = await replaceJob([{ doc, from: 0, to: doc.length }], { ...options, remaining: { changes, insert } },
        signal, (sent, total) => { if (!signal.aborted) progress(target, index, sent, total); });
    } catch (e) {
      if (signal.aborted) throw e;
      const reason = e instanceof Error ? e.message : String(e);
      const left = index && reason.includes("缩小范围")
        ? ` · 此前已占用 ${(MAX_CHANGES - changes).toLocaleString()} 处，本批还可改 ${changes.toLocaleString()} 处、插入 ${insert.toLocaleString()} 个码元` : "";
      throw new Error(`${target.title} · ${reason}${left}`);
    }
    if (signal.aborted) throw new DOMException("已停止", "AbortError");
    changes -= plan.changes.length;
    for (const change of plan.changes) insert -= change.insert.length;
    if (changes < 0 || insert < 0) throw new Error("多文档改动过多，请缩小范围");
    const selected = plan.changes.length;
    result.push({ ...item, plan, selected, checks: new Uint8Array(selected).fill(1), position: 0 });
  }
  result.forEach(ready);
  return result;
}

export function checkedDocuments(plans: DocumentPlan[]): ReviewedDocument[] {
  return plans.flatMap(({ target, doc, plan, checks }) => {
    const changes = plan.changes.filter((_, i) => checks[i]);
    return changes.length ? [{ target, doc, changes }] : [];
  });
}

/** Build and check every transaction before the first write. Dispatch in
 * one synchronous step. Undo only our own confirmed changes on failure. */
export function applyBatch(items: ReviewedDocument[]): void {
  requireUnique(items.map(i => i.target));
  const prepared = items.map(item => {
    ready(item);
    const { target, doc, changes } = item;
    if (!changes.length) throw new Error("请勾选需要应用的改动");
    const state = target.view.state;
    let end = 0;
    for (const change of changes) {
      if (![change.from, change.to].every(Number.isSafeInteger) || change.from < end || change.from > change.to ||
          change.to > doc.length || typeof change.insert !== "string") throw new Error("替换位置无效，请重新预览");
      end = change.to;
    }
    const expected = state.changes(changes);
    const tr = state.update({ changes: expected, annotations: isolateHistory.of("full"), userEvent: "input.replace.all" });
    if (!tr.docChanged || (tr.changes !== expected && !tr.newDoc.eq(expected.apply(doc)))) {
      throw new Error(`${target.title} 拒绝了改动，请重新预览`);
    }
    return { item, tr };
  });
  const applied: typeof prepared = [];
  try {
    for (const step of prepared) {
      const { item, tr } = step;
      const { view, title } = item.target;
      ready(item);
      if (view.state !== tr.startState) throw new Error(`${title} 已变化，请重新预览`);
      applied.push(step);
      view.dispatch(tr);
      if (view.state.doc !== tr.newDoc) throw new Error(`未能完成对 ${title} 的替换`);
    }
  } catch (error) {
    const unreverted = [];
    for (const { item, tr } of applied.reverse()) {
      const { view, title } = item.target;
      if (view.state.doc === item.doc) continue;
      try {
        if (view.state.doc === tr.newDoc) {
          let rollback: Transaction | undefined;
          undo({ state: view.state, dispatch: action => { rollback = action; } });
          if (rollback && rollback.newDoc.eq(item.doc) && rollback.startState === view.state) {
            view.dispatch(rollback);
            if (view.state.doc === rollback.newDoc) continue;
          }
        }
      } catch { /* Report every target we could not restore below. */ }
      unreverted.push(title);
    }
    if (unreverted.length) throw new Error("替换中断，请核对以下文档的改动，未自动保存。" + unreverted.join("、"));
    throw error;
  }
}
