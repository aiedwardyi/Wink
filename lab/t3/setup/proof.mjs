import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
const dir = resolve(".omb-scratch/setup-shots");
const views = [
  ["install-desktop", undefined, "?theme=light"],
  ["paste-desktop", undefined, "?state=signedout"],
  ["install-settings", undefined, "?screen=connections&state=missing"],
  ["connections-desktop-ko", undefined, "?screen=connections&lang=ko&theme=light"],
  ["paste-phone-392", 392, "?screen=connections"],
  ["paste-phone-360-ko", 360, "?screen=connections&lang=ko&theme=light"],
  ["stress-phone-360", 360, "?screen=connections&stress=1", "Verdana"],
];
const code = 'input[type="password"]';
const first = '[data-engine-connect="claude"]';

async function withScreen(browser, url, width, query, check) {
  const context = await browser.newContext({ ...pictureContext(width), deviceScaleFactor: 1, serviceWorkers: "block", reducedMotion: "reduce" });
  let blocked = 0;
  const errors = [];
  await context.route("**/*", (route) => {
    const request = route.request();
    if (request.url().startsWith(url) && request.method() === "GET" && !request.url().includes("/api/")) return route.continue();
    blocked++;
    return route.abort();
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    page.on("pageerror", (error) => errors.push(error.name));
    await page.goto(url + query);
    if (!query.includes("connections")) {
      await page.locator('[aria-labelledby="onboarding-title"] button').first().click();
      await page.locator(first).waitFor();
      if (query.includes("signedout")) await page.locator(first + " [data-sign-in]").click();
      await page.mouse.move(1, 1);
    } else {
      if (query.includes("missing")) {
        await page.getByRole("button", { name: "More Engines" }).click();
        await page.mouse.move(1, 1);
      }
      await page.locator("[data-settings-connections] [data-engine-row]").first().waitFor();
    }
    await check(page);
    assert.equal(blocked, 0);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => window.setupTrial.invalid), 0);
  } catch (error) {
    console.error("Fixture errors", errors, "unexpected requests", blocked);
    throw error;
  } finally {
    await context.close();
  }
}

async function picture(browser, url, before, [name, width, query, font]) {
  const label = name + (before ? "-before" : "-after");
  console.log("Checking", label);
  await withScreen(browser, url, width, query, async (page) => {
    if (name.startsWith("paste") || width || name.startsWith("connections")) await page.locator(code).waitFor();
    if (query.includes("connections") && !query.includes("missing")) await page.locator("[data-account-head]").first().waitFor();
    assert.equal(await page.locator("code:visible").count(), 0);
    assert.equal(await page.locator("input").evaluateAll((fields) => fields.some((field) => field.value.length > 0)), false);
    await shootPicture(page, join(dir, label + ".png"), dir, { font });
    const layout = await page.evaluate(() => {
      const fields = [...document.querySelectorAll("form input, form button, [data-engine-connect] button, [data-settings-connections] button, [data-settings-connections] a")];
      const clipped = fields.filter((node) => {
        const box = node.getBoundingClientRect();
        if (!box.width || node.closest("[inert], [hidden]")) return false;
        return box.left < -1 || box.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 2 && !node.classList.contains("truncate");
      });
      const input = document.querySelector("form input")?.getBoundingClientRect();
      const submit = document.querySelector("form button")?.getBoundingClientRect();
      return { width: innerWidth, clipped: clipped.length, field: input?.width, submit: submit?.width,
        inView: !submit || submit.bottom <= innerHeight && submit.top >= 0,
        overflow: document.documentElement.scrollWidth - innerWidth };
    });
    console.log(label, layout);
    if (!before) {
      assert.equal(layout.clipped, 0);
      assert.equal(layout.inView, true);
      assert.equal(layout.overflow, 0);
      assert.ok(!layout.field || layout.field > 138);
    }
  });
}

