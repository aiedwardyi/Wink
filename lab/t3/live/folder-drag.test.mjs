import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright";
import { createServer } from "vite";
import { scratch } from "../runtime/release.mjs";
import { openFixture } from "./app-fixture.mjs";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { I18nProvider } from "@/lib/i18n";
  import { StoreProvider } from "@/state/store";
  import { ShowPane } from "@/components/ShowPane";
  import { ChatView } from "@/components/ChatView";
  import T3Screen from "@/components/T3Screen";
  import { applySkin } from "@/lib/skins";
  import "@/styles.css";

  const bot = { id: "one", threadId: "thread-one", name: "Notebook", color: "blue",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" }, messages: [] };
  applySkin("astra");
  const root = createRoot(document.getElementById("app"));
  const Chat = location.search ? ChatView : T3Screen;
  if (location.search) bot.tasks = [{ threadId: bot.threadId, cwd: "D:\\\\Project" }];
  root.render(<I18nProvider><StoreProvider>
    <Chat bot={bot} />
    <ShowPane folders source={{ threadId: bot.threadId }} botId={bot.id} botName={bot.name} />
  </StoreProvider></I18nProvider>);
`;

test("a file dragged from Folders reaches the chat in place only on send", { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  t.after(() => browser.close());
  await mkdir(scratch, { recursive: true });
  const chat = await openFixture(t);
  const { cwd } = chat.bots[0];
  const name = "봄 자료 [1].txt";
  const path = "notes/" + name;
  await mkdir(join(cwd, "notes"));
  await writeFile(join(cwd, path), "original");
  const { createFoldersPane } = await import("../../../server/folders-pane.ts");
  const folders = createFoldersPane(() => cwd);
  const vite = await createServer({
    configFile: false, cacheDir: join(process.env.ORBIT_SCRATCH ?? chat.root, "vite"), resolve: { alias: { "@": resolve("src") } },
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
            return res.end('<!doctype html><html data-wink-chat="new"><div class="verify-watch-dock flex h-screen" id="app"></div><script type="module" src="/check.jsx"></script></html>');
          }
          if (url.pathname.startsWith("/api/t3/screen")) return chat.app.handle(req, res, url, "remote");
          if (url.pathname.startsWith("/api/bots/one/folders/")) return folders.handle(req, res, "one", url.pathname.split("/").at(-1), url);
          if (url.pathname.startsWith("/api/")) return res.end('{"instances":[],"bots":[],"groups":[],"routines":[]}');
          next();
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime"] },
  });
  await vite.listen();
  t.after(() => vite.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/check");
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  const shot = async label => {
    if (process.env.WINK_SHOTS) await page.screenshot({ path: join(process.env.WINK_SHOTS, label + ".png") });
  };
  await page.locator(".folders-expander").first().click();
  await editor.waitFor({ timeout: 20000 });
  const start = page.locator("[data-chat-start]");
  await start.waitFor();
  const row = page.locator(".folders-name").filter({ hasText: name });
  const drag = async (source, target) => {
    const a = await source.boundingBox(), b = await target.boundingBox();
    await page.mouse.move(a.x + 22, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 16 });
  };
  const cover = frame.getByText("Drop files to attach", { exact: true });
  const chip = frame.locator("[data-composer-mention-chip]");
  const folder = page.locator('[data-path="notes"] .folders-name');
  await page.getByRole("button", { name: "Maximize" }).click();
  await page.getByRole("button", { name: "Restore" }).click();
  await page.locator(".show-pane").evaluate(pane => Promise.all(pane.getAnimations().map(animation => animation.finished)));
  await drag(folder, editor);
  assert.equal(await cover.count(), 0);
  await page.mouse.up();
  await drag(row, editor);
  await cover.waitFor();
  const miss = await page.locator(".show-pane-head").boundingBox();
  await page.mouse.move(miss.x + 80, miss.y + 15, { steps: 8 });
  await page.mouse.up();
  assert.equal(await chip.count(), 0);
  assert.equal(await cover.count(), 0);

  await editor.pressSequentially("Read");
  await drag(row, start);
  await cover.waitFor();
  await shot("cover");
  await page.mouse.up();
  await chip.waitFor();
  await cover.waitFor({ state: "hidden" });
  await shot("attached");
  assert.ok((await chip.textContent()).includes(name));
  assert.equal((await chat.bot("one")).messages.length, 0);
  await editor.press("Enter");
  await frame.locator('[data-message-role="assistant"]').first().waitFor();
  const starts = (await chat.trace()).filter(row => row.method === "turn/start");
  assert.equal(starts.length, 1);
  assert.ok(starts[0].text.startsWith("Read ["), starts[0].text);
  const link = starts[0].text.match(/\]\((\.\/[^)]+)\)/);
  assert.ok(link);
  assert.equal(resolve(starts[0].cwd, decodeURIComponent(link[1])), join(cwd, path));
  assert.deepEqual(await readdir(cwd), ["notes"]);
  assert.deepEqual(await readdir(join(cwd, "notes")), [name]);
  assert.equal(await readFile(join(cwd, path), "utf8"), "original");

  await drag(row, frame.locator('[data-message-role="user"]').first());
  await cover.waitFor();
  await page.mouse.up();
  await chip.waitFor();

  await drag(row, editor);
  await page.mouse.up();
  await chip.nth(1).waitFor();

  await mkdir(join(cwd, "output"));
  await page.goto(origin + "/check?saved");
  await page.locator(".folders-expander").first().click();
  const box = page.locator("[data-orbit-composer]");
  await box.waitFor();
  await drag(row, box);
  await page.getByText("Drop to attach - the bot gets the file path").waitFor();
  await shot("saved-cover");
  await page.mouse.up();
  await page.locator('[title="D:/Project/notes/' + name + '"]').waitFor();
  await shot("saved");
  await page.evaluate(() => { window.ogb = { getPathForFile: () => "" }; });
  await drag(folder, box);
  await page.mouse.up();
  await page.locator('[title="D:/Project/notes"]').waitFor();
  await drag(row, page.locator('[data-path="output"] .folders-name'));
  await page.mouse.up();
  await page.getByRole("button", { name: "Move here" }).click();
  await page.getByText("Moved", { exact: true }).waitFor();
  assert.equal(await readFile(join(cwd, "output", name), "utf8"), "original");
  assert.deepEqual(errors, []);
});
