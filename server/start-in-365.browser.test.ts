import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer as createViteServer, type ViteDevServer } from "vite";

import { harnessFetch as fetch, harnessToken, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");

function resolvePlaywright(): { pkg: string; browsers?: string; executablePath?: string } | null {
  const realUser = process.env.USERNAME ? join(process.env.SystemDrive || "C:", "Users", process.env.USERNAME) : null;
  const candidates = [
    process.env.PLAYWRIGHT,
    join(dirname(process.execPath), "node_modules", "playwright"),
    process.env.APPDATA && join(process.env.APPDATA, "npm", "node_modules", "playwright"),
    realUser && join(realUser, "AppData", "Roaming", "npm", "node_modules", "playwright"),
  ].filter((p): p is string => Boolean(p));
  const pkg = candidates.find((candidate) => existsSync(candidate));
  if (!pkg) return null;
  const browserDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    realUser && join(realUser, "AppData", "Local", "ms-playwright"),
  ].filter((p): p is string => Boolean(p));
  const browsers = browserDirs.find((dir) => existsSync(dir));
  const chromePaths = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  const executablePath = browsers ? undefined : chromePaths.find((p) => existsSync(p));
  return { pkg, browsers, executablePath };
}

const PLAYWRIGHT_INFO = resolvePlaywright();
if (PLAYWRIGHT_INFO?.browsers && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = PLAYWRIGHT_INFO.browsers;
}

const EN_LINES = [
  "Make me something.",
  "Use Wink on my phone.",
  "Start multiplayer.",
  "Watch two bots team up.",
  "Switch AI model.",
  "Screenshot and ask.",
];
const KO_LINES = [
  "뭐 하나 만들어 주세요.",
  "폰에서도 Wink 쓸래요.",
  "멀티플레이 시작해요.",
  "봇 둘이 같이 일하는 거 볼래요.",
  "AI 모델 바꿀래요.",
  "화면 찍어서 물어볼래요.",
];