async function walk(browser, url) {
  for (const failure of ["install", "start", "submit"]) {
    await withScreen(browser, url, undefined, "?fail=" + failure, async (page) => {
      const row = page.locator(first);
      await row.locator("button").first().click();
      if (failure === "install") await row.getByRole("button", { name: /Try Again/ }).click();
      await row.locator("button:disabled").first().waitFor();
      await row.locator("[data-sign-in]").click();
      if (failure === "start") await row.locator("[data-sign-in]").click();
      const input = row.locator(code);
      await input.waitFor();
      assert.equal(await input.getAttribute("autocomplete"), "off");
      const submit = row.locator("button[type=submit]");
      assert.ok(await submit.isDisabled());
      await input.fill("  ");
      assert.ok(await submit.isDisabled());
      await input.fill("fixture");
      await input.press("Enter");
      if (failure === "submit") {
        await row.getByRole("alert").waitFor();
        assert.equal(await input.evaluate((field) => Boolean(field.value)), true);
        await submit.click();
      }
      await row.getByText(/Verifying/).waitFor();
      assert.equal(await row.locator(code).count(), 0);
      assert.ok(await page.locator("[data-engine-connect-primary]").isDisabled());
      await page.locator("[data-onboarding-ready]").first().waitFor();
      assert.ok(await page.locator("[data-engine-connect-primary]").isEnabled());
      assert.deepEqual(await page.evaluate(() => window.setupTrial), {
        installs: failure === "install" ? 2 : 1, starts: failure === "start" ? 2 : 1,
        submissions: failure === "submit" ? 2 : 1, cancels: 0, invalid: 0,
      });
      console.log("PASS retry only", failure);
    });
  }
  await withScreen(browser, url, undefined, "?screen=connections&state=missing&fail=install", async (page) => {
    const row = page.locator('[data-engine-row="claude"]');
    await row.getByRole("button", { name: "Install" }).click();
    await row.getByRole("button", { name: "Try Again" }).click();
    await row.locator("button:disabled").waitFor();
    await row.getByRole("button", { name: "Sign In" }).click();
    await row.locator(code).fill("fixture");
    await row.locator("button[type=submit]").click();
    await row.getByText("Connected", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.setupTrial), {
      installs: 2, starts: 1, submissions: 1, cancels: 0, invalid: 0,
    });
    console.log("PASS settings install failure, retry, sign-in, verification");
  });
  for (const flow of ["paste", "browser", "site"]) {
    await withScreen(browser, url, 360, "?screen=connections&state=" + flow, async (page) => {
      const row = page.locator('[data-engine-row="' + (flow === "site" ? "codex" : "claude") + '"]');
      await row.getByRole("link").waitFor();
      assert.equal(await page.locator(code).count(), flow === "paste" ? 1 : 0);
      assert.equal(await row.locator("code").count(), flow === "site" ? 1 : 0);
      if (flow === "paste") {
        const field = row.locator(code);
        await field.fill("fixture");
        await row.getByRole("button", { name: "Cancel" }).click();
        await row.getByRole("button", { name: "Sign In" }).click();
        await field.waitFor();
        assert.ok(await field.evaluate((input) => !input.value));
        await field.fill("fixture");
        await row.locator("button[type=submit]").click();
      } else {
        await row.getByRole("link").click();
      }
      await row.getByText("Connected", { exact: true }).waitFor();
      console.log("PASS phone", flow);
    });
  }
}

async function comparison(browser) {
  const page = await browser.newPage({ viewport: { width: 808, height: 884 } });
  const panel = (side) => {
    const png = readFileSync(join(dir, "paste-phone-392-" + side + ".png")).toString("base64");
    return '<figure><figcaption>' + side + '</figcaption><img src="data:image/png;base64,' + png + '"></figure>';
  };
  try {
    await page.setContent('<style>body{margin:0;display:flex;justify-content:space-between;background:#24262e;color:#fff}' +
      'figure{margin:0}figcaption{font:600 15px/40px Segoe UI;text-align:center;text-transform:capitalize}img{display:block}</style>' +
      panel("before") + panel("after"));
    await page.screenshot({ path: join(dir, "phone-review.png") });
  } finally {
    await page.close();
  }
}

export async function verify(render) {
  mkdirSync(dir, { recursive: true });
  for (const before of [true, false]) {
    const { url, close } = await render(before);
    try {
      const browser = await chromium.launch({ headless: true, args: ["--mute-audio", "--disable-background-networking", "--disable-component-update", "--no-first-run"] });
      try {
        for (const view of views) await picture(browser, url, before, view);
        if (!before) {
          await walk(browser, url);
          await comparison(browser);
        }
      } finally {
        await browser.close();
      }
    } finally {
      await close();
    }
  }
}
