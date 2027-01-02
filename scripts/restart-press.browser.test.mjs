import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { bundlePage, startPc, startRelay, watchRow } from "./restart-press.mjs";

const versions = { version: "1.0.362", latest: "1.0.363" };
const PRESS = "/api/update/install", LIVE = "/api/events";

/** Whether it happens in time. */
const within = (ms, what) => new Promise((resolve) => { const late = setTimeout(resolve, ms, false); void what.then(() => { clearTimeout(late); resolve(true); }); });

describe.skipIf(!process.env.PLAYWRIGHT)("Restart Wink on another PC", () => {
  let playwright, ui, relay, pc, browser, going;

  beforeAll(async () => {
    playwright = createRequire(import.meta.url)(process.env.PLAYWRIGHT);
    ui = await mkdtemp(join(tmpdir(), "restart-press-ui-"));
    [relay] = await Promise.all([startRelay(), bundlePage(ui)]);
  }, 90_000);

  afterEach(async () => {
    await browser?.close();
    await pc?.close();
    browser = pc = undefined;
  });

  afterAll(async () => {
    relay?.close();
    await rm(ui, { recursive: true, force: true, maxRetries: 5 });
  });

  /** One browser for all of these PCs. */
  const launch = (pcs) => playwright.chromium.launch({ headless: true, args: ["--mute-audio", "--ignore-certificate-errors", `--host-resolver-rules=${pcs.map(({ host, near }) => `MAP ${host} 127.0.0.1:${near.port}, `).join("")}MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`] });

  async function open({ phone, windows, ...way } = {}) {
    pc = await startPc(relay, ui, { ...versions, ...way });
    browser = await launch([pc]);
    const at = await enter(browser, pc, { phone, windows });
    going = at.going;
    return at.page;
  }

  /** Settings, General, Updates of "Shop PC", opened on another PC or on a phone. */
  async function enter(browser, pc, { phone = false, windows = 1 }) {
    const app = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: "reduce", ...(phone ? playwright.devices["Pixel 7"] : { viewport: { width: 1280, height: 860 } }) });
    app.setDefaultTimeout(15_000);
    const page = await app.newPage();
    const door = await pc.door(), origin = `https://${pc.host}`;
    await page.goto(origin + door.pathname + door.search);
    if (door.hash) {
      await page.evaluate((credential) => fetch("/api/phone/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential, name: "Desk PC" }) }), door.hash.slice(3));
    }
    await app.addInitScript(watchRow);
    const asked = new Set();
    let last = 0;
    page.on("request", (request) => { asked.add(request); last = Date.now(); });
    for (const end of ["requestfinished", "requestfailed"]) page.on(end, (request) => asked.delete(request));
    await page.goto(origin);
    if (phone) await page.getByRole("button", { name: "Open bot list" }).click();
    await page.getByRole("button", { name: "App settings", exact: true }).first().click();
    const general = page.getByRole("button", { name: "General", exact: true }), restart = page.getByRole("button", { name: "Restart Wink on Shop PC" });
    if (phone) {
      await general.or(restart).first().waitFor();
      if (!(await restart.isVisible())) await general.click();
    }
    await restart.waitFor();
    for (let n = 1; n < windows; n += 1) {
      const other = await app.newPage(), live = other.waitForRequest(/\/api\/events/);
      await other.goto(origin);
      await live;
    }
    await restart.scrollIntoViewIfNeeded();
    /** How many requests of this page to `path` have no answer yet. */
    const going = (path = "") => [...asked].filter((request) => request.url().startsWith(origin + path)).length;
    return { page, going, idle: () => going() === going(LIVE) && Date.now() - last > 1000 };
  }

  async function press(page, times = 1) {
    const box = await page.getByRole("button", { name: "Restart Wink on Shop PC" }).boundingBox();
    for (let n = 0; n < times; n += 1) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }

  /** ms from the first press until the row or a notice looked different. */
  async function seen(page) {
    await page.waitForFunction(() => window.presses.length && (window.seenAfter() < Infinity || performance.now() - window.presses[0].at > 1000));
    return Math.round(await page.evaluate(() => window.seenAfter()));
  }

  /** The press got through, or the row says in words that it did not, or it is gone and the row looks as if nobody had pressed. */
  async function outcome(page) {
    let end = "";
    await expect.poll(async () => {
      end = pc.restarts() ? "restarts" : await page.evaluate((onItsWay) => (window.told() ? "told" : !onItsWay && window.untouched() ? "silence" : ""), going(PRESS));
      return end;
    }, { timeout: 60_000 }).not.toBe("");
    return end;
  }

  async function restarts() {
    await expect.poll(() => going(PRESS), { timeout: 60_000 }).toBe(0);
    await pc.settled();
    return pc.restarts();
  }

  async function countsOnce(way) {
    const page = await open(way);
    await press(page);
    expect(await seen(page)).toBeLessThanOrEqual(100);
    expect(await outcome(page)).toBe("restarts");
    expect(await restarts()).toBe(1);
  }

  it.each([
    ["on a good line", {}],
    ["on a line of 120 ms each way", { delay: 120 }],
    ["on the direct way", { direct: true }],
    ["on a phone", { phone: true }],
  ])("counts at once and restarts that PC once %s", (_, way) => countsOnce(way), 90_000);

  it("restarts once with five windows of that PC open", () => countsOnce({ windows: 5 }), 90_000);

  it.each([
    ["on the relay", {}],
    ["on the direct way", { direct: true }],
    ["on a phone", { phone: true }],
  ])("shows at once that a press counted when the line died in its sleep, %s", async (_, way) => {
    const page = await open(way);
    pc.near.lose();
    await press(page, 10);
    expect(await seen(page)).toBeLessThanOrEqual(100);
    expect(await outcome(page)).toMatch(/restarts|told/);
  }, 90_000);

  it("counts ten presses once while that PC stands still", async () => {
    const page = await open();
    await pc.still("server");
    await press(page, 10);
    expect(await seen(page)).toBeLessThanOrEqual(100);
    pc.free();
    expect(await outcome(page)).toBe("restarts");
    expect(await restarts()).toBe(1);
  }, 90_000);

  it("says so when Wink's desktop part on that PC does not answer", async () => {
    const page = await open();
    await pc.still("desk");
    await press(page);
    expect.soft(await seen(page)).toBeLessThanOrEqual(100);
    expect(await outcome(page)).toBe("told");
  }, 90_000);

  it("says so when that PC is off the relay, and the next press works", async () => {
    const page = await open();
    pc.far.refuse(true);
    await press(page);
    expect.soft(await seen(page)).toBeLessThanOrEqual(100);
    expect(await outcome(page)).toBe("told");
    pc.far.refuse(false);
    await pc.reachable();
    await press(page);
    await pc.until("restart");
    expect(await restarts()).toBe(1);
  }, 90_000);

  it("does not restart that PC again for presses that were still on their way", async () => {
    const page = await open();
    pc.near.lose();
    await press(page, 3);
    pc.feedDown();
    await pc.comeBack();
    pc.near.cut();
    expect(await restarts()).toBe(0);
  }, 90_000);

  describe.concurrent("from one press", () => {
    const seats = [];
    let shared;
    /** A PC of its own for each case: they start together, and one browser shows them all. */
    const seat = (way = {}) => seats[seats.push({ way }) - 1];

    beforeAll(async () => {
      await Promise.all(seats.map(async (at) => { at.pc = await startPc(relay, ui, { ...versions, ...at.way }); }));
      shared = await launch(seats.map(({ pc }) => pc));
    }, 90_000);

    afterAll(async () => {
      await shared?.close();
      await Promise.all(seats.map(({ pc }) => pc?.close()));
    });

    const sit = async (at) => Object.assign(at, await enter(shared, at.pc, at.way));
    const words = (page) => page.evaluate(() => window.said().join("\n"));

    /** The page stands idle with its live streams and `n` more connections. */
    async function spare({ page, pc, going, idle }, n) {
      const { lines } = pc.near;
      const ask = (headers, times = 1) => page.evaluate(([headers, times]) => Promise.all(Array.from({ length: times }, () => fetch("/api/health", { cache: "no-store", headers }).then((res) => res.text()))), [headers, times]);
      await vi.waitUntil(idle, { timeout: 15_000 });
      await ask({}, 6);
      while (lines.size > going(LIVE) + n) {
        const before = [...lines];
        await ask({ "x-hang-up": "1" });
        await vi.waitUntil(() => before.some((line) => !lines.has(line)), { timeout: 5_000 });
      }
    }

    /** The device slept: the clocks went on, only the page's count of elapsed time stood still, as on a phone or a Mac. Its network is not back yet. */
    async function sleep({ page, pc }, ms) {
      const show = ([state, ms]) => {
        const { now } = Date;
        Date.now = () => now() + ms;
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        Object.defineProperty(document, "hidden", { configurable: true, value: state === "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      await page.evaluate(show, ["hidden", 0]);
      pc.near.cut();
      await pc.later(ms);
      pc.near.hold();
      await page.evaluate(show, ["visible", ms]);
    }

    /** How often that PC was asked to restart, also by what was still on its way once it stood there as the new version. */
    async function asks({ pc, going }) {
      await pc.settled();
      await pc.comeBack();
      pc.near.cut();
      await vi.waitUntil(() => !going(PRESS), { timeout: 20_000 });
      await pc.settled();
      return pc.restarts();
    }

    async function withinTen(at, breakIt, expect) {
      await sit(at);
      await breakIt(at);
      await press(at.page);
      expect(await within(10_000, at.pc.until("restart")), await words(at.page)).toBe(true);
      expect(await asks(at)).toBe(1);
    }

    it.for([
      ["one spare connection of the page died with the line", seat(), async (at) => { await spare(at, 1); at.pc.near.lose(); }],
      ["three spare connections of the page died with the line", seat(), async (at) => { await spare(at, 3); at.pc.near.lose(); }],
      ["that PC slept and is awake again", seat(), async (at) => { await spare(at, 3); await at.pc.nap(); }],
    ])("restarts that PC within 10 seconds after %s", ([, at, breakIt], { expect }) => withinTen(at, breakIt, expect), 40_000);

    const direct = seat({ direct: true });
    it("restarts that PC within 5 seconds after the line died on the direct way", async ({ expect }) => {
      await sit(direct);
      direct.pc.near.lose();
      await press(direct.page);
      expect(await within(5_000, direct.pc.until("restart")), await words(direct.page)).toBe(true);
      expect(await asks(direct)).toBe(1);
    }, 40_000);

    it.for([
      ["a phone", seat({ phone: true })],
      ["a Mac on the direct way", seat({ direct: true })],
    ])("restarts that PC within 5 seconds when %s slept for 10 minutes and has no live stream yet", async ([, at], { expect }) => {
      await sit(at);
      await sleep(at, 10 * 60_000);
      await press(at.page);
      at.pc.near.pass();
      const came = await within(5_000, at.pc.until("restart"));
      expect.soft(await words(at.page)).not.toMatch(/can.t reach/i);
      expect(came).toBe(true);
      expect(await asks(at)).toBe(1);
    }, 40_000);

    it.for([
      ["Wink's desktop part", seat(), "desk"],
      ["Wink's server", seat(), "server"],
    ])("does not restart that PC later when the press was told as failed while %s there stood still", async ([, at, who], { expect }) => {
      await sit(at);
      await at.pc.still(who);
      await press(at.page);
      await at.page.waitForFunction(() => window.told(), null, { timeout: 40_000 });
      at.pc.free();
      await at.pc.until("press");
      await at.pc.settled();
      expect(at.pc.restarts()).toBe(0);
    }, 60_000);

    it.for([["ten presses on a slow line", seat({ delay: 120 })]])("restarts that PC once after %s", async ([, at], { expect }) => {
      await sit(at);
      await press(at.page, 10);
      await at.pc.until("restart");
      expect(await asks(at)).toBe(1);
    }, 40_000);

    it.for([["20 seconds", seat()]])("restarts that PC once after it stood still for %s", async ([, at], { expect }) => {
      await sit(at);
      await at.pc.still("server");
      await press(at.page);
      setTimeout(at.pc.free, 20_000);
      await at.pc.until("restart");
      expect(await asks(at)).toBe(1);
    }, 40_000);
  });
});
