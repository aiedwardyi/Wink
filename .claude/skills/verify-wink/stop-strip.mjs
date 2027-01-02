// Real-browser proof: after Stop, the strip under the chat says "Reply stopped" on screen.
// usage: node stop-strip.mjs <kit state.json> [--shots <dir> --sha <sha7>]   (kit launched and seeded)
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (!args[0] || args[0].startsWith("--")) throw new Error("usage: stop-strip.mjs <kit state.json> [--shots <dir> --sha <sha7>]");
const { url, token } = JSON.parse(readFileSync(args[0], "utf8"));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? "playwright");

const browser = await chromium.launch({ headless: true });
let failed = false;
const say = (ok, text) => { failed ||= !ok; console.log(`${ok ? "PASS" : "FAIL"} ${text}`); };
try {
  for (const [name, options] of [
    ["desktop", { viewport: { width: 1440, height: 900 } }],
    ["phone", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 }],
  ]) {
    const context = await browser.newContext({ ...options, locale: "en-US", extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    await context.addInitScript(() => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", "en");
    });
    const page = await context.newPage();
    await page.goto(url);
    if (name === "phone") await page.getByRole("button", { name: "Open bot list" }).click();
    await page.locator('aside[aria-label="Bots and navigation"]').getByRole("button", { name: /^Lyra/ }).click();
    const composer = page.locator("textarea[data-orbit-composer]");
    await composer.fill(`What is a monad ${name}? [hold]`);
    if (name === "phone") await page.getByRole("button", { name: "Send message" }).click();
    else await composer.press("Enter");
    await page.getByRole("button", { name: "Stop this turn" }).click();
    const strip = page.locator('[role=status][aria-label="Reply stopped"]');
    await strip.waitFor({ timeout: 15000 }).catch(() => {});
    say((await strip.count()) > 0, `${name}: the stopped strip is there`);
    const shown = await strip.locator("p", { hasText: /^Reply stopped$/ }).count();
    say(shown > 0 && (await strip.locator("p", { hasText: /^Reply stopped$/ }).first().isVisible()), `${name}: "Reply stopped" is on screen, not only a label`);
    const shots = flag("--shots");
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `stopped-reply-${name}-${flag("--sha") ?? "head"}.png`) });
    }
    await context.close();
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
