import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { pdfjsData } from "./scripts/pdfjs-data.mjs";
import { chatHtml } from "./server/t3/platform.ts";

// Direct Vitest runs bypass the package scripts but still fork a worker per file.
if (process.platform === "win32" && process.env.VITEST) createRequire(import.meta.url)("./scripts/node-test-windows.cjs");

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfjsData(), { name: "wink-chat", transformIndexHtml: (html) => chatHtml(html) }],
  build: {
    // Electron 43 ships Chromium 140; skip legacy transforms and the
    // modulepreload polyfill the packaged window does not need.
    target: "chrome140",
    modulePreload: { polyfill: false },
  },
  // iife workers inline their dynamic imports: the Map highlighter would carry every shiki grammar
  worker: { format: "es" },
  test: {
    environment: "node",
    include: [
      "server/**/*.test.ts",
      "shared/**/*.test.ts",
      "electron/**/*.test.mjs",
      "lab/t3/chat/*.test.tsx",
      "src/**/*.test.ts",
      "companion/**/*.test.ts",
      "scripts/**/*.test.mjs",
      "site/**/*.test.ts",
    ],
    setupFiles: ["server/testing/setup.ts"],
    // the suite spawns fake provider CLIs and a real harness server;
    // parallel files introduce load-sensitive flakes for no win
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // The editor imports its styles alongside its modules.
    server: { deps: { inline: ["monaco-editor-core"] } },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // IPv4 explicitly — a bare ::1 bind makes localhost a coin-flip for
    // clients that resolve IPv4 first
    host: "127.0.0.1",
    port: Number(process.env.OMB_UI_PORT) || 5199,
    // packager output lands inside the repo — its HTML files must never
    // trigger dev full-page reloads
    watch: {
      ignored: ["**/release/**", "**/build/**", "**/dist/**", "**/electron/resources/**"],
    },
    // the harness server owns every provider process; the app only ever
    // talks to /api — clients hold no transports
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.OMB_PORT || process.env.OGB_PORT || 8799}`,
        followRedirects: false,
        configure(proxy) {
          proxy.on("proxyReq", (request) => {
            request.removeHeader("authorization");
            if (process.env.OMB_COMMS_TOKEN) request.setHeader("authorization", `Bearer ${process.env.OMB_COMMS_TOKEN}`);
          });
        },
      },
    },
  },
});
