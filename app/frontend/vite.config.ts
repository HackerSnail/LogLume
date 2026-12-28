import { defineConfig } from "vite";

// Fixed dev port kept separate from NoteLume's 1420 so both apps can run at
// once. `strictPort` fails loudly rather than drifting to a port the Tauri
// config wouldn't know about.
export default defineConfig({
  clearScreen: false,
  plugins: [{
    // Use the actual production chunk graph so a transitive import or a
    // re-export cannot pull the editor into a read-only session unnoticed.
    name: "check-readonly-entry",
    apply: "build",
    generateBundle(_options, bundle) {
      const visited = new Set<string>();
      const visit = (file: string) => {
        if (visited.has(file)) return;
        visited.add(file);
        const chunk = bundle[file];
        if (chunk?.type !== "chunk") return;
        const editor = chunk.moduleIds.find(id => /\/(?:@codemirror|@lezer)\//.test(id));
        if (editor) this.error(`Read-only startup imports ${editor} via ${file}`);
        chunk.imports.forEach(visit);
      };
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "chunk" && chunk.isEntry) visit(chunk.fileName);
      }
    },
  }],
  server: {
    port: 1520,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    target: "es2021",
  },
});
