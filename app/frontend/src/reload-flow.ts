import { docReload, docReloadFinish, loadAllText, type DocInfo } from "./ipc";

interface Reload {
  docId: number;
  encoding?: string;
  editable: boolean;
  monitor?: boolean;
  current(): boolean;
  accept(info: DocInfo, content: Awaited<ReturnType<typeof loadAllText>> | null): void | Promise<void>;
}

/** Keep the editor's original save baseline until all data has arrived and
 * the tab has accepted it. Never apply a partial transfer or overwrite input
 * made while waiting for the disk, the decoder, or the last IPC block. */
export async function receiveReload(job: Reload): Promise<boolean> {
  if (!job.current()) return false;
  const disk = await docReload(job.docId, () => {}, job.encoding);
  const info = job.monitor ? { ...disk, mode: "readonly" } : disk;
  let applied = false;
  try {
    if (!job.current()) return false;
    // When a list becomes editable, mountDoc loads the new text itself.
    const content = job.editable && info.mode === "edit"
      ? await loadAllText(info.docId, info.totalLines ?? info.lineCountEstimate) : null;
    if (!job.current()) return false;
    await job.accept(info, content);
    applied = true;
    return true;
  } finally {
    await docReloadFinish(job.docId, info.revision, applied);
  }
}
