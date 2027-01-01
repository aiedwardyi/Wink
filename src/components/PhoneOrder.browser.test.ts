import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { engines, firstApp } from "../../server/testing/first-app";
import { harnessToken } from "../../server/testing/harness-auth";
import { freePortBlock } from "../../server/testing/ports";
import { testHome } from "../../server/testing/test-home";

const profile = join(process.env.SystemDrive || "C:", "Users", process.env.USERNAME || "");
const playwright = [process.env.PLAYWRIGHT, join(dirname(process.execPath), "node_modules", "playwright"),
  join(profile, "AppData/Roaming/npm/node_modules/playwright")].find(p => p && existsSync(p));
const pictures = process.env.PHONE_ORDER_PICTURES;

const LONG = '<p style="margin-top:1500px">The end</p>';
const WORDS = {
  en: {
    line: "Come along on my phone.", landed: "I'm on your PC now. May I look at the file names?", yes: "Look at the names", look: "Look at your phone.", send: "Send message", menu: "Menu", six: "Say one. I'll do it.",
    which: "Which one should I make for you?", ideas: ["Pitch page: your coffee", "Pour timer", "Menu colors"], details: ["You roast beans for cafes", "Time each pour", "A palette for the menu"],
    asks: "What does your business do?\nIts name and one or two sentences are enough.", says: "Moru Coffee. We roast beans in Busan for small cafes.",
    photo: "Add a photo", change: "Make the cups smaller.",
  },
  ko: {
    line: "폰에서도 같이 해요.", landed: "저 지금 PC에 있어요. 파일 이름만 봐도 될까요?", yes: "이름만 보세요", look: "이제 폰을 봐 주세요.", send: "메시지 보내기", menu: "메뉴", six: "말만 하세요. 제가 할게요.",
    which: "어떤 걸 만들어 드릴까요?", ideas: ["제안서: 원두 납품", "드립 타이머", "메뉴판 색"], details: ["카페에 원두를 볶아 보내시네요", "붓는 시간을 재요", "메뉴판에 쓸 색이에요"],
    asks: "어떤 일을 하세요?\n이름과 한두 문장이면 충분해요.", says: "모루커피예요. 부산에서 작은 카페에 보낼 원두를 볶아요.",
    photo: "사진 추가", change: "컵을 더 작게 해 주세요.",
  },
};

