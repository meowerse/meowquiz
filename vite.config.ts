import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [react()],
  // Synthetic sign-in exists only in the connected e2e build (tools/build-connected.ts); a literal
  // `false` lets the minifier delete it, and tools/check-no-synthetic.ts proves it per build.
  define: { __MQ_SYNTHETIC__: JSON.stringify(process.env["VITE_MQ_SYNTHETIC"] === "1") },
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        viewer: resolve(root, "viewer.html"),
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
