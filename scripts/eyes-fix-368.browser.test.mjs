import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const scratch = process.env.ORBIT_SCRATCH ?? tmpdir();
const box = "[data-orbit-composer]";
const tall = Array.from({ length: 9 }, (_, i) => `Line ${i + 1} 아직 쓰는 중`).join("\n");

function desktop({ offer, second, early }) {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", "en");
  const update = offer === "Wink" ? { status: "downloaded", version: "1.2.3" } : { status: "idle", checked: true };
  window.ogb = {
    platform: "win32", getLocale: () => "en-US", getLocalePreference: () => "en",
    updater: { onState: (show) => { show(update); return () => {}; } },
  };
  const bot = (name) => ({
    id: name, threadId: "t-" + name, name, title: "", description: "", notifications: false,
    color: "blue", unread: false, activity: "idle", modelSelection: { instanceId: "claude", model: "m" }, messages: [],
  });
  const bots = second || offer ? [bot("Atlas")] : [];
  const instance = {
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
    snapshot: { state: "available", authenticated: true, version: "2.1.200" },
    models: { default: "m", options: [{ id: "m", label: "Model" }] },
  };
  let source;
  const tell = (frame) => source.onmessage({ data: JSON.stringify(frame), lastEventId: "" });
  window.EventSource = class {
    constructor() {
      source = this;
      queueMicrotask(() => {
        if (source !== this || !this.onmessage) return;
        this.onopen?.();
        tell({ kind: "hello", resumed: false, cursor: "c1" });
      });
    }
    close() {}
    addEventListener() {}
  };
  window.sent = [];
  window.fetch = async (url, init) => {
    const path = new URL(String(url), location.href).pathname;
    if (init?.method === "POST" && path === "/api/bots") {
      const added = bot(JSON.parse(init.body).name);
      bots.unshift(added);
      if (early) {
        await new Promise((done) => { window.announce = () => tell({ kind: "bot", bot: added }); window.finish = done; });
      }
      return Response.json({ bot: added });
    }
    if (init?.method === "POST" && path.endsWith("/messages")) {
      window.sent.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    if (path === "/api/bots") return Response.json({ bots, groups: [], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [instance] });
    if (path.endsWith("/update")) return Response.json({ update: offer === "AI" ?
      { status: "available", installed: "2.1.200", latest: "2.1.204" } : null });
    if (path === "/api/storage") {
      const total = (offer === "storage" ? 42 : 1) * 1024 ** 3;
      return Response.json({ measuring: false, cleaning: false, at: Date.now(), total,
        bots: [{ botId: "Atlas", bytes: total, folders: 6 }], drive: null, cleaned: null });
    }
    if (path === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (path === "/api/config") return Response.json({ profile: { name: "Jin" } });
    if (path === "/api/about-you") return Response.json({ offer: false });
    return new Response("{}", { status: 404 });
  };
}

describe.skipIf(!process.env.PLAYWRIGHT)("Wink desktop", () => {
  let browser, files;
  beforeAll(async () => {
    const bundle = await build({
      configFile: false, cacheDir: join(scratch, "vite"), logLevel: "error",
      plugins: [tailwindcss({ optimize: false })], resolve: { alias: { "@": resolve("src") } }, esbuild: { jsx: "automatic" },
      build: { write: false, minify: false, target: "chrome140" }, worker: { format: "es" },
    });
    files = new Map(bundle.output.map((part) => ["/" + part.fileName, part.code ?? part.source]));
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  });
  afterAll(async () => { await browser?.close(); });

  async function open(options, run) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(3500);
    try {
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname === "/" ? "/index.html" : url.pathname;
        if (url.origin !== "http://127.0.0.1") return route.abort();
        if (/^\/(app-icon\.svg|avatars\/[\w-]+\.png|fonts\/[\w-]+\.(woff2|ttf))$/.test(path)) {
          return route.fulfill({ path: join("public", path) });
        }
        if (!files.has(path)) return route.abort();
        const type = { html: "text/html", css: "text/css", js: "text/javascript" }[path.split(".").at(-1)];
        return route.fulfill({ body: files.get(path), contentType: type });
      });
      await page.addInitScript(desktop, options);
      await page.goto("http://127.0.0.1/");
      await run(page);
      expect(errors.join("\n")).toBe("");
    } catch (error) {
      console.log(errors, await page.locator("body").innerText().then((text) => text.slice(0, 400)));
      throw error;
    } finally { await page.close(); }
  }

  it.each([{ second: false, early: true }, { second: false, early: false }, { second: true, early: false }]
    .flatMap((order) => ["hello", "한글"].map((words) => ({ ...order, words }))))(
    "types $words from the first visible frame, second bot $second, announcement first $early", async ({ second, words, early }) => {
      await open({ second, early }, async (page) => {
        if (second) {
          await page.getByRole("button", { name: "New or share" }).click();
          await page.getByRole("button", { name: "New bot", exact: true }).click();
        }
        await page.locator("#create-bot-name").fill("Mira");
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 5 });
        const appeared = page.waitForFunction(() => {
          const box = document.querySelector('[aria-label="Message Mira"]');
          return !!box?.getClientRects().length && !document.querySelector('[aria-modal="true"]');
        });
        await page.getByRole("button", { name: "Start chatting" }).click();
        const input = page.getByRole("textbox", { name: "Message Mira" });
        if (early) {
          await page.waitForFunction(() => window.announce !== undefined);
          await page.evaluate(() => window.announce());
        }
        await appeared;
        if (words === "hello") {
          await page.keyboard.type("he");
          if (early) await page.evaluate(() => window.finish());
          await page.keyboard.type("llo");
        } else {
          const compose = (text) => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
          await compose("ㅎ");
          await compose("하");
          expect.soft(await input.inputValue()).toBe("하");
          if (early) await page.evaluate(() => window.finish());
          await cdp.send("Input.insertText", { text: "한" });
          await compose("그");
          await cdp.send("Input.insertText", { text: "글" });
        }
        const typed = await input.inputValue();
        expect.soft(typed).toBe(words);
        if (!typed) return;
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await page.waitForFunction(() => window.sent.length);
        expect(await page.evaluate(() => window.sent.map((line) => line.text).join("|"))).toBe(words);
      });
    },
  );

  for (const offer of ["Wink", "AI", "storage"]) {
    it(offer + " leaves the tall draft and its buttons clear", async () => {
      await open({ offer }, async (page) => {
        const card = page.locator("[data-no-swipe]").filter({ has: page.getByRole("button", { name: "Later" }) }).last();
        await card.waitFor();
        await page.locator(box).fill(tall);
        await sizes(page, card, offer);
        if (offer !== "Wink") return;
        await page.setViewportSize({ width: 1280, height: 800 });
        await card.getByRole("button", { name: "Later" }).click();
        await card.waitFor({ state: "hidden" });
        const pill = page.locator("[data-update-pill]");
        await sizes(page, pill, "Later");
        await page.setViewportSize({ width: 1280, height: 800 });
        await pill.click();
        await card.waitFor();
      });
    });
  }

  async function sizes(page, card, name) {
    for (const width of [1920, 1280, 900, 602]) {
      await page.setViewportSize({ width, height: 800 });
      for (const pane of [false, true]) {
        const panel = page.locator("[data-side-panel]");
        if (pane) {
          await page.locator("[data-show-pane-button]:visible").first().click();
          await panel.waitFor();
        }
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise(requestAnimationFrame);
          await Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity)
            .map((a) => a.finished.catch(() => {})));
          await new Promise(requestAnimationFrame);
        });
        const label = [name, width, pane ? "open" : "shut"].join(" ");
        const shown = await card.isVisible();
        if (width >= 768) expect.soft(shown, label).toBe(true);
        if (shown) {
          const blocked = await card.evaluate((card) => {
            const cover = card.getBoundingClientRect();
            const controls = document.querySelectorAll("[data-orbit-composer-frame], [data-composer-dock] textarea, [data-composer-dock] button");
            return [...controls].filter((node) => {
              const r = node.getBoundingClientRect();
              return r.width && r.height && Math.min(cover.right, r.right) > Math.max(cover.left, r.left)
                && Math.min(cover.bottom, r.bottom) > Math.max(cover.top, r.top);
            }).map((node) => node.ariaLabel || node.tagName).join(", ");
          });
          if (pane && width === 900 && process.env.SEEN) await page.screenshot({ path: join(scratch, name + "-900.png") });
          expect.soft(blocked, label).toBe("");
        }
        expect.soft(await page.locator(box).inputValue(), label).toBe(tall);
        if (pane) {
          await panel.locator('[data-show-pane-button], button[aria-label="Close"]').first().click();
          await panel.waitFor({ state: "hidden" });
        }
      }
    }
  }
});