describe.skipIf(!playwright)("from the scan to the page on both screens", () => {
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
    const browsers = join(profile, "AppData/Local/ms-playwright");
    if (existsSync(browsers)) process.env.PLAYWRIGHT_BROWSERS_PATH ??= browsers;
    const { chromium } = createRequire(import.meta.url)(playwright!);
    browser = await chromium.launch({ headless: true, args: ["--headless=new", "--mute-audio"] });
  });

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  type Look = { locale: "en" | "ko"; dark?: boolean; size?: { width: number; height: number } };

  async function windows(bot: string, { locale, dark = false, size = { width: 390, height: 844 } }: Look) {
    const open = async (phone: boolean) => {
      const context = await browser.newContext({
        colorScheme: dark ? "dark" : "light",
        ...(phone
          ? { viewport: size, hasTouch: true, isMobile: true, deviceScaleFactor: 2, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" }
          : { viewport: { width: 1440, height: 900 } }),
      });
      const page = await context.newPage();
      await page.addInitScript(({ bot, phone, locale }: { bot: string; phone: boolean; locale: string }) => {
        localStorage.setItem("omb-onboarding-done", "true");
        localStorage.setItem("omb-locale", locale);
        if (!phone) {
          localStorage.setItem("omb-selected", bot);
          (globalThis as any).ogb = { platform: "win32" };
        }
      }, { bot, phone, locale });
      return page;
    };
    const [pc, phone] = [await open(false), await open(true)];
    // Pairing needs a public address: only its own answers are played, the pages are the real ones.
    let code: string | undefined;
    let paired: object | null = null;
    await pc.route("**/api/phone-relay/status", (route: any) => route.fulfill({ json: { available: true, configured: true, base: "wink.test", enabled: true, state: "connected", host: "pc.wink.test", relayRttMs: 12, certNotAfter: null, lastError: null, nextRetryAt: null, problem: null } }));
    await pc.route("**/api/phone/devices", (route: any) => route.fulfill({ json: { phones: paired ? [{ id: "p", name: "iPhone" }] : [], paired } }));
    await pc.route("**/api/phone/pairing", (route: any) => {
      if (route.request().method() === "POST") code = route.request().postDataJSON()?.bot;
      return route.fulfill({ json: { id: "code", url: "https://pc.wink.test/pair#k=1", code: "123451", expiresAt: Date.now() + 120_000, remainingMs: 120_000 } });
    });
    await pc.goto(url, { waitUntil: "domcontentloaded" });
    const scan = async () => {
      await pc.getByRole("button", { name: WORDS[locale].line }).click();
      await vi.waitFor(() => expect(code).toBe(bot), { timeout: 10_000 });
      paired = { id: "code", phone: { id: "p", name: "iPhone" } };
      await phone.goto(url + "/?" + new URLSearchParams({ bot, thread: bot }), { waitUntil: "domcontentloaded" });
    };
    const close = () => Promise.all([pc.context().close(), phone.context().close()]);
    return { pc, phone, scan, close };
  }

  const asks = async (chat: Awaited<ReturnType<typeof app.chat>>, question: string, choices?: { label: string; detail: string }[]) => {
    const turn = await chat.start();
    await app.api("internal/ask-user", { fromBotId: chat.id, fromThreadId: chat.threadId, question, choices });
    await turn.end();
    return turn.text;
  };
  const preview = (page: any) => page.frameLocator(".show-stage[data-ready] iframe:visible");

  it.each([
    { locale: "en", dark: false }, { locale: "en", dark: true },
    { locale: "ko", dark: false }, { locale: "ko", dark: true },
  ] as Look[])("builds a business piece ordered on the phone ($locale, dark $dark)", async (look) => {
    const words = WORDS[look.locale];
    const chat = await app.chat(engines[0]);
    const { pc, phone, scan, close } = await windows(chat.id, look);
    let at = 0;
    const shoot = async (name: string) => {
      if (!pictures) return;
      mkdirSync(pictures, { recursive: true });
      at++;
      for (const [screen, page] of [["pc", pc], ["phone", phone]] as const) {
        await page.evaluate(() => Promise.all((globalThis as any).document.getAnimations().filter((a: any) => a.effect?.getTiming().iterations !== Infinity).map((a: any) => a.finished.catch(() => {}))));
        await page.screenshot({ path: join(pictures, `${look.locale}-${look.dark ? "dark" : "light"}-${at}-${name}-${screen}.png`) });
      }
    };
    try {
      await scan();
      await phone.getByText(words.landed).waitFor({ timeout: 20_000 });
      await pc.getByText(words.look).first().waitFor({ timeout: 10_000 });
      await shoot("landed");

      await phone.getByRole("button", { name: words.yes }).tap();
      expect(await asks(chat, words.which, words.ideas.map((label, i) => ({ label, detail: words.details[i]! })))).toContain("winter-menu.pdf");
      for (const page of [pc, phone]) for (const idea of words.ideas) await page.getByText(idea, { exact: true }).first().waitFor();
      expect(await phone.getByText(words.landed).count()).toBe(0);
      await shoot("ideas");

      await phone.getByText(words.ideas[0]!, { exact: true }).first().tap();
      expect(await asks(chat, words.asks)).toContain("They asked for a piece for their business");
      for (const page of [pc, phone]) await page.getByText(words.asks.split("\n")[0]!).first().waitFor();
      for (const page of [pc, phone]) {
        const card = page.locator("[data-orbit-composer-frame] [data-box-question]");
        for (const line of words.asks.split("\n")) await card.getByText(line, { exact: true }).waitFor();
        await card.getByRole("button", { name: words.menu, exact: true }).waitFor();
        await page.getByRole("button", { name: words.photo, exact: true }).waitFor();
        expect(await page.getByRole("button", { name: words.menu, exact: true }).count()).toBe(1);
      }
      await shoot("question");

      const box = phone.locator("textarea").last();
      await box.fill(words.says);
      await shoot("typed");
      await phone.getByRole("button", { name: words.send, exact: true }).tap();
      const build = await chat.build();
      expect(build.text).toContain("ask nothing more");
      await shoot("making");
      await build.write(16, LONG);
      await build.review();
      try {
        for (const page of [pc, phone]) await preview(page).getByText("16 g per cup").waitFor({ timeout: 10_000 });
        await shoot("opened");
      } finally {
        await build.finish();
      }
      await shoot("done");

      await preview(pc).locator("html").evaluate((root: any) => root.ownerDocument.defaultView.scrollTo(0, 300));
      await chat.send(words.change);
      const change = await chat.build();
      await change.write(18, LONG);
      await change.review();
      await change.finish();
      await preview(pc).getByText("18 g per cup").waitFor({ timeout: 10_000 });
      await vi.waitFor(async () => expect(await preview(pc).locator("html").evaluate((root: any) => root.scrollTop)).toBe(300));
      await preview(pc).locator("html").evaluate((root: any) => root.ownerDocument.defaultView.scrollTo(0, 0));
      await shoot("changed");
    } finally {
      if (pictures) for (const [screen, page] of [["pc", pc], ["phone", phone]] as const) await page.screenshot({ path: join(pictures, `last-${look.locale}-${look.dark ? "dark" : "light"}-${screen}.png`) });
      await close();
    }
  }, 120_000);

  it.each(["phone", "pc"] as const)("takes a photo along with the answer on the %s", async (at) => {
    const words = WORDS.en;
    const chat = await app.chat(engines[0]);
    const { pc, phone, scan, close } = await windows(chat.id, { locale: "en" });
    const page = at === "pc" ? pc : phone;
    const shoot = async (name: string) => {
      if (pictures) await page.screenshot({ path: join(pictures, `photo-${name}-${at}.png`) });
    };
    try {
      await scan();
      await phone.getByRole("button", { name: words.yes }).tap({ timeout: 20_000 });
      await asks(chat, words.which, words.ideas.map((label, i) => ({ label, detail: words.details[i]! })));
      await phone.getByText(words.ideas[0]!, { exact: true }).first().tap();
      await asks(chat, words.asks);
      const add = page.getByRole("button", { name: "Add a photo", exact: true });
      await add.waitFor();
      const [picker] = await Promise.all([page.waitForEvent("filechooser"), add.click()]);
      await picker.setFiles("public/app-icon-512.png");
      await page.getByRole("button", { name: "Remove image" }).waitFor();
      await page.locator("textarea").last().fill(words.says);
      await shoot("typed");
      await page.getByRole("button", { name: words.send, exact: true }).click();
      const build = await chat.build();
      expect(build.text).toContain("ask nothing more");
      expect(build.text).toContain(words.says);
      for (const each of [pc, phone]) await each.getByRole("log").locator("img[src*='/api/attachments/']").first().waitFor();
      await shoot("sent");
      await build.write(16);
      await build.review();
      for (const each of [pc, phone]) await preview(each).getByText("16 g per cup").waitFor({ timeout: 10_000 });
      await build.finish();
    } finally {
      if (pictures) await page.screenshot({ path: join(pictures, `photo-last-${at}.png`) });
      await close();
    }
  }, 90_000);

  it("leads to the six lines by Menu, and never asks again", async () => {
    const words = WORDS.en;
    const chat = await app.chat(engines[0]);
    const { phone, scan, close } = await windows(chat.id, { locale: "en" });
    try {
      await scan();
      await phone.getByText(words.landed).waitFor({ timeout: 20_000 });
      await phone.reload({ waitUntil: "domcontentloaded" });
      await phone.getByText(words.landed).waitFor({ timeout: 20_000 });
      await phone.getByRole("button", { name: words.menu, exact: true }).tap();
      await phone.getByText(words.six).waitFor();
      await phone.reload({ waitUntil: "domcontentloaded" });
      await phone.getByText(words.six).waitFor({ timeout: 20_000 });
      expect(await phone.getByText(words.landed).count()).toBe(0);
    } finally {
      await close();
    }
  }, 90_000);

  it("keeps what somebody pressed on the PC until the bot's link is tapped", async () => {
    const words = WORDS.en;
    const chat = await app.chat(engines[0]);
    const { pc, phone, scan, close } = await windows(chat.id, { locale: "en" });
    try {
      await scan();
      await phone.getByRole("button", { name: words.yes }).tap({ timeout: 20_000 });
      await asks(chat, words.which, words.ideas.map((label, i) => ({ label, detail: words.details[i]! })));
      await phone.getByText(words.ideas[1]!, { exact: true }).first().tap();
      const build = await chat.build();
      expect(build.text).toContain("They asked for a small app");
      await build.write(16);
      await build.review();
      await build.finish();
      await preview(pc).getByRole("button", { name: "Add cup" }).click({ timeout: 10_000 });
      await preview(pc).getByText("Cups 1").waitFor();
      await chat.send(words.change);
      const change = await chat.build();
      await change.write(18);
      await change.review();
      await change.finish();
      const links = pc.getByRole("log").getByText("Cafe portions", { exact: true });
      await vi.waitFor(async () => expect(await links.count()).toBeGreaterThan(1), { timeout: 10_000 });
      await preview(pc).getByText("Cups 1").waitFor();
      expect(await preview(pc).getByText("16 g per cup").count()).toBe(1);
      await links.last().click();
      await preview(pc).getByText("18 g per cup").waitFor({ timeout: 10_000 });
    } finally {
      await close();
    }
  }, 90_000);
});
