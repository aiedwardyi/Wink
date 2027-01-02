// PLAYWRIGHT=<package path> node scripts/verify-prompt-banner.mjs <verify-wink root> [shots directory]
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pictureContext } from "../.claude/skills/verify-wink/picture-shots.mjs";

const [root, output] = process.argv.slice(2);
assert.ok(root && process.env.PLAYWRIGHT, "Pass a verify-wink root and set PLAYWRIGHT to the package path");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
const { url, sha, token } = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
assert.equal(new URL(url).hostname, "127.0.0.1");
const api = async (path, body) => {
  const response = await fetch(url + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.ok(response.ok, `${path}: ${response.status}`);
  return response.json();
};

const name = "Atlas";
const { bots } = await api("/api/bots?messages=0");
if (!bots.some((bot) => bot.name === name)) {
  const { instances } = await api("/api/instances");
  const instance = instances.find((each) => each.instanceId === "claude");
  await api("/api/bots", { name, modelSelection: { mode: "pinned", instanceId: instance.instanceId, model: instance.models.default } });
}
if (output) mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
const evidence = {};
const failures = [];
try {
  for (const size of [[1366, 768], [390, 664], [1280, 720], [1440, 920], [390, 844], [1440, 900], [1366, 696], [1024, 640], [800, 600], [390, 500], [360, 640], [320, 568], [390, 340]]) {
    const [width, height] = size;
    const phone = width <= 600;
    for (const colorScheme of ["light", "dark"]) {
      const key = `${colorScheme}-${phone ? "phone" : "desktop"}-${width}x${height}`;
      const context = await browser.newContext({
        ...pictureContext(phone ? width : undefined),
        viewport: { width, height }, screen: { width, height },
        locale: "en-US", colorScheme, extraHTTPHeaders: { Authorization: "Bearer " + token },
      });
      try {
        await context.addInitScript(() => {
          localStorage.setItem("omb-onboarding-done", "true");
          localStorage.setItem("omb-locale", "en");
        });
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(url);
        if (phone) await page.locator("[data-phone-menu]").click();
        await page.locator('[data-sidebar-row-kind="bot"]').filter({ hasText: name }).click();
        const importButton = page.getByRole("button", { name: "Don't import", exact: true });
        const hint = page.getByText("Send a message to start the conversation.", { exact: true });
        await importButton.or(hint).waitFor({ state: "attached" });
        if (await importButton.isVisible()) await importButton.click();
        await hint.waitFor({ state: "attached" });
        await page.evaluate(async () => {
          await document.fonts.load('700 12px "JetBrains Mono"');
          await document.fonts.ready;
        });
        const layout = await hint.evaluate((hintNode) => {
          const box = (el) => el?.getBoundingClientRect()?.toJSON() ?? null;
          const intro = [...hintNode.parentElement.children].map(box);
          const banner = document.querySelector("[data-prompt-banner]");
          const svg = banner?.querySelector("svg");
          const clip = box(banner);
          const art = box(svg);
          const drawn = Boolean(svg && getComputedStyle(svg).display !== "none" && getComputedStyle(svg).visibility === "visible" && clip.height > 0);
          return {
            intro, clip, art, drawn,
            transcript: box(document.querySelector("[data-orbit-transcript]")),
            colors: svg && [".prompt-banner-grid", '[fill="var(--prompt-chevron)"]', '[fill="var(--prompt-cursor)"]'].map((selector) => getComputedStyle(svg.querySelector(selector)).fill),
            overlap: drawn && intro.some((text) => clip.top < text.bottom),
          };
        });
        evidence[key] = { ...layout, errors };
        if (layout.overlap) failures.push(`${key}: overlap`);
        if (layout.drawn && layout.clip.bottom > layout.transcript.bottom) failures.push(`${key}: art crosses composer`);
        if (height === 340 && layout.drawn) failures.push(`${key}: art visible in a tiny viewport`);
        if (height >= 664 && !layout.drawn) failures.push(`${key}: artwork missing`);
        if (errors.length) failures.push(`${key}: page errors`);
        if (output && height >= 664 && layout.drawn) {
          await page.screenshot({
            path: join(output, `${key}-${sha.slice(0, 9)}.png`),
            animations: "disabled",
            scale: "css",
          });
        }
        console.log(`${layout.overlap ? "OVERLAP" : layout.drawn ? "CLEAR" : "HIDDEN"} ${key}: intro ends ${layout.intro.at(-1).bottom}, art starts ${layout.clip?.top}`);
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  if (output) writeFileSync(join(output, "measurements.json"), JSON.stringify(evidence, null, 2) + "\n");
}
assert.deepEqual(failures, []);
