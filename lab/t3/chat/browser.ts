import "../../../.claude/skills/verify-wink/hidden.cjs";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { chromium, type BrowserContextOptions, type Page } from "playwright";
import { build } from "vite";
import { startBridge, type Assets } from "./bridge.ts";
import type { OpenT3 } from "./chat.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = join(root, ".omb-scratch");

async function buildChat() {
  const result = await build({
    root, configFile: false, envFile: false, logLevel: "error",
    plugins: [tailwindcss({ optimize: false })],
    resolve: { alias: { "@": join(root, "src") } },
    cacheDir: join(scratch, "vite"),
    worker: { format: "es" },
    build: {
      target: "chrome140", write: false, minify: false, copyPublicDir: false,
      rollupOptions: { input: join(root, "lab/t3/chat/index.html") },
    },
  });
  const assets: Assets = new Map();
  for (const bundle of Array.isArray(result) ? result : [result]) {
    if (!("output" in bundle)) throw new Error("Expected a static chat build");
    for (const file of bundle.output) {
      const name = file.fileName;
      const content = file.type === "chunk" ? file.code : file.source;
      if (name.endsWith(".html")) assets.set("/", { mime: "text/html", content });
      else if (name.endsWith(".js")) assets.set("/" + name, { mime: "text/javascript", content });
      else if (name.endsWith(".css")) assets.set("/" + name, { mime: "text/css", content });
    }
  }
  const fonts = join(root, "public/fonts");
  for (const name of await readdir(fonts)) {
    if (name.endsWith(".woff2")) assets.set("/fonts/" + name, { mime: "font/woff2", content: await readFile(join(fonts, name)) });
  }
  const avatar = "avatars/icon-35-wink-lavender.png";
  assets.set("/" + avatar, { mime: "image/png", content: await readFile(join(root, "public", avatar)) });
  return assets;
}

type OpenPage = (options: BrowserContextOptions, observe: (page: Page) => void) => Promise<Page>;

export async function withChat(openT3: OpenT3, drive: (openPage: OpenPage) => Promise<void>) {
  const assets = await buildChat();
  const bridge = await startBridge(openT3, assets);
  const localShell = join(scratch, "chromium/chrome-headless-shell.exe");
  try {
    const browser = await chromium.launch({
      headless: true,
      executablePath: existsSync(localShell) ? localShell : undefined,
      args: ["--mute-audio", "--disable-background-networking", "--disable-component-update",
        "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    try {
      await drive(async (options, observe) => {
        const context = await browser.newContext({ ...options, locale: "en-US", serviceWorkers: "block" });
        await context.route("**/*", (route) => {
          const req = route.request();
          if (new URL(req.url()).origin !== bridge.origin) return route.abort();
          return route.continue({ headers: { ...req.headers(), "x-trial": bridge.token } });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        observe(page);
        await page.goto(bridge.origin);
        await page.locator("textarea[data-orbit-composer]").waitFor();
        return page;
      });
    } finally {
      await browser.close();
    }
  } finally {
    await bridge.close();
  }
}
