// Presses a full-width row at its very ends. The press dip and hit testing need a real browser.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const WIDTH = 780;

describe.skipIf(!process.env.PLAYWRIGHT)("a row that is one button", () => {
  let browser, page;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    page = await browser.newPage({ viewport: { width: 1000, height: 300 } });
    const css = readFileSync("src/motion.css", "utf8");
    await page.setContent(`<style>${css}</style><style>body{margin:0;padding:50px}button{position:relative;display:block;width:${WIDTH}px;height:40px;padding:0;border:0}</style><button type="button" data-row-button onclick="this.value = Number(this.value) + 1">Add</button>`);
  }, 60_000);
  afterAll(() => browser?.close());

  it.each([["far left", 1], ["middle", WIDTH / 2], ["far right", WIDTH - 1]])("counts a press on its %s", async (_, x) => {
    const presses = () => page.evaluate(() => Number(document.querySelector("button").value));
    const before = await presses();
    await page.mouse.move(50 + x, 70);
    await page.mouse.down();
    await page.waitForFunction(() => getComputedStyle(document.querySelector("button")).scale === "0.97");
    await page.mouse.up();
    expect(await presses()).toBe(before + 1);
  });
});
