import { textJobHandler } from "./text-job";
import { jsonPlan, type JsonCommand } from "./json-format";
import { sqlPlan } from "./sql-format";

self.onmessage = textJobHandler(
  (slices, { kind, anchors }: { kind: JsonCommand | "sql"; anchors: number[] }) =>
    kind === "sql" ? sqlPlan(slices, anchors) : jsonPlan(slices, kind, undefined, anchors),
  result => self.postMessage(result),
);
