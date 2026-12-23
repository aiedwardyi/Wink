import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "vite";

const steps = "Do this **now**:\n\n3. Open **Settings**\n4. Pick a theme\n   1. Light\n   2. Dark\n5. Close\n\nThen tell me.";
const plain = "Bring:\n\n- Tea\n- Milk\n\n> Quoted line\n\n" + "~~~\nconst a = 1;\nconst b = 2;\n~~~" + "\n\n| Name | Size |\n| --- | --- |\n| One | 1 |\n\nBye.";
const mixed = "1. ~~secret~~ first\n2. Run this:\n\n   ~~~\n   npm test\n   ~~~\n\n   - loose bullet\n3. ~~~\n   code first\n   ~~~";
const dates = "3. 2025. 3. 14. Paid\n\nLog:\n\n2025. 3. 14. Sent\n2025. 4. 2. Called\n1. Wait\n2. Ask\n\nPlan:\n\n12. 22. Meet\n12. 23. Show";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { I18nProvider } from "@/lib/i18n";
  import { StoreProvider } from "@/state/store";
  import { ChatView } from "@/components/ChatView";
  import { GroupView } from "@/components/GroupView";
  import { PointCard } from "@/components/PointCard";
  import { TeamRoomTranscript } from "@/components/TeamRoomRow";
  import "@/styles.css";

  const replies = ${JSON.stringify([["steps", steps], ["plain", plain], ["mixed", mixed], ["dates", dates]])};
  const messages = replies.map(([id, text], i) => ({ id, role: "bot", kind: "text", text, at: i + 1 }));
  const from = { botId: "one", name: "Notebook", color: "blue" };
  const bot = { id: "one", threadId: "thread-one", name: "Notebook", color: "blue", modelSelection: { instanceId: "codex", model: "gpt-5.4" }, messages };
  const group = { id: "g", threadId: "thread-g", name: "Group", memberIds: ["one"], defaultResponder: { kind: "everyone" }, bulletin: "", createdAt: 1, setupCompletedAt: 1, messages: messages.map((message) => ({ ...message, from })) };
  const lines = messages.map(({ id, text, at }) => ({ id, text, at, files: [], author: { kind: "bot", id: "one", name: "Notebook" } }));
  window.point = { size() {}, grow: async (height) => height, watch(show) { show({ type: "chat", rows: messages }); return () => {}; } };
  const views = {
    point: () => <PointCard target={{ name: bot.name, title: "Ask", placeholder: "Ask", profile: bot }} />,
    chat: () => <ChatView bot={bot} />,
    group: () => <GroupView group={group} />,
    room: () => <TeamRoomTranscript lines={lines} mine={() => false} base="/api/rooms/r" label="Room" onReply={() => {}} />,
  };
  createRoot(document.getElementById("app")).render(<I18nProvider><StoreProvider>{views[location.search.slice(1)]()}</StoreProvider></I18nProvider>);
