// Real-browser proof for Ctrl+K "Show more messages": the row is on screen
// without scrolling, inside every scrolling parent's own box, and the arrow keys reach it.
// usage: node palette-more.mjs <kit state.json> [--shots <dir> --sha <sha7>]   (kit launched and seeded)
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (!args[0] || args[0].startsWith("--")) throw new Error("usage: palette-more.mjs <kit state.json> [--shots <dir> --sha <sha7>]");
const { url, token } = JSON.parse(readFileSync(args[0], "utf8"));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? "playwright");

const MORE = "Show more messages";

// the row's box must lie inside the viewport and inside every ancestor that clips or scrolls
const inView = () => {
  const row = [...document.querySelectorAll("button")].find((b) => b.textContent === "Show more messages");
  if (!row) return { found: false };
  const box = row.getBoundingClientRect();
  const clips = [{ name: "viewport", top: 0, bottom: innerHeight, left: 0, right: innerWidth }];
  for (let el = row.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.overflowY === "visible" && style.overflowX === "visible") continue;
    const r = el.getBoundingClientRect();
    clips.push({ name: el.className.toString().slice(0, 40), top: r.top, bottom: r.bottom, left: r.left, right: r.right });
  }
  const outside = clips.filter((c) => box.height === 0 || box.top < c.top - 0.5 || box.bottom > c.bottom + 0.5 || box.left < c.left - 0.5 || box.right > c.right + 0.5).map((c) => c.name);
  return { found: true, outside, selected: row.className.includes("bg-raised") };
};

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
    await page.waitForSelector("aside, [data-orbit-composer]", { timeout: 30000 });
    await page.keyboard.press("Control+KeyK");
    const input = page.locator("[role=dialog] input");
    await input.waitFor();
    await input.fill("STUB");
    await page.getByRole("button", { name: MORE }).waitFor({ timeout: 10000 }).catch(() => {});
    const first = await page.evaluate(inView);
    say(first.found, `${name}: more row is there`);
    say(first.found && first.outside.length === 0, `${name}: more row in view without scrolling${first.outside?.length ? " (outside " + first.outside.join(", ") + ")" : ""}`);
    const shots = flag("--shots");
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `ctrlk-more-${name}-${flag("--sha") ?? "head"}.png`) });
    }
    await input.press("ArrowUp");
    const reached = await page.evaluate(inView);
    say(reached.found && reached.selected, `${name}: ArrowUp reaches the more row`);
    const hits = () => page.locator("[role=dialog] .overflow-y-auto button").count();
    const before = await hits();
    await input.press("Enter");
    await page.getByRole("button", { name: MORE }).waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
    const after = await page.evaluate(inView);
    const grew = await page.waitForFunction((n) => document.querySelectorAll("[role=dialog] .overflow-y-auto button").length > n, before, { timeout: 10000 }).then(() => true, () => false);
    say(!after.found && grew, `${name}: Enter on it loads more matches and the row goes`);
    await context.close();
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
