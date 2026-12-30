import { call, runWithProgress, searchCancel } from "./ipc";

interface Pull {
  requestId: number;
  phase: "pull" | "commit";
  serial: number;
  bytes: number;
}

export interface StreamOptions {
  path: string;
  signal: AbortSignal;
  docId?: number;
  current(): boolean;
  progress?(bytes: number, committing: boolean): void;
}

/** A producer only advances in response to a native pull. Echoed byte
 * offsets and monotone serials guard both data and final publication. */
export async function streamText<T>(input: AsyncGenerator<string, T>, options: StreamOptions): Promise<T | null> {
  const { signal, path, docId, current, progress } = options;
  const stale = () => new Error("来源已改变，请重新导出");
  const encoder = new TextEncoder();
  let bytes = 0, serial = 0;
  let pending = false, done = false, confirmed = false;
  let result: T | undefined;
  let error: unknown;
  const notify = async (p: Pull) => {
    const { requestId } = p;
    const stop = () => { void searchCancel(requestId).catch(() => {}); };
    if (error || signal.aborted) return stop();
    let text: string | null = null;
    try {
      if (pending || confirmed || p.serial !== ++serial || p.bytes !== bytes ||
          p.phase !== (done ? "commit" : "pull")) throw new Error("导出数据顺序或长度不符，已停止");
      if (!current()) throw stale();
      if (done) {
        text = "";
        confirmed = true;
      } else {
        pending = true;
        const next = await input.next();
        pending = false;
        if (error || signal.aborted) return stop();
        if (!current()) throw stale();
        if (next.done) {
          done = true;
          result = next.value;
          text = "";
        } else {
          const size = encoder.encode(next.value).length;
          if (!size || size > 1024 * 1024) throw new Error("导出数据块大小异常，已停止");
          text = next.value;
          bytes += size;
        }
      }
      progress?.(p.bytes, confirmed);
    } catch (e) {
      error = e;
      text = null;
    }
    try {
      const accepted = await call<boolean>("selection_report_reply", { requestId, serial: p.serial, text });
      if (!accepted && !signal.aborted) throw new Error("导出请求已过期");
    } catch (e) {
      error ??= e;
      stop();
    }
  };
  try {
    if (signal.aborted) return null;
    if (!current()) throw stale();
    const written = await runWithProgress<boolean, Pull>("export_text_stream", {
      request: { targetPath: path, docId },
    }, p => { void notify(p); }, signal);
    if (error) throw error;
    if (!written) return null;
    if (!confirmed) throw new Error("导出未收到完成确认");
    return result as T;
  } finally {
    if (!done) await input.return(undefined as T);
  }
}
