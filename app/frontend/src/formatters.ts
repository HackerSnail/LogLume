//! String helpers for callers that do not use the editor's background jobs.
import { jsonText } from "./json-format";
import { xmlText } from "./xml-format";
export { formatSql } from "./sql-format";

export type FormatResult = { ok: true; text: string } | { ok: false; error: string };

export function formatJson(text: string): FormatResult { return jsonText(text, "json"); }
export function minifyJson(text: string): FormatResult { return jsonText(text, "json-min"); }
export function validateXml(text: string): FormatResult { return xmlText(text, "xml-check"); }
export function formatXml(text: string): FormatResult { return xmlText(text, "xml"); }
