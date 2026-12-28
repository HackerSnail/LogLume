import type { Text } from "@codemirror/state";

/** Send immutable CodeMirror ranges to a short-lived local worker. A JS
 * regexp may never return to its event loop, so cancel by terminating it. */
export interface TextInput {
  doc: Text;
  from: number;
  to: number;
}
export interface TextSlice { from: number; text: string }
type Request<O> = { type: "chunk"; from: number; first: boolean; text: string } | { type: "run"; options: O };
type Answer<R> = { ok: true; result: R } | { ok: false; message: string };
const CHUNK = 1024 * 1024;

export function runTextJob<O, R>(
  start: () => Worker, input: readonly TextInput[], options: O, signal: AbortSignal,
  progress?: (sent: number, total: number) => void,
): Promise<R> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("已停止", "AbortError"));
    const worker = start();
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.terminate();
    };
    const fail = (e: unknown) => {
      if (finished) return;
      stop();
      reject(e);
    };
    const abort = () => fail(new DOMException("已停止", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = event => {
      event.preventDefault();
      fail(new Error("后台任务未能运行，请重试或缩小范围"));
    };
    worker.onmessageerror = () => fail(new Error("后台结果传输失败，请重试"));
    worker.onmessage = ({ data }: MessageEvent<Answer<R>>) => {
      if (finished) return;
      stop();
      if (data.ok) resolve(data.result);
      else reject(new Error(data.message));
    };
    const total = input.reduce((n, part) => n + part.to - part.from, 0);
    let index = 0, sent = 0, offset = 0;
    const send = () => {
      if (finished) return;
      try {
        const start = sent;
        // Thousands of short selections can cost more IPC time than one
        // large slice. Bound messages too, so cancellation stays responsive.
        const endIndex = Math.min(index + 512, input.length);
        while (index < endIndex && sent - start < 4 * CHUNK) {
          const { doc, from, to } = input[index];
          if (from < 0 || from > to || to > doc.length) throw new Error("文档范围超出原文");
          const end = Math.min(to, from + offset + CHUNK);
          const text = doc.sliceString(from + offset, end);
          worker.postMessage({ type: "chunk", from, first: offset === 0, text } satisfies Request<O>);
          sent += text.length;
          offset += text.length;
          if (end === to) { index++; offset = 0; }
        }
        progress?.(sent, total);
        if (finished) return;
        if (index < input.length) timer = setTimeout(send, 0);
        else worker.postMessage({ type: "run", options } satisfies Request<O>);
      } catch (error) { fail(error); }
    };
    send();
  });
}

/** Handler for a single job. Deliberately has no DOM or IPC dependency. */
export function textJobHandler<O, R>(
  compute: (input: Iterable<TextSlice>, options: O) => R, reply: (answer: Answer<R>) => void,
): (event: MessageEvent<Request<O>>) => void {
  const ranges: { from: number; parts: string[] }[] = [];
  function* slices() {
    for (const range of ranges) {
      const text = range.parts.join("");
      range.parts = [];
      yield { from: range.from, text };
    }
  }
  return ({ data }) => {
    try {
      if (data.type === "chunk") {
        if (data.first) ranges.push({ from: data.from, parts: [] });
        ranges[ranges.length - 1].parts.push(data.text);
      } else {
        reply({ ok: true, result: compute(slices(), data.options) });
      }
    } catch (e) {
      reply({ ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  };
}
