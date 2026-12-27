import ParserWorker from "./parser.worker?worker&inline";
import type { ParserRow } from "./ipc";
import type { ParserQuery } from "./parser-results";

export type ParserRequest = { type: "start"; count: number; query: ParserQuery } |
  { type: "rows"; rows: ParserRow[] } | { type: "finish" };
export type ParserAnswer = { type: "ready" } | { type: "result"; order: Uint32Array } |
  { type: "error"; message: string };

/** One bounded batch in flight. A long-running regex or sort can always be
 * interrupted by terminating the worker, even before its next message. */
export function indexParserRows(
  rows: readonly ParserRow[], query: ParserQuery, signal: AbortSignal,
  progress: (sent: number) => void,
): Promise<Uint32Array> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new ParserWorker();
    let offset = 0;
    const count = rows.length;
    const done = () => {
      signal.removeEventListener("abort", cancel);
      worker.terminate();
    };
    const fail = (message: string) => { done(); reject(new Error(message)); };
    const cancel = () => { done(); reject(signal.reason); };
    signal.addEventListener("abort", cancel, { once: true });
    const send = (request: ParserRequest) => {
      try { worker.postMessage(request); }
      catch { fail("无法发送解析结果，请缩小范围"); }
    };
    worker.onerror = event => { event.preventDefault(); fail("筛选任务无法运行，请重试"); };
    worker.onmessageerror = () => fail("筛选结果传输失败，请重试");
    worker.onmessage = ({ data }: MessageEvent<ParserAnswer>) => {
      if (signal.aborted) return;
      if (data.type === "error") return fail(data.message);
      if (rows.length !== count) return fail("解析结果已更新，请重新筛选");
      if (data.type === "result") {
        done();
        resolve(data.order);
        return;
      }
      progress(offset);
      if (offset === count) return send({ type: "finish" });
      const start = offset;
      let size = 0;
      while (offset < count && offset - start < 4096 && size < 512 * 1024) {
        for (const cell of rows[offset++].cells) size += cell.length;
      }
      send({ type: "rows", rows: rows.slice(start, offset) });
    };
    send({ type: "start", count, query });
  });
}
