/** Matching and expansion use the same stream. Only reviewed changes are
 * sent to CodeMirror. All offsets are UTF-16 positions in the original text. */
export type Mode = "literal" | "regex";

export interface MatchOptions {
  find: string;
  mode: Mode;
  caseSensitive: boolean;
  wholeWord?: boolean;
  multiline?: boolean;
  escapes?: boolean;
  allowEmpty?: boolean;
}

export interface ReplaceOptions extends MatchOptions {
  replacement: string;
}

export interface Replacement {
  from: number;
  to: number;
  insert: string;
}

export interface ReplacePlan {
  matches: number;
  unchanged: number;
  skipped: number;
  changes: Replacement[];
}

export const MAX_CHANGES = 100_000;
export const MAX_INSERT = 32 * 1024 * 1024;
const LIMIT_MESSAGE = "替换内容总计超过 33,554,432 个 UTF-16 码元，请缩小范围";

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Backslash sequences are opt-in for literal strings and replacement text.
 * Regex patterns already have their own escaping rules. */
export function unescapeText(text: string): string {
  return text.replace(/\\([nrt\\])/g, (_, ch) => ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : "\\");
}

export function buildReplaceRe(
  find: string, mode: Mode, caseSensitive: boolean,
  options: Pick<MatchOptions, "wholeWord" | "multiline" | "escapes"> = {},
): RegExp | { error: string } {
  if (!find) return { error: "查找内容为空" };
  const literal = options.escapes && mode === "literal" ? unescapeText(find).replace(/\r\n?/g, "\n") : find;
  let src = mode === "literal" ? escapeRegex(literal) : find;
  if (options.wholeWord) {
    const word = "[\\p{L}\\p{N}\\p{M}\\p{Pc}]";
    src = `(?<!${word})(?:${src})(?!${word})`;
  }
  try {
    return new RegExp(src, "gu" + (caseSensitive ? "" : "i") + (options.multiline ? "m" : ""));
  } catch (e) {
    const why = (e as Error).message;
    return { error: "正则无效，" + (why.length > 240 ? why.slice(0, 110) + "…" + why.slice(-110) : why) };
  }
}

/** Use the engine's Unicode-aware iteration so an empty match cannot split
 * a surrogate pair or restart forever at the same position. */
export function* scanMatches(text: string, re: RegExp): IterableIterator<RegExpExecArray> {
  const global = new RegExp(re.source, re.global ? re.flags : re.flags + "g");
  yield* text.matchAll(global);
}

/** Replacement keeps JS fallback semantics. Extraction reports a bad
 * reference so a misspelled group cannot silently produce blank output. */
export function expansion(match: RegExpExecArray, template: string, budget: number,
  strict?: { limitMessage: string }): string {
  if (!template.includes("$")) {
    if (template.length > budget) throw new Error(strict?.limitMessage ?? LIMIT_MESSAGE);
    return template;
  }
  let pos = 0;
  const pieces: string[] = [];
  const add = (piece: string) => {
    budget -= piece.length;
    if (budget < 0) throw new Error(strict?.limitMessage ?? LIMIT_MESSAGE);
    pieces.push(piece);
  };
  // JavaScript GetSubstitution, without re-running the expression on an
  // isolated match (which would lose lookaround, captures and context).
  const tokens = strict || match.groups ? /\$([$&'\x60]|\d{1,2}|<[^>]*>)/g : /\$([$&'\x60]|\d{1,2})/g;
  for (const token of template.matchAll(tokens)) {
    const start = token.index!;
    add(template.slice(pos, start));
    pos = start + token[0].length;
    const ref = token[1];
    if (ref === "$") add("$");
    else if (ref === "&") add(match[0]);
    else if (ref === "\x60") add(match.input.slice(0, match.index));
    else if (ref === "'") add(match.input.slice(match.index + match[0].length));
    else if (ref.startsWith("<")) {
      const name = ref.slice(1, -1);
      if (strict && (!match.groups || !Object.prototype.hasOwnProperty.call(match.groups, name))) {
        throw new Error(`没有名为「${name}」的捕获组，请检查提取模板`);
      }
      add(match.groups?.[name] ?? "");
    } else {
      const n = Number(ref);
      const first = Number(ref[0]);
      if (n && n < match.length) add(match[n] ?? "");
      else if (strict) throw new Error(`没有第 ${n} 个捕获组，请检查提取模板`);
      else if (first && first < match.length) {
        add(match[first] ?? "");
        add(ref.slice(1));
      } else add(token[0]);
    }
  }
  add(template.slice(pos));
  return pieces.join("");
}

