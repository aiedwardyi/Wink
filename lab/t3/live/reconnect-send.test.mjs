import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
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
  import { StoreProvider, useStore } from "@/state/store";
  import T3Screen from "@/components/T3Screen";
  import { applySkin } from "@/lib/skins";
  import "@/styles.css";

  window.EventSource = class { close() {} };
  const bots = ["one", "two"].map(id => ({ id, threadId: "thread-" + id, name: id, color: "blue",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" }, messages: [] }));
  function Window() {
    const { state, dispatch } = useStore();
    window.link = value => {
      sessionStorage.down = value ? "" : "yes";
      dispatch({ type: "connected", value });
      if (value) dispatch({ type: "hydrate", bots, groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    };
    window.chat = id => dispatch({ type: "select", id });
    React.useEffect(() => { if (!sessionStorage.down) window.link(true); }, []);
    const bot = state.bots.find(b => b.id === state.selectedId) ?? state.bots[0];
    return bot && <T3Screen bot={bot} />;
  }
  applySkin("astra");
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider><Window /></StoreProvider></I18nProvider>);
`;

test("remote chat holds Enter and Send with a picture across switch, reload and reconnect", { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  t.after(() => browser.close());
  await mkdir(scratch, { recursive: true });
  const chat = await openFixture(t);
  const posts = [];
  const uploads = [];
  let online = true;
  const vite = await createServer({
    configFile: false, cacheDir: join(chat.root, "vite"), resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "reconnect-send",
      resolveId(id) { if (id === "/check.jsx") return id; },
      load(id) { if (id === "/check.jsx") return entry; },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url, "http://localhost");
          if (url.pathname === "/check") {
            res.setHeader("content-type", "text/html");
            return res.end('<!doctype html><html data-wink-chat="new"><div class="verify-watch-dock flex h-screen" id="app"></div><script type="module" src="/check.jsx"></script></html>');
          }
          if (url.pathname === "/api/attachments") {
            const chunks = [];
            req.on("data", chunk => chunks.push(chunk));
            req.on("end", async () => {
              if (!online) return res.destroy();
              const bytes = Buffer.concat(chunks);
              uploads.push(bytes);
              const path = join(chat.bots[0].cwd, "picture.png");
              await writeFile(path, bytes);
              res.end(JSON.stringify({ path, bytes: bytes.length, mime: "image/png" }));
            });
            return;
          }
          if (url.pathname.startsWith("/api/t3/") || url.pathname.endsWith("/messages")) {
            if (!online) return res.destroy();
            return chat.app.handle(req, res, url, "remote");
          }
          if (url.pathname.startsWith("/api/")) return res.end('{"instances":[],"bots":[],"groups":[],"routines":[]}');
          next();
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom/client", "react/jsx-runtime","react/jsx-dev-runtime","react-dom", "lucide-react", "zod", "mdast-util-from-markdown", "mdast-util-gfm", "micromark-extension-gfm", "@noble/hashes/sha2.js", "@noble/hashes/utils.js", "clsx", "tailwind-merge", "qrcode.react", "react-markdown", "remark-gfm", "shiki", "micromark-util-sanitize-uri"] },
  });
  await vite.listen();
  t.after(() => vite.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", r => { if (r.url().endsWith("/bots/one/messages") && r.method() === "POST") posts.push(r.postDataJSON()); });
  const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  // Drop the receipt after the PC has accepted the first line.
  await page.route("**/api/bots/one/messages", async route => {
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  }, { times: 1 });
  await page.route("**/api/threads/thread-one/messages?*", route => route.abort());
  await page.goto(origin + "/check");
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 25000 });
  await editor.fill("first");
  online = false;
  await page.evaluate(() => window.link(false));
  const box = page.locator("[data-orbit-composer]:visible").first();
  await page.waitForFunction(() => document.querySelector("[data-orbit-composer]")?.value === "first");
  await box.fill("first line");
  await box.press("Enter");
  await page.getByText("first line", { exact: true }).first().waitFor();
  await page.getByText("Sends next", { exact: true }).first().waitFor();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await page.locator('input[type="file"][multiple]').first().setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
  await box.fill("with a picture");
  await page.getByRole("button", { name: /send message/i }).click();
  await page.getByText("with a picture", { exact: true }).first().waitFor();
  assert.equal(posts.length, 0);
  await page.evaluate(() => window.chat("two"));
  await page.getByText("first line", { exact: true }).first().waitFor({ state: "hidden" });
  await page.reload();
  await page.waitForFunction(() => window.chat);
  await page.evaluate(() => window.chat("one"));
  await page.getByText("first line", { exact: true }).first().waitFor();
  await page.getByText("with a picture", { exact: true }).first().waitFor();
  assert.equal(posts.length, 0);
  await page.evaluate(() => window.chat("two"));
  await chat.follow("one");
  online = true;
  await page.evaluate(() => window.link(true));
  await chat.until(async () => posts.length === 3, "a receipt retry and the picture");
  assert.equal(posts[0].text, "first line");
  assert.deepEqual(posts[1], posts[0]);
  assert.match(posts[2].text, /^with a picture[\s\S]*<attached-(image|file) path=.*picture.png/);
  assert.deepEqual(uploads, [png]);
  await chat.until(async () => (await chat.starts()).length === 2, "two starts");
  await page.evaluate(() => { window.link(false); window.link(true); });
  await page.waitForFunction(() => localStorage.getItem("omb-failed-sends") === "{}");
  await chat.idle("one");
  assert.deepEqual((await chat.starts()).map(row => row.text), [posts[0].text, posts[2].text]);
  assert.equal(posts.length, 3);
  assert.deepEqual(errors, []);
});
