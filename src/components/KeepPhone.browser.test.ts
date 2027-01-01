import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { engines, firstApp } from "../../server/testing/first-app";
import { harnessToken } from "../../server/testing/harness-auth";
import { freePortBlock } from "../../server/testing/ports";
import { testHome } from "../../server/testing/test-home";

const playwright = process.env.PLAYWRIGHT ?? join(dirname(process.execPath), "node_modules", "playwright");
const pictures = process.env.PHONE_KEEP_PICTURES;
const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1";
const android = "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/139.0.0.0 Mobile Safari/537.36";

describe.skipIf(!existsSync(playwright))("home screen invitation in chat", () => {
  const app = firstApp();
  let vite: ViteDevServer;
  let browser: any;
  let url: string;

  beforeAll(async () => {
    const token = await harnessToken(app.origin());
    const port = await freePortBlock([0]);
    url = "http://127.0.0.1:" + port;
    vite = await createServer({
      cacheDir: join(testHome(), "vite"), logLevel: "silent",
      server: {
        port, strictPort: true, host: "127.0.0.1", hmr: false,
        proxy: { "/api": {
          target: app.origin(), followRedirects: false,
          configure(proxy) {
            proxy.on("proxyReq", req => req.setHeader("authorization", "Bearer " + token));
          },
        } },
      },
    });
    await vite.listen();
    const { chromium } = createRequire(import.meta.url)(playwright!);
    browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  });

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  async function open(id: string, userAgent: string, ko = false, dark = false) {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2,
      colorScheme: dark ? "dark" : "light", userAgent,
    });
    page.setDefaultTimeout(12_000);
    await page.addInitScript(({ id, ko }: { id: string; ko: boolean }) => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", ko ? "ko" : "en");
      localStorage.setItem("omb-selected", id);
      if (navigator.userAgent.includes("Macintosh")) Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
    }, { id, ko });
    await page.goto(url + "/?bot=" + id + "&thread=" + id, { waitUntil: "domcontentloaded" });
    return page;
  }

  const settle = (page: any) => page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.querySelector('[role="log"]')!.getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined)));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const offer = (page: any) => page.evaluate(() => {
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: async () => { document.body.dataset.prompted = "yes"; },
      userChoice: Promise.resolve({ outcome: "dismissed" }),
    });
    return !window.dispatchEvent(event);
  });

  it.each([
    { name: "android", ua: android }, { name: "iphone", ua: safari },
    { name: "korean", ua: safari }, { name: "dark", ua: safari },
    { name: "older", ua: safari.replace("26.0", "18.0") },
    { name: "chrome", ua: safari.replace("Version/26.0", "CriOS/141.0") },
  ])("fits the finished answer and steps on one line ($name)", async ({ name, ua }) => {
    const ko = name === "korean";
    const chat = await app.chat(engines[0]);
    const page = await open(chat.id, ua, ko, name === "dark");
    const add = page.getByRole("button", { name: ko ? "홈 화면에 Wink 추가" : "Add Wink to your home screen", exact: true });
    const row = page.getByRole("log").getByRole("status").filter({ hasText: /Wink|Home Screen|홈 화면/ });
    const shoot = async (file: string) => {
      if (!pictures || ["older", "chrome"].includes(name)) return;
      mkdirSync(pictures, { recursive: true });
      await page.screenshot({ path: join(pictures, file + ".png") });
    };
    const fits = async () => {
      for (const width of [360, 430, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await settle(page);
        const box = await row.evaluate((el: HTMLElement) => ({
          height: el.offsetHeight, overflow: el.scrollWidth - el.clientWidth,
          taps: [...el.querySelectorAll("button")].map(button => button.offsetHeight),
        }));
        expect(box.height).toBeLessThanOrEqual(51);
        expect(box.overflow).toBe(0);
        expect(Math.min(...box.taps)).toBeGreaterThanOrEqual(44);
      }
    };
    try {
      await page.getByRole("button", { name: ko ? "이름만 보세요" : "Look at the names" }).tap();
      const turn = await chat.start();
      const choice = ko ? "드립 타이머" : "Pour timer";
      await app.api("internal/ask-user", {
        fromBotId: chat.id, fromThreadId: chat.threadId, question: ko ? "어떤 걸 만들어 드릴까요?" : "Which one should I make for you?",
        choices: [choice, ko ? "메뉴 색" : "Menu colors"].map(label => ({ label })),
      });
      await turn.end();
      const select = page.getByText(choice, { exact: true }).first();
      await select.waitFor();
      await settle(page);
      expect(await add.count()).toBe(0);
      await select.tap();
      const build = await chat.build();
      await build.write(16);
      await build.review();
      await page.frameLocator(".show-stage[data-ready] iframe:visible").getByText("16 g per cup").waitFor();
      expect(await add.count()).toBe(0);
      await build.finish();
      await page.locator(".show-pane").getByRole("button", { name: ko ? "닫기" : "Close", exact: true }).tap();
      await page.locator("textarea").last().waitFor();
      await page.getByText(/Try Add cup in/).first().waitFor();
      await settle(page);
      if (ua === android) {
        expect(await add.count()).toBe(0);
        expect(await offer(page)).toBe(true);
      }
      await add.waitFor({ timeout: 3000 });
      await fits();
      expect((await row.boundingBox()).y).toBeGreaterThan((await page.getByText(/Try Add cup in/).first().boundingBox()).y);
      await shoot(name);
      await add.tap();
      if (ua === android) {
        expect(await page.locator("body").getAttribute("data-prompted")).toBe("yes");
      } else {
        await row.getByText(ko ? /홈 화면에 추가/ : /Share, then Add to Home Screen/).waitFor();
        expect(await row.locator("svg.lucide-ellipsis").count()).toBe(ua === safari ? 1 : 0);
        await fits();
        if (name === "iphone") await shoot("iphone-steps");
        await row.getByRole("button").tap();
      }
      await row.waitFor({ state: "detached" });
      await page.reload();
      await page.getByText(/Try Add cup in/).first().waitFor();
      if (ua === android) await offer(page);
      await settle(page);
      expect(await add.count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 120_000);

  it("offers a real browser tab the steps once, including iPad in desktop mode", async () => {
    const chat = await app.chat(engines[0]);
    await chat.send("What should I make?");
    const turn = await chat.start();
    await turn.emit({ type: "item.completed", itemType: "assistant_text", itemId: "answer", text: "A pour timer.", last: true });
    await turn.end();
    const ipad = safari.replace(/iPhone;.*?\)/, "Macintosh; Intel Mac OS X 10_15)").replace(" Mobile/15E148", "");
    const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
    for (const ua of [desktop, safari + " GSA/345.0", safari + " Instagram", safari + " KAKAOTALK", safari.split(" Version")[0], ipad]) {
      const page = await open(chat.id, ua);
      try {
        await page.getByText("A pour timer.").first().waitFor();
        await settle(page);
        const add = page.getByRole("button", { name: "Add Wink to your home screen" });
        if (ua !== ipad) {
          expect(await add.count()).toBe(0);
          expect(await page.evaluate(() => performance.getEntriesByType("resource").some(entry => entry.name.includes("/KeepPhone.tsx")))).toBe(false);
          continue;
        }
        await add.tap();
        await page.getByText(/Share, then Add to Home Screen/).waitFor();
        expect(await page.locator('[role="log"] svg.lucide-ellipsis').count()).toBe(0);
        await page.reload();
        await add.waitFor();
        expect(await page.getByText(/Share, then Add to Home Screen/).count()).toBe(0);
      } finally {
        await page.close();
      }
    }
  });

  it("can be tapped and closed beside the timeline on every phone width", async () => {
    const chat = await app.chat(engines[0]);
    for (let i = 0; i < 14; i++) {
      await chat.send("Question " + i);
      const turn = await chat.start();
      await turn.emit({ type: "item.completed", itemType: "assistant_text", itemId: "answer" + i, text: "Answer " + i + ". " + "More words to fill it. ".repeat(12), last: true });
      await turn.end();
    }
    const missed: string[] = [];
    for (const skin of ["normal", "terminal"]) for (const ko of [false, true]) {
      const page = await open(chat.id, safari, ko);
      try {
        if (skin === "terminal") {
          await page.evaluate(() => localStorage.setItem("omb-skin", "terminal"));
          await page.reload();
        }
        const row = page.getByRole("log").getByRole("status").filter({ hasText: /Wink|Home Screen|홈 화면/ });
        await row.waitFor();
        await page.locator(".turn-rail-hit").waitFor();
        for (const kind of ["line", "steps"]) {
          if (kind === "steps") {
            await row.getByRole("button").first().tap();
            await row.getByText(ko ? /공유/ : /Share/).waitFor();
          }
          for (const width of [320, 340, 360, 375, 390, 402, 414, 430]) {
            await page.setViewportSize({ width, height: 844 });
            await settle(page);
            const seen = await row.evaluate((el: HTMLElement) => {
              const pill = el.firstElementChild!.getBoundingClientRect();
              const rail = document.querySelector(".turn-rail-hit")!.getBoundingClientRect();
              const taken = [...el.querySelectorAll("button")].map(button => {
                const at = button.getBoundingClientRect();
                let lost = 0;
                for (let x = at.left + 1; x < at.right; x += 3) for (let y = at.top + 8; y < at.bottom - 8; y += 3) if (!button.contains(document.elementFromPoint(x, y))) lost++;
                return lost;
              });
              const spills = [...el.firstElementChild!.querySelectorAll("*")].some(part => part.getBoundingClientRect().right > pill.right + 0.5);
              return { left: Math.round(pill.left), right: Math.round(pill.right), rail: Math.round(rail.left), taken, spills };
            });
            if (seen.left < 0 || seen.right > seen.rail || seen.spills || seen.taken.some(Boolean)) missed.push([skin, ko ? "ko" : "en", kind, width, JSON.stringify(seen)].join(" "));
            if (pictures && !ko && [320, 390].includes(width)) {
              mkdirSync(pictures, { recursive: true });
              await page.screenshot({ path: join(pictures, "phone-" + kind + "-" + skin + "-" + width + ".png") });
            }
          }
        }
      } finally {
        await page.close();
      }
    }
    expect(missed).toEqual([]);
  }, 120_000);

  it.each([true, false])("keeps the reading position when the offer arrives and leaves (following %s)", async following => {
    const chat = await app.chat(engines[0]);
    await chat.send("Tell me a story");
    const turn = await chat.start();
    await turn.emit({ type: "item.completed", itemType: "assistant_text", itemId: "answer", text: "A long story. ".repeat(380), last: true });
    await turn.end();
    const page = await open(chat.id, android);
    try {
      const box = page.locator("[data-orbit-transcript]:visible");
      await page.getByText(/A long story/).first().waitFor();
      await settle(page);
      if (!following) {
        await box.dispatchEvent("wheel", { deltaY: -300 });
        await box.evaluate((el: HTMLElement) => { el.scrollTop -= 300; });
        await settle(page);
      }
      const position = () => box.evaluate((el: HTMLElement, follow: boolean) => follow ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop, following);
      const before = await position();
      if (following) expect(before).toBeLessThan(2);
      expect(await offer(page)).toBe(true);
      const button = box.getByRole("button", { name: "Add Wink to your home screen" });
      await button.waitFor();
      await settle(page);
      expect(await position()).toBeCloseTo(before, 0);
      await page.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
      await button.waitFor({ state: "detached" });
      await settle(page);
      expect(await position()).toBeCloseTo(before, 0);
    } finally {
      await page.close();
    }
  });
});