export interface ReplaceRequest extends ReplaceOptions {
  /** Remaining space across previously reviewed documents. */
  remaining?: { changes: number; insert: number };
  /** A selected hit still needs the entire original search range for
   * lookaround, anchors, named captures and prefix/suffix substitutions. */
  only?: { from: number; to: number };
}

function replacementText(options: ReplaceOptions): string {
  return (options.escapes ? unescapeText(options.replacement) : options.replacement).replace(/\r\n?/g, "\n");
}

export function reviewReplacements(
  slices: Iterable<{ from: number; text: string }>, options: ReplaceRequest,
): ReplacePlan {
  if (!options.only) return planReplacements(slices, options, options.remaining);
  const re = buildReplaceRe(options.find, options.mode, options.caseSensitive, options);
  if ("error" in re) throw new Error(re.error);
  const { from, to } = options.only;
  const replacement = replacementText(options);
  for (const part of slices) {
    if (from < part.from || to > part.from + part.text.length || from >= to) continue;
    re.lastIndex = from - part.from;
    const m = re.exec(part.text);
    if (!m || m.index + part.from !== from || re.lastIndex + part.from !== to) break;
    const insert = options.mode === "regex" ? expansion(m, replacement, MAX_INSERT + m[0].length) : replacement;
    const same = insert === m[0];
    if (!same && insert.length > MAX_INSERT) throw new Error(LIMIT_MESSAGE);
    return { matches: 1, skipped: 0, unchanged: Number(same), changes: same ? [] : [{ from, to, insert }] };
  }
  throw new Error("匹配已变化，请重新查找");
}

/** Each slice is an independent selected range. Anchors, lookaround and
 * prefix/suffix substitutions cannot inspect text outside that range. */
export function planReplacements(
  slices: Iterable<{ from: number; text: string }>, options: ReplaceOptions,
  limits = { changes: MAX_CHANGES, insert: MAX_INSERT },
): ReplacePlan {
  const re = buildReplaceRe(options.find, options.mode, options.caseSensitive, options);
  if ("error" in re) throw new Error(re.error);
  const replacement = replacementText(options);
  const out: ReplacePlan = { matches: 0, unchanged: 0, skipped: 0, changes: [] };
  let budget = limits.insert;
  let overflow = false;
  let last = -1;
  let lastEmpty: Replacement | undefined;
  for (const { from, text } of slices) {
    if (!Number.isSafeInteger(from) || from < 0 || from < last) throw new Error("选区已变化，请重新选择");
    last = from + text.length;
    for (const match of scanMatches(text, re)) {
      if (!match[0] && !options.allowEmpty) { out.skipped++; continue; }
      out.matches++;
      if (overflow) continue;
      const insert = options.mode === "regex" ? expansion(match, replacement, budget + match[0].length) : replacement;
      const start = from + match.index;
      // Adjacent selections can share a zero-width endpoint. Apply it once.
      if (!match[0] && lastEmpty?.from === start) {
        if (lastEmpty.insert !== insert) throw new Error("相邻选区边界的零宽替换互相冲突，请调整选区");
        out.matches--;
        continue;
      }
      if (!match[0]) lastEmpty = { from: start, to: start, insert };
      if (match[0] === insert) { out.unchanged++; continue; }
      if (out.changes.length >= limits.changes) {
        overflow = true;
        out.changes.length = 0;
        continue;
      }
      budget -= insert.length;
      if (budget < 0) throw new Error(LIMIT_MESSAGE);
      out.changes.push({ from: start, to: start + match[0].length, insert });
    }
  }
  if (overflow) throw new Error(`共 ${out.matches.toLocaleString()} 处匹配，改动超过 ${limits.changes.toLocaleString()} 处，请缩小范围`);
  return out;
}
