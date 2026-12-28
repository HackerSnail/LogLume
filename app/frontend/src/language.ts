//! CodeMirror syntax support for editable tabs. The shell uses syntax-catalog
//! for names, associations and plugin manifests before an editor is loaded.
//! Each optional grammar is imported on first use.
//!
//! Highlight colours: `log`/`ini` carry their own inline `streamHighlight`;
//! everything else only emits tags and is coloured by `defaultHighlightStyle`
//! (mounted with `fallback: true` in `editor.ts`), which is why adding a
//! language needs no new `HighlightStyle`.

import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  LanguageSupport,
  type StreamParser,
} from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { pluginParser, type ModeChoice, type ModeId } from "./syntax-catalog";
export { AVAILABLE_MODES, MODE_LABELS, autoModeId, autoModeIdForPath, modeIdForExt, modeIdForFile,
  pluginModeId, registerPluginLanguages, syntaxModes, type ModeChoice, type ModeId } from "./syntax-catalog";

/** Log-style highlighting: timestamps, levels, numbers, hex, strings. */
const logLanguage = StreamLanguage.define<{ inQuotes: boolean }>({
  startState: () => ({ inQuotes: false }),
  copyState: (s) => ({ inQuotes: s.inQuotes }),
  token(stream, state) {
    // Timestamp prefix only — consume just the timestamp, not the whole line,
    // so the level / numbers later on the same line still get coloured.
    if (
      stream.sol() &&
      stream.match(/^\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?\]?/)
    ) {
      return "className";
    }
    if (stream.eatSpace()) return null;
    if (state.inQuotes) {
      if (stream.match(/^[^"]*"?/)) {
        if (stream.string[stream.pos - 1] === '"') state.inQuotes = false;
      } else {
        stream.next();
      }
      return "string";
    }
    if (stream.match(/^"([^"]|"")*"/)) return "string";
    if (stream.eat('"')) {
      state.inQuotes = true;
      return "string";
    }
    if (stream.match(/^0[xX][0-9a-fA-F]+/)) return "number";
    if (stream.match(/^\w+/)) {
      const word = stream.current().toUpperCase();
      if (/^(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL)$/.test(word)) {
        return "keyword";
      }
      return null;
    }
    stream.next();
    return null;
  },
});

