import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./src/vitest.setup.ts"],
    environmentOptions: {
      jsdom: {
        // jsdom's default about:blank origin disables localStorage. The UI
        // tests intentionally cover persistence and failure recovery paths.
        url: "http://localhost",
      },
    },
  },
});
