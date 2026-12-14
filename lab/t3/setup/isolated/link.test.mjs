import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { launchBrowser } from "../../chat/browser.ts";
import { deviceUrl } from "./codex.mjs";
import { serveSetup } from "./http.mjs";

test("a new setup tab hands only the exact sign-in link to the opener and closes", { timeout: 60000 }, async () => {
  const opened = [];
  const links = [deviceUrl, deviceUrl + "?next=1", "https://auth.openai.com/", "https://outside.invalid/"];
  const html = links.map((href, n) => `<a id="l${n}" href="${href}" target="_blank" rel="noreferrer">${n}</a>`).join("");
  const setup = { request: async () => ({ status: 404, body: {} }), close: async () => {}, finished: new Promise(() => {}) };
  const assets = new Map([["/", { mime: "text/html", content: Buffer.from(html) }]]);
  const served = await serveSetup(setup, assets, createServer, url => opened.push(url));
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", permissions: [], acceptDownloads: false });
    context.setDefaultTimeout(10000);
    const page = await context.newPage();
    await served.open(page);
    for (const n of links.keys()) {
      const created = context.waitForEvent("page");
      await page.click("#l" + n);
      const tab = await created;
      if (!tab.isClosed()) await tab.waitForEvent("close");
    }
    assert.deepEqual(opened, [deviceUrl]);
    assert.deepEqual(context.pages(), [page]);
    await assert.rejects(page.goto(deviceUrl));
    assert.deepEqual(opened, [deviceUrl]);
  } finally {
    await browser.close();
    await served.close();
  }
});
