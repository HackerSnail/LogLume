//! Names, file associations and syntax manifest rules are used by the shell
//! even without an editor. Only the tokenizer types refer to CodeMirror.
import type { StreamParser, StringStream } from "@codemirror/language";
import type { SyntaxPlugin } from "./ipc";

/** The set of languages the status-bar switcher offers. */
export const AVAILABLE_MODES = [
  "auto",
  "plain",
  "log",
  "ini",
  "json",
  "c",
  "javascript",
  "jsx",
  "typescript",
  "tsx",
  "python",
  "php",
  "html",
  "vue",
  "svelte",
  "css",
  "scss",
  "sass",
  "less",
  "xml",
  "markdown",
  "sql",
  "rust",
  "java",
  "go",
  "csharp",
  "kotlin",
  "scala",
  "dart",
  "objectivec",
  "swift",
  "ruby",
  "lua",
  "perl",
  "haskell",
  "erlang",
  "r",
  "clojure",
  "protobuf",
  "cmake",
  "verilog",
  "vhdl",
  "graphql",
  "solidity",
  "dot",
  "gdscript",
  "godot",
  "liquid",
  "angular",
  "wast",
  "dockerfile",
  "gas",
  "ocaml",
  "fsharp",
  "sml",
  "coffeescript",
  "crystal",
  "d",
  "elm",
  "fortran",
  "groovy",
  "julia",
  "pascal",
  "puppet",
  "pug",
  "scheme",
  "tcl",
  "vb",
  "latex",
  "nginx",
  "webidl",
  "properties",
  "astro",
  "hcl",
  "zig",
  "yaml",
  "toml",
  "shell",
  "diff",
  "powershell",
] as const;
export type ModeChoice = (typeof AVAILABLE_MODES)[number];
/** Everything `resolveLanguage` accepts: built-ins plus `plugin:<id>`. */
export type ModeId = ModeChoice | `plugin:${string}`;

/** Dropdown text — mode ids stay stable, these are only what the user reads. */
export const MODE_LABELS: Record<ModeChoice, string> = {
  auto: "Auto",
  plain: "Plain Text",
  log: "Log",
  ini: "INI",
  json: "JSON",
  c: "C/C++",
  javascript: "JavaScript",
  jsx: "JSX",
  typescript: "TypeScript",
  tsx: "TSX",
  python: "Python",
  php: "PHP",
  html: "HTML",
  vue: "Vue",
  svelte: "Svelte",
  css: "CSS",
  scss: "SCSS",
  sass: "Sass",
  less: "Less",
  xml: "XML",
  markdown: "Markdown",
  sql: "SQL",
  rust: "Rust",
  java: "Java",
  go: "Go",
  csharp: "C#",
  kotlin: "Kotlin",
  scala: "Scala",
  dart: "Dart",
  objectivec: "Objective-C",
  swift: "Swift",
  ruby: "Ruby",
  lua: "Lua",
  perl: "Perl",
  haskell: "Haskell",
  erlang: "Erlang",
  r: "R",
  clojure: "Clojure",
  protobuf: "Protobuf",
  cmake: "CMake",
  verilog: "Verilog",
  vhdl: "VHDL",
  graphql: "GraphQL",
  solidity: "Solidity",
  dot: "Graphviz DOT",
  gdscript: "GDScript",
  godot: "Godot Resource",
  liquid: "Liquid",
  angular: "Angular",
  wast: "WebAssembly",
  dockerfile: "Dockerfile",
  gas: "GNU Assembly",
  ocaml: "OCaml",
  fsharp: "F#",
  sml: "Standard ML",
  coffeescript: "CoffeeScript",
  crystal: "Crystal",
  d: "D",
  elm: "Elm",
  fortran: "Fortran",
  groovy: "Groovy",
  julia: "Julia",
  pascal: "Pascal",
  puppet: "Puppet",
  pug: "Pug",
  scheme: "Scheme",
  tcl: "Tcl",
  vb: "Visual Basic",
  latex: "LaTeX",
  nginx: "Nginx",
  webidl: "WebIDL",
  properties: "Properties",
  astro: "Astro",
  hcl: "HCL / Terraform",
  zig: "Zig",
  yaml: "YAML",
  toml: "TOML",
  shell: "Shell",
  diff: "Diff",
  powershell: "PowerShell",
};

