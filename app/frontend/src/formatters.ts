//! String helpers for callers that do not use the editor's background jobs.
export type FormatResult = { ok: true; text: string } | { ok: false; error: string };

const ok = (text: string): FormatResult => ({ ok: true, text });
const err = (error: string): FormatResult => ({ ok: false, error });

// ---- JSON ---------------------------------------------------------------------

import { jsonText } from "./json-format";

export function formatJson(text: string): FormatResult {
  return jsonText(text, "json");
}

export function minifyJson(text: string): FormatResult {
  return jsonText(text, "json-min");
}

// ---- XML ----------------------------------------------------------------------

/** Escape for element text / attribute values. */
function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function xmlAttrEscape(s: string): string {
  return xmlEscape(s).replace(/"/g, "&quot;");
}

function serializeNode(node: Node, indent: string, out: string[]): void {
  const pad = `${indent}  `;
  switch (node.nodeType) {
    case Node.ELEMENT_NODE: {
      const el = node as Element;
      const attrs = [...el.attributes].map((a) => ` ${a.name}="${xmlAttrEscape(a.value)}"`).join("");
      const children = [...el.childNodes].filter(
        (c) => !(c.nodeType === Node.TEXT_NODE && c.textContent?.trim() === ""),
      );
      const name = el.nodeName;
      if (children.length === 0) {
        out.push(`${indent}<${name}${attrs}/>\n`);
        return;
      }
      // A single text child stays inline: <tag>text</tag>.
      if (children.length === 1 && children[0].nodeType === Node.TEXT_NODE) {
        out.push(
          `${indent}<${name}${attrs}>${xmlEscape((children[0].textContent ?? "").trim())}</${name}>\n`,
        );
        return;
      }
      out.push(`${indent}<${name}${attrs}>\n`);
      for (const c of children) serializeNode(c, pad, out);
      out.push(`${indent}</${name}>\n`);
      return;
    }
    case Node.TEXT_NODE:
      out.push(`${indent}${xmlEscape(node.textContent?.trim() ?? "")}\n`);
      return;
    case Node.COMMENT_NODE:
      out.push(`${indent}<!--${node.textContent ?? ""}-->\n`);
      return;
    case Node.CDATA_SECTION_NODE:
      out.push(`${indent}<![CDATA[${node.textContent ?? ""}]]>\n`);
      return;
    case Node.PROCESSING_INSTRUCTION_NODE:
      out.push(`${indent}<?${(node as ProcessingInstruction).target} ${node.textContent ?? ""}?>\n`);
      return;
    case Node.DOCUMENT_TYPE_NODE:
      out.push(`${indent}<!DOCTYPE ${node.nodeName}>\n`);
      return;
    default:
      return;
  }
}

export function validateXml(text: string): FormatResult {
  if (typeof DOMParser === "undefined") return err("当前环境无 DOMParser");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const bad = doc.querySelector("parsererror");
  if (bad) return err(`XML 无效：${bad.textContent?.trim() ?? "解析失败"}`);
  return ok("");
}

export function formatXml(text: string): FormatResult {
  const v = validateXml(text);
  if (!v.ok) return v;
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const out: string[] = [];
  for (const child of [...doc.childNodes]) serializeNode(child, "", out);
  return ok(out.join("").trimEnd());
}

export { formatSql } from "./sql-format";
