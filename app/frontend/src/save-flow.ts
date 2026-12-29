import type { ChangeSet } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorAnchors, type EditorHandle, type EditorSnapshot } from "./editor";
import { docSave, IpcError, type SaveReportJson } from "./ipc";
import { confirmEncodingLoss, confirmExternalConflict } from "./save-dialog";
import { lossSummary, planPlaceholders } from "./save-loss";
export { savedSnapshot } from "./save-loss";

interface SaveContext {
  handle: EditorHandle;
  snapshot: EditorSnapshot;
  target: string;
  encoding: string;
  revision: number;
  openDocs(path: string): number[];
  current(): boolean;
  conflict(): void;
  compare?(): Promise<void>;
  reload(): Promise<void>;
  activate(): void;
  chooseCopy(path: string): Promise<string | null>;
}
interface Saved {
  report: SaveReportJson;
  target: string;
  placeholders?: ChangeSet;
}

export function copySuggestion(path: string): string {
  const start = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  const dot = path.lastIndexOf(".");
  const end = dot > start ? dot : path.length;
  return path.slice(0, end) + "-副本" + path.slice(end);
}

/** Keep the same snapshot across decisions, including a second native
 * file chooser and an alternative UTF-8 retry. */
export async function writeSnapshot(ctx: SaveContext): Promise<Saved | null> {
  const { handle, snapshot, encoding, target } = ctx;
  const text = snapshot.doc.toString();
  const base = { docId: handle.docId, text, eol: snapshot.eol, expectedRevision: ctx.revision };
  const ensureCurrent = () => {
    if (!ctx.current() || !handle.unchanged(snapshot)) {
      throw new Error("确认期间文档有新改动，已取消覆盖，请重新保存");
    }
  };
  try {
    const report = await docSave({ ...base, path: target, encoding, openDocs: ctx.openDocs(target), force: false });
    return { report, target };
  } catch (err) {
    if (!(err instanceof IpcError)) throw err;
    const { code, confirmation, loss } = err.payload;
    if (!confirmation || (code !== "conflict" && (code !== "unmappable" || !loss))) throw err;
    ensureCurrent();
    const first = loss && lossSummary(snapshot.doc, text, loss);
    if (code === "conflict") ctx.conflict();
    const choice = code === "conflict"
      ? await confirmExternalConflict(target, err.payload.detail ?? err.zh, first?.description, !!ctx.compare)
      : await confirmEncodingLoss(target, encoding, first!.description);
    if (choice === "cancel") return null;
    ensureCurrent();
    if (choice === "compare" && ctx.compare) {
      ctx.activate();
      await ctx.compare();
      return null;
    }
    if (choice === "reload") {
      await ctx.reload();
      return null;
    }
    if (choice === "locate" && first) {
      ctx.activate();
      handle.view.dispatch({
        selection: { anchor: first.from, head: first.to }, userEvent: "navigate.encoding",
        effects: EditorView.scrollIntoView(first.from, { y: "center" }),
      });
      handle.focus();
      return null;
    }
    if (choice === "copy") {
      const path = await ctx.chooseCopy(copySuggestion(target));
      if (!path) return null;
      ensureCurrent();
      const report = await docSave({ ...base, path, encoding: loss ? "UTF-8" : encoding,
        preservePath: target, openDocs: ctx.openDocs(path), force: false });
      return { report, target: path };
    }
    const utf8 = choice === "utf8" && loss;
    if (!utf8 && choice !== "overwrite") return null;
    // Verify the substitution count before any disk write.
    const placeholders = loss && !utf8 ? planPlaceholders(text, loss, editorAnchors(handle.view)) : undefined;
    const report = await docSave({ ...base, path: target, openDocs: ctx.openDocs(target), force: true,
      encoding: utf8 ? "UTF-8" : encoding, confirmation: utf8 ? utf8.utf8Confirmation : confirmation });
    return { report, target, placeholders };
  }
}
