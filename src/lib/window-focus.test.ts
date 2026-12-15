import { createRequire } from "node:module";
import { build } from "esbuild";
import { expect, it } from "vitest";

const PLAYWRIGHT = process.env.PLAYWRIGHT;
it.skipIf(!PLAYWRIGHT)("reports only a real departure and return when typing inside a chat", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ channel: "chromium", headless: true, args: ["--mute-audio"] });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const client = await page.context().newCDPSession(page);
    await client.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await page.setContent('<input><iframe data-t3-screen="one" srcdoc="<textarea></textarea>"></iframe>');
    const script = await build({ entryPoints: ["src/lib/idle-motion.ts"], write: false, bundle: true, globalName: "motion" });
    await page.addScriptTag({ content: script.outputFiles[0].text + "\nmotion.startIdleMotion();" });
    await page.evaluate(() => {
      const root = document.documentElement;
      root.dataset.events = "";
      for (const name of ["blur", "focus"]) window.addEventListener(name, () => { root.dataset.events += name + " "; });
      const next = document.createElement("iframe");
      next.dataset.t3Screen = "two";
      next.srcdoc = "<textarea></textarea>";
      document.body.append(next);
    });
    const state = () => page.evaluate(() => {
      const { events, orbitIdle } = document.documentElement.dataset;
      return [events, orbitIdle ?? ""];
    });
    await page.locator("input").click();
    await page.frameLocator('[data-t3-screen="one"]').locator("textarea").click();
    expect(await state()).toEqual(["", ""]);
    await page.frameLocator('[data-t3-screen="two"]').locator("textarea").click();
    expect(await state()).toEqual(["", ""]);
    const other = await context.newPage();
    await (await context.newCDPSession(other)).send("Emulation.setFocusEmulationEnabled", { enabled: false });
    await other.bringToFront();
    const away = await page.evaluate(() => document.hidden ? "hidden" : "blur");
    expect(await state()).toEqual(["blur ", away]);
    await page.bringToFront();
    expect(await state()).toEqual(["blur focus ", ""]);
    await page.locator("input").click();
    expect(await state()).toEqual(["blur focus ", ""]);
  } finally { await browser.close(); }
}, 20000);