/** Extension (no dot, lowercased) → mode id. Absent = PlainText. */
const EXT_MODES: Record<string, ModeChoice> = {
  log: "log",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  json: "json",
  c: "c",
  h: "c",
  cpp: "c",
  cc: "c",
  cxx: "c",
  hpp: "c",
  hh: "c",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  pyw: "python",
  pyi: "python",
  php: "php",
  php3: "php",
  php4: "php",
  php5: "php",
  phtml: "php",
  html: "html",
  htm: "html",
  vue: "vue",
  svelte: "svelte",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  xml: "xml",
  xsd: "xml",
  xsl: "xml",
  svg: "xml",
  plist: "xml",
  resx: "xml",
  md: "markdown",
  markdown: "markdown",
  sql: "sql",
  rs: "rust",
  java: "java",
  go: "go",
  cs: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sc: "scala",
  dart: "dart",
  m: "objectivec",
  mm: "objectivec",
  swift: "swift",
  rb: "ruby",
  rake: "ruby",
  gemspec: "ruby",
  lua: "lua",
  pl: "perl",
  pm: "perl",
  hs: "haskell",
  lhs: "haskell",
  erl: "erlang",
  hrl: "erlang",
  r: "r",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  edn: "clojure",
  proto: "protobuf",
  cmake: "cmake",
  v: "verilog",
  sv: "verilog",
  svh: "verilog",
  vh: "verilog",
  vhd: "vhdl",
  vhdl: "vhdl",
  graphql: "graphql",
  gql: "graphql",
  graphqls: "graphql",
  sol: "solidity",
  dot: "dot",
  gv: "dot",
  gd: "gdscript",
  gdscript: "gdscript",
  tscn: "godot",
  tres: "godot",
  godot: "godot",
  liquid: "liquid",
  wat: "wast",
  wast: "wast",
  dockerfile: "dockerfile",
  s: "gas",
  asm: "gas",
  ml: "ocaml",
  mli: "ocaml",
  mll: "ocaml",
  mly: "ocaml",
  fs: "fsharp",
  fsi: "fsharp",
  fsx: "fsharp",
  sml: "sml",
  sig: "sml",
  coffee: "coffeescript",
  litcoffee: "coffeescript",
  cr: "crystal",
  d: "d",
  elm: "elm",
  f: "fortran",
  for: "fortran",
  f77: "fortran",
  f90: "fortran",
  f95: "fortran",
  f03: "fortran",
  f08: "fortran",
  groovy: "groovy",
  gradle: "groovy",
  jl: "julia",
  pas: "pascal",
  dpr: "pascal",
  lpr: "pascal",
  pp: "puppet",
  pug: "pug",
  jade: "pug",
  scm: "scheme",
  ss: "scheme",
  sls: "scheme",
  tcl: "tcl",
  vb: "vb",
  vbs: "vb",
  tex: "latex",
  sty: "latex",
  cls: "latex",
  nginx: "nginx",
  webidl: "webidl",
  properties: "properties",
  astro: "astro",
  hcl: "hcl",
  tf: "hcl",
  tfvars: "hcl",
  zig: "zig",
  zon: "zig",
  jsonc: "json",
  json5: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  diff: "diff",
  patch: "diff",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
};

/**
 * Synchronous extension → mode lookup (drives AUTO). Built-ins win over plugin
 * extensions; returns null for anything unknown, which the caller turns into
 * PlainText — never throws.
 */
export function modeIdForExt(ext: string): ModeChoice | null {
  const e = (ext ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXT_MODES, e) ? EXT_MODES[e] : null;
}

/** Whole-file names that do not carry a useful extension. */
const FILE_MODES: Record<string, ModeChoice> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  "cmakelists.txt": "cmake",
  "nginx.conf": "nginx",
  jenkinsfile: "groovy",
  gemfile: "ruby",
  rakefile: "ruby",
  vagrantfile: "ruby",
};

/** Extension-less files (`Dockerfile`, `CMakeLists.txt`, …) → mode id. */
export function modeIdForFile(path: string): ModeChoice | null {
  const base = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FILE_MODES, base)) return FILE_MODES[base];
  if (base.startsWith("dockerfile.")) return "dockerfile";
  return null;
}

function extOfPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** `id -> "plugin:<id>"` — the mode id space never collides with built-ins. */
export function pluginModeId(id: string): ModeId {
  return `plugin:${id}`;
}

interface PluginMode {
  label: string;
  parser: StreamParser<unknown>;
}

const pluginModes = new Map<string, PluginMode>();

export function pluginParser(mode: ModeId) {
  return pluginModes.get(mode)?.parser;
}

const pluginExts = new Map<string, string>(); // ext (lowercased) -> mode id

/**
 * Compile manifests from the shell into tokenizers, replacing any
 * previous set (a reload is a full swap). Rules that fail to compile as JS
 * regexes are dropped with a warning (Rust validated shape, not JS dialect).
 * Returns user-facing warning strings.
 */
