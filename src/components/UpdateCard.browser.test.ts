import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { engines, firstApp } from "../../server/testing/first-app";
import { harnessToken } from "../../server/testing/harness-auth";
import { freePortBlock } from "../../server/testing/ports";
import { testHome } from "../../server/testing/test-home";

const profile = join(process.env.SystemDrive || "C:", "Users", process.env.USERNAME || "");
const playwright = [process.env.PLAYWRIGHT, join(dirname(process.execPath), "node_modules", "playwright"),
  join(profile, "AppData/Roaming/npm/node_modules/playwright")].find(p => p && existsSync(p));

describe.skipIf(!playwright)("the lower left card and the text box", () => {
  const app = firstApp();
  let vite: ViteDevServer;
  let browser: any;
  let url: string;

  beforeAll(async () => {
    const token = await harnessToken(app.origin());
    const port = await freePortBlock([0]);
    url = "http://127.0.0.1:" + port;
    vite = await createServer({
      cacheDir: join(testHome(), "vite"), logLevel: "silent",
      server: {
        port, strictPort: true, host: "127.0.0.1", hmr: false,
        proxy: { "/api": { target: app.origin(), followRedirects: false, configure(proxy) {
          proxy.on("proxyReq", req => req.setHeader("authorization", "Bearer " + token));
        } } },
      },
    });
    await vite.listen();
    const browsers = join(profile, "AppData/Local/ms-playwright");
    if (existsSync(browsers)) process.env.PLAYWRIGHT_BROWSERS_PATH ??= browsers;
    browser = await createRequire(import.meta.url)(playwright!).chromium.launch({ headless: true, args: ["--mute-audio"] });
  });
  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  const downloaded = { status: "downloaded", version: "9.9.9", background: true, checked: true };
  async function open(width: number, state: object = downloaded, height = 800, prefs: Record<string, string> = {}) {
    const chat = await app.chat(engines[0]);
    const page = await browser.newPage({ viewport: { width: Math.max(width, 1280), height } });
    await page.addInitScript(({ id, state, prefs }: { id: string; state: object; prefs: Record<string, string> }) => {
      for (const [key, value] of Object.entries(prefs)) localStorage.setItem(key, value);
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", "en");
      localStorage.setItem("omb-selected", id);
      (globalThis as any).ogb = { platform: "win32", updater: { check() {}, download() {}, install() {}, onState(cb: (s: object) => void) { cb(state); return () => {}; } } };
    }, { id: chat.id, state, prefs });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await card(page).waitFor();
    await page.locator("[data-orbit-composer]").waitFor();
    // the card comes in a wide window only, and stays when that gets narrow
    await page.setViewportSize({ width, height });
    return page;
  }
  const card = (page: any) => page.locator(".animate-pop-in.fixed", { hasText: "9.9.9" });
  const boxes = (page: any) => page.evaluate(async () => {
    const card = [...document.querySelectorAll<HTMLElement>(".animate-pop-in.fixed")].find(el => el.textContent!.includes("9.9.9"))!;
    await Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
    const c = card.getBoundingClientRect();
    const b = document.querySelector("[data-orbit-composer-frame]")!.getBoundingClientRect();
    const f = document.querySelector<HTMLElement>("[data-sidebar-footer]")?.getBoundingClientRect();
    const footClear = f && f.width > 0 && f.left >= 0 && innerWidth >= 768 ? Math.round(innerHeight - f.top + 8) : 16;
    return { left: c.left, foot: Math.round(innerHeight - c.bottom), cornerFoot: footClear, top: c.top, width: c.width, boxLeft: b.left, boxTop: b.top, cardBottom: c.bottom, over: c.left < b.right && c.right > b.left && c.top < b.bottom && c.bottom > b.top };
  });

  it.each([1440, 1280, 760])("stands above the box at %i px while the pane is open, and in its corner again after", async (width) => {
    const page = await open(width);
    try {
      const pane = page.locator("[data-show-pane-button]:visible").first();
      const before = await boxes(page);
      if (before.boxLeft >= 316) expect(before).toMatchObject({ left: 16, foot: before.cornerFoot, width: 300, over: false });
      expect(before.over).toBe(false);
      await pane.click();
      await page.locator("[data-side-panel], .show-pane").first().waitFor();
      const opened = await boxes(page);
      expect(opened).toMatchObject({ left: 16, width: 300, over: false });
      await page.locator("[data-orbit-composer]").fill(Array.from({ length: 5 }, (_, i) => "line " + i).join("\n"));
      const grown = await boxes(page);
      expect(grown.boxTop).toBeLessThan(opened.boxTop);
      expect(grown).toMatchObject({ left: 16, width: 300, over: false });
      await page.locator("[data-orbit-composer]").fill("");
      await page.locator(".show-pane").locator('[data-show-pane-button]:visible, button[aria-label="Close"]').first().click();
      await page.locator("[data-side-panel], .show-pane").first().waitFor({ state: "detached" });
      expect(await boxes(page)).toEqual(before);
      await page.locator("[data-composer-dock]").evaluate((dock: HTMLElement) => { dock.style.display = "none"; });
      const withoutDock = await boxes(page);
      expect(withoutDock).toMatchObject({ left: 16, foot: withoutDock.cornerFoot });
    } finally {
      await page.close();
    }
  });

  it.each(["open", "icons", "right", "pane"])("lets the last bot and the start page's last line scroll free of it with the list %s", async (list) => {
    while ((await app.api("bots?messages=0")).bots.length < 13) await app.chat(engines[0]);
    const page = await open(1440, downloaded, 900, { "openmausbot.sidebarCollapsed": String(list === "icons"), "openmausbot.sidebarSide": list === "right" ? "right" : "left" });
    try {
      if (list === "pane") await page.locator("[data-show-pane-button]:visible").first().click();
      const end = () => page.evaluate(async () => {
        await Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
        const scrollers = [...document.querySelectorAll<HTMLElement>("[data-sidebar-list], [data-orbit-transcript], .start-page")];
        for (const el of scrollers) el.scrollTop = el.scrollHeight;
        const c = document.querySelector(".corner-card")?.getBoundingClientRect();
        const covered = c && [...document.querySelectorAll<HTMLElement>("[data-sidebar-list] button, [data-sidebar-list] [role=button], [data-orbit-transcript] button")].filter((el) => {
          const r = el.getBoundingClientRect();
          const [x0, x1, y0, y1] = [Math.max(r.left, c.left), Math.min(r.right, c.right), Math.max(r.top, c.top), Math.min(r.bottom, c.bottom)];
          return x1 > x0 && y1 > y0 && document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2)?.closest(".corner-card");
        }).map((el) => el.getAttribute("aria-label") || el.textContent);
        return { covered, room: scrollers.map((el) => getComputedStyle(el, "::after").content).filter((content) => content !== "none").length };
      });
      for (const [width, height] of [[1440, 900], [1280, 720], [1024, 700], [800, 600], [640, 560]]) {
        await page.setViewportSize({ width, height });
        expect(await end(), width + "x" + height).toMatchObject({ covered: [] });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await card(page).locator("button").first().click();
      await card(page).waitFor({ state: "detached" });
      expect((await end()).room).toBe(0);
    } finally {
      await page.close();
    }
  });

  it("lets the last message scroll free of it, and leaves a chat beside it as it was", async () => {
    const page = await open(1440, downloaded, 900, { "openmausbot.sidebarSide": "right" });
    try {
      const id = await page.evaluate(() => localStorage.getItem("omb-selected"));
      const { threadId } = (await app.api("bots?messages=0")).bots.find((bot: { id: string }) => bot.id === id);
      await app.api("bots/" + id + "/messages", { threadId, text: Array.from({ length: 60 }, (_, i) => "line " + i).join("\n") });
      await page.locator("[data-orbit-transcript] [data-mid]", { hasText: "line 59" }).waitFor();
      await page.locator(".start-page").waitFor({ state: "detached" });
      const end = () => page.evaluate(() => {
        const chat = document.querySelector<HTMLElement>("[data-orbit-transcript]")!;
        chat.scrollTop = chat.scrollHeight;
        return { room: parseFloat(getComputedStyle(chat, "::after").paddingTop), free: document.querySelector(".corner-card")!.getBoundingClientRect().top - [...chat.querySelectorAll("[data-mid] > *")].at(-1)!.getBoundingClientRect().bottom };
      });
      await page.setViewportSize({ width: 1024, height: 700 });
      expect((await end()).free).toBeGreaterThan(0);
      await page.setViewportSize({ width: 1920, height: 900 });
      expect((await end()).room).toBe(0);
    } finally {
      await page.close();
    }
  });

  it("never covers App settings or You at the bottom of the list, also while downloading", async () => {
    const page = await open(1440, { status: "downloading", version: "9.9.9", percent: 42, checked: true }, 900);
    try {
      const hit = await page.evaluate(async () => {
        await Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
        const c = document.querySelector<HTMLElement>(".corner-card")!.getBoundingClientRect();
        const gear = document.querySelector<HTMLElement>('[aria-label="App settings"]')!.getBoundingClientRect();
        const you = document.querySelector<HTMLElement>("[data-sidebar-profile-row] button")!.getBoundingClientRect();
        const over = (r: DOMRect) => c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top;
        const topAt = (r: DOMRect) => Boolean(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(".corner-card"));
        return { gearOver: over(gear), youOver: over(you), gearBlocked: topAt(gear), youBlocked: topAt(you) };
      });
      expect(hit).toEqual({ gearOver: false, youOver: false, gearBlocked: false, youBlocked: false });
      await page.locator('[aria-label="App settings"]').click({ timeout: 3000 });
      await page.getByRole("dialog").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.locator("[data-sidebar-profile-row] button").first().click({ timeout: 3000 });
      await page.getByRole("dialog").waitFor();
    } finally {
      await page.close();
    }
  });
});
