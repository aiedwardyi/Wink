import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { engines, firstApp, ideas } from "../../server/testing/first-app";
import { harnessToken } from "../../server/testing/harness-auth";
import { freePortBlock } from "../../server/testing/ports";
import { testHome } from "../../server/testing/test-home";

const profile = join(process.env.SystemDrive || "C:", "Users", process.env.USERNAME || "");
const playwright = [process.env.PLAYWRIGHT, join(dirname(process.execPath), "node_modules", "playwright"),
  join(profile, "AppData/Roaming/npm/node_modules/playwright")].find(p => p && existsSync(p));

describe.skipIf(!playwright)("first app in an open chat", () => {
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
        proxy: { "/api": {
          target: app.origin(), followRedirects: false,
          configure(proxy) {
            proxy.on("proxyReq", req => req.setHeader("authorization", "Bearer " + token));
          },
        } },
      },
    });
    await vite.listen();
    const browsers = join(profile, "AppData/Local/ms-playwright");
    if (existsSync(browsers)) process.env.PLAYWRIGHT_BROWSERS_PATH ??= browsers;
    const { chromium } = createRequire(import.meta.url)(playwright!);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  });

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  async function open(id: string, phone: boolean) {
    const page = await browser.newPage(phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" }
      : { viewport: { width: 1440, height: 900 } });
    await page.addInitScript(({ id, phone }: { id: string; phone: boolean }) => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", "en");
      localStorage.setItem("omb-selected", id);
      if (!phone) (globalThis as any).ogb = { platform: "win32" };
    }, { id, phone });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    return page;
  }

  // Hovering the page clears its title while the tooltip owns it.
  const preview = (page: any) => page.frameLocator(".show-stage[data-ready] iframe:visible");

  async function play(frame: any) {
    await frame.getByText("16 g per cup").waitFor({ timeout: 8_000 });
    await frame.getByRole("button", { name: "Add cup" }).click({ timeout: 8_000 });
    await frame.getByText("Cups 1").waitFor({ timeout: 5_000 });
  }

  it("keeps the played score when the reader spends the rest of review in Media", async () => {
    const chat = await app.chat(engines[3]);
    const page = await open(chat.id, false);
    const saved = (name: string) => page.screenshot({ path: join(process.env.ORBIT_SCRATCH ?? testHome(), "played-" + name + ".png") });
    try {
      await page.getByRole("button", { name: /Make me something\./ }).click();
      await chat.offer();
      await page.getByText(ideas[0], { exact: true }).first().click();
      const build = await chat.build();
      await build.write(16);
      await build.review();
      try {
        await play(preview(page));
        await saved("one");
        await page.locator("[data-pane-add]:visible").first().click();
        await page.locator('[data-pane-tool="media"]:visible').first().click();
        await page.locator('.show-frame[data-kept] iframe').waitFor({ state: "attached" });
        await build.write(18);
      } finally { await build.finish(); }
      await page.getByText(/Try Add cup in/).first().waitFor();
      await page.frameLocator(".show-stage iframe").getByText("18 g per cup").waitFor({ state: "attached", timeout: 8_000 }).catch(() => {});
      await saved("media");
      await page.getByRole("tab", { name: /portions.html/ }).first().click();
      await preview(page).getByText(/g per cup/).waitFor();
      await saved("returned");
      expect(await preview(page).locator("#count").innerText()).toBe("Cups 1");
    } finally { await page.close(); }
  }, 90_000);
});
