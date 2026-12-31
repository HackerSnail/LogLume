import { readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

// ArkWeb treats `resource://rawfile/` as an opaque origin and blocks CORS
// subresources (module scripts / stylesheets). After Vite writes its output,
// fold the single JS bundle and CSS into `harmony.html` and drop the separate
// asset files so the Web view makes zero subresource requests.
function inlineRawfileAssets(outDir: string): Plugin {
  return {
    name: "inline-rawfile-assets",
    apply: "build",
    closeBundle() {
      if (process.env.KEEP_HARMONY_ASSETS) return;
      const htmlPath = resolve(outDir, "harmony.html");
      let markup = readFileSync(htmlPath, "utf8");
      const assetsDir = resolve(outDir, "assets");
      const css = readFileSync(resolve(assetsDir, "harmony.css"), "utf8");
      const js = readFileSync(resolve(assetsDir, "harmony.js"), "utf8");
      markup = markup.replace(/<script type="module"[^>]*><\/script>/, "");
      markup = markup.replace(/<link rel="stylesheet"[^>]*>/g, "");
      // Function replacers avoid `$'`, `` $` `` and `$&` expansion inside minified JS.
      markup = markup.replace("</head>", () => `<style>${css}</style></head>`);
      markup = markup.replace(
        "</body>",
        () => `<script>${js.replace(/<\/script/gi, "<\\/script")}</script></body>`,
      );
      writeFileSync(htmlPath, markup, "utf8");
      unlinkSync(resolve(assetsDir, "harmony.css"));
      unlinkSync(resolve(assetsDir, "harmony.js"));
      try { rmdirSync(assetsDir); } catch { /* keep unexpected extra assets */ }
    },
  };
}

export default defineConfig({
  clearScreen: false,
  base: "./",
  build: {
    outDir: "../harmony/entry/src/main/resources/rawfile",
    emptyOutDir: true,
    target: "es2021",
    cssCodeSplit: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      input: "harmony.html",
      output: {
        format: "iife",
        inlineDynamicImports: true,
        entryFileNames: "assets/harmony.js",
        assetFileNames: (info) => info.name?.endsWith(".css")
          ? "assets/harmony.css" : "assets/[name][extname]",
      },
    },
  },
  plugins: [inlineRawfileAssets("../harmony/entry/src/main/resources/rawfile")],
});
