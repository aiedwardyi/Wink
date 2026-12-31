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

  async function open(width: number) {
    const chat = await app.chat(engines[0]);
    const page = await browser.newPage({ viewport: { width: Math.max(width, 1280), height: 800 } });
    await page.addInitScript((id: string) => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", "en");
      localStorage.setItem("omb-selected", id);
      const state = { status: "downloaded", version: "9.9.9", background: true, checked: true };
      (globalThis as any).ogb = { platform: "win32", updater: { check() {}, download() {}, install() {}, onState(cb: (s: object) => void) { cb(state); return () => {}; } } };
    }, chat.id);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await card(page).waitFor();
    await page.locator("[data-orbit-composer]").waitFor();
    // the card comes in a wide window only, and stays when that gets narrow
    await page.setViewportSize({ width, height: 800 });
    return page;
  }
  const card = (page: any) => page.locator(".animate-pop-in.fixed", { hasText: "Wink 9.9.9 is ready" });
  const boxes = (page: any) => page.evaluate(async () => {
    const card = [...document.querySelectorAll<HTMLElement>(".animate-pop-in.fixed")].find(el => el.textContent!.includes("9.9.9"))!;
    await Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
    const c = card.getBoundingClientRect();
    const b = document.querySelector("[data-orbit-composer-frame]")!.getBoundingClientRect();
    return { left: c.left, foot: innerHeight - c.bottom, top: c.top, width: c.width, boxLeft: b.left, boxTop: b.top, cardBottom: c.bottom, over: c.left < b.right && c.right > b.left && c.top < b.bottom && c.bottom > b.top };
  });
  const corner = { left: 16, foot: 16, width: 300, over: false };

  it.each([1440, 1280, 760])("stands above the box at %i px while the pane is open, and in its corner again after", async (width) => {
    const page = await open(width);
    try {
      const pane = page.locator("[data-show-pane-button]:visible").first();
      const before = await boxes(page);
      if (before.boxLeft >= 316) expect(before).toMatchObject(corner);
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
      expect(await boxes(page)).toMatchObject({ left: 16, foot: 16 });
    } finally {
      await page.close();
    }
  });
});
