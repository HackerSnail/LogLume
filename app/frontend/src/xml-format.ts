import { SaxesParser } from "saxes";
import { formattedText, Layout, MAX_ISSUES, OUTPUT_GROWTH, SyntaxIssue, type FormatPlan } from "./format-plan";
import type { TextSlice } from "./text-job";

export type XmlCommand = "xml" | "xml-check";
type Tag = "start" | "end" | "empty" | "misc" | "cdata";
interface ElementState {
  start: number;
  child: boolean;
  mixed: boolean;
  preserve: boolean;
}

function parserIssue(text: string, position: number, detail: string): SyntaxIssue {
  const last = Math.min(text.length, Math.max(0, position - 1));
  const closing = /unexpected close tag|unmatched closing tag/.test(detail);
  const unclosed = /unclosed tag|unexpected end/.test(detail);
  const entity = /entity|character reference/.test(detail);
  const at = closing ? text.lastIndexOf("</", last) : entity ? text.lastIndexOf("&", last)
    : unclosed ? text.length : last;
  const message = closing ? "结束标签与当前元素不匹配"
    : unclosed ? "标签或标记没有闭合"
    : /duplicate attribute/.test(detail) ? "同一元素上有重复属性"
    : /unbound namespace/.test(detail) ? "命名空间前缀未声明"
    : /multiple roots|only one root/.test(detail) ? "只能有一个根元素"
    : /contain a root/.test(detail) ? "缺少根元素"
    : /undefined entity/.test(detail) ? "实体未定义或依赖外部声明，未加载外部资源"
    : entity ? "实体或字符引用无效"
    : /attribute/.test(detail) ? "请检查属性名、等号和引号"
    : /comment/.test(detail) ? "注释格式无效"
    : /outside of root/.test(detail) ? "根元素外不能有正文"
    : /declaration/.test(detail) ? "请检查 XML 声明"
    : "请检查此处的 XML 结构";
  return new SyntaxIssue(at < 0 ? last : at, message);
}

/** Accept simple general entities declared directly in the internal subset.
 * Retain references verbatim. No recursion, replacement text, external
 * subset, parameter entity, network or filesystem access is involved. */
function localNames(raw: string, entities: Record<string, string>): void {
  const literal = /<!ENTITY[\t\r\n ]+([^%\s<>"]+)[\t\r\n ]+(?:"[^"]*"|'[^']*')[\t\r\n ]*>/y;
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    const stop = c === '"' || c === "'" ? c : raw.startsWith("<!--", i) ? "-->" : raw.startsWith("<?", i) ? "?>" : "";
    if (stop) {
      const end = raw.indexOf(stop, i + 1);
      if (end === -1) return;
      i = end + stop.length;
      continue;
    }
    if (raw.startsWith("<!ENTITY", i)) {
      literal.lastIndex = i;
      const match = literal.exec(raw);
      if (match) {
        const name = match[1];
        if (!(name in entities)) entities[name] = `&${name};`;
        i = literal.lastIndex;
        continue;
      }
    }
    i++;
  }
}

/** Use the XML parser only for structure. Its decoded attributes and text
 * are not serialized back. The first pass marks mixed-content elements by
 * the offset of '<', one bit per code unit. The second emits whitespace
 * changes only for element-only parents with no preserved-space ancestor. */
function scan(text: string, inline?: Uint8Array, writer?: Layout): void {
  const parser = new SaxesParser({ xmlns: true });
  const stack: ElementState[] = [{ start: -1, mixed: false, child: false, preserve: false }];
  let last = text.startsWith("\uFEFF") ? 1 : 0;
  const token = (kind: Tag, end: number, space?: string) => {
    const start = text.indexOf("<", last);
    if (start < 0 || start >= end || text[end - 1] !== ">") {
      throw new SyntaxIssue(last, "无法准确定位 XML 标记，原文保持不变");
    }
    const parent = stack[stack.length - 1];
    const closing = kind === "end";
    // A space between e.g. <b>one</b> <i>two</i> may be a word separator.
    // Treat these siblings as mixed content, even with no other direct text.
    const gap = text.slice(last, start);
    const content = kind === "cdata" || /[^ \t\r\n]/.test(gap) ||
      (!parent.preserve && parent.start >= 0 && parent.child && !closing && gap.length > 0 && !/[\r\n]/.test(gap));
    if (content && parent.start >= 0 && inline) {
      inline[parent.start >>> 3] |= 1 << (parent.start & 7);
    }
    if (writer && !content && !parent.mixed && !parent.preserve &&
        (closing ? parent.child : parent.start >= 0 || parent.child)) {
      const level = stack.length - (closing ? 2 : 1);
      writer.edit(last, start, "\n" + "  ".repeat(level));
    }
    if (closing) stack.pop();
    else {
      parent.child = true;
      if ((kind === "start" || kind === "empty") && stack.length > 4096) {
        throw new SyntaxIssue(start, "XML 嵌套超过 4,096 层，请缩小选区");
      }
      if (kind === "start") {
        const mixed = parent.mixed || !!(inline && (inline[start >>> 3] & (1 << (start & 7))));
        const preserve = space === undefined ? parent.preserve : space !== "default";
        stack.push({ start, child: false, mixed, preserve });
      }
    }
    last = end;
  };

  parser.on("error", e => { throw parserIssue(text, parser.position, e.message); });
  parser.on("xmldecl", () => token("misc", parser.position));
  parser.on("doctype", raw => { localNames(raw, parser.ENTITIES); token("misc", parser.position); });
  parser.on("processinginstruction", () => token("misc", parser.position));
  // saxes emits comment after the final -- and before consuming >.
  parser.on("comment", () => token("misc", parser.position + 1));
  parser.on("opentag", tag => {
    token(tag.isSelfClosing ? "empty" : "start", parser.position, tag.attributes["xml:space"]?.value);
  });
  parser.on("closetag", tag => { if (!tag.isSelfClosing) token("end", parser.position); });
  parser.on("cdata", () => token("cdata", parser.position));
  parser.write(text).close();
}

export function xmlPlan(input: Iterable<TextSlice>, kind: XmlCommand, anchors: number[] = []): FormatPlan {
  const plan: FormatPlan = { records: 0, invalid: 0, issues: [], changes: [] };
  let writer = kind === "xml-check" ? undefined : new Layout(plan.changes, OUTPUT_GROWTH, [...anchors].sort((a, b) => a - b));
  let end = 0;
  for (const part of input) {
    if (!Number.isSafeInteger(part.from) || part.from < end) throw new Error("选区已变化，请重新选择");
    end = part.from + part.text.length;
    plan.records++;
    try {
      const inline = writer ? new Uint8Array(Math.ceil(part.text.length / 8)) : undefined;
      scan(part.text, inline);
      if (writer) {
        writer.begin(part);
        scan(part.text, inline, writer);
      }
    } catch (e) {
      if (!(e instanceof SyntaxIssue)) throw e;
      writer = undefined;
      plan.changes.length = 0;
      plan.invalid++;
      if (plan.issues.length < MAX_ISSUES) plan.issues.push({ at: part.from + e.at, message: e.message });
    }
  }
  writer?.flush();
  return plan;
}

export function xmlText(text: string, kind: XmlCommand) {
  try {
    const { issues, changes } = xmlPlan([{ from: 0, text }], kind);
    if (issues.length) {
      const { at, message } = issues[0];
      return { ok: false as const, error: `XML 无效，位置 ${at + 1}，${message}` };
    }
    return { ok: true as const, text: kind === "xml-check" ? "" : formattedText(text, changes) };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
}
