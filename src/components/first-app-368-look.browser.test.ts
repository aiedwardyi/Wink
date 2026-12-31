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

  it("leaves a normal page in chat until its link is tapped", async () => {
    const chat = await app.chat(engines[3]);
    const page = await open(chat.id, false);
    try {
      await page.getByRole("button", { name: /Make me something\./ }).waitFor();
      await chat.send("Make a plain portion calculator.");
      const build = await chat.build();
      await build.write(16);
      await build.review();
      await build.finish();
      await page.getByText(/Try Add cup in/).first().waitFor();
      expect(await page.locator("iframe").count()).toBe(0);
      await page.getByText(ideas[0], { exact: true }).last().click();
      await play(preview(page));
    } finally {
      await page.close();
    }
  });

  it("leaves a closed preview shut when the final link arrives with a revision", async () => {
    const chat = await app.chat(engines[3]);
    const page = await open(chat.id, false);
    try {
      await page.getByRole("button", { name: /Make me something\./ }).click();
      await chat.offer();
      await page.getByText(ideas[0], { exact: true }).first().click();
      const build = await chat.build();
      await build.write(16);
      await build.review();
      try {
        await play(preview(page));
        await page.locator(".show-pane [data-show-pane-button]:visible").click({ timeout: 8_000 });
        await page.locator(".show-stage iframe").waitFor({ state: "detached" });
        await build.write(18);
      } finally {
        await build.finish();
      }
      await page.getByText(/Try Add cup in/).first().waitFor();
      expect(await page.locator(".show-stage iframe").count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.each(engines)("$name opens a playable app during review and shows the result without another tap", async (engine) => {
    const { name } = engine;
    const chat = await app.chat(engine);
    const page = await open(chat.id, name === "Muse");
    const clients = [page];
    try {
      await page.getByRole("button", { name: /Make me something\./ }).click();
      await chat.offer();
      if (name === "ChatGPT") clients.push(await open(chat.id, true));
      for (const client of clients) {
        for (const idea of ideas) await client.getByText(idea, { exact: true }).first().waitFor();
        expect(await client.locator("iframe").count()).toBe(0);
      }
      await page.getByText(ideas[0], { exact: true }).first().click();
      const build = await chat.build();
      await build.write(16);
      await build.review();
      const frames = clients.map(preview);
      const revise = name === "ChatGPT" || name === "Gemini";
      try {
        for (const frame of frames) {
          if (revise) await frame.getByText("16 g per cup").waitFor({ timeout: 8_000 });
          else await play(frame);
        }
        if (revise) await build.write(18);
        if (name === "Grok") await build.write(16);
      } finally {
        await build.finish();
      }
      for (const client of clients) await client.getByText(/Try Add cup in/).first().waitFor({ state: "attached" });
      for (const frame of frames) {
        if (revise) await frame.getByText("18 g per cup").waitFor({ timeout: 8_000 });
        else await frame.getByText("Cups 1").waitFor({ timeout: 5_000 });
      }
    } finally {
      for (const client of clients) await client.close();
    }
  }, 90_000);
});