export function registerPluginLanguages(plugins: SyntaxPlugin[]): string[] {
  pluginModes.clear();
  pluginExts.clear();
  const warnings: string[] = [];
  for (const p of plugins) {
    const parser = buildPluginParser(p, warnings);
    const id = pluginModeId(p.id);
    pluginModes.set(id, { label: p.name, parser });
    for (const ext of p.extensions) {
      const key = ext.toLowerCase();
      if (!pluginExts.has(key)) pluginExts.set(key, id); // first plugin wins
    }
  }
  return warnings;
}

/**
 * AUTO resolution over built-ins AND plugins: built-ins win so a plugin can
 * never hijack a language the app ships.
 */
export function autoModeId(ext: string): ModeId | null {
  return modeIdForExt(ext) ?? (pluginExts.get((ext ?? "").trim().toLowerCase()) as ModeId | undefined) ?? null;
}

/**
 * AUTO for a full path: whole-file names win, then the extension (built-ins
 * before plugin extensions).
 */
export function autoModeIdForPath(path: string): ModeId | null {
  return modeIdForFile(path) ?? autoModeId(extOfPath(path));
}

/** The stored preference and live parser differ for Auto and for missing
 * plugins. Keep the preference across temporary removal or invalid JSON. */
export function selectedSyntax(path: string, preference = "auto"): ModeId | null {
  if (preference === "auto") return autoModeIdForPath(path);
  if (preference === "plain") return null;
  if (pluginModes.has(preference)) return preference as ModeId;
  return AVAILABLE_MODES.find(m => m === preference) ?? null;
}

export function refreshSyntax(
  editor: { currentMode(): ModeId | null; setMode(mode: ModeId | null): void },
  path: string, preference?: string,
): boolean {
  const next = selectedSyntax(path, preference);
  // A parser may have changed while retaining its manifest id.
  if (editor.currentMode() === next && !next?.startsWith("plugin:")) return false;
  editor.setMode(next);
  return true;
}

/** Status-bar dropdown entries: built-ins first, then plugin modes. */
export function syntaxModes(): Array<{ id: ModeId; label: string }> {
  const builtin = AVAILABLE_MODES.map((id) => ({ id: id as ModeId, label: MODE_LABELS[id] }));
  const extra = [...pluginModes.entries()].map(([id, m]) => ({ id: id as ModeId, label: m.label }));
  return [...builtin, ...extra];
}

function buildPluginParser(
  p: SyntaxPlugin,
  warnings: string[],
): StreamParser<unknown> {
  // Sticky (`y`) regexes anchored at the stream position — `exec` on the full
  // line, advancing the stream manually when a rule matches.
  const rules: Array<{ re: RegExp; tag: string }> = [];
  p.rules.forEach((rule, i) => {
    try {
      rules.push({ re: new RegExp(rule.regex, "y"), tag: rule.tag });
    } catch {
      warnings.push(`语法插件「${p.name}」：第 ${i + 1} 条规则的正则无法编译，已跳过`);
    }
  });
  const keywords = new Set(p.keywords);
  const word = /[\p{L}\p{M}\p{N}_]+/uy;
  // Manifest keywords may include Chinese, a hyphen, or punctuation.
  // Check compound entries before consuming the first identifier.
  const compounds = new Map<string, string[]>();
  for (const keyword of keywords) {
    if (/^[\p{L}\p{M}\p{N}_]+$/u.test(keyword)) continue;
    const list = compounds.get(keyword[0]) ?? [];
    list.push(keyword);
    compounds.set(keyword[0], list);
  }
  for (const list of compounds.values()) list.sort((a, b) => b.length - a.length);
  const comment = p.lineComment;
  const token = (stream: StringStream): string | null => {
    if (stream.eatSpace()) return null;
    if (comment && stream.string.startsWith(comment, stream.pos)) {
      stream.skipToEnd();
      return "comment";
    }
    for (const rule of rules) {
      rule.re.lastIndex = stream.pos;
      const m = rule.re.exec(stream.string);
      if (m && m[0].length > 0) {
        stream.pos += m[0].length;
        return rule.tag;
      }
    }
    for (const keyword of compounds.get(stream.string[stream.pos]) ?? []) {
      if (!stream.string.startsWith(keyword, stream.pos)) continue;
      const end = stream.pos + keyword.length;
      word.lastIndex = end;
      if (/[\p{L}\p{M}\p{N}_]$/u.test(keyword) && word.test(stream.string)) continue;
      stream.pos = end;
      return "keyword";
    }
    word.lastIndex = stream.pos;
    const match = word.exec(stream.string);
    if (match) {
      stream.pos = word.lastIndex;
      return keywords.has(match[0]) ? "keyword" : null;
    }
    stream.pos += (stream.string.codePointAt(stream.pos) ?? 0) > 0xffff ? 2 : 1;
    return null;
  };
  return { token };
}
