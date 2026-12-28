import { MatchIndex, type MatchData } from "./find-index";
import type { HitRanges } from "./find-output";
import { HitText, HIT_LIMIT_MESSAGE, MAX_HIT_BYTES } from "./hit-text";
import { buildReplaceRe, expansion, unescapeText, type MatchOptions } from "./replacetools";
import type { TextInput, TextSlice } from "./text-job";

export interface CaptureSource {
  inputs: TextInput[];
  options: MatchOptions;
}
export interface CaptureRequest {
  options: MatchOptions;
  index: MatchData;
  ranges: HitRanges;
  template: string;
  unique: boolean;
  preview: boolean;
}
export type CaptureResult =
  | { kind: "preview"; samples: string[]; groups: string }
  | { kind: "text"; text: string; count: number; skipped?: number };

const strict = { limitMessage: HIT_LIMIT_MESSAGE };
const stale = () => new Error("匹配或选区已变化，请重新查找");
const SAMPLE_COUNT = 3;

function sample(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0,limit).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function groups(m: RegExpExecArray): string {
  const slots = m.length - 1;
  const names = Object.keys(m.groups ?? {});
  const examples = names.slice(0,6).map(k => `$<${sample(k,28)}>`);
  if (names.length > 6) examples.push("…");
  return [slots > 1 ? `$1 至 $${Math.min(slots,99)}` : slots ? "$1" : "无捕获组，可用 $&", ...examples].join("  ");
}

/** Keep complete original scopes for anchors, lookaround and prefix/suffix
 * substitutions. A checked subset need not copy unrelated selections. */
export function captureInputs(inputs: TextInput[], hits: MatchIndex, ranges: HitRanges, preview: boolean) {
  const parts: TextInput[] = [];
  let r = 0, left = preview ? SAMPLE_COUNT : Infinity;
  for (const part of inputs) {
    if (!left || r >= ranges.length) break;
    const start = hits.lowerBound(part.from);
    const end = hits.lowerBound(part.to);
    while (r < ranges.length && ranges[r][1] <= start) r++;
    if (r === ranges.length || ranges[r][0] >= end) continue;
    parts.push(part);
    if (preview) {
      for (let i = r; i < ranges.length && ranges[i][0] < end; i++) {
        left = Math.max(0, left - (Math.min(end,ranges[i][1]) - Math.max(start,ranges[i][0])));
        if (!left) break;
      }
    }
  }
  return parts;
}

/** Evaluate only indexed positions in the original scope. A stale match
 * must fail as a whole, never shift capture values onto a different row. */
export function captureValues(input: Iterable<TextSlice>, request: CaptureRequest): CaptureResult {
  const { options, ranges, preview } = request;
  if (options.mode !== "regex") throw new Error("请先开启正则查找");
  if (!request.template.length || request.template.length > 4096) throw new Error("请输入提取模板，最多 4096 个字符");
  const template = unescapeText(request.template).replace(/\r\n?/g, "\n");
  const re = buildReplaceRe(options.find, "regex", options.caseSensitive, options);
  if ("error" in re) throw new Error(re.error);
  const hits = new MatchIndex(request.index);
  const writer = new HitText(request.unique);
  const samples: string[] = [];
  let available = "", prior = 0, hasText = false;
  const parts = input[Symbol.iterator]();
  let part = parts.next();
  for (const [start,end] of ranges) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < prior || end <= start || end > hits.count) {
      throw stale();
    }
    prior = end;
    for (let i = start; i < end; i++) {
      const { from,to } = hits.at(i);
      while (!part.done && from >= part.value.from + part.value.text.length) part = parts.next();
      if (part.done || from < part.value.from || to > part.value.from + part.value.text.length) throw stale();
      const base = part.value.from;
      re.lastIndex = from - base;
      const match = re.exec(part.value.text);
      if (!match || base + match.index !== from || base + re.lastIndex !== to) throw stale();
      if (!available) available = groups(match);
      let value: string;
      try { value = expansion(match,template,MAX_HIT_BYTES,strict); }
      catch (err) { throw new Error((err as Error).message + "。可用 " + available); }
      if (preview) {
        samples.push(sample(value,100).replaceAll("\n","↵").replaceAll("\t","⇥") || "（空）");
        if (samples.length === SAMPLE_COUNT) return { kind: "preview", samples, groups: available };
      } else {
        if (value.length) hasText = true;
        writer.append(value);
      }
    }
  }
  if (preview && samples.length) return { kind: "preview", samples, groups: available };
  if (!hasText) throw new Error("所选命中的提取结果全部为空，请检查捕获组");
  return { kind: "text", ...writer.finish() };
}
