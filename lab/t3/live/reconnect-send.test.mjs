import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright";
import { createServer } from "vite";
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
  import "@/styles.css";

  window.EventSource = class { close() {} };
  const bots = ${JSON.stringify(bots)};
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
    window.link = (value, messages = []) => {
      sessionStorage.down = value ? "" : "yes";
      dispatch({ type: "connected", value });
      if (value) dispatch({ type: "hydrate", bots: [{ ...bots[0], messages }, bots[1]], groups: stop === "group" ? [group] : [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    };
    window.chat = id => dispatch({ type: "select", id });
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
          const { chat, uploads, online } = current;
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
          if (url.pathname.startsWith("/api/")) return res.end(JSON.stringify({ instances: [], bots, groups: [], routines: [] }));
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

async function setup(t) {
  await mkdir(scratch, { recursive: true });
  const chat = await openFixture(t);
  const posts = [];
  const uploads = [];
  current = { chat, uploads, online: true };
  browser ??= await chromium.launch({ headless: true, args: ["--mute-audio"] });
  vite ??= await startServer(chat);
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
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
  await page.waitForFunction(() => localStorage.getItem("omb-failed-sends") === "{}");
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
        await page.getByText("caption", { exact: true }).first().waitFor();
        const id = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem("omb-failed-sends"))).flat()[0].sendId);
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
        await page.waitForFunction(() => localStorage.getItem("omb-failed-sends") === "{}", null, { timeout: 5000 });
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
      if (key === "omb-failed-sends") throw new DOMException("full", "QuotaExceededError");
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
