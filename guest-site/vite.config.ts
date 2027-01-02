import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { visitorCard } from "../server/visitor-card.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

// Built into dist/guest, which goes to getwink.dev/guest as it is.
export default defineConfig({
  root: here,
  base: "/guest/",
  publicDir: false,
  plugins: [
    tailwindcss(),
    {
      name: "korean-card",
      enforce: "post",
      generateBundle(_options, bundle) {
        const page = bundle["index.html"];
        if (page?.type !== "asset") throw new Error("no index.html to translate");
        this.emitFile({ type: "asset", fileName: "ko.html", source: visitorCard(String(page.source), { "accept-language": "ko" }) });
      },
    },
  ],
  build: { outDir: "dist/guest", emptyOutDir: true, target: ["chrome111", "safari16.4"], modulePreload: { polyfill: false }, assetsInlineLimit: 0 },
});
