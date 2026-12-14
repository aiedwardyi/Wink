import "../../../.claude/skills/verify-wink/hidden.cjs";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { chromium, type BrowserContextOptions, type Page } from "playwright";
import { build } from "vite";
import { startBridge, type Assets, type BridgeOptions } from "./bridge.ts";
import type { OpenT3 } from "./chat.ts";
import { launchRows } from "./launch-row.ts";
import { trialView } from "./view-build.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const scratch = join(root, ".omb-scratch");

async function buildChat(app: boolean) {
  const result = await build({
    root, configFile: false, envFile: false, logLevel: "error",
    define: { "import.meta.env.WINK_T3": app },
    plugins: [!app && launchRows, !app && trialView, tailwindcss({ optimize: false })],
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

export type PreviewMode = "preview" | "preview-check";
export function launchBrowser(mode?: PreviewMode, executable?: string) {
  const localShell = executable ?? join(scratch, "chromium/chrome-headless-shell.exe");
  return chromium.launch({
    headless: mode !== "preview",
    ...(mode ? { channel: "chromium", chromiumSandbox: true } :
      { executablePath: existsSync(localShell) ? localShell : undefined }),
    args: ["--mute-audio", "--disable-background-networking", "--disable-component-update",
      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
}

type Drive = (openPage: OpenPage, disconnect: (page: Page) => Promise<void>) => Promise<void>;

export type BrowserOptions = BridgeOptions & { registerPage?: (id: string) => () => void; app?: boolean; executable?: string };

export async function withChat(openT3: OpenT3, drive: Drive, options: BrowserOptions = {}, mode?: PreviewMode) {
  const { registerPage } = options;
  const sidebar = options.sidebar === true;
  const assets = await buildChat(!!options.app);
  const bridge = await startBridge(openT3, assets, options);
  try {
    const browser = await launchBrowser(mode, options.executable);
    const app = options.app;
    const clients = new WeakMap<Page, string>();
    try {
      await drive(async (options, observe) => {
        const context = await browser.newContext({ ...options, locale: "en-US", serviceWorkers: "block", acceptDownloads: false, permissions: [] });
        const id = randomUUID();
        if (registerPage) {
          const revoke = registerPage(id);
          context.once("close", revoke);
          await context.addInitScript(origin => {
            if (window === top && location.origin === origin && location.pathname === "/") {
              Object.defineProperty(window, "__winkT3Connected", { value: true });
            }
          }, bridge.origin);
        }
        await context.routeWebSocket("**/*", socket => socket.close());
        await context.route("**/*", (route) => {
          const req = route.request();
          if (new URL(req.url()).origin !== bridge.origin || req.redirectedFrom()) return route.abort();
          const url = new URL(req.url());
          if (app && url.pathname.startsWith("/api/t3/")) {
            url.pathname = url.pathname.replace("/api/t3/", "/api/");
            url.searchParams.delete("botId");
            url.searchParams.delete("page");
          }
          return route.continue({ url: url.href, headers: { ...req.headers(), "x-trial": bridge.token, "x-trial-page": id } });
        });
        const page = await context.newPage();
        clients.set(page, id);
        page.setDefaultTimeout(8000);
        observe(page);
        if (sidebar) await page.addInitScript(origin => {
          if (window === top && location.origin === origin && location.pathname === "/") {
            Object.defineProperty(window, "__winkT3Lab", { value: "wink" });
          }
        }, bridge.origin);
        await page.goto(bridge.origin);
        await page.locator("textarea[data-orbit-composer]").waitFor();
        return page;
      }, async page => {
        const id = clients.get(page);
        if (!id) throw new Error("Unknown trial page");
        await page.context().setOffline(true);
        // Chromium leaves existing EventSource responses open when going offline.
        bridge.disconnect(id);
      });
    } finally {
      await browser.close();
    }
  } finally {
    await bridge.close();
  }
}
