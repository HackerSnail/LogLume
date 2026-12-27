import { ParserIndex } from "./parser-results";
import type { ParserRequest, ParserAnswer } from "./parser-job";

let index: ParserIndex;
self.onmessage = ({ data }: MessageEvent<ParserRequest>) => {
  try {
    if (data.type === "finish") {
      const order = index.finish();
      self.postMessage({ type: "result", order } satisfies ParserAnswer, { transfer: [order.buffer] });
      return;
    }
    if (data.type === "start") index = new ParserIndex(data.query, data.count);
    else index.push(data.rows);
    self.postMessage({ type: "ready" } satisfies ParserAnswer);
  } catch (e) {
    self.postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) } satisfies ParserAnswer);
  }
};