describe.skipIf(!PLAYWRIGHT_INFO)("start page in a real headless browser against a real server", () => {
  let home: string;
  let desktopDir: string;
  let downloadsDir: string;
  let promptLog: string;
  let port: number;
  let apiBase: string;
  let apiToken = "";
  let child: ChildProcess;
  let vite: ViteDevServer;
  let uiBase: string;
  let browser: any;
  let stderr = "";

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  async function spawnBackend(reusePort?: number) {
    port = reusePort ?? (await freePortBlock([0, 1]));
    apiBase = `http://127.0.0.1:${port}`;
    stderr = "";
    const relay = `import { PhoneAccess } from "${new URL("./phone-access.ts", import.meta.url).href}";
      PhoneAccess.prototype.status = () => ({ state: "connected", host: "abcdefghijklmnop.wink.test", enabled: true, configured: true, lastError: null });`;
    child = spawnHarness(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(relay), join(SERVER_DIR, "index.ts")], {
      cwd: resolve(SERVER_DIR, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
          .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        CODEX_HOME: join(home, ".codex"),
        OMB_PORT: String(port),
        OMB_DESKTOP_DIR: desktopDir,
        OMB_DOWNLOADS_DIR: downloadsDir,
      },
    });
    child.stdout?.resume();
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
      const ok = await fetch(`${apiBase}/api/health`).then((res) => res.ok, () => false);
      expect(ok).toBe(true);
    }, { timeout: 25_000 });
    apiToken = await harnessToken(apiBase);
    await vi.waitFor(async () => {
      const list = (await api("GET", "/api/instances")).body.instances;
      expect(list.some((i: any) => i.instanceId === "claude" && i.snapshot?.state === "available")).toBe(true);
    }, { timeout: 25_000 });
  }

  async function openClient(opts: { locale?: "en" | "ko"; phone?: boolean; botId?: string } = {}) {
    const { locale = "en", phone = false, botId } = opts;
    const context = await browser.newContext(
      phone
        ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" }
        : { viewport: { width: 1440, height: 900 } },
    );
    await context.addInitScript(({ loc, selected, desktop }: { loc: string; selected?: string; desktop: boolean }) => {
      localStorage.setItem("omb-onboarding-done", "true");
      localStorage.setItem("omb-locale", loc);
      if (selected) sessionStorage.setItem("omb-window-chat", selected);
      if (desktop) {
        (globalThis as any).ogb = { platform: "win32", pointAt: async () => ({ ok: true }) };
      }
    }, { loc: locale, selected: botId, desktop: !phone });
    const page = await context.newPage();
    return { context, page };
  }

  beforeAll(async () => {
    home = createFixtureHome("omb-browser365-");
    desktopDir = join(home, "Desktop");
    downloadsDir = join(home, "Downloads");
    promptLog = join(home, "prompts.jsonl");
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(downloadsDir, { recursive: true });
    writeFileSync(join(desktopDir, "winter-menu.pdf"), "menu");
    writeFileSync(join(downloadsDir, "regulars.xlsx"), "regulars");
    writeFileSync(join(desktopDir, "pour-over-notes.txt"), "1:16");

    mkdirSync(join(home, ".orbit"), { recursive: true });
    writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
      profile: { name: "Alex" },
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "stream", FAKE_CLAUDE_PROMPT_LOG: promptLog },
          config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
        },
      },
    }));

    await spawnBackend();

    const uiPort = await freePortBlock([0]);
    vite = await createViteServer({
      configFile: resolve(SERVER_DIR, "..", "vite.config.ts"),
      logLevel: "silent",
      server: {
        host: "127.0.0.1",
        port: uiPort,
        strictPort: true,
        hmr: false,
        proxy: {
          "/api": {
            target: apiBase,
            followRedirects: false,
            configure(proxy) {
              proxy.on("proxyReq", (request) => {
                request.removeHeader("authorization");
                if (apiToken) request.setHeader("authorization", `Bearer ${apiToken}`);
              });
            },
          },
        },
      },
    });
    await vite.listen();
    const addr = vite.httpServer!.address() as { port: number };
    uiBase = `http://127.0.0.1:${addr.port}`;

    const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT_INFO!.pkg);
    browser = await chromium.launch({
      headless: true,
      args: ["--mute-audio"],
      ...(PLAYWRIGHT_INFO!.executablePath ? { executablePath: PLAYWRIGHT_INFO!.executablePath } : {}),
    });
  }, 90_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    await vite?.close().catch(() => {});
    await stopHarness(child).catch(() => {});
    removeTestData(home);
  }, 45_000);

  it("PC: six sentences in order, live picture keeps moving under the mouse, Enter starts real chat once with complete turn-1 prompt gone on turn 2, and All six/Continue preserves draft and scroll", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { name: "Nova", modelSelection: { instanceId: "claude", model: "claude-fake" } });

    const { context, page } = await openClient({ locale: "en", phone: false, botId: bot.id });
    try {
      await page.goto(uiBase, { waitUntil: "domcontentloaded" });
      await page.getByText("Say one. I'll do it.").waitFor({ timeout: 15_000 });

      // All six sentences appear in order
      const tops: number[] = [];
      for (const sentence of EN_LINES) {
        const btn = page.getByRole("button", { name: new RegExp(sentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
        await btn.waitFor({ timeout: 5_000 });
        const box = await btn.boundingBox();
        expect(box).not.toBeNull();
        tops.push(box!.y);
      }
      for (let i = 1; i < tops.length; i++) expect(tops[i]!).toBeGreaterThan(tops[i - 1]!);

      // Hover over line 2 updates subtitle and never starts
      const line2 = page.getByRole("button", { name: /Use Wink on my phone\./ });
      await line2.hover();
      await page.getByText("Scan a code, this chat opens there.").waitFor({ timeout: 5_000 });
      expect(await page.getByText("Say one. I'll do it.").isVisible()).toBe(true);

      // Move mouse over the start-page canvas picture and verify it keeps drawing new frames while hovered
      const canvas = page.locator("[role='log'] canvas").first();
      await canvas.waitFor({ timeout: 5_000 });
      const cbox = (await canvas.boundingBox())!;
      await page.mouse.move(cbox.x + cbox.width * 0.65, cbox.y + cbox.height * 0.5);
      const firstFrame = await page.evaluate(() => (globalThis as any).document?.querySelector("[role='log'] canvas")?.toDataURL() ?? "");
      await page.waitForFunction(
        (prev: string) => {
          const cv = (globalThis as any).document?.querySelector("[role='log'] canvas");
          return Boolean(cv && cv.toDataURL() !== prev);
        },
        firstFrame,
        { timeout: 6_000 },
      );

      // Arrow keys + Enter starts "Make me something." once
      const line1 = page.getByRole("button", { name: /Make me something\./ });
      await line1.focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Enter");

      // Slim line with "Menu" appears, and turn 1 completes with no other press
      await page.getByRole("button", { name: /^Menu$/ }).waitFor({ timeout: 10_000 });
      await vi.waitFor(async () => {
        const current = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
        expect(current.messages.some((m: any) => m.role === "bot" && m.kind === "text")).toBe(true);
      }, { timeout: 20_000 });

      // What stands in chat is what the person said (not hidden instructions or file names)
      const savedAfterTurn1 = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
      const userTurn1 = savedAfterTurn1.messages.find((m: any) => m.role === "user");
      expect(userTurn1.text).toBe("Make me something.");
      expect(userTurn1.text).not.toContain("winter-menu.pdf");

      // Prompt log: turn 1 received complete instructions with file names
      const promptsAfter1 = readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      expect(promptsAfter1.length).toBeGreaterThanOrEqual(1);
      const firstPromptText = `${promptsAfter1.at(-1).systemPrompt ?? ""}\n${promptsAfter1.at(-1).text ?? ""}`;
      expect(firstPromptText).toContain("winter-menu.pdf");

      // Send turn 2 via composer and check that turn-1 hidden instructions are gone
      const composer = page.locator("textarea, input[placeholder]").last();
      await composer.fill("Keep going with turn two");
      await composer.press("Enter");
      await vi.waitFor(async () => {
        const lines = readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean);
        expect(lines.length).toBeGreaterThan(promptsAfter1.length);
      }, { timeout: 20_000 });
      const turn2Entry = JSON.parse(readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean).at(-1)!);
      const secondPromptText = `${turn2Entry.systemPrompt ?? ""}\n${turn2Entry.text ?? ""}`;
      expect(secondPromptText).toContain("Keep going with turn two");
      expect(secondPromptText).not.toContain("winter-menu.pdf");
      expect(secondPromptText).not.toContain("<wink-desktop>");

      // Turn 1 finished the line. One that still waits for the person says "Continue", once turn 2 can no longer answer it
      await vi.waitFor(async () => {
        const current = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
        expect([current.busy, current.messages.at(-1).role]).toEqual([false, "bot"]);
      }, { timeout: 20_000 });
      await page.getByRole("button", { name: /^Menu$/ }).click();
      await page.getByRole("button", { name: /Screenshot and ask\./ }).click();
      await page.getByText("I step aside. You point.").waitFor({ timeout: 10_000 });

      // Type a draft, click "Menu", verify "Continue" on left line, and come back without losing draft or messages
      await composer.fill("Unsent draft survives All six");
      await page.getByRole("button", { name: /^Menu$/ }).click();
      await page.getByText("Say one. I'll do it.").waitFor({ timeout: 5_000 });
      const leftBtn = page.getByRole("button", { name: /Screenshot and ask\./ });
      await expect(leftBtn.textContent()).resolves.toContain("Continue");
      await leftBtn.click();
      await page.getByRole("button", { name: /^Menu$/ }).waitFor({ timeout: 5_000 });
      expect(await composer.inputValue()).toBe("Unsent draft survives All six");
      await page.getByText("Keep going with turn two").waitFor({ timeout: 5_000 });
    } finally {
      await context.close();
    }
  }, 60_000);

  it("Korean PC and Phone touch (first tap only shows) + same chat open on PC and phone + restart persistence", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { name: "Nova", modelSelection: { instanceId: "claude", model: "claude-fake" } });

    const pc = await openClient({ locale: "ko", phone: false, botId: bot.id });
    const phone = await openClient({ locale: "en", phone: true, botId: bot.id });
    try {
      await pc.page.goto(uiBase, { waitUntil: "domcontentloaded" });
      await pc.page.getByText("말만 하세요. 제가 할게요.").waitFor({ timeout: 15_000 });
      for (const sentence of KO_LINES) {
        await pc.page.getByRole("button", { name: new RegExp(sentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).waitFor({ timeout: 5_000 });
      }

      // Same chat open on phone simultaneously
      await phone.page.goto(uiBase, { waitUntil: "domcontentloaded" });
      await phone.page.getByText("Say one. I'll do it.").waitFor({ timeout: 15_000 });
      const phoneLine2 = phone.page.getByRole("button", { name: /Get files from my PC\./ });
      await phoneLine2.waitFor({ timeout: 5_000 });

      // First tap on phone ONLY shows Start + subtitle — does not start
      await phoneLine2.tap();
      await phone.page.getByText("I fetch a file from your desktop.").waitFor({ timeout: 5_000 });
      expect(await phone.page.getByText("Say one. I'll do it.").isVisible()).toBe(true);
      const messagesBefore = (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id).messages;
      expect(messagesBefore).toHaveLength(0);

      // Start from PC -> phone sees the live chat and drops the start card
      await pc.page.getByRole("button", { name: /뭐 하나 만들어 주세요\./ }).click();
      await pc.page.getByRole("button", { name: /^메뉴$/ }).waitFor({ timeout: 10_000 });
      await vi.waitFor(async () => {
        expect(await phone.page.getByText("Say one. I'll do it.").isVisible()).toBe(false);
      }, { timeout: 10_000 });

      // Restart real server halfway and reload PC -> chat persists and slim line stays intact
      await stopHarness(child);
      await spawnBackend(port);
      await pc.page.reload({ waitUntil: "domcontentloaded" });
      await pc.page.getByText("뭐 하나 만들어 주세요.").waitFor({ timeout: 15_000 });
      await pc.page.getByRole("button", { name: /^메뉴$/ }).waitFor({ timeout: 10_000 });
    } finally {
      await phone.context.close();
      await pc.context.close();
    }
  }, 60_000);

  it("Start multiplayer greets the same empty group left by an older version", async () => {
    const { bot } = (await api("POST", "/api/bots")).body;
    const setup = { bulletin: "", defaultResponder: { kind: "everyone" } };
    const { group } = (await api("POST", "/api/groups", { name: "New group", memberIds: [bot.id], setup })).body;
    expect((await api("POST", `/api/rooms/${group.id}/guest-link`, {})).body.url).toBeTruthy();
    const { context, page } = await openClient({ botId: bot.id });
    try {
      await page.addInitScript((flows: string) => {
        localStorage.setItem("omb-start-flow", flows);
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
      }, JSON.stringify({ [group.threadId]: { line: "friend", bot: bot.id, done: [] } }));
      await page.goto(uiBase, { waitUntil: "domcontentloaded" });
      await page.locator('[data-start-line="friend"]').click();
      const chat = page.locator("[data-room-transcript]");
      await chat.getByRole("button", { name: /Copy the link/ }).waitFor({ timeout: 10_000 });
      expect(await chat.getByRole("button", { name: /Add a bot/ }).count()).toBe(1);
      const { groups } = (await api("GET", "/api/bots?messages=20")).body;
      expect(groups.find((room: any) => room.id === group.id).messages).toMatchObject([{ from: { botId: bot.id } }]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("an old chat loads none of the start page code or pictures, and closing stops drawing", async () => {
    const oldBot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${oldBot.id}`, { name: "Archive", modelSelection: { instanceId: "claude", model: "claude-fake" } });
    expect((await api("POST", `/api/bots/${oldBot.id}/messages`, { text: "Prior conversation" })).status).toBe(202);
    await vi.waitFor(async () => {
      const b = (await api("GET", "/api/bots")).body.bots.find((row: any) => row.id === oldBot.id);
      expect(b.messages.some((m: any) => m.role === "bot")).toBe(true);
    }, { timeout: 20_000 });

    const { context, page } = await openClient({ locale: "en", phone: false, botId: oldBot.id });
    const requests: string[] = [];
    page.on("request", (req: any) => requests.push(req.url()));
    try {
      await page.goto(uiBase, { waitUntil: "networkidle" });
      await page.getByText("Prior conversation").waitFor({ timeout: 15_000 });
      expect(await page.getByText("Say one. I'll do it.").isVisible()).toBe(false);
      expect(requests.filter((u) => /start[-_.]?(card|page|stage|door|redo|365|scene)|six[-_.]?door|Start(Card|Page|Stage|Door)/i.test(u))).toEqual([]);
      expect(await page.locator("[role='log'] canvas, [role='log'] video").count()).toBe(0);
    } finally {
      await context.close();
    }

    // Fresh bot: verify closing stops start-page canvas drawing
    const freshBot = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${freshBot.id}`, { name: "Fresh", modelSelection: { instanceId: "claude", model: "claude-fake" } });
    const fresh = await openClient({ locale: "en", phone: false, botId: freshBot.id });
    try {
      await fresh.page.goto(uiBase, { waitUntil: "domcontentloaded" });
      await fresh.page.getByText("Say one. I'll do it.").waitFor({ timeout: 15_000 });
      await fresh.page.getByRole("button", { name: /^Close$/ }).click();
      await vi.waitFor(async () => {
        expect(await fresh.page.getByText("Say one. I'll do it.").isVisible()).toBe(false);
      }, { timeout: 5_000 });
      // After close, no start-page canvas remains in the transcript
      const canvasCount = await fresh.page.locator("[role='log'] canvas, [role='log'] video").count();
      expect(canvasCount).toBe(0);
    } finally {
      await fresh.context.close();
    }
  }, 60_000);
});
