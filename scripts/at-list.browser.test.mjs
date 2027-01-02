// Hidden Chromium proof of the list after @: what fits, what is cut, and that Enter and Tab take only the row marked in view.
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const scratch = process.env.ORBIT_SCRATCH ?? tmpdir();
const pictures = process.env.AT_LIST_PICTURES;
const box = "[data-orbit-composer]";
const list = '[role="listbox"]:has([data-list-press])';
const sizes = { desktop: [1440, 900], phone: [390, 844], "phone in Safari": [390, 664], "small phone": [320, 568] };

function setup({ count, group }) {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", "en");
  localStorage.setItem("omb-selected", group ? "g1" : "b0");
  const names = ["Atlas", "Juno", "Mira", "Rowan", "Koda", "Aspen", "Zest", "Hazel", "Yarrow", "Jasper", "Zuko", "Jin"];
  const bot = (_, i) => ({
    id: "b" + i, threadId: "t-b" + i, name: i === 0 && !group ? "Willow" : names[i - (group ? 0 : 1)] ?? "Pilot " + i, title: "", description: "", notifications: false,
    color: "blue", unread: false, activity: "idle", modelSelection: { instanceId: "claude", model: "m" }, messages: [],
  });
  const bots = Array.from({ length: count + (group ? 0 : 1) }, bot);
  const groups = group ? [{ id: "g1", threadId: "t-g1", name: "Garden", memberIds: bots.map((b) => b.id), defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [] }] : [];
  const instance = {
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
    snapshot: { state: "available", authenticated: true, version: "2.1.200" },
    models: { default: "m", options: [{ id: "m", label: "Model" }] },
  };
  window.EventSource = class {
    constructor() {
      queueMicrotask(() => {
        this.onopen?.();
        this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
      });
    }
    close() {}
    addEventListener() {}
  };
  window.fetch = async (url) => {
    const path = new URL(String(url), location.href).pathname;
    if (path === "/api/bots") return Response.json({ bots, groups, computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [instance] });
    if (path === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (path === "/api/config") return Response.json({ profile: { name: "Jin" } });
    if (path === "/api/about-you") return Response.json({ offer: false });
    return new Response("{}", { status: 404 });
  };
}

describe.skipIf(!process.env.PLAYWRIGHT)("the list after @", () => {
  let browser, files;
  beforeAll(async () => {
    const bundle = await build({
      configFile: false, cacheDir: join(scratch, "vite"), logLevel: "error",
      plugins: [tailwindcss({ optimize: false })], resolve: { alias: { "@": resolve("src") } }, esbuild: { jsx: "automatic" },
      build: { write: false, minify: false, target: "chrome140" }, worker: { format: "es" },
    });
    files = new Map(bundle.output.map((part) => ["/" + part.fileName, part.code ?? part.source]));
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  }, 120_000);
  afterAll(async () => { await browser?.close(); });

  async function open(size, options, run) {
    const [width, height] = sizes[size];
    const touch = size !== "desktop";
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(6000);
    try {
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname === "/" ? "/index.html" : url.pathname;
        if (url.origin !== "http://127.0.0.1") return route.abort();
        if (/^\/(app-icon\.svg|avatars\/[\w-]+\.png|fonts\/[\w-]+\.(woff2|ttf))$/.test(path)) return route.fulfill({ path: join("public", path) });
        if (!files.has(path)) return route.abort();
        const type = { html: "text/html", css: "text/css", js: "text/javascript" }[path.split(".").at(-1)];
        return route.fulfill({ body: files.get(path), contentType: type });
      });
      await page.addInitScript(setup, options);
      await page.goto("http://127.0.0.1/?" + (options.group ? "group=g1" : "bot=b0"));
      await page.locator(box).first().waitFor();
      await page.locator(box).first().focus();
      await page.keyboard.type("@");
      await page.locator(list).waitFor();
      await page.locator(list + " [data-bot-model-line]").first().waitFor();
      await frames(page);
      await run(page);
      expect(errors.join("\n")).toBe("");
    } catch (error) {
      error.message += "\n" + errors.join("\n") + (await page.locator("body").innerText().catch(() => "")).slice(0, 300);
      throw error;
    } finally { await page.close(); }
  }

  const frames = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
  const look = (page) => page.evaluate((list) => {
    const picker = document.querySelector(list);
    const edge = picker.getBoundingClientRect();
    const rows = [...picker.querySelectorAll('[role="option"]')].map((row) => {
      const at = row.getBoundingClientRect();
      const name = row.querySelector(".font-medium").getBoundingClientRect();
      const hit = document.elementFromPoint(name.left + 5, name.top + name.height / 2);
      return {
        name: row.querySelector(".font-medium").textContent, marked: row.getAttribute("aria-selected") === "true",
        share: Math.max(0, Math.min(at.bottom, edge.bottom) - Math.max(at.top, edge.top)) / at.height, hit: Boolean(hit && row.contains(hit)),
      };
    });
    return { rows, top: picker.scrollTop, over: picker.scrollHeight - picker.clientHeight, edge: edge.top, last: rows.filter((row) => row.share > 0).at(-1).share };
  }, list);
  const shoot = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, name + ".png") }); };

  for (const size of Object.keys(sizes)) {
    it.each([["five bots", 5, false], ["six bots", 6, false], ["everyone and five bots", 5, true]])("shows all of %s on the " + size, async (what, count, group) => {
      await open(size, { count, group }, async (page) => {
        await shoot(page, what.replaceAll(" ", "-") + "-" + size.replaceAll(" ", "-"));
        const seen = await look(page);
        expect(seen.rows).toHaveLength(6 - (what === "five bots" ? 1 : 0));
        expect(seen.edge).toBeGreaterThanOrEqual(0);
        expect(seen.over).toBe(0);
        expect(seen.rows.filter((row) => !row.hit)).toEqual([]);
      });
    });

    it.each([[7, false], [12, false], [7, true], [12, true], [209, true]])("cuts the last row in view of %i bots (in a group %s) on the " + size, async (count, group) => {
      await open(size, { count, group }, async (page) => {
        if (count === 12) await shoot(page, "twelve-bots-" + (group ? "group-" : "") + size.replaceAll(" ", "-"));
        const seen = await look(page);
        expect(seen.edge).toBeGreaterThanOrEqual(0);
        expect(seen.rows[0].hit).toBe(true);
        expect(seen.last).toBeGreaterThan(0.3);
        expect(seen.last).toBeLessThan(0.7);
      });
    });
  }

  it.each(["desktop", "phone"].flatMap((size) => [false, true].flatMap((group) => ["Enter", "Tab"].flatMap((key) => [150, 1500].map((by) => [size, group, key, by])))))("takes only the marked row in view (%s, group %s, %s after %i px)", async (size, group, key, by) => {
    await open(size, { count: 12, group }, async (page) => {
      const at = await page.locator(list).boundingBox();
      await page.evaluate((list) => {
        const picker = document.querySelector(list);
        window.tops = [0];
        window.rested = new Promise((done) => picker.addEventListener("scrollend", done, { once: true }));
        picker.addEventListener("scroll", () => window.tops.push(picker.scrollTop));
      }, list);
      const x = Math.round(at.x + at.width / 2), y = Math.round(at.y + at.height / 2);
      if (size === "desktop") {
        await page.mouse.move(x, Math.round(at.y + 12));
        await page.mouse.wheel(0, by);
      } else {
        const cdp = await page.context().newCDPSession(page);
        const touch = (type, dy) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: y + 80 - dy }] });
        for (let left = by; left > 0; left -= 150) {
          await touch("touchStart", 0);
          for (let dy = 15; dy <= 165; dy += 15) await touch("touchMove", dy);
          await touch("touchEnd");
        }
      }
      await page.evaluate(() => window.rested);
      await frames(page);
      const seen = await look(page);
      const marked = seen.rows.find((row) => row.marked);
      expect(marked.share).toBeGreaterThan(0.95);
      const tops = await page.evaluate(() => window.tops);
      expect(tops.at(-1)).toBeGreaterThan(60);
      expect(tops).toEqual(tops.toSorted((a, b) => a - b));
      await page.keyboard.press(key);
      expect(await page.locator(box).first().inputValue()).toBe("@" + marked.name + " ");
    });
  });

  it("does not move under the mouse, and an arrow key brings the next row whole into view", async () => {
    await open("desktop", { count: 12, group: false }, async (page) => {
      const at = await page.locator(list).boundingBox();
      await page.mouse.move(at.x + 80, at.y + at.height - 5);
      await frames(page);
      const seen = await look(page);
      expect(seen.top).toBe(0);
      const marked = seen.rows.findIndex((row) => row.marked);
      expect(seen.rows[marked].share).toBe(seen.last);
      await page.keyboard.press("ArrowDown");
      await frames(page);
      const next = await look(page);
      expect(next.rows.findIndex((row) => row.marked)).toBe(marked + 1);
      expect(next.rows[marked + 1].share).toBeGreaterThan(0.95);
    });
  });
});
