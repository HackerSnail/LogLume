import { textJobHandler } from "./text-job";
import { jsonPlan, type JsonCommand } from "./json-format";

self.onmessage = textJobHandler(
  (slices, { kind, anchors }: { kind: JsonCommand; anchors: number[] }) => jsonPlan(slices, kind, undefined, anchors),
  result => self.postMessage(result),
);
