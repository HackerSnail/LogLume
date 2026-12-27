import { isDraft } from "./drafts";
import type { EditorHandle } from "./editor";
import type { LineInput } from "./ipc";

type BufferView = Pick<EditorHandle, "isDirty" | "normalizedLines" | "snapshot">;

/** Send the editor only when scanning the file would read different text.
 * A genuinely empty editor is distinct from a request to stream the disk. */
export function lineInput(
  state: { revision: number; encoding: string; path: string } | undefined,
  editor: BufferView | undefined,
): LineInput {
  if (!state || (!editor && isDraft(state.path))) throw new Error("文档已关闭，请重新运行");
  const { revision, encoding, path } = state;
  const useEditor = editor && (editor.isDirty() || isDraft(path) || editor.normalizedLines());
  return { revision, encoding, text: useEditor ? editor.snapshot().doc.toString() : null };
}

/** A small task may complete before invoke resolves with its request id.
 * Stop must work in the same window and must never cancel the next task. */
export class StreamJob {
  private id?: number;
  private cancelled = false;
  private finished = false;

  constructor(readonly owner: number, private cancel: (id: number) => Promise<void>) {}

  get stopped(): boolean { return this.cancelled; }

  bind(id: number): void {
    if (this.finished || this.id !== undefined) return;
    this.id = id;
    if (this.cancelled) void this.cancel(id).catch(() => {});
  }

  stop(): void {
    if (this.cancelled || this.finished) return;
    this.cancelled = true;
    if (this.id !== undefined) void this.cancel(this.id).catch(() => {});
  }

  finish(): void { this.finished = true; }
}
