import { textJobHandler } from "./text-job";
import type { FormatCommand } from "./format-plan";
import { jsonPlan } from "./json-format";
import { xmlPlan } from "./xml-format";
import { sqlPlan } from "./sql-format";

self.onmessage = textJobHandler(
  (slices, { kind, anchors }: { kind: FormatCommand; anchors: number[] }) => {
    if (kind === "sql") return sqlPlan(slices, anchors);
    if (kind === "xml" || kind === "xml-check") return xmlPlan(slices, kind, anchors);
    return jsonPlan(slices, kind, undefined, anchors);
  },
  result => self.postMessage(result),
);
