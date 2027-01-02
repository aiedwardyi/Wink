import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type ViteDevServer } from "vite";

import { harnessToken } from "./testing/harness-auth.ts";
import { engines, firstApp } from "./testing/first-app.ts";
import { freePortBlock } from "./testing/ports.ts";

const user = process.env.USERNAME ? join(process.env.SystemDrive || "C:", "/Users", process.env.USERNAME, "AppData") : "";
const PLAYWRIGHT = [process.env.PLAYWRIGHT, join(process.execPath, "..", "node_modules", "playwright"), user && join(user, "Roaming", "npm", "node_modules", "playwright")].find((path) => path && existsSync(path));
if (user) process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(user, "Local", "ms-playwright");
/** Pictures of the way land here when asked for. */
const SHOTS = process.env.UNIVERSE_SHOTS;

describe.skipIf(!PLAYWRIGHT)("the universe beside the chat", () => {
  const app = firstApp();
  let vite: ViteDevServer;
  let ui: string;
  let browser: any;

  beforeAll(async () => {
    const port = await freePortBlock([0]);
    const token = await harnessToken(app.origin());
    vite = await createServer({
      configFile: resolve(import.meta.dirname, "..", "vite.config.ts"), logLevel: "silent",
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false, proxy: { "/api": { target: app.origin(), followRedirects: false, configure: (proxy) => void proxy.on("proxyReq", (request) => {
        request.removeHeader("authorization");
        request.setHeader("authorization", "Bearer " + token);
      }) } } },
    });
    await vite.listen();
    ui = "http://127.0.0.1:" + port;
    browser = await createRequire(import.meta.url)(PLAYWRIGHT!).chromium.launch({ headless: true, args: ["--mute-audio", "--disable-features=IsolateSandboxedIframes", ...(SHOTS ? ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"] : [])], ...(SHOTS && { channel: "chromium" }) });
  }, 90_000);
  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  it.each([
    { locale: "en", phone: false, theme: "dark", press: "Make me something.", ideas: ["A universe", "Daily checklist", "Color palette"], ready: "Your universe is ready. Press the light:", who: "Who should be a star in it?", said: "me, my dog Max and grandma", names: ["Me", "Max", "Grandma"], done: "You, Max and Grandma shine in it now.", wish: "make it colder and add a black hole" },
    { locale: "ko", phone: true, theme: "light", press: "뭐 하나 만들어 주세요.", ideas: ["나만의 우주", "하루 체크리스트", "색 팔레트"], ready: "우주가 다 됐어요. 빛을 눌러 보세요:", who: "누구를 별로 띄울까요?", said: "나, 강아지 맥스, 할머니", names: ["나", "맥스", "할머니"], done: "나, 맥스, 할머니가 별로 떠 있어요.", wish: "더 차갑게 하고 블랙홀도 넣어 줘" },
  ])("opens by itself, unlit, and lights up whoever they name without another press ($locale, phone $phone)", async ({ locale, phone, theme, press, ideas, ready, who, said, names, done, wish }) => {
    const chat = await app.chat(engines[0]);
    const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme: theme } : { viewport: { width: 1440, height: 900 }, colorScheme: theme });
    await context.addInitScript(`if (!location.pathname.startsWith("/api/")) for (const [key, value] of ${JSON.stringify([["omb-onboarding-done", "true"], ["omb-locale", locale], ["omb-selected", chat.id]])}) localStorage.setItem(key, value);`);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${locale}-${phone ? "phone" : "pc"}-${name}.png`) }); };
    const say = (text: string, last: boolean) => ({ type: "item.completed", itemType: "assistant_text", itemId: crypto.randomUUID(), text, summarized: false, last });
    const tool = (title: string, path: string) => { const itemId = crypto.randomUUID(); return [{ type: "item.started", itemType: "tool", title, itemId }, { type: "item.completed", itemType: "tool", ok: true, itemId, ...(title === "Edit" && { writes: [path] }) }]; };
    const ask = (question: string, choices?: { label: string; detail: string }[]) => app.api("internal/ask-user", { fromBotId: chat.id, fromThreadId: chat.threadId, question, ...(choices && { choices }) });
    // Not by its title: Wink's tooltip takes that away while it shows.
    const pane = page.locator(".show-stage iframe");
    const inPage = (code: string) => pane.contentFrame().locator("body").evaluate(code, undefined, { timeout: 5_000 });
    const look = (): Promise<{ ask: number; title: number; all: string[]; names: string[] }> => inPage(`(() => {
      const seen = (el) => Number(getComputedStyle(el).opacity), words = [...document.querySelectorAll("#labels .word")];
      return { ask: seen(document.querySelector("#ask")), title: seen(document.querySelector("#title")), all: words.map((el) => el.textContent), names: words.filter((el) => seen(el) > 0.5).map((el) => el.textContent) };
    })()`);
    try {
      await page.goto(ui, { waitUntil: "domcontentloaded" });
      const line = page.getByRole("button", { name: new RegExp(press.replaceAll(".", "\\.")) });
      await line.waitFor({ timeout: 30_000 });
      // On a phone the first tap only shows what the line does.
      if (phone) await vi.waitFor(async () => {
        await line.tap({ timeout: 1_000 }).catch(() => {});
        expect(await chat.rows()).not.toEqual([]);
      }, { timeout: 15_000, interval: 800 });
      else await line.click();

      const offer = await chat.start();
      expect(offer.text).toContain('"A universe" (in Korean "나만의 우주")');
      await ask(locale === "ko" ? "무엇을 만들까요?" : "What should I make?", ideas.map((label) => ({ label, detail: locale === "ko" ? "한 페이지로 바로 볼 수 있어요" : "One page, ready to try" })));
      await offer.end();
      const idea = page.getByText(ideas[0]!, { exact: true }).last();
      await idea.waitFor({ timeout: 15_000 });
      await shot("1-ideas");
      await idea.click();

      const words = async () => (await chat.rows()).slice(-2).map((row: any) => row.text ?? row.card?.subtitle);
      await vi.waitFor(async () => expect(await words()).toEqual([expect.stringContaining(ready), who]), { timeout: 15_000 });
      const [link, path] = /\[[^\]]+\]\(<([^>]+)>\)/.exec((await words())[0])!;
      expect(readFileSync(path!, "utf8")).toContain('"names": []');
      await vi.waitFor(async () => expect((await look()).ask).toBeCloseTo(0.8), { timeout: 40_000 });
      expect(await look()).toMatchObject({ title: 0, all: [] });
      await vi.waitFor(async () => expect(await inPage('"stars" in document.querySelector("#sky").dataset')).toBe(true), { timeout: 40_000 });
      await shot("2-unlit");

      const { x, y, width, height } = await pane.boundingBox();
      await (phone ? page.touchscreen.tap(x + width / 2, y + height / 2) : page.mouse.click(x + width / 2, y + height / 2));
      await vi.waitFor(async () => expect(await look()).toMatchObject({ ask: 0, title: 0.9 }), { timeout: 60_000 });
      await shot("3-lit-by-hand");

      const edit = async (change: (block: Record<string, any>) => void, words: string) => {
        const turn = await chat.start();
        const lines = readFileSync(path!, "utf8").split("\n");
        const top = lines.slice(0, 40).join("\n");
        const old = /id="fill">([^<]*)</.exec(top)![1]!;
        const block = JSON.parse(old);
        change(block);
        await turn.emit(...tool("Read", path!));
        writeFileSync(path!, [top.replace(old, () => "\n" + JSON.stringify(block, null, 2) + "\n"), ...lines.slice(40)].join("\n"));
        await turn.emit(...tool("Edit", path!), say(words, true));
        await turn.end();
        return turn.text;
      };
      const send = async (text: string) => {
        // The page covers the message box there.
        if (phone) await page.locator("[data-show-close], button[aria-label='닫기']").last().tap();
        const box = page.locator("textarea[data-orbit-composer]");
        await box.fill(text);
        await (phone ? page.locator('button[aria-label="Send message"], button[aria-label="메시지 보내기"]').first().tap() : box.press("Enter"));
      };
      await send(said);
      expect(await edit((block) => { block.names = names; }, `${done} ${link}`)).toContain("They now answer you");
      const open = async () => { if (phone) await page.getByRole("link", { name: "나만의 우주" }).or(page.locator("[data-file-link]")).last().tap(); };
      await open();
      await vi.waitFor(async () => expect(await look()).toMatchObject({ ask: 0, title: 0.9, all: names, names }), { timeout: 60_000 });
      await shot("4-names");

      await send(wish);
      expect(await edit((block) => { block.warmth = 0.2; block.blackHoles = 1; }, locale === "ko" ? `더 차가워졌고 블랙홀이 하나 생겼어요. ${link}` : `Colder now, with a black hole. ${link}`)).not.toContain("They picked the universe");
      await open();
      await vi.waitFor(async () => expect(JSON.parse(await inPage('document.querySelector("#fill").textContent'))).toMatchObject({ warmth: 0.2, names }), { timeout: 30_000 });
      await vi.waitFor(async () => expect(await look()).toMatchObject({ ask: 0, title: 0.9, all: names }), { timeout: 60_000 });
      await shot("5-wish");
      expect(errors).toEqual([]);
    } catch (error) {
      await shot("failed");
      throw error;
    } finally {
      await context.close();
    }
  }, 240_000);
});
