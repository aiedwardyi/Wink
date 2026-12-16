import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright";
import { createServer } from "vite";
import { home } from "../../../server/testing/node-home.ts";
import { removeTestData } from "../../../server/testing/test-home.ts";
import { closeMessageDb } from "../../../server/message-db.ts";
import { Store } from "../../../server/store.ts";
import { chatFolder, history } from "../../../server/t3/history.ts";
import { scratch } from "../runtime/release.mjs";
import { openFixture } from "./app-fixture.mjs";

const bots = ["one", "two"].map(id => ({ id, threadId: "thread-" + id, name: id, color: "blue",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" }, messages: [] }));

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { I18nProvider } from "@/lib/i18n";
  import { StoreProvider, useStore } from "@/state/store";
  import { Composer } from "@/components/Composer";
  import { replyDraft, unconfirmedSends } from "@/lib/drafts";
  import T3Screen from "@/components/T3Screen";
  import { applySkin } from "@/lib/skins";
  import { sendWindow } from "@/lib/point-ask";
  import "@/styles.css";

  window.EventSource = class { close() {} };
  const bots = ${JSON.stringify(bots)};
  if (window.testThread) bots[0].threadId = window.testThread;
  function Window() {
    const { state, dispatch } = useStore();
    const stop = new URLSearchParams(location.search).get("stop");
    const group = { id: "one", threadId: "room", name: "Room", memberIds: ["one"], messages: [], working: true,
      busyBotId: "one", defaultResponder: { kind: "everyone" } };
    window.rows = () => unconfirmedSends().map(row => row.send);
    window.banner = () => state.error;
    window.waiting = () => Object.values(state.acceptedSends).flat().filter(row => row.waiting).length;
    window.pickup = sendId => dispatch({ type: "messageAdded", threadId: "thread-one",
      message: { id: sendId, role: "user", sendId, text: "held", kind: "text", at: Date.now() } });
    window.quote = () => replyDraft(stop === "group" ? "room" : "thread-one");
    window.link = (value, messages = [], cwd = window.testFolder) => {
      sessionStorage.down = value ? "" : "yes";
      dispatch({ type: "connected", value });
      if (value) dispatch({ type: "hydrate", bots: [{ ...bots[0], messages, cwd }, bots[1]], groups: stop === "group" ? [group] : [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    };
    window.pick = model => dispatch({ type: "setModel", botId: "one", selection: { instanceId: "codex", model } });
    window.chat = id => dispatch({ type: "select", id });
    window.ask = text => sendWindow(document.querySelector("iframe"), "one", text, new File([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0))], "window.png", { type: "image/png" }));
    React.useEffect(() => { if (!sessionStorage.down) window.link(true); }, []);
    const bot = state.bots.find(b => b.id === state.selectedId) ?? state.bots[0];
    if (stop && bot) return <Composer {...(stop === "group" ? { group, members: [bot] } : { bot: { ...bot, busy: true } })}
      replyTo={{ id: "quote", role: "bot", kind: "text", text: "quoted message", at: 1 }} />;
    return bot && <T3Screen bot={bot} />;
  }
  applySkin("astra");
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider><Window /></StoreProvider></I18nProvider>);
`;

// The serial cases share the compiled page. Each opens a fresh context and PC.
let browser, vite, current;
after(async () => {
  await browser?.close();
  await vite?.close();
  closeMessageDb();
  removeTestData(home);
});

async function startServer(chat) {
  const server = await createServer({
    configFile: false, cacheDir: join(chat.root, "vite"), resolve: { alias: { "@": resolve("src") } },
    esbuild: { jsx: "automatic" },
    plugins: [tailwindcss(), {
      name: "reconnect-send",
      resolveId(id) { if (id === "/check.jsx") return id; },
      load(id) { if (id === "/check.jsx") return entry; },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const { chat, uploads, online, owner } = current;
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
            if (url.pathname.endsWith(owner === "desktop" ? "/stream" : "/ws")) current.stream = res;
            return chat.app.handle(req, res, url, owner);
          }
          if (url.pathname.startsWith("/api/")) return res.end(JSON.stringify({
            instances: [], bots: bots.map((bot, index) => ({ ...bot, threadId: chat.bots[index].threadId, cwd: chat.bots[index].cwd })), groups: [], routines: [],
          }));
          next();
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom/client", "react/jsx-runtime","react/jsx-dev-runtime","react-dom", "lucide-react", "zod", "mdast-util-from-markdown", "mdast-util-gfm", "micromark-extension-gfm", "@noble/hashes/sha2.js", "@noble/hashes/utils.js", "clsx", "tailwind-merge", "qrcode.react", "react-markdown", "remark-gfm", "shiki", "micromark-util-sanitize-uri"] },
  });
  await server.listen();
  return server;
}

async function setup(t, { hasTouch = false, services, savedId, owner = "remote" } = {}) {
  await mkdir(scratch, { recursive: true });
  const chat = await openFixture(t, { services: { workspace: () => workspace, ...services } });
  const workspace = chat.bots[0].cwd;
  if (savedId) chat.bots[0].threadId = savedId;
  const posts = [];
  const uploads = [];
  current = { chat, uploads, online: true, owner };
  browser ??= await chromium.launch({ headless: true, args: ["--mute-audio"] });
  vite ??= await startServer(chat);
  const context = await browser.newContext({ hasTouch, viewport: { width: 1440, height: 860 } });
  await context.addInitScript(folder => { window.testFolder = folder; }, chat.bots[0].cwd);
  if (savedId) await context.addInitScript(id => { window.testThread = id; }, savedId);
  if (owner === "desktop") await context.addInitScript(() => { if (window === top) window.ogb = {}; });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(90000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", r => { if (r.url().endsWith("/bots/one/messages") && r.method() === "POST") posts.push(r.postDataJSON()); });
  const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const link = async value => {
    current.online = value;
    await page.evaluate(value => window.link(value), value);
  };
  return { page, chat, posts, uploads, errors, link, open: (query = "") => page.goto(origin + "/check" + query) };
}

async function holdPage(page) {
  const gate = Promise.withResolvers();
  await page.route("**/api/t3/screen?*", async route => {
    await gate.promise;
    await route.continue();
  });
  return gate.resolve;
}

test("opening a chat keeps editing its saved draft and sends the visible line once", { timeout: 120000 }, async t => {
  const { chat, page, open, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const editor = page.frameLocator("iframe[data-t3-screen]").getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  await editor.fill("existing page draft");
  await page.waitForFunction(() => localStorage.getItem("t3code:composer-drafts:v1")?.includes("existing page draft"));
  const release = await holdPage(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  const box = page.locator("[data-orbit-composer]");
  const first = await box.inputValue();
  await box.fill("my new draft");
  release();
  await editor.waitFor({ timeout: 45000 });
  const visible = await editor.textContent();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("iframe")?.contentDocument?.querySelector('[data-message-role="user"]'));
  await chat.until(async () => (await chat.starts()).length, "sent");
  await chat.idle("one");
  const sent = (await chat.starts()).map(row => row.text);
  await page.reload();
  await editor.waitFor({ timeout: 45000 });
  assert.deepEqual({ first, visible, sent, after: await editor.textContent(), errors },
    { first: "existing page draft", visible: "my new draft", sent: ["my new draft"], after: "", errors: [] });
});

test("opening a chat leaves a picture with its caption until the new line is sent", { timeout: 120000 }, async t => {
  const { chat, page, open, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  await editor.fill("earlier caption");
  await editor.evaluate(box => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0))], "photo.png", { type: "image/png" }));
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  const picture = frame.locator("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]").first();
  await picture.waitFor();
  await page.waitForFunction(() => localStorage.getItem("t3code:composer-drafts:v1")?.includes("photo.png"));
  const release = await holdPage(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  const box = page.locator("[data-orbit-composer]");
  assert.equal(await box.inputValue(), "");
  await box.fill("new line");
  release();
  await picture.waitFor({ state: "attached", timeout: 45000 });
  assert.equal(await box.inputValue(), "new line");
  await page.keyboard.press("Enter");
  await picture.waitFor();
  await chat.until(async () => (await chat.starts()).length, "new line");
  await chat.idle("one");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["new line"]);
  assert.match(await editor.textContent(), /^earlier caption.*photo\.png/);
  assert.deepEqual(errors, []);
});

test("opening a chat keeps both selection directions and a caret in the middle", { timeout: 120000 }, async t => {
  const { page, open } = await setup(t, { hasTouch: true });
  const editor = page.frameLocator("iframe[data-t3-screen]").getByTestId("composer-editor");
  const box = page.locator("[data-orbit-composer]");
  for (const [direction, start, end, expected] of [
    ["backward", 7, 13, "please save these drafts"],
    ["forward", 7, 13, "please save these drafts"],
    ["none", 7, 7, "please savedelete these drafts"],
  ]) {
    await page.setViewportSize(direction === "forward" ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const release = await holdPage(page);
    await open();
    await box.fill("please delete these drafts");
    await box.evaluate((input, range) => input.setSelectionRange(...range), [start, end, direction]);
    release();
    await editor.waitFor({ timeout: 45000 });
    const range = await editor.evaluate(box => {
      const { anchor, head } = box.editor.state.selection;
      return [anchor, head];
    });
    await page.keyboard.insertText("save");
    assert.equal(await editor.textContent(), expected);
    assert.deepEqual(range, direction === "backward" ? [end + 1, start + 1] : [start + 1, end + 1]);
  }
});

test("opening a chat lets the keyboard finish a Korean syllable before changing editors", { timeout: 120000 }, async t => {
  const { page, open, errors } = await setup(t);
  const session = await page.context().newCDPSession(page);
  const release = await holdPage(page);
  await open();
  const editor = page.frameLocator("iframe[data-t3-screen]").getByTestId("composer-editor");
  const box = page.locator("[data-orbit-composer]");
  await box.fill("한");
  await session.send("Input.imeSetComposition", { text: "그", selectionStart: 1, selectionEnd: 1 });
  release();
  await editor.waitFor({ state: "attached", timeout: 45000 });
  assert.equal(await box.inputValue(), "한그");
  await session.send("Input.imeSetComposition", { text: "글", selectionStart: 1, selectionEnd: 1 });
  await session.send("Input.insertText", { text: "글" });
  await editor.waitFor();
  await page.keyboard.insertText("!");
  assert.equal(await editor.textContent(), "한글!");
  assert.deepEqual(errors, []);
});

for (const opened of [false, true]) {
  test("a line typed in one task never goes to the next one " + (opened ? "from an open page" : "while the page loads"), { timeout: 150000 }, async t => {
    const { chat, page, open, errors } = await setup(t);
    await chat.follow("one");
    const release = opened ? () => page.evaluate(() => window.pick("gpt-5.5")) : await holdPage(page);
    await open();
    const box = opened ? embeddedBox(page) : savedBox(page);
    await box.waitFor({ timeout: 60000 });
    await box.fill("for the first task");
    const answer = page.waitForResponse("**/api/t3/screen?*", { timeout: 60000 });
    // The PC opens another task. This window has not heard of it yet.
    chat.bots[0].threadId = "next-task";
    await release();
    await answer;
    await page.waitForTimeout(500);
    await page.waitForFunction(() => !document.querySelector("[data-opening-composer]") &&
      !document.querySelector("iframe")?.contentDocument.querySelector('button[type="submit"]').disabled, undefined, { timeout: 60000 });
    // The first box gets a refusal. The open page knows its chat is gone and sends nothing.
    const taken = page.waitForResponse(r => r.request().postData()?.includes("for the first task"), { timeout: opened ? 3000 : 60000 })
      .then(r => r.ok(), () => false);
    await page.keyboard.press("Enter");
    assert.equal(await taken, false, "the other task took the line");

    chat.bots[0].threadId = "thread-one";
    // An open page sends it when the link is back. The first box got it back.
    if (!opened) {
      await page.reload();
      await embeddedBox(page).getByText("for the first task").waitFor({ timeout: 60000 });
      await embeddedBox(page).press("Enter");
    }
    await chat.until(async () => (await chat.bot("one")).messages.some(row => row.role === "user"), "sent", 60000);
    const { messages } = await chat.idle("one");
    assert.deepEqual(messages.filter(row => row.role === "user").map(row => row.text), ["for the first task"]);
    assert.deepEqual(errors, []);
  });
}

for (const taken of [false, true]) {
  test("a line whose window is lost right after Enter comes back once " + (taken ? "after" : "before") + " the PC takes it", { timeout: 120000 }, async t => {
    const { page, chat, posts, open, errors } = await setup(t);
    await chat.follow("one");
    await holdPage(page);
    await open();
    const left = Promise.withResolvers();
    await page.route("**/bots/one/messages", async route => {
      if (taken) await route.fetch();
      left.resolve();
    });
    await savedBox(page).fill("typed just before the crash");
    await savedBox(page).press("Enter");
    await left.promise;
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.waitForFunction(() => window.rows?.().length);
    assert.equal(await other.evaluate(() => window.waiting()), 0);
    await other.close();

    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.reload();
    await page.waitForFunction(() => !window.rows().length);
    const { messages } = await chat.idle("one");
    assert.deepEqual(messages.filter(row => row.role === "user").map(row => row.text), ["typed just before the crash"]);
    assert.equal((await chat.starts()).length, 1);
    assert.equal(new Set(posts.map(post => post.sendId)).size, 1);
    assert.deepEqual(errors, []);
  });
}

test("brief link loss keeps the page steady unless the person sends", { timeout: 120000 }, async t => {
  const { chat, page, open, posts, errors, link } = await setup(t);
  await chat.follow("one");
  assert.equal((await chat.send("one", "A row in the saved conversation.\n".repeat(100))).status, 200);
  await chat.idle("one");
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  await editor.fill("reading here");
  await page.waitForFunction(() => {
    const list = document.querySelector("iframe")?.contentDocument?.querySelector(".messages-timeline-scroll");
    return list && list.scrollHeight > list.clientHeight + 300;
  });
  await frame.locator(".messages-timeline-scroll").evaluate(list => { list.scrollTop = 160; });
  await page.waitForTimeout(250);

  await t.test("a short interruption leaves every frame in place", async () => {
    const log = await page.evaluate(async () => {
      const frame = document.querySelector("iframe");
      const doc = frame.contentDocument;
      const editor = doc.querySelector('[data-testid="composer-editor"]');
      const list = doc.querySelector(".messages-timeline-scroll");
      const top = list.scrollTop;
      const log = { frames: 0, top, hidden: 0, saved: 0, moved: 0, changed: 0, blurred: 0 };
      const start = performance.now();
      window.link(false);
      let restored = false;
      do {
        await new Promise(requestAnimationFrame);
        log.frames++;
        if (!frame.isConnected || frame.contentDocument !== doc || !frame.checkVisibility({ visibilityProperty: true })) log.hidden++;
        if (document.querySelector("[data-orbit-composer]")) log.saved++;
        if (!list.isConnected || list.scrollTop !== top) log.moved++;
        if (!editor.isConnected || editor.textContent !== "reading here") log.changed++;
        if (document.activeElement !== frame || doc.activeElement !== editor) log.blurred++;
        if (!restored && performance.now() - start >= 500) {
          restored = true;
          window.link(true);
        }
      } while (performance.now() - start < 800);
      return log;
    });
    t.diagnostic(JSON.stringify(log));
    assert.ok(log.frames > 2 && log.top > 0);
    assert.deepEqual(log, { ...log, hidden: 0, saved: 0, moved: 0, changed: 0, blurred: 0 });
  });

  await t.test("Korean composition Enter keeps the draft", async () => {
    await editor.fill("한글");
    await link(false);
    await editor.evaluate(box => {
      const key = isComposing => box.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", keyCode: isComposing ? 229 : 13, isComposing, bubbles: true, cancelable: true,
      }));
      box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      key(true);
      box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "글" }));
      key(false);
    });
    await link(true);
    assert.equal(await editor.textContent(), "한글");
    assert.equal(posts.length, 0);
  });

  await t.test("Send stays enabled when the page re-enables it during a short drop", async () => {
    await editor.fill("still typing");
    await link(false);
    const enabled = await page.evaluate(async () => {
      const doc = document.querySelector("iframe").contentDocument;
      const button = doc.querySelector('[data-testid="composer-editor"]').closest("form").querySelector('button[type="submit"]');
      button.disabled = true;
      await new Promise(requestAnimationFrame);
      button.disabled = false;
      window.link(true);
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      return !button.disabled;
    });
    await link(true);
    assert.ok(enabled);
  });

  await t.test("an inline mention keeps the same editor through a long interruption", async () => {
    await editor.fill("keep this");
    await editor.evaluate(box => box.editor.commands.insertContentAt(1, [
      { type: "composer-mention", attrs: { source: "[note](./note)", path: "note" } },
    ]));
    const chip = editor.locator("[data-composer-mention-chip]");
    await chip.waitFor();
    await link(false);
    await editor.press("Enter");
    await page.waitForTimeout(2300);
    const stayed = await chip.isVisible() && !await page.locator("[data-orbit-composer]").count();
    if (stayed) {
      await editor.press("End");
      await editor.pressSequentially(" too");
    }
    await link(true);
    await editor.waitFor();
    assert.ok(await chip.isVisible());
    const text = await editor.textContent();
    await editor.evaluate(box => box.editor.commands.clearContent());
    assert.ok(stayed);
    assert.match(text, /keep this too/);
    assert.equal(posts.length, 0);
  });

  for (const action of ["Enter", "Send"]) {
    await t.test(action + " inside the grace period", async () => {
      await editor.fill("early " + action);
      const before = posts.length;
      await link(false);
      const log = await page.evaluate(async action => {
        const frame = document.querySelector("iframe");
        const doc = frame.contentDocument;
        const editor = doc.querySelector('[data-testid="composer-editor"]');
        const start = performance.now();
        // The embedded stream may have closed before the outer one.
        const button = editor.closest("form").querySelector('button[type="submit"]');
        if (action === "Send") button.disabled = true;
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        const visible = frame.checkVisibility({ visibilityProperty: true });
        if (action === "Enter") editor.dispatchEvent(new doc.defaultView.KeyboardEvent("keydown",
          { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
        else button.click();
        let frames = 0;
        do {
          await new Promise(requestAnimationFrame);
          frames++;
          if (document.body.innerText.includes("Sends next")) break;
        } while (performance.now() - start < 900);
        const box = document.querySelector("[data-orbit-composer]");
        return { visible, frames, elapsed: Math.round(performance.now() - start), waiting: document.body.innerText.includes("Sends next"),
          empty: editor.editor.isEmpty && box?.value === "" };
      }, action);
      t.diagnostic(action + " " + JSON.stringify(log));
      assert.equal(posts.length, before);
      await link(true);
      assert.ok(log.visible && log.waiting && log.empty && log.elapsed < 1000);
      await chat.until(async () => posts.length === before + 1, action);
      await chat.idle("one");
    });
  }
  await t.test("a picture stays in the page with its caption", async () => {
    await editor.fill("caption");
    await editor.evaluate(box => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0))], "photo.png", { type: "image/png" }));
      box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    const picture = frame.locator("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]").first();
    await picture.waitFor();
    await link(false);
    await frame.locator('button[type="submit"]').click();
    await page.waitForTimeout(2300);
    const stayed = await picture.isVisible() && !await page.locator("[data-orbit-composer]").count();
    await link(true);
    assert.ok(stayed);
    assert.ok(await picture.isVisible());
    assert.match(await editor.textContent(), /^caption/);
    assert.equal(posts.length, 2);
  });
  assert.deepEqual((await chat.starts()).slice(1).map(row => row.text), ["early Enter", "early Send"]);
  assert.deepEqual(errors, []);
});

test("remote chat holds Enter and Send with a picture across switch, reload and reconnect", { timeout: 120000 }, async t => {
  const { page, chat, posts, uploads, errors, link, open } = await setup(t);
  // Drop the receipt after the PC has accepted the first line.
  await page.route("**/api/bots/one/messages", async route => {
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  }, { times: 1 });
  await page.route("**/api/threads/thread-one/messages?*", route => route.abort());
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  await editor.fill("first");
  await link(false);
  const box = page.locator("[data-orbit-composer]:visible").first();
  await page.waitForFunction(() => document.querySelector("[data-orbit-composer]")?.value === "first");
  await link(true);
  await editor.waitFor();
  await page.waitForFunction(() => document.querySelector("iframe").contentDocument.querySelector('[data-testid="composer-editor"]')?.textContent === "first");
  await link(false);
  await box.fill("first line");
  await box.press("Enter");
  await page.getByText("first line", { exact: true }).first().waitFor();
  await page.getByText("Sends next", { exact: true }).first().waitFor();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await page.locator('input[type="file"][multiple]').first().setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
  await box.fill("with a picture");
  await page.getByRole("button", { name: /send message/i }).click();
  await page.waitForFunction(() => window.rows().length === 2);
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
  await link(true);
  await chat.until(async () => posts.length === 3, "a receipt retry and the picture");
  assert.equal(posts[0].text, "first line");
  assert.deepEqual(posts[1], posts[0]);
  assert.match(posts[2].text, /^with a picture[\s\S]*<attached-(image|file) path=.*picture.png/);
  assert.deepEqual(uploads, [png]);
  await chat.until(async () => (await chat.starts()).length === 2, "two starts");
  // This fixture has no EventSource. Supply the PC's real pickup snapshot on reconnect.
  const { messages } = await chat.idle("one");
  assert.ok(messages.some(row => row.sendId === posts[2].sendId));
  await page.evaluate(rows => { window.link(false); window.link(true, rows); }, messages);
  await page.waitForFunction(() => !window.rows().length);
  assert.deepEqual((await chat.starts()).map(row => row.text), [posts[0].text, posts[2].text]);
  assert.equal(posts.length, 3);
  assert.deepEqual(errors, []);
});

// Read the bytes back like a fresh page, without access to the original File.
async function pictureBytes(page, id) {
  return page.evaluate(async id => {
    const saved = await new Promise((resolve, reject) => {
      const open = indexedDB.open("wink-waiting-pictures");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction("pictures").objectStore("pictures").get(id);
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
        db.close();
      };
    });
    return saved ? Array.from(new Uint8Array(await saved[0].file.arrayBuffer())) : null;
  }, id);
}

test("picture failures keep the bytes and the original send ID", { timeout: 420000 }, async t => {
  const { page, open, link } = await setup(t);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await open();
  for (const stage of ["attachments", "messages"]) for (const status of [503, 413]) {
    await t.test(stage + " " + status, { timeout: 90000 }, async () => {
      const posted = [];
      const received = [];
      const failed = Promise.withResolvers();
      const posting = Promise.withResolvers();
      let refused = false;
      let release;
      const receipt = new Promise(resolve => { release = resolve; });
      const path = /\/api\/(attachments|bots\/one\/messages)$/;
      const reply = async route => {
        const request = route.request();
        const upload = request.url().endsWith("/attachments");
        const body = upload ? null : request.postDataJSON();
        if (upload) received.push(request.postDataBuffer());
        else posted.push(body);
        if (!refused && request.url().endsWith("/" + stage)) {
          refused = true;
          failed.resolve();
          return route.fulfill({ status, json: { error: "picture refused", code: status === 503 ? "INTERNAL_ERROR" : undefined } });
        }
        if (upload) return route.fulfill({ json: { path: "/tmp/photo.png", bytes: png.length, mime: "image/png" } });
        if (body.text.startsWith("caption")) { posting.resolve(); await receipt; }
        return route.fulfill({ json: { ok: true, threadId: body.threadId, message: {
          id: body.sendId, sendId: body.sendId, role: "user", kind: "text", at: Date.now(), text: body.text,
        } } });
      };
      try {
        // Let the first editor finish starting before reloading between cases.
        if (stage !== "attachments" || status !== 503) {
          await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
          await page.reload();
        }
        await page.frameLocator("iframe[data-t3-screen]").getByTestId("composer-editor").waitFor({ timeout: 45000 });
        await link(false);
        const box = page.locator("[data-orbit-composer]:visible").first();
        await box.fill("caption");
        await page.locator('input[type="file"][multiple]').first().setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
        await page.getByRole("button", { name: /send message/i }).click();
        await page.waitForFunction(() => window.rows().length === 1);
        await page.getByText("caption", { exact: true }).first().waitFor();
        const id = await page.evaluate(() => window.rows()[0].sendId);
        if (status === 503) {
          await box.fill("next line");
          await box.press("Enter");
        }
        await page.reload();
        await page.getByText("caption", { exact: true }).first().waitFor();
        await page.route(path, reply);
        await link(true);
        await failed.promise;
        await page.waitForTimeout(350);
        assert.ok(refused);
        assert.ok(!posted.some(row => row.text === "next line"), "later message overtook the picture");
        assert.deepEqual(await pictureBytes(page, id), [...png]);
        if (status === 413) {
          await page.reload();
          await page.getByText(/Not sent.*caption.*photo.png/).waitFor({ timeout: 5000 });
          await page.getByRole("button", { name: "Retry", exact: true }).click();
        }
        await posting.promise;
        assert.equal(posted.length, stage === "attachments" ? 1 : 2);
        for (const body of posted) {
          assert.equal(body.sendId, id);
          assert.match(body.text, /^caption[\s\S]*<attached-image path="\/tmp\/photo.png"/);
        }
        assert.deepEqual(await pictureBytes(page, id), [...png]);
        release();
        await page.waitForFunction(() => !window.rows().length, null, { timeout: 5000 });
        if (status === 503) assert.equal(posted.at(-1).text, "next line");
        assert.equal(await pictureBytes(page, id), null);
        assert.deepEqual(received, stage === "attachments" ? [png, png] : [png]);
      } finally {
        await link(true);
        release();
        await page.unroute(path, reply);
      }
    });
  }
});

test("Stop returns this chat's waiting messages before they can start", { timeout: 150000 }, async t => {
  const { page, open, link } = await setup(t);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await open("?stop=bot");
  for (const target of ["bot", "group"]) for (const stage of ["offline", "upload", "post"]) {
    await t.test(target + " " + stage, { timeout: 20000 }, async () => {
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      const sent = [];
      const cancelled = [];
      let linked = false;
      const routes = /\/api\/(attachments|(?:bots|groups)\/one\/(messages|interrupt|queue\/.+))$/;
      await page.route(routes, async route => {
        const req = route.request();
        const path = req.url();
        if (path.endsWith("/interrupt")) {
          if (req.postData()) cancelled.push(...(req.postDataJSON()?.sendIds ?? []));
          return route.fulfill({ json: { stopped: true, returned: [] } });
        }
        if (req.method() === "DELETE") {
          cancelled.push(path.split("/").at(-1));
          return route.fulfill({ json: { cancelled: true } });
        }
        if (path.endsWith("/attachments")) {
          if (!linked) return route.abort();
          if (stage === "upload") { held.resolve(); await release.promise; }
          return route.fulfill({ json: { path: "/tmp/photo.png", bytes: png.length, mime: "image/png" } });
        }
        const body = req.postDataJSON();
        sent.push(body.sendId);
        if (stage === "post") { held.resolve(); await release.promise; }
        return route.fulfill({ json: { cancelled: true, unsent: true, threadId: body.threadId } });
      });
      try {
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        await open("?stop=" + target);
        const box = page.locator("[data-orbit-composer]");
        await box.waitFor();
        await link(false);
        const first = stage === "offline" ? "words" : "caption";
        const second = first === "words" ? "caption" : "words";
        for (const text of [first, second]) {
          await box.fill(text);
          if (text === "caption") await page.locator('input[type="file"][multiple]').first()
            .setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
          await box.press("Enter");
          await page.waitForFunction(() => !document.querySelector("[data-orbit-composer]").value);
        }
        await page.waitForFunction(() => window.rows().length === 2, null, { timeout: 3000 });
        const ids = await page.evaluate(() => window.rows().map(row => row.sendId));
        const imageId = first === "caption" ? ids[0] : ids[1];
        assert.deepEqual(await pictureBytes(page, imageId), [...png]);
        if (stage !== "offline") {
          linked = true;
          await link(true);
          await held.promise;
        }
        await page.locator("[data-orbit-composer-stop]").click();
        await page.waitForTimeout(120);
        assert.deepEqual(await page.evaluate(() => window.rows()), []);
        release.resolve();
        linked = true;
        await link(true);
        await page.waitForTimeout(400);
        assert.equal(await box.inputValue(), first);
        assert.equal(await page.evaluate(() => window.quote()), "quote");
        assert.equal(await page.getByText(new RegExp("Not sent.*" + second)).count(), 1);
        if (first === "caption") await page.locator("[data-attachment-tray] img").first().waitFor({ timeout: 3000 });
        else await page.getByText(/Not sent.*caption.*photo.png/).waitFor({ timeout: 3000 });
        assert.deepEqual(await pictureBytes(page, imageId), [...png]);
        assert.deepEqual(sent, stage === "post" ? [ids[0]] : []);
        if (stage === "post") assert.ok(cancelled.includes(ids[0]));
      } finally {
        release.resolve();
        await page.unroute(routes);
      }
    });
  }
});

test("windows drain the stored chat in order and share a picture receipt", { timeout: 90000 }, async t => {
  const { page, open, link } = await setup(t);
  await open("?stop=bot");
  const peer = await page.context().newPage();
  const origin = new URL(page.url()).origin;
  await peer.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  for (const shared of [false, true]) {
    await t.test(shared ? "same picture in both windows" : "second window sends B and reconnects first", async () => {
      const routePattern = /\/api\/(attachments|bots\/one\/messages)$/;
      const attempts = [];
      let uploads = 0;
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const handle = async route => {
        if (route.request().url().endsWith("/attachments")) {
          uploads++;
          return route.fulfill({ json: { path: "/tmp/" + uploads + ".png", bytes: png.length, mime: "image/png" } });
        }
        const body = route.request().postDataJSON();
        attempts.push(body);
        if (attempts.length === 1) {
          started.resolve();
          await release.promise;
          return route.fulfill({ status: 503, json: { error: "starting" } });
        }
        return route.fulfill({ json: { threadId: body.threadId, message: {
          id: body.sendId, sendId: body.sendId, role: "user", kind: "text", at: Date.now(), text: body.text,
        } } });
      };
      try {
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
        await page.reload();
        await peer.goto(page.url());
        for (const p of [page, peer]) {
          await p.locator("[data-orbit-composer]").waitFor();
          await p.evaluate(() => window.link(false));
        }
        await link(false);
        const box = page.locator("[data-orbit-composer]");
        await box.fill("A");
        await page.locator('input[type="file"][multiple]').first()
          .setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
        await box.press("Enter");
        await page.waitForFunction(() => window.rows().length === 1);
        const id = await page.evaluate(() => window.rows()[0].sendId);
        assert.deepEqual(await pictureBytes(page, id), [...png]);
        if (shared) {
          await peer.reload();
          await peer.waitForFunction(() => !!window.link);
        } else {
          const second = peer.locator("[data-orbit-composer]");
          await second.fill("B");
          await second.press("Enter");
          await peer.waitForFunction(() => window.rows().length === 2);
        }
        for (const p of [page, peer]) await p.route(routePattern, handle);
        await peer.evaluate(() => window.link(true));
        await started.promise;
        await link(true);
        await page.waitForTimeout(250);
        assert.deepEqual(attempts.map(row => row.text[0]), ["A"]);
        release.resolve();
        await page.waitForFunction(() => window.rows().length === 0);
        for (const p of [page, peer]) {
          await p.waitForFunction(() => window.waiting() === 0, null, { timeout: 3000 });
          assert.equal(await p.getByText(/Not sent/).count(), 0);
        }
        assert.equal(uploads, 1);
        assert.deepEqual(attempts.map(row => row.text[0]), shared ? ["A", "A"] : ["A", "A", "B"]);
        assert.equal(attempts[1].sendId, id);
        assert.equal(attempts[1].text, attempts[0].text);
      } finally {
        release.resolve();
        for (const p of [page, peer]) await p.unroute(routePattern);
      }
    });
  }
});

test("queued receipt survives reopening until pickup or a returned draft", { timeout: 90000 }, async t => {
  const { page, open, link, posts } = await setup(t);
  let returned = [];
  const acknowledged = [];
  await page.route(/\/api\/bots\/one\/messages$/, route => {
    const { sendId, threadId } = route.request().postDataJSON();
    return route.fulfill({ json: { queued: true, queueId: sendId, threadId } });
  });
  await page.route(/\/api\/t3\/threads\/thread-one\/drafts(\/ack)?$/, route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { drafts: returned } });
    acknowledged.push(...route.request().postDataJSON().ids);
    return route.fulfill({ json: { acknowledged } });
  });
  await open("?stop=bot");
  const box = page.locator("[data-orbit-composer]");
  for (const pickup of [true, false]) {
    await box.waitFor();
    await link(false);
    await box.fill("held");
    if (!pickup) await page.locator('input[type="file"][multiple]').first()
      .setInputFiles({ name: "held.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
    await box.press("Enter");
    await page.waitForFunction(() => window.rows().length === 1);
    const sendId = await page.evaluate(() => window.rows()[0].sendId);
    await link(true);
    await page.waitForFunction(() => window.waiting() === 0);
    assert.equal(await page.evaluate(() => window.rows()[0]?.sendId), sendId);
    if (pickup) {
      await page.evaluate(id => window.pickup(id), sendId);
      await page.waitForFunction(() => !window.rows().length, null, { timeout: 3000 });
    } else {
      returned = [{ id: "returned", sendId, text: "held", replyToId: "quote" }];
      await page.reload();
      await page.waitForFunction(() => document.querySelector("[data-orbit-composer]")?.value === "held", null, { timeout: 4000 });
      assert.equal(await page.evaluate(() => window.quote()), "quote");
      assert.deepEqual(await page.evaluate(() => window.rows()), []);
      await page.reload();
      assert.equal(await box.inputValue(), "held");
      await page.locator("[data-attachment-tray] img").first().waitFor({ timeout: 3000 });
      assert.deepEqual(acknowledged, ["returned"]);
    }
  }
  assert.equal(posts.length, 2);
});

test("a full storage quota leaves the line in its editor and reports the failure", { timeout: 90000 }, async t => {
  const { chat, page, open, link, posts } = await setup(t);
  await chat.follow("one");
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("omb-failed-sends")) throw new DOMException("full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  for (const embedded of [true, false]) {
    await t.test(embedded ? "inside the grace period" : "saved chat", async () => {
      await open(embedded ? "" : "?stop=bot");
      const box = embedded ? page.frameLocator("iframe[data-t3-screen]").getByTestId("composer-editor")
        : page.locator("[data-orbit-composer]");
      await box.waitFor({ timeout: 45000 });
      await box.fill("keep these words");
      await link(false);
      try {
        await box.press("Enter");
        await page.waitForTimeout(150);
        assert.equal(embedded ? await box.textContent() : await box.inputValue(), "keep these words");
        assert.match(await page.evaluate(() => window.banner()), /try again/i);
        assert.equal(await page.evaluate(() => window.waiting()), 0);
      } finally {
        await link(true);
      }
    });
  }
  assert.deepEqual(posts, []);
});

test("an uncaptioned picture has no filename in its message text", { timeout: 60000 }, async t => {
  const { page, open, link, posts } = await setup(t);
  await open("?stop=bot");
  const box = page.locator("[data-orbit-composer]");
  await box.waitFor();
  await link(false);
  await page.locator('input[type="file"][multiple]').first().setInputFiles({
    name: "untitled.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
  });
  await box.press("Enter");
  await page.waitForFunction(() => window.rows().length === 1);
  await page.route(/\/api\/bots\/one\/messages$/, route => {
    const body = route.request().postDataJSON();
    return route.fulfill({ json: { threadId: body.threadId, message: {
      id: body.sendId, sendId: body.sendId, role: "user", kind: "text", at: Date.now(), text: body.text,
    } } });
  });
  await link(true);
  await page.waitForFunction(() => !window.rows().length);
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /^<attached-image path="[^"]+" \/>$/);
});

async function checkSendRow(frame) {
  const button = frame.getByRole("button", { name: /^(Send|Submit) message$/ });
  await button.click({ trial: true });
  const clip = await frame.getByRole("button", { name: "Attach a file" }).boundingBox();
  const send = await button.boundingBox();
  assert.ok(send.x > clip.x + clip.width);
  assert.equal(send.y + send.height / 2, clip.y + clip.height / 2);
}

test("Send shares the paperclip row and disappears when the draft is empty", { timeout: 120000 }, async t => {
  const { page, open } = await setup(t);
  await page.setViewportSize({ width: 390, height: 840 });
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  const expand = frame.getByRole("button", { name: "Expand composer" });
  await expand.waitFor({ timeout: 45000 });
  const send = frame.getByRole("button", { name: /^(Send|Submit) message$/ });
  assert.equal(await send.isVisible(), false);
  await expand.click();
  await editor.waitFor();
  assert.equal(await send.isVisible(), false);
  await editor.fill("Check the notes");
  await checkSendRow(frame);
  await editor.press("Shift+Enter");
  await page.keyboard.insertText("List the changes");
  await editor.press("Shift+Enter");
  await page.keyboard.insertText("Send a summary");
  await checkSendRow(frame);
  await page.setViewportSize({ width: 1440, height: 840 });
  await editor.click();
  await editor.press("ControlOrMeta+a");
  await editor.press("Backspace");
  await send.waitFor({ state: "hidden" });
});

test("phone picker opens from the resting composer and sends the chosen files", { timeout: 120000 }, async t => {
  const { page, open, chat, errors, link } = await setup(t);
  await chat.follow("one");
  await page.setViewportSize({ width: 390, height: 840 });
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ state: "attached", timeout: 45000 });
  await frame.locator("[data-chat-composer-main-surface]").waitFor();
  const attach = frame.getByRole("button", { name: "Attach a file", exact: true });
  await attach.waitFor({ timeout: 15000 });
  assert.equal(await attach.getAttribute("title"), "Attach a file");

  const pick = async files => {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), attach.click()]);
    assert.ok(chooser.isMultiple());
    await chooser.setFiles(files);
  };
  const photo = { name: "photo.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") };
  const notes = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("meeting notes") };
  const preview = frame.getByRole("button", { name: "Preview photo.png" });
  await pick([photo, notes]);
  await preview.waitFor();
  await checkSendRow(frame);
  const expand = frame.getByRole("button", { name: "Expand composer" });
  if (await expand.isVisible()) await expand.click();
  await frame.getByRole("button", { name: /File attachment, notes\.txt/ }).waitFor();
  // Choosing the same file again must fire another change.
  for (let i = 0; i < 2; i++) {
    await frame.getByRole("button", { name: "Remove photo.png" }).click();
    await preview.waitFor({ state: "hidden" });
    assert.equal(await frame.locator('form input[type="file"][multiple]').inputValue(), "");
    await pick([photo]);
    await preview.waitFor();
  }
  await frame.getByRole("button", { name: "Submit message" }).click();
  await chat.until(async () => (await chat.starts()).length === 1, "picked files sent");
  const [{ text }] = await chat.starts();
  assert.match(text, /Attached image "photo\.png"/);
  assert.match(text, /Attached file "notes\.txt"/);
  await chat.idle("one");
  await link(false);
  await attach.waitFor({ state: "hidden" });
  await page.locator("[data-orbit-composer]:visible").first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Attach a file" }).count(), 0);
  assert.deepEqual(errors, []);
});

test("phone picture centers open the preview and only the corner removes it", { timeout: 120000 }, async t => {
  const { page, open } = await setup(t, { hasTouch: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const input = frame.locator('form input[type="file"][multiple]');
  await frame.getByRole("button", { name: "Attach a file" }).waitFor({ timeout: 45000 });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  for (const count of [2, 1, 5]) {
    const names = Array.from({ length: count }, (_, i) => (i + 1) + ".png");
    await input.setInputFiles(names.map(name => ({ name, mimeType: "image/png", buffer: png })));
    await frame.getByRole("button", { name: "Preview 1.png" }).waitFor();
    const expand = frame.getByRole("button", { name: "Expand composer" });
    if (await expand.isVisible()) await expand.tap();
    const pictures = frame.locator("[data-chat-composer-expanded-image]");
    for (const name of names.toReversed()) {
      const preview = pictures.getByRole("button", { name: "Preview " + name });
      await preview.scrollIntoViewIfNeeded();
      const { x, y, width, height } = await preview.boundingBox();
      assert.deepEqual([width, height], [62, 62]);
      await page.touchscreen.tap(x + width / 2, y + height / 2);
      const dialog = frame.getByRole("dialog");
      await dialog.getByRole("img", { name, exact: true }).waitFor();
      await dialog.getByRole("button", { name: "Close image preview" }).tap();
      await dialog.waitFor({ state: "hidden" });
    }
    while (names.length) {
      const name = names.pop();
      await pictures.getByRole("button", { name: "Remove " + name }).tap();
      await pictures.locator('img[alt="' + name + '"]').waitFor({ state: "detached" });
      assert.deepEqual(await pictures.locator("img").evaluateAll(images => images.map(img => img.alt)), names);
    }
  }
});

const embeddedBox = page => page.frameLocator("iframe[data-t3-screen]").getByTestId("composer-editor");
const savedBox = page => page.locator("[data-orbit-composer]:visible").first();

test("each header pick during the first reply starts its own answer in order", { timeout: 120000 }, async t => {
  const { page, chat, open, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  const first = "gpt-5.4", second = "gpt-5.5";
  const expected = [first, second, first, second].map((model, i) => ({ model, text: "wait turn" + i }));
  for (const [i, { text, model }] of expected.entries()) {
    if (i) {
      // The second pick is still saving while its message goes out.
      if (i !== 1) assert.equal((await chat.pick("one", model)).status, 200);
      await page.evaluate(model => window.pick(model), model);
    }
    await editor.fill(text);
    // Wait only for acceptance of this message. The provider is still answering the first.
    await editor.evaluate(() => {
      const socket = window.WebSocket.prototype;
      const send = socket.send;
      window.accepted = false;
      socket.send = function (data) {
        const packet = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
        if (packet.payload?.type === "message.dispatch") {
          socket.send = send;
          this.addEventListener("message", function receipt(event) {
            const reply = JSON.parse(event.data);
            if (reply._tag !== "Exit" || reply.requestId !== packet.id) return;
            this.removeEventListener("message", receipt);
            window.accepted = reply.exit;
          });
        }
        return send.call(this, data);
      };
    });
    await editor.press("Enter");
    await page.waitForFunction(() => document.querySelector("iframe").contentWindow.accepted, undefined, { timeout: 30000 });
    const receipt = await editor.evaluate(() => window.accepted);
    assert.equal(receipt._tag, "Success", JSON.stringify({ i, receipt, errors, warnings: chat.warnings }));
    if (!i) await frame.getByText("first half,", { exact: false }).first().waitFor();
  }
  assert.deepEqual(await chat.starts(), expected.slice(0, 1));
  assert.equal((await chat.trace()).filter(row => row.method === "turn/steer").length, 0);
  for (const [i] of expected.entries()) await chat.release("turn" + i);
  await chat.until(async () => (await chat.starts()).length === expected.length, "all four answers");
  assert.deepEqual(await chat.starts(), expected);
  await chat.idle("one");
  async function switches() {
    const messages = frame.locator('[data-message-role="user"]');
    await messages.nth(3).waitFor();
    assert.deepEqual((await messages.allInnerTexts()).map(text => text.split("\n").find(line => line.includes("→")) ?? ""),
      ["", first + " → " + second, second + " → " + first, first + " → " + second]);
    assert.equal(await frame.getByText(/gpt-5\.[45] → gpt-5\.[45]/).count(), 3);
  }
  await switches();
  await page.reload();
  await switches();
  assert.deepEqual(errors, []);
});

test("the saved box sends its displayed pick even with an empty waiting line", { timeout: 120000 }, async t => {
  const { chat, page, open, posts } = await setup(t);
  await chat.follow("one");
  const release = await holdPage(page);
  try {
    await open();
    const box = savedBox(page);
    await box.waitFor();
    await page.evaluate(() => window.pick("gpt-5.5"));
    await box.fill("new pick");
    const posted = page.waitForResponse(r => r.url().endsWith("/bots/one/messages"));
    await box.press("Enter");
    assert.ok((await posted).ok());
    await chat.until(async () => (await chat.starts()).length, "message received");
    assert.equal(posts[0].headerSelection.model, "gpt-5.5");
    assert.deepEqual(await chat.starts(), [{ text: "new pick", model: "gpt-5.5" }]);
  } finally { release(); }
});

test("a third Enter cannot steer ahead of the same model's waiting line", { timeout: 120000 }, async t => {
  const { page, chat, box, started, release } = await preparing(t);
  try {
    await box.fill("wait first");
    await box.press("Enter");
    await started;
    await box.fill("Plum");
    await box.press("Enter");
    await page.waitForFunction(() => window.waiting() === 1);
  } finally { release(); }
  await page.waitForFunction(() => window.rows().some(row => row.sending.queued));
  await box.waitFor();
  await box.fill("Berry");
  const third = page.waitForRequest(r => r.url().endsWith("/send") && r.postData()?.includes("Berry"));
  await box.press("Enter");
  await third;
  await page.waitForFunction(() => !document.querySelector("iframe").contentDocument.winkSending);
  await chat.release("first");
  const inputs = async () => (await chat.trace()).filter(row => ["turn/start", "turn/steer"].includes(row.method));
  await chat.until(async () => (await inputs()).length >= 3, "three messages received");
  await chat.idle("one");
  assert.deepEqual((await inputs()).map(row => row.text), ["wait first", "Plum", "Berry"]);
});

test("Enter as the first receipt clears keeps the next pick", { timeout: 120000 }, async t => {
  const { page, chat, box, started, release } = await preparing(t);
  try {
    await box.fill("Apple");
    await box.press("Enter");
    await started;
    await page.evaluate(() => window.pick("gpt-5.5"));
    await box.fill("Plum");
    // The saved command disappears before the editor has finished submitting.
    await box.evaluate(editor => {
      const socket = window.WebSocket.prototype;
      const receipt = socket.receipt;
      socket.receipt = function (packet) {
        const pending = document.winkSending;
        const handled = receipt.call(this, packet);
        if (pending && !document.winkSending) {
          socket.receipt = receipt;
          editor.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true,
          }));
        }
        return handled;
      };
    });
  } finally { release(); }
  await page.waitForFunction(() => {
    const doc = document.querySelector("iframe").contentDocument;
    return doc.body.innerText.includes("Still sending your previous message") ||
      doc.querySelector('[data-testid="composer-editor"]')?.textContent === "";
  });
  assert.equal(await box.textContent(), "", "the follow-up left the box");
  await chat.until(async () => (await chat.starts()).length >= 2, "both messages received");
  await chat.idle("one");
  assert.deepEqual(await chat.starts(), [{ text: "Apple", model: "gpt-5.4" }, { text: "Plum", model: "gpt-5.5" }]);
});

for (const reopen of [false, true]) {
  test("a follow-up during picture preparation waits for its own model" + (reopen ? " after reopening" : ""),
    { timeout: 120000 }, t => followDuringUpload(t, reopen));
}

async function followDuringUpload(t, reopen) {
  const { page, chat, open } = await setup(t);
  await chat.follow("one");
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 45000 });
  const uploading = Promise.withResolvers(), release = Promise.withResolvers();
  const sent = Promise.withResolvers(), cut = Promise.withResolvers();
  await page.route("**/send", async route => {
    const packets = route.request().postDataJSON().data.map(raw => JSON.parse(raw));
    if (reopen && packets.some(p => p.payload?.type === "message.dispatch")) {
      sent.resolve();
      await cut.promise;
      return route.abort().catch(() => {});
    }
    if (packets.some(p => p.tag === "attachments.createUploadUrl" || p.tag === "assets.persistChatAttachments")) {
      uploading.resolve();
      await release.promise;
    }
    await route.continue();
  });
  try {
    await page.evaluate(() => window.pick("gpt-5.5"));
    await frame.locator('form input[type="file"][multiple]').setInputFiles(waitingPhoto);
    await frame.getByRole("button", { name: "Preview full.png" }).waitFor();
    await box.fill("read the photo");
    await box.press("Enter");
    await uploading.promise;
    await page.evaluate(() => window.pick("gpt-5.4"));
    await box.fill("follow-up");
    await box.press("Enter");
    const warning = "Still sending your previous message";
    await page.waitForFunction(warning => {
      const doc = document.querySelector("iframe").contentDocument;
      return doc.body.innerText.includes(warning) || window.waiting();
    }, warning);
    assert.ok(!(await frame.locator("body").innerText()).includes(warning), warning);
    assert.equal(await box.textContent(), "");
    assert.deepEqual(await chat.starts(), []);
    if (reopen) {
      release.resolve();
      await sent.promise;
      const url = page.url();
      await page.close();
      const back = await page.context().newPage();
      await back.route("**/*", r => r.request().url().startsWith(new URL(url).origin + "/") ? r.continue() : r.abort());
      await back.goto(url);
    }
  } finally { release.resolve(); cut.resolve(); }
  await chat.until(async () => (await chat.starts()).length >= 2, "photo and follow-up received");
  await chat.idle("one");
  const starts = await chat.starts();
  assert.equal(starts.length, 2);
  assert.match(starts[0].text, /^read the photo[\s\S]*Attached image "full\.png"/);
  assert.equal(starts[0].model, "gpt-5.5");
  assert.deepEqual(starts[1], { model: "gpt-5.4", text: "follow-up" });
}

async function preparing(t, media) {
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let waiting = true;
  const release = () => { waiting = false; ready.resolve(); };
  const fixture = await setup(t, { services: { media, updating() {
    if (waiting) { started.resolve(); return ready.promise; }
  } } });
  const { chat, page, open } = fixture;
  await chat.follow("one");
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  return { ...fixture, box, release, started: started.promise };
}

for (const seconds of [20, 40, 90]) {
  test("one visible picture during " + seconds + " seconds of preparation", { timeout: 200000 }, async t => {
    const { page, chat, box, release, started } = await preparing(t);
    const frame = page.frameLocator("iframe[data-t3-screen]");
    const text = "please check this picture " + "in detail ".repeat(70).trim();
    const stream = current.stream;
    const pings = [];
    page.on("request", req => {
      if (req.url().endsWith("/send") && req.postDataJSON().data.some(raw => JSON.parse(raw)._tag === "Ping")) pings.push(req);
    });
    try {
      await frame.locator('form input[type="file"][multiple]').setInputFiles(waitingPhoto);
      await frame.getByRole("button", { name: "Preview full.png" }).waitFor();
      await box.fill(text);
      await box.press("Enter");
      await started;
      await frame.locator('[data-message-role="user"]').first().waitFor();
      const check = await box.evaluate((editor, seconds) => new Promise(resolve => {
        const doc = editor.ownerDocument;
        const until = performance.now() + seconds * 1000;
        function observe() {
          const rows = doc.querySelectorAll('[data-message-role="user"]');
          if (rows.length !== 1 || !rows[0].getClientRects().length || !editor.editor.isEmpty ||
              /Some requests are slow|Message (may not have been|not) sent/.test(doc.body.innerText)) return resolve(doc.body.innerText.slice(-300));
          if (performance.now() >= until) return resolve("steady");
          requestAnimationFrame(observe);
        }
        observe();
      }), seconds);
      assert.equal(check, "steady");
      assert.ok(pings.length, "the page checked its link");
      assert.ok(!stream.destroyed && current.stream === stream, "the same stream is still open");
      t.diagnostic(seconds + " seconds, " + pings.length + " link checks");
    } finally { release(); }
    await chat.until(async () => (await chat.starts()).length > 0, "prepared picture");
    await chat.idle("one");
    assert.equal((await chat.starts()).length, 1);
    const [{ text: received }] = await chat.starts();
    assert.ok(received.includes(text));
    assert.match(received, /Attached image "full.png"/);
    assert.equal(await box.textContent(), "");
    assert.equal(await frame.locator('[data-message-role="user"]').count(), 1);
  });
}

for (const cut of ["stream", "post", "offline"]) {
  test("pending send survives " + cut + " without returning a duplicate or warning", { timeout: 120000 }, async t => {
    const { chat, page, box, started, release } = await preparing(t);
    const posted = Promise.withResolvers(), fail = Promise.withResolvers();
    let cuts = 0;
    if (cut === "post") await page.route("**/send", async route => {
      if (cuts >= 4 || !route.request().postDataJSON().data.some(raw => JSON.parse(raw).payload?.type === "message.dispatch")) return route.continue();
      cuts++;
      posted.resolve();
      await fail.promise;
      await route.abort();
    });
    const line = "keep through " + cut;
    const draft = cut === "offline" ? "" : "later draft";
    try {
      await box.fill(line);
      await box.press("Enter");
      await (cut === "post" ? posted.promise : started);
      if (draft) await box.fill(draft);
      await box.evaluate(el => {
        const doc = el.ownerDocument;
        new MutationObserver(() => {
          if (/Message (may not have been|not) sent/.test(doc.body.innerText)) doc.warned = true;
        }).observe(doc.body, { childList: true, subtree: true });
      });
      if (cut === "offline") await page.context().setOffline(true);
      if (cut === "post") fail.resolve();
      else current.stream.destroy();
      await page.waitForTimeout(cut === "offline" ? 17500 : 1400);
    } finally {
      release();
      fail.resolve();
      if (cut === "offline") await page.context().setOffline(false);
    }
    await chat.until(async () => (await chat.starts()).length > 0, line, 35000);
    await chat.idle("one");
    await page.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith("wink.unanswered:")));
    assert.deepEqual((await chat.starts()).map(row => row.text), [line]);
    if (cut === "post") assert.equal(cuts, 4);
    assert.equal(await box.textContent(), draft);
    assert.equal(await box.evaluate(el => !!el.ownerDocument.warned), false);
    assert.equal(await page.frameLocator("iframe[data-t3-screen]").locator('[data-message-role="user"]').count(), 1);
  });
}

test("a receipt collected by another window releases the original editor", { timeout: 120000 }, async t => {
  const { page, chat, box, started, release } = await preparing(t);
  const resume = Promise.withResolvers();
  await page.route("**/ws", async route => { await resume.promise; await route.continue(); });
  try {
    await box.fill("sent from here");
    await box.press("Enter");
    await started;
    current.stream.destroy();
    release();
    await chat.until(async () => (await chat.starts()).length === 1, "first send");
    await chat.idle("one");
    const peer = await page.context().newPage();
    await peer.goto(page.url());
    await peer.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith("wink.unanswered:")));
    await peer.close();
  } finally { release(); resume.resolve(); }
  await page.waitForFunction(() => !document.querySelector("iframe").contentDocument.documentElement.dataset.winkDisconnected);
  await box.fill("also from here");
  await box.press("Enter");
  await chat.until(async () => (await chat.starts()).length >= 2, "next send from the original editor", 6000);
  assert.deepEqual((await chat.starts()).map(row => row.text), ["sent from here", "also from here"]);
});

test("Enter while only the chat stream is down sends once after reconnect", { timeout: 120000 }, async t => {
  const { page, chat, open } = await setup(t);
  await chat.follow("one");
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  await box.fill("only chat disconnected");
  const resume = Promise.withResolvers();
  await page.route("**/ws", async route => { await resume.promise; await route.continue(); });
  current.stream.destroy();
  try {
    await page.waitForTimeout(1150);
    await box.press("Enter");
  } finally { resume.resolve(); }
  await chat.until(async () => (await chat.starts()).length > 0, "chat-only send", 15000);
  await chat.idle("one");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["only chat disconnected"]);
  assert.equal(await box.textContent(), "");
});

for (const cut of [false, true]) test("the next message goes out at once after a window question that " + (cut ? "failed" : "was sent"),
  { timeout: 120000 }, async t => {
  const { page, chat, open, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  if (cut) await page.route("**/send", route =>
    route.request().postData().includes("about this window") ? route.abort() : route.continue());
  assert.equal(await page.evaluate(() => window.ask("about this window").then(() => true, () => false)), !cut);
  const asked = cut ? [] : ["about this window"];
  await chat.until(async () => cut || (await chat.starts()).length, "question");
  if (!cut) await chat.idle("one");
  await box.fill("next line");
  await box.press("Enter");
  await chat.until(async () => (await page.evaluate(() => window.waiting())) || (await chat.starts()).length > asked.length, "next line", 8000);
  assert.equal(await page.evaluate(() => window.waiting()), 0, "the next line waits");
  // The engine adds the picture's path below the question.
  const sent = async () => (await chat.starts()).map(row => row.text.split("\n")[0]);
  assert.deepEqual(await sent(), [...asked, "next line"]);
  await chat.idle("one");
  // The question already reported its failure, so a reopened chat must not send it.
  await page.reload();
  await box.waitFor({ timeout: 60000 });
  await page.waitForTimeout(1000);
  assert.deepEqual(await sent(), [...asked, "next line"]);
  assert.deepEqual(errors, []);
});

test("a later Enter on a disconnected page waits for the cut command", { timeout: 120000 }, async t => {
  const { page, chat, open } = await setup(t);
  await chat.follow("one");
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  const resume = Promise.withResolvers(), cut = Promise.withResolvers(), replay = Promise.withResolvers();
  await page.route("**/ws", async route => { await resume.promise; await route.continue(); });
  let attempts = 0;
  await page.route("**/send", async route => {
    if (route.request().postDataJSON().data.some(raw => JSON.parse(raw).payload?.type === "message.dispatch")) {
      if (!attempts++) { cut.resolve(); return route.abort(); }
      await replay.promise;
    }
    await route.continue();
  });
  try {
    await box.fill("original command");
    await box.press("Enter");
    await cut.promise;
    await page.waitForTimeout(1150);
    await box.fill("next line");
    await box.press("Enter");
    await page.waitForFunction(() => window.rows().length === 1);
    resume.resolve();
    await page.waitForTimeout(1500);
    assert.deepEqual(await chat.starts(), []);
  } finally { resume.resolve(); replay.resolve(); }
  await chat.until(async () => (await chat.starts()).length >= 2, "ordered messages");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["original command", "next line"]);
});

for (const locks of [true, false]) test("an already open window takes over the cut command when the sender closes" +
  (locks ? "" : " without browser locks"), { timeout: 90000 }, async t => {
  const { chat, page, open } = await setup(t);
  await chat.follow("one");
  if (!locks) await page.context().addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  await open();
  const first = embeddedBox(page);
  await first.waitFor({ timeout: 60000 });
  const peer = await page.context().newPage();
  const origin = new URL(page.url()).origin;
  await peer.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await peer.goto(page.url());
  await embeddedBox(peer).waitFor({ timeout: 60000 });
  const cut = Promise.withResolvers();
  const attempts = [];
  await page.route("**/send", route => {
    const command = route.request().postDataJSON().data.map(raw => JSON.parse(raw)).find(row => row.payload?.type === "message.dispatch");
    if (!command) return route.continue();
    cut.resolve(command.payload);
    return route.abort();
  });
  peer.on("request", req => {
    if (req.url().endsWith("/send")) for (const raw of req.postDataJSON().data) {
      const { payload } = JSON.parse(raw);
      if (payload?.type === "message.dispatch") attempts.push(payload);
    }
  });
  await first.fill("A from the closed window");
  await first.press("Enter");
  const original = await cut.promise;
  await first.fill("B next");
  await first.press("Enter");
  await peer.waitForFunction(() => window.rows().some(row => row.text === "B next" && row.sending.behind));
  assert.deepEqual(attempts, []);
  await page.close();
  await chat.until(async () => (await chat.starts()).length >= 2, "both messages without reloading", 10000);
  await chat.idle("one");
  assert.deepEqual(attempts, [original]);
  assert.deepEqual((await chat.starts()).map(row => row.text), ["A from the closed window", "B next"]);
  await peer.waitForFunction(() => !window.waiting() && !Object.keys(localStorage).some(key => key.startsWith("wink.unanswered:")));
});

for (const where of ["first box", "second window", "first box with a refusal"]) {
  test("a later line in the " + where + " waits for a cut command", { timeout: 120000 }, async t => {
    const refused = where.endsWith("refusal");
    const { chat, page, open } = await setup(t);
    await chat.follow("one");
    await open();
    const first = embeddedBox(page);
    await first.waitFor({ timeout: 60000 });
    const peer = where === "second window" ? await page.context().newPage() : undefined;
    if (peer) {
      const origin = new URL(page.url()).origin;
      await peer.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
      await peer.goto(page.url());
      await embeddedBox(peer).waitFor({ timeout: 60000 });
    }

    const cut = Promise.withResolvers(), resume = Promise.withResolvers();
    const interrupt = route => {
      if (!route.request().postDataJSON().data.some(raw => JSON.parse(raw).payload?.type === "message.dispatch")) return route.continue();
      cut.resolve();
      return route.abort();
    };
    await page.route("**/send", interrupt);
    await first.fill("A before the drop");
    await first.press("Enter");
    await cut.promise;
    const next = peer ?? page;
    const box = peer ? embeddedBox(peer) : savedBox(page);
    if (!peer) {
      await page.route(/\/api\/t3\/screen\?/, async route => { await resume.promise; await route.continue(); });
      await page.unroute("**/send", interrupt);
      if (refused) await page.route("**/send", route =>
        route.request().postData()?.includes("A before the drop") ? route.fulfill({ status: 413 }) : route.continue());
      await page.reload();
    }
    let before, behind;
    try {
      await box.waitFor();
      const keys = await next.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("wink.unanswered:")));
      assert.equal(keys.length, 1);
      await box.fill("B after the drop");
      const early = Promise.withResolvers();
      next.on("request", req => {
        if (req.method() === "POST" && /\/(send|messages)$/.test(req.url()) && req.postData()?.includes("B after the drop")) early.resolve(false);
      });
      await box.press("Enter");
      behind = await Promise.race([
        next.waitForFunction(key => window.rows().some(row => row.sending?.behind === key), keys[0]).then(() => true),
        early.promise,
      ]);
      if (!behind) {
        await chat.until(async () => (await chat.starts()).length, "early start", 8000);
        await chat.idle("one");
      }
      before = await chat.starts();
    } finally { resume.resolve(); }
    if (peer) {
      await page.unroute("**/send", interrupt);
      await page.reload();
    }
    const expected = refused ? ["B after the drop"] : ["A before the drop", "B after the drop"];
    await chat.until(async () => (await chat.starts()).length >= expected.length, "ordered messages");
    await chat.idle("one");
    assert.deepEqual((await chat.starts()).map(row => row.text), expected);
    assert.deepEqual(before, []);
    assert.ok(behind);
    await next.waitForFunction(() => !window.waiting() && !Object.keys(localStorage).some(k => k.startsWith("wink.unanswered:")));
    // The fixture has no event stream for pickup of a queued second line.
    const queued = await next.evaluate(() => window.rows().filter(row => row.sending.queued).map(row => row.sendId));
    for (const id of queued) await next.evaluate(id => window.pickup(id), id);
    await next.waitForFunction(() => !window.rows().length);
    if (refused) {
      await embeddedBox(next).waitFor();
      assert.equal(await embeddedBox(next).textContent(), "A before the drop");
    }
  });
}

test("a paste too long to send comes back in full and the next message goes out", { timeout: 120000 }, async t => {
  const { chat, page, open, link, posts } = await setup(t);
  await chat.follow("one");
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  await link(false);
  const saved = savedBox(page);
  await saved.waitFor();
  const paste = "one long line\n".repeat(9300) + "end";
  await saved.fill("What broke here?");
  await saved.evaluate((box, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, paste);
  await saved.press("Enter");
  await page.waitForFunction(() => window.rows().length === 1);
  await saved.fill("the next line");
  await saved.press("Enter");
  await page.waitForFunction(() => window.rows().length === 2);
  assert.deepEqual(posts, []);
  await link(true);
  await chat.until(async () => (await chat.starts()).length, "the next message", 15000);
  await chat.idle("one");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["the next line"]);
  assert.equal(posts.length, 2);
  await page.waitForFunction(paste => {
    const box = document.querySelector("iframe").contentDocument.querySelector('[data-testid="composer-editor"]');
    return box?.editor?.getText({ blockSeparator: "\n" }) === "What broke here?\n\n" + paste;
  }, paste);
});

test("a refused message comes back with its picture and file above newer words", { timeout: 120000 }, async t => {
  const { page, open, errors } = await setup(t);
  await page.route("**/api/instances*", route => route.fulfill({ json: { instances: [{ instanceId: "codex", driverKind: "codex", displayName: "Codex",
    snapshot: { state: "available", authenticated: true }, models: { default: "gpt-5.4", options: [] }, capabilities: { images: true } }] } }));
  await page.route("**/api/attachments/*", route => route.fulfill({ contentType: "image/png", body: waitingPhoto.buffer }));
  const refuse = Promise.withResolvers();
  await page.route("**/bots/one/messages", async route => {
    await refuse.promise;
    return route.fulfill({ status: 413, json: { error: "Too large" } });
  });
  const release = await holdPage(page);
  await open();
  const box = savedBox(page);
  await box.fill("look at these");
  await page.locator('input[type="file"][multiple]').first().setInputFiles([waitingPhoto, { name: "plan.md", mimeType: "text/markdown", buffer: Buffer.from("# plan") }]);
  await page.waitForFunction(() => {
    const chips = JSON.parse(localStorage["omb-draft-attachments"] ?? "{}")["bot:one:thread-one"];
    return chips?.length === 2 && chips.every(chip => chip.kind !== "upload");
  });
  const sent = page.waitForRequest("**/bots/one/messages");
  await box.press("Enter");
  await sent;
  await box.fill("and this");
  refuse.resolve();
  await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("omb-failed-sends:") && !JSON.parse(localStorage[key]).send.sending));
  release();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  await page.waitForFunction(() => document.querySelector("iframe")?.contentDocument?.querySelector('[data-testid="composer-editor"]')?.textContent, undefined, { timeout: 60000 });
  assert.match(await embeddedBox(page).textContent(), /^look at these\s+and this/);
  await frame.locator("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]").first().waitFor();
  assert.equal(await frame.locator("[data-composer-mention-chip]").count(), 1);
  assert.deepEqual(errors, []);
});

test("a missing picture returns for a new pick without holding the next message", { timeout: 90000 }, async t => {
  const { chat, page, open, posts } = await setup(t);
  await chat.follow("one");
  const resume = Promise.withResolvers();
  await page.route(/\/api\/t3\/screen\?/, async route => { await resume.promise; await route.continue(); });
  await open();
  const box = savedBox(page);
  const key = "wink.unanswered:/api/t3/screen/one/previous:cut";
  const checked = page.waitForResponse(res => res.url().endsWith("/receipts"));
  try {
    await box.waitFor();
    await page.evaluate(key => {
      const payload = {
        type: "message.dispatch", threadId: "previous", commandId: "cut", messageId: "original", text: "missing photo caption",
        attachments: [{ id: "old-picture", name: "missing.png", sizeBytes: 42, mimeType: "image/png" }],
      };
      localStorage.setItem(key, JSON.stringify({ at: Date.now(), chatId: "thread-one", payload }));
    }, key);
    await box.fill("the next line");
    await box.press("Enter");
    await page.waitForFunction(key => window.rows().some(row => row.sending.behind === key), key);
  } finally { resume.resolve(); }
  assert.deepEqual((await (await checked).json()).receipts, [{ received: false, files: [null] }]);
  await page.waitForFunction(key => !localStorage.getItem(key) && !window.waiting(), key, { timeout: 10000 });
  await chat.until(async () => (await chat.starts()).length, "the next message", 10000);
  await chat.idle("one");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await page.getByRole("button", { name: "Pick the file again to resume" }).waitFor();
    assert.equal(await box.inputValue(), "missing photo caption");
    assert.equal(await page.getByText("missing.png", { exact: true }).count(), 1);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
    await box.press("Enter");
    assert.equal(await box.inputValue(), "missing photo caption");
  }
  assert.deepEqual(posts.map(p => p.text), ["the next line"]);
  assert.deepEqual((await chat.starts()).map(row => row.text), ["the next line"]);
});

for (const outcome of ["Stop", "Stop and restart", "refusal"]) {
  test("reopening after " + outcome + " never starts a returned picture on the next reload", { timeout: 120000 }, async t => {
    let picture;
    const media = { save(_meta, bytes) { picture = bytes; return '<attached-image path="C:/data/11-22.png" />'; } };
    const { chat, page, box, started, release } = await preparing(t, media);
    const url = page.url();
    const caption = "bring back after " + outcome;
    let key;
    const savedStop = () => {
      const store = history(chatFolder(join(chat.root, "data"), "thread-one"));
      try { return store.stopped.has(key); } finally { store.close(); }
    };
    try {
      const frame = page.frameLocator("iframe[data-t3-screen]");
      await frame.locator('form input[type="file"][multiple]').setInputFiles(waitingPhoto);
      await frame.getByRole("button", { name: "Preview full.png" }).waitFor();
      await box.fill(caption);
      await box.press("Enter");
      await started;
      assert.deepEqual(picture, waitingPhoto.buffer);
      key = await page.evaluate(() => {
        const raw = Object.entries(localStorage).find(([name]) => name.startsWith("wink.unanswered:"))[1];
        const { commandId, messageId } = JSON.parse(raw).payload;
        return JSON.stringify([commandId, messageId]);
      });
      await page.close();
      if (outcome !== "refusal") {
        const result = await chat.request("POST", "bots/one/interrupt", { threadId: "thread-one" });
        assert.equal(result.status, 200);
        assert.equal(result.body.stopped, true);
        assert.equal(savedStop(), true);
      } else chat.wire.mode = "refuse";
    } finally { release(); }
    if (outcome === "Stop and restart") {
      assert.deepEqual(await chat.starts(), []);
      await chat.restart();
      await chat.follow("one");
    }
    let context = page.context();
    if (outcome === "refusal") {
      // Start with only the interrupted command, without the editor's own pictures.
      const storageState = await context.storageState();
      for (const origin of storageState.origins) origin.localStorage = origin.localStorage.filter(row => row.name.startsWith("wink.unanswered:"));
      context = await browser.newContext({ storageState });
      t.after(() => context.close());
    }
    const back = await context.newPage();
    await back.route("**/*", r => r.request().url().startsWith(new URL(url).origin + "/") ? r.continue() : r.abort());
    await back.route("**/api/attachments/11-22.png", route => route.fulfill({ contentType: "image/png", body: picture }));
    const sends = [];
    back.on("request", req => {
      if (req.url().endsWith("/send")) for (const raw of req.postDataJSON().data) {
        const { payload } = JSON.parse(raw);
        if (payload?.type === "message.dispatch") sends.push(payload);
      }
    });
    const editor = embeddedBox(back);
    const snapshots = [];
    for (let step = 0; step < 2; step++) {
      if (step) await back.reload();
      else await back.goto(url);
      await editor.waitFor({ state: "attached", timeout: 60000 });
      await back.waitForFunction(() => {
        const doc = document.querySelector("iframe").contentDocument;
        return !doc.winkSending && !doc.documentElement.dataset.winkDisconnected;
      });
      await back.waitForTimeout(750);
      chat.wire.mode = undefined;
      snapshots.push(await back.evaluate(() => {
        const doc = document.querySelector("iframe").contentDocument;
        return {
          text: doc.querySelector('[data-testid="composer-editor"]').textContent,
          pictures: doc.querySelectorAll('button[aria-label="Preview full.png"]').length,
          pending: Object.keys(localStorage).filter(key => key.startsWith("wink.unanswered:")).length,
        };
      }));
    }
    t.diagnostic(JSON.stringify(snapshots));
    assert.deepEqual(await chat.starts(), []);
    assert.equal(sends.length, 1);
    assert.equal(savedStop(), false);
    for (const snapshot of snapshots) assert.deepEqual(snapshot, { text: caption, pictures: 1, pending: 0 });
  });
}

test("Stop during preparation returns the draft once without an error", { timeout: 120000 }, async t => {
  const { chat, box, page, started, release } = await preparing(t);
  try {
    await box.fill("stop before pickup");
    await box.press("Enter");
    await started;
    const result = await chat.request("POST", "bots/one/interrupt", { threadId: "thread-one" });
    assert.equal(result.body.stopped, true);
    await page.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith("wink.unanswered:")));
  } finally { release(); }
  await page.waitForTimeout(500);
  assert.equal(await box.textContent(), "stop before pickup");
  assert.doesNotMatch(await box.evaluate(el => el.ownerDocument.body.innerText), /Message (may not have been|not) sent|Failed to send|Stopped/);
  assert.deepEqual(await chat.starts(), []);
});

test("a refused message comes back once with its words", { timeout: 120000 }, async t => {
  const { chat, box, page, started, release } = await preparing(t);
  try {
    await box.fill("refused line");
    await box.press("Enter");
    await started;
    chat.wire.mode = "refuse";
  } finally { release(); }
  await page.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith("wink.unanswered:")));
  await page.waitForTimeout(500);
  assert.equal(await box.textContent(), "refused line");
  assert.deepEqual(await chat.starts(), []);
});

test("a refused send request returns the caption once instead of replaying", { timeout: 120000 }, async t => {
  const { chat, page, open } = await setup(t);
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  let refused = 0;
  await page.route("**/send", route => {
    if (!route.request().postDataJSON().data.some(raw => JSON.parse(raw).payload?.type === "message.dispatch")) return route.continue();
    refused++;
    return route.fulfill({ status: 413 });
  });
  await box.fill("keep this draft");
  await box.press("Enter");
  await page.waitForTimeout(3000);
  assert.equal(await box.textContent(), "keep this draft");
  assert.equal(refused, 1);
  assert.deepEqual(await chat.starts(), []);
});

test("normal Enter to visible row", { timeout: 240000, skip: !process.env.WINK_SEND_BENCH }, async t => {
  const { chat, page, open } = await setup(t);
  await chat.follow("one");
  await open();
  const editor = embeddedBox(page);
  await editor.waitFor({ timeout: 60000 });
  const times = [];
  for (let i = 0; i < 13; i++) {
    const text = "ordinary line " + i;
    await editor.fill(text);
    const time = await editor.evaluate(async (box, line) => {
      const start = performance.now();
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
      do {
        await new Promise(requestAnimationFrame);
        if (box.editor.isEmpty && [...document.querySelectorAll('[data-message-role="user"]')]
          .some(row => row.textContent.includes(line) && row.getClientRects().length)) return performance.now() - start;
      } while (performance.now() - start < 3000);
      throw new Error("No visible row");
    }, text);
    if (i) times.push(time);
    await chat.until(async () => (await chat.starts()).length === i + 1, text);
    await chat.idle("one");
  }
  const ordered = times.toSorted((a, b) => a - b);
  t.diagnostic(JSON.stringify({ median: (ordered[5] + ordered[6]) / 2, times }));
});

test("simultaneous Enter in two windows keeps both sends across reload", { timeout: 150000 }, async t => {
  const { page, open, posts } = await setup(t);
  await open("?stop=bot");
  const peer = await page.context().newPage();
  const origin = new URL(page.url()).origin;
  await peer.route("**/*", r => r.request().url().startsWith(origin + "/") ? r.continue() : r.abort());
  await peer.goto(page.url());
  const pages = [page, peer];
  await Promise.all(pages.map(async (p, i) => {
    const box = savedBox(p);
    await box.waitFor();
    await p.evaluate(() => window.link(false));
    await box.fill(i ? "second window" : "first window");
    // Both writers see the same initial snapshot until both presses finish.
    await p.evaluate(() => {
      const read = Storage.prototype.getItem;
      const snapshot = localStorage.getItem("omb-failed-sends");
      Storage.prototype.getItem = function (key) {
        return key === "omb-failed-sends" ? snapshot : read.call(this, key);
      };
    });
  }));
  await Promise.all(pages.map(p => savedBox(p).press("Enter")));
  await peer.close();
  await page.reload();
  await page.waitForFunction(() => !!window.rows);
  const rows = await page.evaluate(() => window.rows().map(row => row.text));
  assert.deepEqual([...rows].sort(), ["first window", "second window"]);
  await page.route("**/bots/one/messages", route => {
    const { threadId, sendId, text } = route.request().postDataJSON();
    return route.fulfill({ json: { threadId, message: { id: sendId, sendId, text, role: "user", kind: "text", at: Date.now() } } });
  });
  await page.evaluate(() => window.link(true));
  await page.waitForFunction(() => !window.rows().length);
  assert.deepEqual(posts.map(post => post.text), rows);
});

test("a command cut in flight survives closing the disconnected page", { timeout: 150000 }, async t => {
  const { page, chat, open } = await setup(t);
  await chat.follow("one");
  const cuts = [];
  await page.route("**/send", async route => {
    const frames = route.request().postDataJSON().data.map(frame => JSON.parse(frame));
    const command = frames.find(frame => frame.payload?.type === "message.dispatch");
    if (!command) return route.continue();
    cuts.push(command.payload);
    return route.abort();
  });
  await open();
  const editor = embeddedBox(page);
  await editor.waitFor({ timeout: 60000 });
  await page.evaluate(() => window.pick("gpt-5.5"));
  await editor.fill("only in flight");
  await editor.press("Enter");
  await chat.until(async () => cuts.length > 0, "cut the outgoing command");
  await page.evaluate(() => window.link(false));
  await page.waitForTimeout(3300);
  assert.deepEqual(await chat.starts(), []);
  const unresolved = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("wink.unanswered:")));
  assert.equal(unresolved.length, 1);
  const url = page.url();
  await page.close();
  const back = await page.context().newPage();
  const replayed = [];
  back.on("request", r => {
    if (r.url().endsWith("/send")) for (const data of r.postDataJSON().data) {
      const { payload } = JSON.parse(data);
      if (payload?.type === "message.dispatch") replayed.push(payload);
    }
  });
  await back.route("**/*", r => r.request().url().startsWith(new URL(url).origin + "/") ? r.continue() : r.abort());
  await back.goto(url);
  await embeddedBox(back).waitFor({ timeout: 60000 });
  await chat.until(async () => (await chat.starts()).length, "original command picked up", 10000);
  await chat.idle("one");
  assert.deepEqual(replayed, [cuts[0]]);
  await back.waitForFunction(key => !localStorage.getItem(key), unresolved[0][0]);
  // Reopen with a missing receipt after the PC already accepted this ID.
  // Put it back while no chat is open: an open one takes it over at once.
  await back.goto(new URL("/@vite/client", url).href);
  await back.evaluate(([key, value]) => localStorage.setItem(key, value), unresolved[0]);
  await back.goto(url);
  await embeddedBox(back).waitFor({ timeout: 60000 });
  await back.waitForFunction(key => !localStorage.getItem(key), unresolved[0][0]);
  assert.deepEqual(replayed, [cuts[0]]);
  assert.deepEqual(await chat.starts(), [{ text: "only in flight", model: "gpt-5.5" }]);
});

test("after an edit in another window only the undelivered command comes back", { timeout: 150000 }, async t => {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.4" }));
  const { threadId: savedId } = store.createBot({ name: "One" }, { seedMessages: false });
  const { page, open, chat } = await setup(t, { services: { record: { store } }, savedId });
  await chat.follow("one");
  await open();
  const url = page.url();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  let delivered;
  const cut = Promise.withResolvers();
  await page.route("**/send", async route => {
    const frame = route.request().postDataJSON().data.map(raw => JSON.parse(raw)).find(row => row.payload?.type === "message.dispatch");
    if (!frame) return route.continue();
    if (frame.payload.text !== "Original") { cut.resolve(); return route.abort(); }
    delivered = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith("wink.unanswered:")));
    return route.continue();
  });
  await box.fill("Original");
  await box.press("Enter");
  await chat.until(async () => (await chat.starts()).length === 1, "first answer");
  await chat.idle("one");
  const original = store.activePath(savedId)[0];
  await box.fill("cut words");
  await box.press("Enter");
  await cut.promise;
  // An answer on the older version can also have lost its receipt.
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), delivered);
  await page.close();
  const edit = await chat.request("POST", "bots/one/messages/" + original.id + "/edit", { text: "Changed" });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  await chat.idle("one");
  const back = await page.context().newPage();
  await back.route("**/*", r => r.request().url().startsWith(new URL(url).origin + "/") ? r.continue() : r.abort());
  await back.goto(url);
  const editor = embeddedBox(back);
  await editor.waitFor({ timeout: 60000 });
  await editor.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await editor.textContent(), "cut words");
  assert.deepEqual(await back.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("wink.unanswered:"))), []);
  await editor.fill("Followup");
  await editor.press("Enter");
  await chat.until(async () => (await chat.starts()).length === 3, "new answer");
  await chat.idle("one");
  assert.equal((await chat.request("POST", "bots/one/active-branch", { messageId: original.id })).status, 200);
  await back.reload();
  await embeddedBox(back).waitFor({ timeout: 60000 });
  assert.equal(await embeddedBox(back).textContent(), "");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["Original", "Changed", "Followup"]);
});

for (const owner of ["remote", "desktop"]) test("a chat edited elsewhere while the link was down opens its current version in a " + owner + " window", { timeout: 150000 }, async t => {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.4" }));
  const { threadId: savedId } = store.createBot({ name: "One" }, { seedMessages: false });
  const { page, open, chat, link, errors } = await setup(t, { services: { record: { store } }, savedId, owner });
  await chat.follow("one");
  await open();
  const frame = page.frameLocator('iframe[data-t3-screen="one"]');
  const box = frame.getByTestId("composer-editor");
  await box.waitFor({ timeout: 60000 });
  await box.fill("Original");
  await box.press("Enter");
  await chat.until(async () => (await chat.starts()).length === 1, "first answer");
  await chat.idle("one");
  const asked = frame.locator('[data-message-role="user"]');
  await asked.filter({ hasText: "Original" }).waitFor();
  await link(false);
  current.stream.destroy();
  const edit = await chat.request("POST", "bots/one/messages/" + store.activePath(savedId)[0].id + "/edit", { text: "Changed" });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  await chat.idle("one");
  await link(true);
  await asked.filter({ hasText: "Changed" }).waitFor({ timeout: 45000 });
  assert.equal(await asked.count(), 1);
  assert.deepEqual(errors, []);
});

for (const missing of [false, true]) {
  test("a cut waiting send " + (missing ? "returns to the box if its record is gone" : "retries before the next line"), { timeout: 120000 }, async t => {
    const { page, open, chat, link, posts } = await setup(t);
    await chat.follow("one");
    await open();
    const editor = embeddedBox(page);
    await editor.waitFor({ timeout: 45000 });
    await link(false);
    const box = savedBox(page);
    for (const line of ["first", "second"]) {
      await box.fill(line);
      await box.press("Enter");
    }
    await page.waitForFunction(() => window.rows().length === 2);
    const statuses = [];
    await page.route("**/api/bots/one/messages", async route => {
      chat.wire.mode = !statuses.length ? "cut" : missing && statuses.length === 1 ? "missing" : undefined;
      const response = await route.fetch();
      statuses.push(response.status());
      await route.fulfill({ response });
    });
    await link(true);
    await page.waitForFunction(() => window.waiting() === 0, null, { timeout: 45000 });
    assert.deepEqual(statuses, [502, missing ? 409 : 200, 200]);
    assert.deepEqual(posts.map(post => post.text), ["first", "first", "second"]);
    assert.equal(posts[1].sendId, posts[0].sendId);
    await chat.idle("one");
    assert.deepEqual((await chat.starts()).map(row => row.text), missing ? ["second"] : ["first", "second"]);
    assert.equal(await box.isVisible() ? await box.inputValue() : await editor.textContent(), missing ? "first" : "");
  });
}

for (const open of [true, false]) test("a picture and its words are in the box of the version edited elsewhere " + (open ? "while the window was open" : "before the window opened"), { timeout: 150000 }, async t => {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.4" }));
  const { threadId: savedId } = store.createBot({ name: "One" }, { seedMessages: false });
  const { page, open: visit, chat, errors } = await setup(t, { services: { record: { store } }, savedId });
  await chat.follow("one");
  await visit();
  const frame = page.frameLocator('iframe[data-t3-screen="one"]');
  const box = frame.getByTestId("composer-editor");
  await box.waitFor({ timeout: 60000 });
  await box.fill("Original");
  await box.press("Enter");
  await chat.until(async () => (await chat.starts()).length === 1, "first answer");
  await chat.idle("one");
  const asked = frame.locator('[data-message-role="user"]');
  await asked.filter({ hasText: "Original" }).waitFor();
  const edit = async () => {
    const { status, body } = await chat.request("POST", "bots/one/messages/" + store.activePath(savedId)[0].id + "/edit", { text: "Changed" });
    assert.equal(status, 200, JSON.stringify(body));
    await chat.idle("one");
  };
  await frame.locator('form input[type="file"][multiple]').setInputFiles(waitingPhoto);
  const pictures = frame.locator("[data-chat-composer-expanded-image], [data-chat-composer-resting-images]");
  await pictures.first().waitFor();
  await box.pressSequentially("not sent");
  if (open) {
    const release = await holdPage(page);
    const opening = page.waitForRequest("**/api/t3/screen?*");
    await edit();
    await opening;
    // The page saves its box a moment after the last key.
    await box.pressSequentially(" yet");
    release();
  } else {
    await page.waitForFunction(() => localStorage.getItem("t3code:composer-drafts:v1")?.includes("not sent"));
    await page.goto("about:blank");
    await edit();
    await visit();
  }
  await asked.filter({ hasText: "Changed" }).waitFor({ timeout: 45000 });
  await pictures.first().waitFor();
  assert.equal((await box.textContent()).trim(), open ? "not sent yet" : "not sent");
  assert.deepEqual(errors, []);
});

// Opens the chat in one more window and leaves other words unsent in each.
async function twoWindows(page) {
  const windows = [page, await page.context().newPage()];
  await windows[1].goto(page.url());
  for (const [i, window] of windows.entries()) {
    await embeddedBox(window).waitFor({ timeout: 60000 });
    await embeddedBox(window).fill("typed in window " + i);
  }
  return { windows, link: async value => {
    current.online = value;
    await Promise.all(windows.map(window => window.evaluate(([value, rows]) => window.link(value, rows), [value, bots[0].messages])));
  } };
}

test("two windows on one chat keep their own words and reply through a lost link", { timeout: 150000 }, async t => {
  bots[0].messages = [{ id: "answer", role: "bot", kind: "text", text: "An earlier answer", at: 1 }];
  t.after(() => { bots[0].messages = []; });
  const { page, open, chat, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const { windows, link } = await twoWindows(page);
  await link(false);
  for (const [i, window] of windows.entries()) {
    await savedBox(window).waitFor();
    assert.equal(await savedBox(window).inputValue(), "typed in window " + i);
    await savedBox(window).press("End");
    await savedBox(window).pressSequentially(" offline");
  }
  await page.getByText("An earlier answer").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reply" }).click();
  await link(true);
  for (const window of windows) await savedBox(window).waitFor({ state: "hidden" });
  assert.deepEqual(await Promise.all(windows.map(window => embeddedBox(window).evaluate(box => box.editor.getText({ blockSeparator: "\n" })))),
    ["> An earlier answer\n\ntyped in window 0 offline", "typed in window 1 offline"]);
  assert.deepEqual(errors, []);
});

test("a closed window's words come back when its chat opens again", { timeout: 150000 }, async t => {
  const { page, open, chat, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const { windows, link } = await twoWindows(page);
  await link(false);
  for (const window of windows) await savedBox(window).waitFor();
  await windows.pop().close();
  await link(true);
  await savedBox(page).waitFor({ state: "hidden" });
  assert.equal(await embeddedBox(page).textContent(), "typed in window 0");
  await embeddedBox(page).fill("");
  await page.waitForFunction(() => !localStorage.getItem("t3code:composer-drafts:v1")?.includes("typed in"));
  const again = await page.context().newPage();
  await again.goto(page.url());
  await embeddedBox(again).getByText("typed in window 1").waitFor({ timeout: 60000 });
  assert.equal(await embeddedBox(again).textContent(), "typed in window 1");
  assert.deepEqual(errors, []);
});

test("two windows on one chat keep their own words when it is edited elsewhere", { timeout: 150000 }, async t => {
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-5.4" }));
  const { threadId: savedId } = store.createBot({ name: "One" }, { seedMessages: false });
  const { page, open, chat, errors } = await setup(t, { services: { record: { store } }, savedId });
  await chat.follow("one");
  await open();
  await embeddedBox(page).waitFor({ timeout: 60000 });
  await embeddedBox(page).fill("Original");
  await embeddedBox(page).press("Enter");
  await chat.until(async () => (await chat.starts()).length === 1, "first answer");
  await chat.idle("one");
  const { windows } = await twoWindows(page);
  const { status, body } = await chat.request("POST", "bots/one/messages/" + store.activePath(savedId)[0].id + "/edit", { text: "Changed" });
  assert.equal(status, 200, JSON.stringify(body));
  for (const window of windows) {
    await window.frameLocator("iframe[data-t3-screen]").locator('[data-message-role="user"]', { hasText: "Changed" }).waitFor({ timeout: 45000 });
    await savedBox(window).waitFor({ state: "hidden" });
  }
  assert.deepEqual(await Promise.all(windows.map(window => embeddedBox(window).textContent())), ["typed in window 0", "typed in window 1"]);
  assert.deepEqual(errors, []);
});

test("changed working folder returns the original line without a turn", { timeout: 120000 }, async t => {
  const { page, open, chat, link } = await setup(t);
  await open("?stop=bot");
  const box = savedBox(page);
  await box.waitFor();
  await page.evaluate(cwd => window.link(true, [], cwd), chat.bots[0].cwd);
  await link(false);
  await box.fill("read this folder");
  await box.press("Enter");
  await page.waitForFunction(() => window.rows().length === 1);
  assert.equal(await page.evaluate(() => window.rows()[0].sending.folder), chat.bots[0].cwd);
  chat.bots[0].cwd = join(chat.root, "different");
  await mkdir(chat.bots[0].cwd);
  await link(true);
  await page.waitForFunction(() => !window.rows().length, null, { timeout: 45000 });
  assert.equal(await box.inputValue(), "read this folder");
  assert.deepEqual(await chat.starts(), []);
});

test("a folder change returns the whole waiting line in order across reload", { timeout: 120000 }, async t => {
  const { page, open, chat, link, posts } = await setup(t);
  await chat.follow("one");
  await open("?stop=bot");
  const box = savedBox(page);
  await box.waitFor();
  await link(false);
  for (const line of ["first in this folder", "second in this folder"]) {
    await box.fill(line);
    await box.press("Enter");
  }
  await page.waitForFunction(() => window.rows().length === 2);
  chat.bots[0].cwd = join(chat.root, "different");
  await mkdir(chat.bots[0].cwd);
  await link(true);
  await page.waitForFunction(() => !window.rows().length, null, { timeout: 45000 });
  await open();
  await page.waitForFunction(() => document.querySelector("iframe")?.contentDocument?.querySelector('[data-testid="composer-editor"]'), null, { timeout: 60000 });
  await page.waitForTimeout(400);
  assert.equal(await box.isVisible() ? await box.inputValue() : await embeddedBox(page).textContent(), "first in this folder");
  assert.equal(await page.getByText(/Not sent.*second in this folder/).count(), 1);
  assert.equal(posts.length, 1);
  assert.deepEqual(await chat.starts(), []);
  await box.press("Enter");
  await chat.until(async () => (await chat.starts()).length === 1, "first returned message");
  await chat.idle("one");
  assert.deepEqual((await chat.starts()).map(row => row.text), ["first in this folder"]);
});

test("full browser storage returns a connected send to its editor", { timeout: 120000 }, async t => {
  const { page, chat, open } = await setup(t);
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  await box.fill("still connected");
  await box.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("wink.unanswered:")) throw new DOMException("full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  await box.press("Enter");
  await page.frameLocator("iframe[data-t3-screen]").getByText("Wink couldn't finish that. Try again.").first().waitFor();
  assert.equal(await box.textContent(), "still connected");
  assert.deepEqual(await chat.starts(), []);
});

test("full browser storage preserves every word past grace and reconnect", { timeout: 120000 }, async t => {
  const { page, open, link, posts } = await setup(t);
  await open();
  const box = embeddedBox(page);
  await box.waitFor({ timeout: 60000 });
  const line = "keep".repeat(103);
  await box.fill(line);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  });
  await link(false);
  await box.press("Enter");
  await page.waitForTimeout(2400);
  const during = await box.isVisible() ? await box.textContent() : await savedBox(page).inputValue();
  await link(true);
  await box.waitFor();
  assert.equal(during, line);
  assert.equal(await box.textContent(), line);
  assert.deepEqual(posts, []);
});

const waitingPhoto = { name: "full.png", mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") };

test("a refused picture fits back into its own waiting row at the storage limit", { timeout: 120000 }, async t => {
  const { page, open, link, chat, uploads, posts } = await setup(t);
  await open("?stop=bot");
  const box = savedBox(page);
  await box.waitFor();
  await link(false);
  const line = "keep my words " + "a".repeat(1799);
  await box.fill(line);
  await page.locator('input[type="file"][multiple]').first().setInputFiles(waitingPhoto);
  await page.evaluate(() => {
    let low = 0, high = 6 * 1024 * 1024;
    while (high - low > 32) {
      const n = Math.floor((low + high) / 2);
      try { localStorage.setItem("fill", "x".repeat(n)); low = n; }
      catch (error) { if (error.name !== "QuotaExceededError") throw error; high = n; }
    }
    localStorage.setItem("fill", "x".repeat(low - 6500));
  });
  await box.press("Enter");
  await page.waitForFunction(() => window.rows().length === 1);
  const id = await page.evaluate(() => window.rows()[0].sendId);
  chat.bots[0].threadId = "different-task";
  const result = page.waitForResponse(res => res.url().endsWith("/bots/one/messages"));
  await link(true);
  assert.equal((await result).status(), 400);
  await page.waitForFunction(() => !window.rows().length);
  await page.reload();
  await savedBox(page).waitFor();
  const failed = page.getByText(/Not sent.*keep my words/);
  assert.equal(await failed.count(), 1);
  assert.ok((await failed.textContent()).includes(line));
  assert.ok((await failed.textContent()).includes("full.png"));
  assert.deepEqual(await pictureBytes(page, id), [...waitingPhoto.buffer]);
  assert.deepEqual(uploads, [waitingPhoto.buffer]);
  assert.equal(posts.length, 1);
  assert.deepEqual(await chat.starts(), []);
});

test("full picture storage keeps the actual file and caption for a second Enter", { timeout: 120000 }, async t => {
  const { page, open, link, uploads } = await setup(t);
  await open("?stop=bot");
  const box = savedBox(page);
  await box.waitFor();
  await link(false);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (this.name === "pictures") {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
        window.aborted = true;
      }
      return request;
    };
  });
  await box.fill("still here");
  await page.locator('input[type="file"][multiple]').first().setInputFiles(waitingPhoto);
  await box.press("Enter");
  await page.waitForFunction(() => window.aborted);
  await page.waitForTimeout(200);
  assert.equal(await box.inputValue(), "still here");
  assert.deepEqual(await page.evaluate(() => window.rows()), []);
  assert.ok(await page.evaluate(() => window.banner()));
  await box.press("Enter");
  await page.waitForFunction(() => window.rows().length === 1);
  const id = await page.evaluate(() => window.rows()[0].sendId);
  assert.deepEqual(await pictureBytes(page, id), [...waitingPhoto.buffer]);
  await page.route("**/bots/one/messages", route => {
    const { threadId, sendId, text } = route.request().postDataJSON();
    return route.fulfill({ json: { threadId, message: { id: sendId, sendId, text, role: "user", kind: "text", at: Date.now() } } });
  });
  await link(true);
  await page.waitForFunction(() => !window.rows().length);
  assert.deepEqual(uploads, [waitingPhoto.buffer]);
});

test("broken document upload keeps its caption with the file", { timeout: 120000 }, async t => {
  const { page, open, link, posts } = await setup(t);
  await open();
  await embeddedBox(page).waitFor({ timeout: 60000 });
  await link(false);
  const box = savedBox(page);
  await box.fill("review this document");
  await page.route("**/api/attachments**", route => route.abort());
  await page.locator('input[type="file"][multiple]').first().setInputFiles({
    name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF"),
  });
  await page.getByText("notes.pdf", { exact: false }).first().waitFor();
  await box.press("Enter");
  await page.waitForTimeout(350);
  await link(true);
  await page.waitForTimeout(500);
  assert.ok(await box.isVisible());
  assert.equal(await box.inputValue(), "review this document");
  await box.press("Enter");
  assert.deepEqual(posts, []);
  assert.ok(await page.getByText("notes.pdf", { exact: false }).first().isVisible());
});

test("two windows see the same returned lines as one is added and another dismissed", { timeout: 120000 }, async t => {
  const { page, open, link, posts } = await setup(t);
  await open("?stop=bot");
  await page.route(/\/bots\/one\/(interrupt|queue\/.+)$/, r => r.fulfill({ json: { stopped: true, returned: [] } }));
  const box = savedBox(page);
  async function keep(text) {
    await link(false);
    for (const line of ["clear me", text]) {
      await box.fill(line);
      await box.press("Enter");
    }
    await page.waitForFunction(() => window.rows().length === 2);
    await page.locator("[data-orbit-composer-stop]").click();
    await page.waitForFunction(() => !window.rows().length);
    await box.fill("");
    await link(true);
  }
  await box.waitFor();
  await keep("alpha");
  const peer = await page.context().newPage();
  const origin = new URL(page.url()).origin;
  await peer.route("**/*", r => r.request().url().startsWith(origin + "/") ? r.continue() : r.abort());
  await peer.goto(page.url());
  const first = peer.getByText(/Not sent.*alpha/);
  await first.waitFor();
  await keep("beta");
  await first.locator("..").getByRole("button").last().click();
  await peer.reload();
  await savedBox(peer).waitFor();
  for (const tab of [page, peer]) {
    await tab.getByText(/Not sent.*beta/).waitFor({ timeout: 3000 });
    assert.equal(await tab.getByText(/Not sent.*alpha/).count(), 0);
  }
  await peer.getByText(/Not sent.*beta/).locator("..").getByRole("button").last().click();
  await page.getByText(/Not sent.*beta/).waitFor({ state: "hidden", timeout: 3000 });
  assert.deepEqual(posts, []);
});

for (const stop of [true, false]) test("separate returned lines after " + (stop ? "Stop" : "restart"), { timeout: 120000 }, async t => {
  const { page, open, link, posts } = await setup(t);
  await open("?stop=bot");
  const box = savedBox(page);
  await box.waitFor();
  await link(false);
  for (const text of ["first write the list", "then review the list"]) {
    await box.fill(text);
    await box.press("Enter");
  }
  await page.waitForFunction(() => window.rows().length === 2);
  if (stop) {
    await page.route(/\/bots\/one\/(interrupt|queue\/.+)$/, r => r.fulfill({ json: { stopped: true, returned: [] } }));
    await page.locator("[data-orbit-composer-stop]").click();
    await page.waitForFunction(() => !window.rows().length);
    await link(true);
  } else {
    const drafts = await page.evaluate(() => window.rows().map(({ sendId, text }) => ({ sendId, id: sendId, text })));
    await page.route("**/bots/one/messages", r => {
      const { sendId, threadId } = r.request().postDataJSON();
      return r.fulfill({ json: { queued: true, queueId: sendId, threadId } });
    });
    await link(true);
    await page.waitForFunction(() => !window.waiting());
    await page.route("**/thread-one/drafts", r => r.fulfill({ json: { drafts } }));
    await page.route("**/thread-one/drafts/ack", r => r.fulfill({ json: { acknowledged: drafts.map(row => row.id) } }));
  }
  await open();
  await page.waitForFunction(() => document.querySelector("iframe")?.contentDocument?.querySelector('[data-testid="composer-editor"]'), null, { timeout: 60000 });
  await page.waitForTimeout(400);
  assert.ok(await box.isVisible());
  assert.equal(await box.inputValue(), "first write the list");
  assert.equal(await page.getByText(/Not sent.*then review the list/).count(), 1);
  assert.equal(posts.length, stop ? 0 : 2);
});

test("five quick picks while the first send waits all arrive once and in order", { timeout: 120000 }, async t => {
  const { page, chat, open, errors } = await setup(t);
  await chat.follow("one");
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let first = true;
  await page.route("**/send", async route => {
    const body = route.request().postDataJSON();
    if (first && body.data.some(frame => frame.includes('"message.dispatch"'))) {
      first = false;
      entered.resolve();
      await held.promise;
    }
    await route.continue();
  });
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  const expected = Array.from({ length: 5 }, (_, i) => ({ text: "wait quick" + i, model: i % 2 ? "gpt-5.5" : "gpt-5.4" }));
  const boxes = [];
  try {
    await editor.fill(expected[0].text);
    const start = performance.now();
    await editor.press("Enter");
    await entered.promise;
    boxes.push(await editor.textContent());
    for (const { text, model } of expected.slice(1)) {
      await page.evaluate(model => window.pick(model), model);
      const saved = page.locator("textarea[data-orbit-composer]");
      const box = await saved.isVisible() ? saved : editor;
      await box.fill(text);
      await box.press("Enter");
      boxes.push(box === saved ? await box.inputValue() : await box.textContent());
    }
    const ms = Math.round(performance.now() - start);
    const warning = (await frame.locator("body").innerText()).includes("Still sending your previous message");
    t.diagnostic(JSON.stringify({ ms, boxes, warning, waiting: await page.evaluate(() => window.waiting()) }));
    assert.deepEqual(boxes, ["", "", "", "", ""]);
    assert.equal(warning, false);
    assert.ok(ms <= 2000, "five presses in two seconds");
    assert.equal((await chat.starts()).length, 0);
  } finally {
    held.resolve();
  }
  for (let i = 0; i < 5; ++i) await chat.release("quick" + i);
  await chat.until(async () => (await chat.starts()).length >= 5, "five answers", 45000);
  await chat.idle("one");
  assert.deepEqual(await chat.starts(), expected);
  assert.deepEqual((await chat.trace()).filter(row => row.method === "turn/steer"), []);
  await page.waitForFunction(() => window.waiting() === 0);
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    const rows = frame.locator('[data-message-role="user"]');
    await rows.nth(4).waitFor({ timeout: 30000 });
    const texts = await rows.allInnerTexts();
    assert.deepEqual(texts.map(row => row.match(/wait quick\d/g)?.[0]), expected.map(row => row.text));
    assert.deepEqual(texts.map(row => row.match(/gpt-5\.[45] → gpt-5\.[45]/g) ?? []),
      expected.map(({ model }, i) => i ? [expected[i - 1].model + " → " + model] : []));
  }
  assert.deepEqual(errors, []);
});

test("without a new choice the next message joins the running answer", { timeout: 120000 }, async t => {
  const { page, chat, open, errors } = await setup(t);
  await chat.follow("one");
  await open();
  const frame = page.frameLocator("iframe[data-t3-screen]");
  const editor = frame.getByTestId("composer-editor");
  await editor.waitFor({ timeout: 45000 });
  await editor.click();
  await editor.fill("wait same");
  await editor.press("Enter");
  await frame.getByText("first half,", { exact: false }).first().waitFor({ timeout: 30000 });
  await editor.fill("together");
  await editor.press("Enter");
  await chat.until(async () => (await chat.trace()).some(row => row.method === "turn/steer"), "joined reply");
  await chat.idle("one");
  assert.deepEqual((await chat.trace()).filter(row => ["turn/start", "turn/steer"].includes(row.method)).map(row => [row.method, row.text]),
    [["turn/start", "wait same"], ["turn/steer", "together"]]);
  assert.equal(await frame.getByText(/gpt-5\.[45] → gpt-5\.[45]/).count(), 0);
  assert.deepEqual(errors, []);
});

test("a click behind a lost send keeps both picks when the window reopens", { timeout: 120000 }, async t => {
  const { page, chat, open } = await setup(t);
  await chat.follow("one");
  const sent = Promise.withResolvers();
  const held = Promise.withResolvers();
  await page.route("**/send", async route => {
    if (!route.request().postDataJSON().data.some(frame => frame.includes('"message.dispatch"'))) return route.continue();
    sent.resolve();
    await held.promise;
    await route.abort().catch(() => {});
  });
  await open();
  const editor = embeddedBox(page);
  await editor.waitFor({ timeout: 45000 });
  await page.evaluate(() => window.pick("gpt-5.5"));
  await editor.fill("wait one");
  await editor.press("Enter");
  await sent.promise;
  const url = page.url();
  try {
    await page.evaluate(() => window.pick("gpt-5.4"));
    await editor.fill("wait two");
    await page.frameLocator("iframe[data-t3-screen]").locator('button[type="submit"]').click({ timeout: 5000 });
    await page.waitForFunction(() => window.waiting() === 1);
    assert.deepEqual(await chat.starts(), []);
    await page.close();
  } finally {
    held.resolve();
  }
  const back = await page.context().newPage();
  await back.route("**/*", r => r.request().url().startsWith(new URL(url).origin + "/") ? r.continue() : r.abort());
  await back.goto(url);
  await chat.release("one");
  await chat.release("two");
  await chat.until(async () => (await chat.starts()).length === 2, "both messages after reopening", 30000);
  await chat.idle("one");
  assert.deepEqual(await chat.starts(), [{ text: "wait one", model: "gpt-5.5" }, { text: "wait two", model: "gpt-5.4" }]);
  await back.waitForFunction(() => !window.waiting());
});
