import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer } from "vite";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { I18nProvider } from "@/lib/i18n";
  import { StoreProvider } from "@/state/store";
  import { ShowPane } from "@/components/ShowPane";
  import { ChatView } from "@/components/ChatView";
  import { closePane } from "@/lib/verify-watch";
  import { showFolders, useFoldersThread } from "@/lib/show-pane";
  import "@/styles.css";

  const bot = { id: "one", threadId: "thread-one", name: "Notebook", color: "blue", cwd: "D:\\\\Project",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" }, messages: [] };
  showFolders(bot.threadId);
  window.closePane = closePane;
  function Check() {
    const open = useFoldersThread() === bot.threadId;
    return <>
      <ChatView bot={bot} />
      {open && <ShowPane folders source={{ threadId: bot.threadId }} botId={bot.id} botName={bot.name} />}
    </>;
  }
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider><Check /></StoreProvider></I18nProvider>);
`;
const shell = '<!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1"><div class="verify-watch-dock flex h-screen" id="app"></div><script type="module" src="/check.jsx"></script></html>';
const name = "봄 자료 [1].txt";
const inBox = `[title="D:/Project/notes/${name}"]`;

const skip = !process.env.PLAYWRIGHT;
let root, cwd, vite, browser, origin, sent;

beforeAll(async () => {
  if (skip) return;
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
  const { createFoldersPane } = await import("../server/folders-pane.ts");
  root = await mkdtemp(join(tmpdir(), "folder-drag-"));
  cwd = join(root, "case");
  await mkdir(join(cwd, "notes"), { recursive: true });
  await mkdir(join(cwd, "output"));
  await writeFile(join(cwd, "notes", name), "original");
  const folders = createFoldersPane(() => cwd);
  vite = await createServer({
    configFile: false, cacheDir: join(root, "vite"), resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "folder-drag",
      resolveId(id) { if (id === "/check.jsx") return id; },
      load(id) { if (id === "/check.jsx") return entry; },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url, "http://localhost");
          if (url.pathname === "/check") {
            res.setHeader("content-type", "text/html");
            return res.end(shell);
          }
          if (url.pathname.startsWith("/api/bots/one/folders/")) return folders.handle(req, res, "one", url.pathname.split("/").at(-1), url);
          if (url.pathname.endsWith("/messages") && req.method === "POST") sent += 1;
          if (url.pathname.startsWith("/api/")) return res.end('{"instances":[],"bots":[],"groups":[],"routines":[]}');
          next();
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
  });
  await vite.listen();
  origin = "http://127.0.0.1:" + vite.httpServer.address().port;
  browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await vite?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function open(options, errors) {
  sent = 0;
  const page = await browser.newPage({ reducedMotion: "reduce", ...options });
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/check");
  await page.locator('[data-path="notes"] .folders-expander').click();
  await page.locator(".folders-name").filter({ hasText: name }).waitFor();
  return page;
}

it.skipIf(skip)("a file dragged from Folders lands in the message box where it is, and nothing is sent", async () => {
  const errors = [];
  const page = await open({ viewport: { width: 1440, height: 860 } }, errors);
  const box = page.locator("[data-orbit-composer]");
  const row = page.locator(".folders-name").filter({ hasText: name });
  const folder = page.locator('[data-path="notes"] .folders-name');
  const cover = page.getByText("Drop to attach - the bot gets the file path");
  const drag = async (source, target) => {
    const a = await source.boundingBox(), b = await target.boundingBox();
    await page.mouse.move(a.x + 22, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 16 });
  };
  await box.pressSequentially("Read");

  // A browser hands the chat no folder path, so a folder row shows no cover either.
  await drag(folder, box);
  expect(await cover.count()).toBe(0);
  await page.mouse.up();

  await drag(row, box);
  await cover.waitFor();
  expect(await page.locator("[data-orbit-composer]:focus").count()).toBe(0);
  const head = await page.locator(".show-pane-head").boundingBox();
  await page.mouse.move(head.x + 80, head.y + 15, { steps: 8 });
  await cover.waitFor({ state: "hidden" });
  await page.mouse.up();
  expect(await page.locator(inBox).count()).toBe(0);
  expect(await page.locator("[data-orbit-composer]:focus").count()).toBe(0);

  await drag(row, box);
  await cover.waitFor();
  await page.mouse.up();
  await page.locator(inBox).waitFor();
  await cover.waitFor({ state: "hidden" });
  await drag(row, box);
  await page.mouse.up();
  expect(await page.locator(inBox).count()).toBe(1);
  expect(await box.inputValue()).toBe("Read");
  expect(sent).toBe(0);
  expect(await readdir(cwd)).toEqual(["notes", "output"]);
  expect(await readdir(join(cwd, "notes"))).toEqual([name]);

  // The desktop app knows folder paths, and its chat takes a folder.
  await page.evaluate(() => { window.ogb = { getPathForFile: () => "" }; });
  await drag(folder, box);
  await cover.waitFor();
  await page.mouse.up();
  await page.locator('[title="D:/Project/notes"]').waitFor();

  await drag(row, page.locator('[data-path="output"] .folders-name'));
  expect(await cover.count()).toBe(0);
  await page.mouse.up();
  await page.getByRole("button", { name: "Move here" }).click();
  await page.getByText("Moved", { exact: true }).waitFor();
  expect(await readFile(join(cwd, "output", name), "utf8")).toBe("original");
  await writeFile(join(cwd, "notes", name), "original");
  await rm(join(cwd, "output", name));
  expect(errors).toEqual([]);
  await page.close();
}, 90_000);

it.skipIf(skip)("typing immediately after a Folders drop replaces the selection in the unsent draft", async () => {
  const errors = [];
  await writeFile(join(cwd, "outline.md"), "# Outline");
  const page = await open({ viewport: { width: 1440, height: 860 } }, errors);
  const box = page.locator("[data-orbit-composer]");
  const row = page.locator('[data-path="outline.md"] .folders-name');
  await box.fill("Read this first");
  await box.evaluate(input => input.setSelectionRange(5, 9));
  await row.dragTo(page.locator("[data-orbit-transcript]"));
  const focused = await box.evaluate(input => input === document.activeElement);
  await page.keyboard.type("it");
  expect(await page.locator('[title="D:/Project/outline.md"]').count()).toBe(1);
  expect(focused).toBe(true);
  expect(await box.inputValue()).toBe("Read it first");
  expect(sent).toBe(0);
  expect(errors).toEqual([]);
  await page.close();
  await rm(join(cwd, "outline.md"));
}, 90_000);

it.skipIf(skip)("Add to chat on a phone puts the same file in the message box", async () => {
  const errors = [];
  const page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, errors);
  expect(await page.locator('[data-path="notes"] .folders-add').count()).toBe(0);
  const add = page.getByRole("button", { name: "Add to chat · " + name });
  const size = await add.boundingBox();
  expect([size.width, size.height]).toEqual([44, 44]);
  await add.tap();
  await page.locator(".folders-pane").waitFor({ state: "detached" });
  await page.locator(inBox).waitFor();
  expect(await page.locator("[data-orbit-composer]:focus").count()).toBe(0);
  expect(sent).toBe(0);
  expect(await readFile(join(cwd, "notes", name), "utf8")).toBe("original");
  expect(errors).toEqual([]);
  await page.close();
}, 90_000);
