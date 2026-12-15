// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";

const rows: Message[] = [
  { id: "m1", at: 1, role: "user", kind: "text", text: "What changed today?" },
  { id: "m2", at: 2, parentId: "m1", role: "bot", kind: "text", text: "Two notes moved into Memory." },
];
const bot: Bot = { id: "b1", threadId: "t1", name: "Atlas", title: "", description: "", notifications: false, color: "blue", unread: false,
  modelSelection: { instanceId: "codex", model: "gpt-5.5" }, messages: rows, activeLeafId: "m2", hasMore: false };

// oxlint-disable-next-line anti-slop/no-module-mocking -- the column reads its rows from a live chat session; this hands it two settled rows.
vi.mock("@/state/t3-session", () => ({
  useT3Session: () => ({ bot, picker: { state: { instances: [] } }, activity: { requests: [], tools: [] }, partial: "", queue: [], draft: "", disabled: false, error: "" }),
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- both chats only read panes and dispatch; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({
  ...(await original<object>()),
  useStore: () => ({ state: { terminalPanes: {}, instances }, dispatch: () => {} }),
  useStoreDispatch: () => () => {},
  useOptionalStoreDispatch: () => () => {},
}));

const instances = [
  { instanceId: "claude", accountOf: "claude", driverKind: "claudeAgent", snapshot: { authenticated: true } },
  { instanceId: "second", accountOf: "claude", driverKind: "claudeAgent", accountMain: true, snapshot: { authenticated: true },
    rateLimits: { windows: [{ id: "five_hour", usedPercent: 37, resetsAt: Date.now() + 3600000 }] } },
];

import { Bubble, bubbleBot, versionProps } from "./ChatBubble";
import T3Chat from "./T3Chat";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

async function markup(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(element));
  const html = host.innerHTML;
  await act(async () => root.unmount());
  return html;
}

// The two featured system defaults are Auto's dark and light picks.
const SKINS = ["astra-dark", "github-dimmed", "precision", "precision-arcade", "precision-arcade-light", "glass-waves", "samurai-ink", "warp", "snow-night", "terminal", "astra", "atelier", "ledger"];

describe("Wink Preview chat", () => {
  it("renders posted questions and pictures in the new transcript", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    rows.push({ id: "ask", parentId: "m2", role: "bot", kind: "options", at: 3,
      card: { askUser: true, title: "Choose", subtitle: "Pick a size", options: ["Small", "Large"] } },
      { id: "pic", parentId: "ask", role: "bot", kind: "screen", image: "sample.png", text: "Layout preview", at: 4 });
    bot.activeLeafId = "pic";
    try {
      const html = await markup(createElement(T3Chat, { bot }));
      expect(html).toContain("data-ask-user-record");
      expect(html).toContain("sample.png");
    } finally {
      rows.splice(2);
      bot.activeLeafId = "m2";
      vi.unstubAllGlobals();
    }
  });
  it("shows the existing key, connection and peer approval cards", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    rows.push({ id: "key", parentId: "m2", role: "bot", kind: "secret", at: 3,
      secret: { target: "geminiApiKey", label: "Example key", description: "", placeholder: "", helpUrl: "", requestKey: "test" } },
      { id: "app", parentId: "key", role: "bot", kind: "connector", at: 4,
        connector: { slug: "test", label: "Example app", description: "", status: "required", resumeKey: "test" } },
      { id: "peer", parentId: "app", role: "bot", kind: "options", at: 5,
        card: { title: "Contact helper", subtitle: "Check the layout", requestId: "ask", tool: "ask_bot", options: [] } });
    bot.activeLeafId = "peer";
    try {
      const html = await markup(createElement(T3Chat, { bot }));
      expect(html).toContain("Example key");
      expect(html).toContain("Example app");
      expect(html).toContain("Check the layout");
    } finally {
      rows.splice(2);
      bot.activeLeafId = "m2";
      vi.unstubAllGlobals();
    }
  });
  it("offers Usage and retry for a confirmed limit without the raw provider error", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const name = "error: Claude API rate limit reached. Try again later.";
    rows.push({ id: "limit", parentId: "m2", role: "bot", kind: "activity", at: 3,
      tool: { name, ok: false, usageLimit: { resetsAt: null } } });
    bot.activeLeafId = "limit";
    try {
      const html = await markup(createElement(T3Chat, { bot }));
      expect(html).toContain("data-usage-wait");
      expect(html).toContain("data-all-usage");
      expect(html).toContain("Retry");
      expect(html).not.toContain("Claude API rate limit reached");
    } finally {
      rows.pop();
      bot.activeLeafId = "m2";
      vi.unstubAllGlobals();
    }
  });

  it("shows Main's usage above the composer for a pending Claude pick", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    bot.pendingModelSelection = { instanceId: "claudeAgent", model: "claude-sonnet" };
    try {
      const host = document.createElement("div");
      host.innerHTML = await markup(createElement(T3Chat, { bot }));
      const meter = host.querySelector("[data-usage-meter]");
      expect(meter?.querySelector("[data-left]")?.textContent).toBe("63%");
      expect(meter?.parentElement?.nextElementSibling?.querySelector("[data-orbit-composer]")).toBeTruthy();
    } finally {
      delete bot.pendingModelSelection;
      vi.unstubAllGlobals();
    }
  });

  const PLAYWRIGHT = process.env.PLAYWRIGHT;
  it.skipIf(!PLAYWRIGHT)("paints a bot reply with the theme's bot bubble, the same as the regular chat", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const preview = await markup(createElement(T3Chat, { bot }));
    const regular = await markup(createElement(Bubble, {
      ...bubbleBot(bot), pinned: false, message: rows[1]!, ...versionProps(rows, rows[1]!), editing: false, isLastBotText: true,
      onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {}, onMessageMenu: () => {},
    }));
    vi.unstubAllGlobals();
    const require = createRequire(import.meta.url);
    const { compile } = await import("tailwindcss");
    const sheet = (path: string) => ({ path, base: dirname(path), content: readFileSync(path, "utf8") });
    const compiler = await compile(["styles.css", "components/T3Chat.css"].map((css) => `@import "./src/${css}";`).join("\n"), {
      base: process.cwd(),
      loadStylesheet: async (id, base) => sheet(id === "tailwindcss" ? resolve(dirname(require.resolve("tailwindcss")), "../index.css") : resolve(base, id)),
    });
    const css = compiler.build([...(preview + regular).matchAll(/class="([^"]*)"/g)].flatMap(([, names]) => names!.split(" ")));
    const { chromium } = require(PLAYWRIGHT!);
    const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    try {
      const tab = await browser.newPage();
      const shown = [];
      for (const skin of SKINS) {
        await tab.setContent(`<html data-skin="${skin}"><style>${css}</style><body><div id="preview" class="flex h-[400px]">${preview}</div><div id="regular" data-orbit-transcript>${regular}</div></body></html>`);
        // The painted surface behind the reply text, and the text itself.
        shown.push(await tab.evaluate((skin: string) => {
          const paint = (id: string) => {
            const text = [...document.querySelectorAll(`#${id} p`)].find((node) => node.textContent === "Two notes moved into Memory.")!;
            let surface: Element = text;
            while (getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)" && surface.parentElement) surface = surface.parentElement;
            return { surface: getComputedStyle(surface).backgroundColor, ink: getComputedStyle(text).color };
          };
          return { skin, preview: paint("preview"), regular: paint("regular") };
        }, skin));
      }
      expect(shown.map(({ skin, preview }) => ({ skin, ...preview }))).toEqual(shown.map(({ skin, regular }) => ({ skin, ...regular })));
    } finally { await browser.close(); }
  });
});