`;
const shell = '<!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1"><div class="flex h-screen flex-col" id="app"></div><script type="module" src="/check.jsx"></script></html>';

describe.skipIf(!process.env.PLAYWRIGHT)("copying part of a chat", () => {
  let root, vite, browser, origin;

  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    root = await mkdtemp(join(tmpdir(), "copy-numbers-"));
    vite = await createServer({
      configFile: false, cacheDir: join(root, "vite"), resolve: { alias: { "@": resolve("src") } },
      esbuild: { jsx: "automatic" },
      plugins: [tailwindcss(), {
        name: "copy-numbers",
        resolveId(id) { if (id === "/check.jsx") return id; },
        load(id) { if (id === "/check.jsx") return entry; },
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url.startsWith("/check?")) {
              res.setHeader("content-type", "text/html");
              return res.end(shell);
            }
            if (req.url.startsWith("/api/")) return res.end('{"instances":[],"bots":[],"groups":[],"routines":[]}');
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

  async function open(view, options = {}) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 1800 }, reducedMotion: "reduce", ...options });
    page.setDefaultTimeout(20_000);
    await page.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
    await page.addInitScript(() => {
      window.written = [];
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.written.push(text); } } });
    });
    await page.goto(origin + "/check?" + view);
    await page.locator(".chat-md").nth(3).waitFor();
    await page.evaluate(() => {
      window.reply = (id) => document.querySelectorAll(".chat-md")[["steps", "plain", "mixed", "dates"].indexOf(id)];
      window.spot = (id, text, end) => {
        const walk = document.createTreeWalker(window.reply(id), NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const at = walk.currentNode.data.indexOf(text);
          if (at >= 0) return [walk.currentNode, at + (end ? text.length : 0)];
        }
        throw new Error("no " + text);
      };
      window.pick = (id, first, last) => getSelection().setBaseAndExtent(...window.spot(id, first), ...window.spot(id, last, true));
      // What Ctrl+C would write, without a clipboard: the browser writes the selection itself unless the event is prevented.
      window.copy = () => {
        const raw = getSelection().toString();
        const at = getSelection().getRangeAt(0).startContainer;
        const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
        (at instanceof Element ? at : at.parentElement).dispatchEvent(event);
        const own = event.defaultPrevented;
        return { own, raw, text: own ? event.clipboardData.getData("text/plain") : raw, html: event.clipboardData.getData("text/html") };
      };
    });
    return page;
  }

  const copied = (page, ...picked) => page.evaluate((args) => { window.pick(...args); return window.copy(); }, picked);

  const whole = "Do this now:\n\n3. Open Settings\n4. Pick a theme\n    1. Light\n    2. Dark\n5. Close\nThen tell me.";

  it.each(["chat", "group", "room"])("keeps the numbers in a %s with Ctrl+C and the selection menu", async (view) => {
    const page = await open(view);
    expect((await copied(page, "steps", "Do this", "tell me.")).text).toBe(whole);
    await page.locator('[data-mid="steps"] li').first().click({ button: "right" });
    await page.locator("[data-selection-menu] [data-menu-copy]").click();
    expect(await page.evaluate(() => window.written)).toEqual([whole]);
    await page.close();
  });

  it("keeps the numbers in the answer window", async () => {
    const page = await open("point");
    expect((await copied(page, "steps", "Do this", "tell me.")).text).toBe(whole);
    await page.close();
  });

  it("keeps the numbers with Copy after Select text on a phone", async () => {
    const page = await open("chat", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await page.evaluate(() => {
      const item = window.reply("steps").querySelector("li");
      const { left, top } = item.getBoundingClientRect();
      const touch = new Touch({ identifier: 1, target: item, clientX: left + 5, clientY: top + 5 });
      item.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [touch] }));
    });
    await page.locator("[data-menu-select]").waitFor();
    await page.evaluate(() => window.reply("steps").dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true })));
    await page.locator("[data-menu-select]").click();
    await page.locator("[data-select-copy]").waitFor();
    await page.evaluate(() => {
      window.pick("steps", "Do this", "tell me.");
      document.querySelector("[data-select-copy]").click();
    });
    expect(await page.evaluate(() => window.written)).toEqual([whole]);
    await page.close();
  });

  it("numbers only the items a selection takes from their start", async () => {
    const page = await open("chat");
    const text = async (...picked) => (await copied(page, ...picked)).text;
    expect(await text("steps", "Open", "Settings")).toBe("3. Open Settings");
    expect(await text("steps", "Open", "Close")).toBe("3. Open Settings\n4. Pick a theme\n    1. Light\n    2. Dark\n5. Close");
    expect(await text("steps", "Settings", "Pick a")).toBe("Settings\n4. Pick a");
    expect(await text("steps", "Light", "Dark")).toBe("    1. Light\n    2. Dark");
    expect(await copied(page, "steps", "Open", "Open")).toMatchObject({ own: false, text: "Open" });
    expect(await copied(page, "steps", "Settings", "Settings")).toMatchObject({ own: false, text: "Settings" });
    await page.close();
  });

  it("copies date lines as typed", async () => {
    const page = await open("chat");
    const { text, html } = await copied(page, "dates", "2025. 3. 14. ", "Show");
    expect(text).toBe("3. 2025. 3. 14. Paid\nLog:\n\n2025. 3. 14. Sent\n2025. 4. 2. Called\n1. Wait\n2. Ask\nPlan:\n\n12. 22. Meet\n12. 23. Show");
    expect(html).toMatch(/<li [^>]*value="12"[^>]*>23\. Show/);
    expect((await copied(page, "dates", "Sent", "Ask")).text).toBe("Sent\n2025. 4. 2. Called\n1. Wait\n2. Ask");
    expect((await copied(page, "dates", "23. ", "Show")).text).toBe("12. 23. Show");
    await page.close();
  });

  it.each(["chat", "point"])("starts a date line at the text edge in the %s", async (view) => {
    const page = await open(view);
    const edges = await page.evaluate(() => ["Log:", "2025. 3. 14. Sent", "2025. 4. 2."].map((text) => {
      const range = document.createRange();
      range.setStart(...window.spot("dates", text));
      range.setEnd(...window.spot("dates", text, true));
      return Math.round(range.getBoundingClientRect().left);
    }));
    expect(new Set(edges).size).toBe(1);
    await page.close();
  });

  it("adds only numbers: bullets, code, tables, quotes and hidden words copy as before", async () => {
    const page = await open("chat");
    const other = await copied(page, "plain", "Bring", "Bye.");
    expect(other.own).toBe(false);
    await page.locator('[data-mid="plain"] li').first().click({ button: "right" });
    await page.locator("[data-selection-menu] [data-menu-copy]").click();
    expect(await page.evaluate(() => window.written)).toEqual([other.raw]);
    const { raw, text } = await copied(page, "mixed", "first", "code first");
    expect(raw).toMatch(/^first\n/);
    expect(text).toBe("1. " + raw.replace("Run this", "2. Run this").replace(/(?=CODE\s+code first)/, "3. "));
    await page.close();
  });

  it("writes a real numbered list for Docs and Word, and leaves the chat as it was", async () => {
    const page = await open("chat");
    const list = (...picked) => page.evaluate((args) => {
      window.pick(...args);
      const reply = window.reply(args[0]);
      const before = reply.innerHTML;
      const { html } = window.copy();
      const page = new DOMParser().parseFromString(html, "text/html");
      return {
        lists: [...page.querySelectorAll("ol")].map((ol) => [ol.start, [...ol.children].map((li) => (li.firstChild.textContent + (li.querySelector(":scope > strong")?.textContent ?? "")).trim())]),
        text: page.body.textContent,
        same: reply.innerHTML === before && getSelection().toString().startsWith(args[1]),
      };
    }, picked);
    expect(await list("steps", "Do this", "tell me.")).toEqual({
      lists: [[3, ["Open Settings", "Pick a theme", "Close"]], [1, ["Light", "Dark"]]],
      text: expect.not.stringMatching(/\d/), same: true,
    });
    expect((await list("steps", "Pick", "Close")).lists[0]).toEqual([4, ["Pick a theme", "Close"]]);
    expect((await list("mixed", "first", "code first")).text).not.toContain("secret");
    await page.close();
  });
});
