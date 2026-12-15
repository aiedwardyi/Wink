import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  cacheDir: ".omb-scratch/T3-DISPLAY-1214.vite",
  resolve: { alias: { "@": fileURLToPath(new URL("../../../src", import.meta.url)) } },
  test: {
    environment: "happy-dom",
    environmentOptions: { happyDOM: { url: "http://127.0.0.1:5791/" } },
    include: ["lab/t3/chat/shell*.test.tsx"],
    fileParallelism: false,
  },
});
