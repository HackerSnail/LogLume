//! Single-line outlines. These rules recognize common declarations without
//! executing code, requiring a parser, or flattening a CodeMirror document.
export interface SymbolPattern {
  /** First capture is the name. Expressions are stateless and anchored. */
  re: RegExp;
  kind: "function" | "class" | "heading";
}

export interface SymbolItem {
  name: string;
  line: number;
  kind: SymbolPattern["kind"];
}

const fn = (re: RegExp): SymbolPattern => ({ re, kind: "function" });
const type = (re: RegExp): SymbolPattern => ({ re, kind: "class" });
const heading = (re: RegExp): SymbolPattern => ({ re, kind: "heading" });
const script = [
  fn(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function(?:\s*\*\s*|\s+)([$_\p{ID_Start}][$\p{ID_Continue}]*)/u),
  fn(/^(?:export\s+)?(?:const|let|var)\s+([$_\p{ID_Start}][$\p{ID_Continue}]*)\s*=\s*(?:async\s+)?(?:function\b|\(|[\w$]+\s*=>)/u),
  type(/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\s+([$_\p{ID_Start}][$\p{ID_Continue}]*)/u),
];
const sections = [heading(/^\[\[?(.+?)\]\]?\s*(?:[#;].*)?$/)];
const jvm = [type(/^(?:(?:public|private|protected|internal|abstract|static|final|sealed|partial)\s+)*(?:class|interface|record|enum|struct)\s+([$\p{ID_Start}_][$\p{ID_Continue}]*)/u)];

export const SYMBOL_PATTERNS: Record<string, SymbolPattern[]> = {
  javascript: script, typescript: script, jsx: script, tsx: script, vue: script, svelte: script,
  python: [
    fn(/^(?:async\s+)?def\s+([_\p{ID_Start}]\p{ID_Continue}*)/u),
    type(/^class\s+([_\p{ID_Start}]\p{ID_Continue}*)/u),
  ],
  rust: [
    fn(/^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+([_\p{ID_Start}]\p{ID_Continue}*)/u),
    type(/^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod|union)\s+([_\p{ID_Start}]\p{ID_Continue}*)/u),
  ],
  java: jvm, csharp: jvm,
  c: [
    type(/^(?:typedef\s+)?(?:class|struct|union|enum(?:\s+class)?|namespace)\s+([\w:]+)\s*(?:\{|:|$)/),
    fn(/^#\s*define\s+(\w+)\(/),
  ],
  go: [
    fn(/^func\s+(?:\([^)]*\)\s*)?([_\p{ID_Start}]\p{ID_Continue}*)/u),
    type(/^type\s+([_\p{ID_Start}]\p{ID_Continue}*)\s+(?:interface|struct)\b/u),
  ],
  kotlin: [
    fn(/^(?:(?:public|private|internal|override|suspend|inline|open)\s+)*fun\s+(?:<[^>]+>\s+)?([\w.]+)\s*\(/),
    type(/^(?:(?:public|private|internal|sealed|data|enum|abstract|open)\s+)*(?:class|interface|object)\s+(\w+)/),
  ],
  php: [
    fn(/^(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)/i),
    type(/^(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+(\w+)/i),
  ],
  markdown: [heading(/^#{1,6}\s+(.+)/)],
  ini: sections, toml: sections,
  sql: [type(/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW|FUNCTION|PROCEDURE|TRIGGER|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(;]+)/i)],
  shell: [fn(/^function\s+([\w.-]+)/), fn(/^([\w.-]+)\s*\(\s*\)\s*(?:\{|$)/)],
  powershell: [fn(/^(?:function|filter|workflow)\s+([\w:.-]+)/i), type(/^(?:class|enum)\s+(\w+)/i)],
  lua: [fn(/^(?:local\s+)?function\s+([\w.:]+)\s*\(/)],
  verilog: [type(/^(?:module|interface|package|program)\s+(?:automatic\s+)?([\w$]+)/)],
  cmake: [fn(/^(?:function|macro)\s*\(\s*([\w.-]+)/i)],
};

/** Split a C-family signature at the first parenthesis. Keep the type side
 * separate so repeated whitespace cannot create ambiguous nested matches. */
function method(text: string, line: number): SymbolItem | undefined {
  const open = text.indexOf("(");
  if (open <= 0) return;
  const prefix = text.slice(0, open).trimEnd();
  if (/^(?:if|for|while|switch|catch|return|throw|new|delete|using|else|case|sizeof|static_assert)\b/.test(prefix) ||
      /[=;{}!+/%|"']/.test(prefix)) return;
  let start = prefix.length;
  while (start && !/[\s*&]/.test(prefix[start - 1])) start--;
  const name = prefix.slice(start);
  if ((!start && !name.includes("::")) || !/^(?:[\w$~]+::)*[\w$~]+$/.test(name)) return;
  const tail = text.slice(open + 1).split("//", 1)[0].trimEnd();
  if (tail.endsWith(";") || (!tail.includes("{") && tail && !/\)\s*(?:const|override|noexcept|final)?$/.test(tail))) return;
  return { name, line, kind: "function" };
}

export function symbolReader(mode: string | null) {
  const patterns = mode && Object.prototype.hasOwnProperty.call(SYMBOL_PATTERNS, mode) ? SYMBOL_PATTERNS[mode] : null;
  if (!patterns) return;
  let fence = "";
  return (raw: string, line: number): SymbolItem | undefined => {
    const text = raw.slice(0, 4096).trim();
    if (!text) return;
    if (mode === "markdown") {
      const marker = /^(`{3,}|~{3,})/.exec(text)?.[0];
      if (fence) {
        if (marker?.startsWith(fence) && marker.length === text.length) fence = "";
        return;
      }
      if (marker) { fence = marker; return; }
      if (/^(?:    |\t)/.test(raw)) return;
    }
    for (const pattern of patterns) {
      const match = pattern.re.exec(text);
      if (match) {
        const name = match[1].trim();
        if (name) return { name, line, kind: pattern.kind };
      }
    }
    if (mode === "c" || mode === "java" || mode === "csharp") return method(text, line);
  };
}

export function extractSymbols(
  lines: Iterable<{ n: number; text: string }>, mode: string | null,
): SymbolItem[] {
  const read = symbolReader(mode);
  const out: SymbolItem[] = [];
  if (read) for (const { n, text } of lines) {
    const item = read(text, n);
    if (item) out.push(item);
  }
  return out;
}
