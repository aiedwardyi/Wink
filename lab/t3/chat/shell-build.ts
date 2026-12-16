import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";

const root = fileURLToPath(new URL("../../../", import.meta.url));

// Only the native page gets the isolated store and the thread's model catalog.
export async function buildNativeShell() {
  const sidebar = join(root, "lab/t3/chat/shell-state.tsx");
  const result = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: "error",
    cacheDir: join(root, ".omb-scratch/T3-DISPLAY-1214.vite"),
    define: { "process.env.NODE_ENV": '"production"' },
    resolve: { alias: [
      { find: "@/state/store", replacement: sidebar },
      { find: "@/lib/cross-model-picker", replacement: join(root, "lab/t3/chat/shell-models.ts") },
      { find: "@/lib/joined-rooms", replacement: sidebar },
      { find: "../../shared/bot-avatar", replacement: sidebar },
      { find: "@", replacement: join(root, "src") },
    ] },
    plugins: [tailwindcss({ optimize: false }), {
      name: "wink-picker-layer",
      enforce: "pre",
      resolveId(source, importer) {
        if (source === "react-dom" && importer?.endsWith("/src/components/ModelPicker.tsx")) return sidebar;
        // Installs never open in this page, and their tiles would bring in every animated theme.
        if (source === "./InstallTiles") return sidebar;
      },
    }],
    worker: { format: "es" },
    build: {
      target: "chrome140", write: false, minify: false, copyPublicDir: false,
      lib: { entry: join(root, "lab/t3/chat/shell-native.tsx"), formats: ["iife"], name: "WinkDisplay" },
    },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!("output" in bundle) || bundle.output[0]?.type !== "chunk") throw new Error("Missing native shell");
  return bundle.output[0].code;
}