/** Minimal INI: `[sections]`, `key = value`, `#`/`;` comments. */
const iniLanguage = StreamLanguage.define({
  token(stream) {
    if (stream.sol()) {
      if (/^[#;]/.test(stream.string.slice(stream.pos))) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.match(/^\[[^\]]*\]/)) return "className";
      if (stream.match(/^[^=\s]+(?=\s*=)/)) return "propertyName";
    }
    if (stream.eatSpace()) return null;
    if (stream.eat("=")) return "operator";
    if (/[#;]/.test(stream.string[stream.pos])) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match(/^[^#;\s]+/)) return "string";
    stream.next();
    return null;
  },
});

/** Inline highlight style for the log / INI stream modes (no CSS needed). */
const streamHighlight = HighlightStyle.define([
  { tag: t.keyword, color: "#b25000", fontWeight: "bold" }, // log level
  { tag: t.className, color: "#708090" }, // timestamp / INI [section]
  { tag: t.number, color: "#1a6fb0" }, // number / hex
  { tag: t.string, color: "#0a7d33" }, // value / quoted string
  { tag: t.comment, color: "#8a8a8a", fontStyle: "italic" },
  { tag: t.propertyName, color: "#800080" }, // INI key
  { tag: t.operator, color: "#666" },
]);

const plugins = new WeakMap<StreamParser<unknown>, LanguageSupport>();
const loaded = new Map<ModeChoice, LanguageSupport | null>();
const inFlight = new Map<ModeChoice, Promise<LanguageSupport | null>>();

/**
 * Load (once) the language for a mode. `auto`/`plain`/null → null = PlainText.
 * Plugin tokenizers are wrapped on first use. Reloading a manifest replaces
 * its tokenizer and makes the old cached support eligible for collection.
 */
export async function resolveLanguage(mode: ModeId | null): Promise<LanguageSupport | null> {
  if (!mode || mode === "auto" || mode === "plain") return null;
  const plugin = pluginParser(mode);
  if (plugin) {
    let support = plugins.get(plugin);
    if (!support) {
      support = new LanguageSupport(StreamLanguage.define(plugin));
      plugins.set(plugin, support);
    }
    return support;
  }
  if (mode.startsWith("plugin:")) return null;
  const builtin = mode as ModeChoice;
  const done = loaded.get(builtin);
  if (done !== undefined) return done;
  let p = inFlight.get(builtin);
  if (!p) {
    p = loadLanguage(builtin).then((lang) => {
      loaded.set(builtin, lang);
      return lang;
    }).finally(() => inFlight.delete(builtin));
    inFlight.set(builtin, p);
  }
  return p;
}

async function loadLanguage(mode: ModeChoice): Promise<LanguageSupport | null> {
  switch (mode) {
    case "log":
      return new LanguageSupport(logLanguage, [syntaxHighlighting(streamHighlight)]);
    case "ini":
      return new LanguageSupport(iniLanguage, [syntaxHighlighting(streamHighlight)]);
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      return json();
    }
    case "c": {
      const { cpp } = await import("@codemirror/lang-cpp");
      return cpp();
    }
    case "javascript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript();
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ jsx: true });
    }
    case "typescript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true });
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true, jsx: true });
    }
    case "python": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "php": {
      const [{ php }, { htmlLanguage }] = await Promise.all([
        import("@codemirror/lang-php"),
        import("@codemirror/lang-html"),
      ]);
      return php({ baseLanguage: htmlLanguage });
    }
    case "html": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "vue": {
      const { vue } = await import("@codemirror/lang-vue");
      return vue();
    }
    case "svelte": {
      const { svelte } = await import("@replit/codemirror-lang-svelte");
      return svelte();
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "scss": {
      const { sass } = await import("@codemirror/lang-sass");
      return sass();
    }
    case "sass": {
      const { sass } = await import("@codemirror/lang-sass");
      return sass({ indented: true });
    }
    case "less": {
      const { less } = await import("@codemirror/lang-less");
      return less();
    }
    case "xml": {
      const { xml } = await import("@codemirror/lang-xml");
      return xml();
    }
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      return sql();
    }
    case "rust": {
      const { rust } = await import("@codemirror/lang-rust");
      return rust();
    }
    case "java": {
      const { java } = await import("@codemirror/lang-java");
      return java();
    }
    case "go":
      return streamMode(import("@codemirror/legacy-modes/mode/go"), "go");
    case "csharp":
    case "kotlin":
    case "scala":
    case "dart":
    case "objectivec":
      return clikeMode(mode);
    case "swift":
      return streamMode(import("@codemirror/legacy-modes/mode/swift"), "swift");
    case "ruby":
      return streamMode(import("@codemirror/legacy-modes/mode/ruby"), "ruby");
    case "lua":
      return streamMode(import("@codemirror/legacy-modes/mode/lua"), "lua");
    case "perl":
      return streamMode(import("@codemirror/legacy-modes/mode/perl"), "perl");
    case "haskell":
      return streamMode(import("@codemirror/legacy-modes/mode/haskell"), "haskell");
    case "erlang":
      return streamMode(import("@codemirror/legacy-modes/mode/erlang"), "erlang");
    case "r":
      return streamMode(import("@codemirror/legacy-modes/mode/r"), "r");
    case "clojure":
      return streamMode(import("@codemirror/legacy-modes/mode/clojure"), "clojure");
    case "protobuf":
      return streamMode(import("@codemirror/legacy-modes/mode/protobuf"), "protobuf");
    case "cmake":
      return streamMode(import("@codemirror/legacy-modes/mode/cmake"), "cmake");
    case "verilog":
      return streamMode(import("@codemirror/legacy-modes/mode/verilog"), "verilog");
    case "vhdl":
      return streamMode(import("@codemirror/legacy-modes/mode/vhdl"), "vhdl");
    case "graphql": {
      const { graphqlLanguageSupport } = await import("cm6-graphql");
      return graphqlLanguageSupport();
    }
    case "solidity": {
      const { solidity } = await import("@replit/codemirror-lang-solidity");
      return solidity;
    }
    case "dot": {
      const { dot } = await import("@viz-js/lang-dot");
      return dot();
    }
    case "gdscript": {
      const { simpleMode } = await import("@codemirror/legacy-modes/mode/simple-mode");
      const keywords =
        "if|elif|else|for|while|match|break|continue|pass|return|class|class_name|extends|is|in|as|self|super|signal|func|static|const|enum|var|breakpoint|preload|await|yield|assert|true|false|null|and|or|not|void|PI|TAU|INF|NAN";
      const types =
        "int|float|bool|String|StringName|NodePath|Vector2|Vector2i|Vector3|Vector3i|Vector4|Vector4i|Color|Dictionary|Array|PackedByteArray|PackedInt32Array|PackedInt64Array|PackedFloat32Array|PackedFloat64Array|PackedStringArray|PackedVector2Array|PackedVector3Array|PackedColorArray|Rect2|Rect2i|Transform2D|Transform3D|Basis|Quaternion|AABB|Plane|Callable|Signal|Object|RefCounted|Resource|Node|Node2D|Node3D|Control|CanvasItem|CanvasLayer|SceneTree|Window|Viewport|Camera2D|Camera3D|Sprite2D|Sprite3D|AnimatedSprite2D|CharacterBody2D|CharacterBody3D|RigidBody2D|RigidBody3D|StaticBody2D|StaticBody3D|Area2D|Area3D|CollisionShape2D|CollisionShape3D|RectangleShape2D|CircleShape2D|CapsuleShape2D|Label|Button|LineEdit|TextEdit|RichTextLabel|Texture2D|TextureRect|PackedScene|Timer|Tween|AudioStreamPlayer|AudioStreamPlayer2D|AudioStreamPlayer3D|AnimationPlayer|AnimationTree|TileMap|TileMapLayer|Input|InputEvent|OS|Engine|ProjectSettings|FileAccess|DirAccess|JSON|RandomNumberGenerator|HTTPRequest|HTTPClient|Thread|Mutex|Semaphore";
      const builtins =
        "print|printerr|printraw|print_debug|print_rich|printt|prints|printv|push_error|push_warning|str|int|float|bool|len|range|load|preload|instantiate|connect|emit_signal|call|call_deferred|get_node|get_parent|queue_free|randi|randf|randi_range|randf_range|rand_from_seed|clamp|clampi|clampf|lerp|lerpf|abs|absi|absf|min|mini|minf|max|maxi|maxf|round|roundi|floor|floori|ceil|ceili|sqrt|pow|sin|cos|tan|asin|acos|atan|atan2|deg_to_rad|rad_to_deg|wrapi|wrapf|snapped|snappedi|snappedf|sign|signi|signf|is_instance_valid|weakref|type_exists|is_instance_of|hash|instance_from_id|breakpoint";
      return new LanguageSupport(
        StreamLanguage.define(
          simpleMode({
            start: [
              { regex: /#[^\n]*/, token: "comment" },
              { regex: /[&^r]?"""/, token: "string", push: "tripleDouble" },
              { regex: /[&^r]?'''/, token: "string", push: "tripleSingle" },
              { regex: /[&^r]?"/, token: "string", push: "double" },
              { regex: /[&^r]?'/, token: "string", push: "single" },
              { regex: /@[A-Za-z_]\w*/, token: "meta" },
              { regex: /\$[A-Za-z0-9_\/%.]+/, token: "variableName" },
              { regex: /%[A-Za-z_]\w*/, token: "variableName" },
              { regex: /0[xX][0-9a-fA-F_]+/, token: "number" },
              { regex: /0[bB][01_]+/, token: "number" },
              { regex: /\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?/, token: "number" },
              { regex: new RegExp(`\\b(?:${keywords})\\b`), token: "keyword" },
              { regex: new RegExp(`\\b(?:${types})\\b`), token: "typeName" },
              { regex: new RegExp(`\\b(?:${builtins})\\b`), token: "variableName" },
              { regex: /\b[A-Za-z_]\w*(?=\s*\()/, token: "variableName" },
              { regex: /\b[A-Z][A-Za-z0-9_]*\b/, token: "typeName" },
              { regex: /[{}()[\]]/, token: "punctuation" },
              { regex: /[+\-*/%<>=!&|^~?:]/, token: "operator" },
              { regex: /\b[A-Za-z_]\w*/, token: null },
            ],
            double: [
              { regex: /[^"\\]+/, token: "string" },
              { regex: /\\./, token: "string" },
              { regex: /"/, token: "string", pop: true },
            ],
            single: [
              { regex: /[^'\\]+/, token: "string" },
              { regex: /\\./, token: "string" },
              { regex: /'/, token: "string", pop: true },
            ],
            tripleDouble: [
              { regex: /"""/, token: "string", pop: true },
              { regex: /[^"]+/, token: "string" },
              { regex: /"+/, token: "string" },
            ],
            tripleSingle: [
              { regex: /'''/, token: "string", pop: true },
              { regex: /[^']+/, token: "string" },
              { regex: /'+/, token: "string" },
            ],
          }),
        ),
      );
    }
    case "liquid": {
      const { liquid } = await import("@codemirror/lang-liquid");
      return liquid();
    }
    case "angular": {
      const { angular } = await import("@codemirror/lang-angular");
      return angular();
    }
    case "wast": {
      const { wast } = await import("@codemirror/lang-wast");
      return wast();
    }
    case "dockerfile":
      return streamMode(import("@codemirror/legacy-modes/mode/dockerfile"), "dockerFile");
    case "gas":
      return streamMode(import("@codemirror/legacy-modes/mode/gas"), "gas");
    case "ocaml":
      return streamMode(import("@codemirror/legacy-modes/mode/mllike"), "oCaml");
    case "fsharp":
      return streamMode(import("@codemirror/legacy-modes/mode/mllike"), "fSharp");
    case "sml":
      return streamMode(import("@codemirror/legacy-modes/mode/mllike"), "sml");
    case "coffeescript":
      return streamMode(import("@codemirror/legacy-modes/mode/coffeescript"), "coffeeScript");
    case "crystal":
      return streamMode(import("@codemirror/legacy-modes/mode/crystal"), "crystal");
    case "d":
      return streamMode(import("@codemirror/legacy-modes/mode/d"), "d");
    case "elm":
      return streamMode(import("@codemirror/legacy-modes/mode/elm"), "elm");
    case "fortran":
      return streamMode(import("@codemirror/legacy-modes/mode/fortran"), "fortran");
    case "groovy":
      return streamMode(import("@codemirror/legacy-modes/mode/groovy"), "groovy");
    case "julia":
      return streamMode(import("@codemirror/legacy-modes/mode/julia"), "julia");
    case "pascal":
      return streamMode(import("@codemirror/legacy-modes/mode/pascal"), "pascal");
    case "puppet":
      return streamMode(import("@codemirror/legacy-modes/mode/puppet"), "puppet");
    case "pug":
      return streamMode(import("@codemirror/legacy-modes/mode/pug"), "pug");
    case "scheme":
      return streamMode(import("@codemirror/legacy-modes/mode/scheme"), "scheme");
    case "tcl":
      return streamMode(import("@codemirror/legacy-modes/mode/tcl"), "tcl");
    case "vb":
      return streamMode(import("@codemirror/legacy-modes/mode/vb"), "vb");
    case "latex":
      return streamMode(import("@codemirror/legacy-modes/mode/stex"), "stex");
    case "nginx":
      return streamMode(import("@codemirror/legacy-modes/mode/nginx"), "nginx");
    case "webidl":
      return streamMode(import("@codemirror/legacy-modes/mode/webidl"), "webIDL");
    case "properties":
      return streamMode(import("@codemirror/legacy-modes/mode/properties"), "properties");
    case "godot": {
      const { simpleMode } = await import("@codemirror/legacy-modes/mode/simple-mode");
      const types =
        "Vector2|Vector2i|Vector3|Vector3i|Vector4|Vector4i|Color|Rect2|Rect2i|Transform2D|Transform3D|Basis|Quaternion|AABB|Plane|NodePath|PackedVector2Array|PackedVector3Array|PackedColorArray|PackedByteArray|PackedInt32Array|PackedInt64Array|PackedFloat32Array|PackedFloat64Array|PackedStringArray";
      return new LanguageSupport(
        StreamLanguage.define(
          simpleMode({
            start: [
              { regex: /[;#][^\n]*/, token: "comment" },
              { regex: /\[[A-Za-z_]\w*/, token: "className" },
              { regex: /[A-Za-z_][\w/]*(?=\s*=)/, token: "propertyName" },
              { regex: /[&^]?"/, token: "string", push: "double" },
              { regex: /\b(?:true|false|null)\b/, token: "atom" },
              { regex: new RegExp(`\\b(?:${types})\\b`), token: "typeName" },
              { regex: /\b(?:ExtResource|SubResource)\b/, token: "variableName" },
              { regex: /-?\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?/, token: "number" },
              { regex: /[{}()[\]]/, token: "punctuation" },
              { regex: /[=,:]/, token: "operator" },
              { regex: /\b[A-Za-z_]\w*/, token: null },
            ],
            double: [
              { regex: /[^"\\]+/, token: "string" },
              { regex: /\\./, token: "string" },
              { regex: /"/, token: "string", pop: true },
            ],
          }),
        ),
      );
    }
    case "astro":
      return astroMode();
    case "hcl":
      return hclMode();
    case "zig":
      return zigMode();
    case "yaml":
      return streamMode(import("@codemirror/legacy-modes/mode/yaml"), "yaml");
    case "toml":
      return streamMode(import("@codemirror/legacy-modes/mode/toml"), "toml");
    case "shell":
      return streamMode(import("@codemirror/legacy-modes/mode/shell"), "shell");
    case "diff":
      return streamMode(import("@codemirror/legacy-modes/mode/diff"), "diff");
    case "powershell":
      return streamMode(import("@codemirror/legacy-modes/mode/powershell"), "powerShell");
    default:
      return null;
  }
}

/** Wrap a CodeMirror 5 style stream parser (`@codemirror/legacy-modes`). */
async function streamMode(
  mod: Promise<Record<string, unknown>>,
  exportName: string,
): Promise<LanguageSupport> {
  const spec = (await mod)[exportName] as StreamParser<unknown>;
  return new LanguageSupport(StreamLanguage.define(spec));
}
/** Legacy `clike` packs several C-family dialects behind one module. */
const CLIKE_EXPORTS: Partial<Record<ModeChoice, string>> = {
  csharp: "csharp",
  kotlin: "kotlin",
  scala: "scala",
  dart: "dart",
  objectivec: "objectiveC",
};

async function clikeMode(mode: ModeChoice): Promise<LanguageSupport> {
  const mod = await import("@codemirror/legacy-modes/mode/clike");
  const spec = (mod as unknown as Record<string, StreamParser<unknown>>)[
    CLIKE_EXPORTS[mode]!
  ];
  return new LanguageSupport(StreamLanguage.define(spec));
}
/** Astro: `---` frontmatter (TS/JS), HTML template, `{}` expressions. */
async function astroMode(): Promise<LanguageSupport> {
  const { simpleMode } = await import("@codemirror/legacy-modes/mode/simple-mode");
  const jsKeywords =
    "abstract|as|async|await|break|case|catch|class|const|continue|debugger|declare|default|delete|do|else|enum|export|extends|false|finally|for|from|function|get|if|implements|import|in|instanceof|interface|let|new|null|of|private|protected|public|readonly|return|satisfies|set|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|with|yield";
  const keywordRe = new RegExp(`\\b(?:${jsKeywords})\\b`);
  const jsRules = (popBrace: boolean) => [
    { regex: /\/\/[^\n]*/, token: "comment" },
    { regex: /\/\*/, token: "comment", push: "blockComment" },
    { regex: /`(?:[^`\\]|\\.)*`/, token: "string" },
    { regex: /"(?:[^"\\]|\\.)*"/, token: "string" },
    { regex: /'(?:[^'\\]|\\.)*'/, token: "string" },
    { regex: keywordRe, token: "keyword" },
    { regex: /\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, token: "number" },
    { regex: /{/, token: "punctuation", push: "expr" },
    ...(popBrace
      ? [{ regex: /}/, token: "punctuation", pop: true }]
      : [{ regex: /}/, token: "punctuation" }]),
    { regex: /[{}[\]()]/, token: "punctuation" },
    { regex: /\b[A-Za-z_$][\w$]*(?=\s*\()/, token: "variableName" },
    { regex: /\b[A-Za-z_$][\w$]*/, token: null },
    { regex: /[+\-*/%<>=!&|^~?:;,.]+/, token: "operator" },
  ];
  return new LanguageSupport(
    StreamLanguage.define(
      simpleMode({
        start: [
          { regex: /^---\s*$/, sol: true, token: "punctuation", push: "frontmatter" },
          { regex: /<!--/, token: "comment", push: "htmlComment" },
          { regex: /<\/?[A-Za-z][\w.:-]*/, token: "tag", push: "tag" },
          { regex: /{/, token: "punctuation", push: "expr" },
          { regex: /[^<{]+/, token: null },
          { regex: /</, token: "punctuation" },
        ],
        frontmatter: [
          { regex: /^---\s*$/, sol: true, token: "punctuation", pop: true },
          ...jsRules(false),
        ],
        expr: jsRules(true),
        tag: [
          { regex: /\/?>/, token: "punctuation", pop: true },
          { regex: /[A-Za-z_:][\w:.-]*(?=\s*=)/, token: "attribute" },
          { regex: /[A-Za-z_:][\w:.-]*/, token: "attribute" },
          { regex: /=/, token: "operator" },
          { regex: /"/, token: "string", push: "attrDouble" },
          { regex: /'/, token: "string", push: "attrSingle" },
          { regex: /{/, token: "punctuation", push: "expr" },
          { regex: /\s+/, token: null },
          { regex: /[^\s>"'{]+/, token: "attribute" },
        ],
        attrDouble: [
          { regex: /[^"]+/, token: "string" },
          { regex: /"/, token: "string", pop: true },
        ],
        attrSingle: [
          { regex: /[^']+/, token: "string" },
          { regex: /'/, token: "string", pop: true },
        ],
        htmlComment: [
          { regex: /-->/, token: "comment", pop: true },
          { regex: /[^-]+/, token: "comment" },
          { regex: /-/, token: "comment" },
        ],
        blockComment: [
          { regex: /\*\//, token: "comment", pop: true },
          { regex: /[^*]+/, token: "comment" },
          { regex: /\*/, token: "comment" },
        ],
      }),
    ),
  );
}

/** HCL / Terraform: blocks, labels, `key = value`, strings, `${}` interpolation. */
async function hclMode(): Promise<LanguageSupport> {
  const { simpleMode } = await import("@codemirror/legacy-modes/mode/simple-mode");
  const keywords =
    "resource|data|variable|output|module|provider|terraform|locals|dynamic|for_each|count|depends_on|lifecycle|provisioner|connection|backend|required_providers|required_version|source|version|content|when|true|false|null|if|for|in|else|endif|endfor";
  const types = "string|number|bool|list|map|set|tuple|object|any|optional";
  const builtins =
    "var|local|module|data|each|count|path|terraform|self|jsonencode|jsondecode|file|templatefile|lookup|merge|concat|length|toset|tolist|tomap|tostring|tonumber|tobool|try|can|coalesce|format|formatlist|join|split|replace|regex|regexall|upper|lower|trim|trimspace|trimprefix|trimsuffix|sensitive|nonsensitive|timestamp|uuid|base64encode|base64decode|cidrsubnet|cidrhost|flatten|distinct|keys|values|zipmap|contains|startswith|endswith";
  return new LanguageSupport(
    StreamLanguage.define(
      simpleMode({
        start: [
          { regex: /#[^\n]*/, token: "comment" },
          { regex: /\/\/[^\n]*/, token: "comment" },
          { regex: /\/\*/, token: "comment", push: "blockComment" },
          { regex: /"/, token: "string", push: "double" },
          { regex: /<<-?[A-Za-z_]\w*/, token: "string", push: "heredoc" },
          { regex: new RegExp(`\\b(?:${keywords})\\b`), token: "keyword" },
          { regex: new RegExp(`\\b(?:${types})\\b`), token: "typeName" },
          { regex: new RegExp(`\\b(?:${builtins})\\b`), token: "variableName" },
          { regex: /\b[A-Za-z_][\w-]*(?=\s*=)/, token: "propertyName" },
          { regex: /\b[A-Za-z_][\w-]*/, token: null },
          { regex: /\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/, token: "number" },
          { regex: /[{}[\]()]/, token: "punctuation" },
          { regex: /[=,:.]/, token: "operator" },
          { regex: /[+\-*/%<>=!&|?]+/, token: "operator" },
        ],
        double: [
          { regex: /[^"\\$]+/, token: "string" },
          { regex: /\\./, token: "string" },
          { regex: /\$\{/, token: "string", push: "interp" },
          { regex: /"/, token: "string", pop: true },
        ],
        interp: [
          { regex: /}/, token: "punctuation", pop: true },
          { regex: /{/, token: "punctuation", push: "interp" },
          { regex: /"(?:[^"\\]|\\.)*"/, token: "string" },
          { regex: new RegExp(`\\b(?:${builtins})\\b`), token: "variableName" },
          {
            regex: /\b(?:var|local|module|data|each|count|path|terraform|self|true|false|null|if|for|in)\b/,
            token: "keyword",
          },
          { regex: /\b[A-Za-z_]\w*/, token: null },
          { regex: /\d[\d_]*(?:\.\d+)?/, token: "number" },
          { regex: /[{}[\]()]/, token: "punctuation" },
          { regex: /[=,:.]/, token: "operator" },
        ],
        heredoc: [
          { regex: /^[A-Za-z_]\w*\s*$/, sol: true, token: "string", pop: true },
          { regex: /[^\n]+/, token: "string" },
        ],
        blockComment: [
          { regex: /\*\//, token: "comment", pop: true },
          { regex: /[^*]+/, token: "comment" },
          { regex: /\*/, token: "comment" },
        ],
      }),
    ),
  );
}

/** Zig: keywords, primitive types, `@builtins`, error sets, multiline strings. */
async function zigMode(): Promise<LanguageSupport> {
  const { simpleMode } = await import("@codemirror/legacy-modes/mode/simple-mode");
  const keywords =
    "const|var|fn|pub|export|extern|inline|noinline|comptime|usingnamespace|struct|enum|union|opaque|error|test|if|else|switch|while|for|break|continue|return|defer|errdefer|try|catch|orelse|unreachable|async|await|suspend|resume|nosuspend|asm|volatile|linksection|threadlocal|anytype|anyframe|align|packed|callconv|noalias|and|or|not|undefined|null|true|false";
  const types =
    "bool|void|noreturn|type|anyerror|comptime_int|comptime_float|i8|i16|i32|i64|i128|u8|u16|u32|u64|u128|isize|usize|f16|f32|f64|f80|f128|c_char|c_short|c_ushort|c_int|c_uint|c_long|c_ulong|c_longlong|c_ulonglong|c_longdouble";
  return new LanguageSupport(
    StreamLanguage.define(
      simpleMode({
        start: [
          { regex: /\/\/[^\n]*/, token: "comment" },
          { regex: /\\\\[^\n]*/, token: "string" },
          { regex: /"(?:[^"\\]|\\.)*"/, token: "string" },
          { regex: /'(?:[^'\\]|\\.)*'/, token: "string" },
          { regex: /@"[^"]*"/, token: "variableName" },
          { regex: /@[A-Za-z_]\w*/, token: "variableName" },
          { regex: /error\{[^}]*\}/, token: "typeName" },
          { regex: new RegExp(`\\b(?:${keywords})\\b`), token: "keyword" },
          { regex: new RegExp(`\\b(?:${types})\\b`), token: "typeName" },
          { regex: /\b0[xX][0-9a-fA-F_]+/, token: "number" },
          { regex: /\b0[oO][0-7_]+/, token: "number" },
          { regex: /\b0[bB][01_]+/, token: "number" },
          { regex: /\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?/, token: "number" },
          { regex: /[{}[\]()]/, token: "punctuation" },
          { regex: /[+\-*/%<>=!&|^~?:.]+/, token: "operator" },
          { regex: /\b[A-Za-z_]\w*/, token: null },
        ],
      }),
    ),
  );
}
