import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { createServer } from "vite";

import { expectBehavior, fragile } from "../server/testing/fragile.ts";

describe.skipIf(process.env.OMB_FRAGILE !== "1")("Chromium scene layout", () => {
  let vite;
  let browser;
  let origin;
  const scenePage = '<!doctype html><main><div id="scene"></div></main><script type="module">import scene from "/src/scenes/samurai-ink.ts"; window.fragileScene = scene;</script>';

  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require(process.env.PLAYWRIGHT || "playwright");
    vite = await createServer({
      configFile: false,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { host: "127.0.0.1", port: 0, hmr: false },
    });
    await vite.listen();
    origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
    browser = await chromium.launch({ headless: true, args: ["--mute-audio", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  });

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  async function layout(height, deviceScaleFactor) {
    const page = await browser.newPage({ deviceScaleFactor });
    const errors = [];
    page.on("pageerror", (error) => errors.push({ name: error.name, message: error.message }));
    try {
      await page.route(`${origin}/fragile-scene`, (route) => route.fulfill({
        contentType: "text/html",
        body: scenePage,
      }));
      await page.goto(`${origin}/fragile-scene`);
      await page.waitForFunction(() => window.fragileScene, undefined, { timeout: 5000 });
      await page.evaluate(async (initialHeight) => {
        const scene = window.fragileScene;
        const layer = document.querySelector("#scene");
        Object.assign(layer.style, { width: "400px", height: `${initialHeight}px` });
        scene.create({ layer, rectIn: () => ({ cx: 0, w: 0 }) });
        // Let ResizeObserver paint both the transition size and the normal size.
        const painted = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await painted();
        layer.style.height = "480px";
        await painted();
      }, height);
      expect(await page.locator("main").getAttribute("data-scene-painted")).toBe("");
      return errors;
    } finally {
      await page.close();
    }
  }

  fragile("B7a paints a one-pixel theme transition without a negative arc", async () => {
    const errors = await layout(1, 1);
    expectBehavior("B7a", errors, [], [{
      name: "IndexSizeError",
      message: "Failed to execute 'arc' on 'CanvasRenderingContext2D': The radius provided (-0.5) is negative.",
    }]);
  });

  fragile("paints the theme at normal sizes", async () => {
    expect(await layout(320, 1)).toEqual([]);
  });

  fragile("B7b paints a transition whose backing canvas rounds to zero height", async () => {
    const page = await browser.newPage();
    try {
      // Isolate the second plate callback from backdrop painting, which can throw first.
      await page.route("**/src/scenes/flow.ts*", (route) => route.fulfill({
        contentType: "text/javascript",
        body: "export const flowScene = (spec) => spec;",
      }));
      await page.route(`${origin}/fragile-scene`, (route) => route.fulfill({ contentType: "text/html", body: scenePage }));
      await page.goto(`${origin}/fragile-scene`);
      await page.waitForFunction(() => window.fragileScene, undefined, { timeout: 5000 });
      const result = await page.evaluate(() => {
        const { extra } = window.fragileScene;
        if (extra(20, 20, 1)?.width !== 20) throw new Error("Normal-size pose painting did not run");
        try {
          extra(400, 0, 1);
          return null;
        } catch (error) {
          return { name: error.name, message: error.message };
        }
      });
      expectBehavior("B7b", result, null, {
        name: "IndexSizeError",
        message: "Failed to execute 'getImageData' on 'CanvasRenderingContext2D': The source height is 0.",
      });
    } finally {
      await page.close();
    }
  });
});
