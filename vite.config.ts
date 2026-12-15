import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [react()],
  // Synthetic sign-in exists only in the connected e2e build (tools/build-connected.ts); a literal
  // `false` lets the minifier delete it, and tools/check-no-synthetic.ts proves it per build.
  // Connected mode (rooms, sign-in, connected display) is OFF unless VITE_MQ_CONNECTED=1; off, the
  // minifier drops every connected path and /viewer is always the local projector.
  define: {
    __MQ_SYNTHETIC__: JSON.stringify(process.env["VITE_MQ_SYNTHETIC"] === "1"),
    __MQ_ARENA__: JSON.stringify(
      process.env["VITE_MQ_CONNECTED"] === "1" && process.env["VITE_MQ_ARENA"] === "1",
    ),
    __MQ_CONNECTED__: JSON.stringify(process.env["VITE_MQ_CONNECTED"] === "1"),
    // Cloud library UI + client engine: OFF unless VITE_MQ_LIBRARY=1 (default OFF; the production
    // guard fails the build if /api/library or /api/auth strings ship while it is off).
    __MQ_PUBLIC__: JSON.stringify(
      process.env["VITE_MQ_LIBRARY"] === "1" &&
        process.env["VITE_MQ_TEXT_ONLY"] !== "1" &&
        process.env["VITE_MQ_PUBLIC"] === "1",
    ),
    __MQ_LIBRARY__: JSON.stringify(process.env["VITE_MQ_LIBRARY"] === "1"),
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        viewer: resolve(root, "viewer.html"),
        // /remote: the connected host's control page, the same app bundle. Not emitted when off.
        ...(process.env["VITE_MQ_CONNECTED"] === "1"
          ? { remote: resolve(root, "remote.html") }
          : {}),
      },
    },
  },
  server: { port: 5173 },
  preview: { port: 4173, host: "127.0.0.1" },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
  lint: {
    ignorePatterns: [
      "dist/**",
      "node_modules/**",
      "src-tauri/target/**",
      "src-tauri/gen/**",
      "playwright-report/**",
      "test-results/**",
      "coverage/**",
    ],
    categories: { correctness: "error", suspicious: "error" },
    rules: {
      "no-explicit-any": "error",
      "no-floating-promises": "error",
      "no-misused-promises": "error",
      "no-unsafe-assignment": "error",
      "no-unsafe-call": "error",
      "no-unsafe-member-access": "error",
      "no-unsafe-return": "error",
      "no-non-null-assertion": "error",
      "no-console": "error",
      eqeqeq: "error",
      "no-var": "error",
      "prefer-const": "error",
    },
    overrides: [
      {
        files: ["tools/**/*.ts", "scripts/**/*.mjs"],
        rules: { "no-console": "off" },
      },
    ],
  },
  fmt: {
    semi: true,
    singleQuote: false,
    printWidth: 100,
    trailingComma: "all",
  },
});
