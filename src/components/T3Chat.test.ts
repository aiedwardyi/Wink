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
  useStore: () => ({ state: { terminalPanes: {}, instances, groups: [], routineRuns }, dispatch: () => {} }),
  useStoreDispatch: () => () => {},
  useOptionalStoreDispatch: () => () => {},
}));

const routineRuns: object[] = [];
const instances = [
  { instanceId: "claude", accountOf: "claude", driverKind: "claudeAgent", snapshot: { authenticated: true } },
  { instanceId: "second", accountOf: "claude", driverKind: "claudeAgent", accountMain: true, snapshot: { authenticated: true },
    rateLimits: { windows: [{ id: "five_hour", usedPercent: 37, resetsAt: Date.now() + 3600000 }] } },
];

import { Bubble, bubbleBot, versionProps } from "./ChatBubble";
import T3Chat from "./T3Chat";
import { WorkerPage, useSharedWorkers } from "./WorkerRows";
import { ChatView } from "./ChatView";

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

  it("keeps both sets of ten worker nodes, interleaved messages and scroll offsets through 200 changes", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const host = document.createElement("div");
    const root = createRoot(host);
    function Workers() {
      const source = useSharedWorkers(bot.threadId);
      return createElement(WorkerPage, { source, maximized: false, onClose: () => {} });
    }
    const render = () => act(async () => root.render([createElement(T3Chat, { key: "chat", bot }), createElement(Workers, { key: "list" })]));
    const original = bot.messages;
    const transcript: Message[] = [];
    for (let i = 0; i < 10; i++) {
      transcript.push({ id: "h" + i, parentId: transcript.at(-1)?.id, role: "bot", kind: "launch", at: i * 2 + 1,
        helper: { title: "Worker " + i, driver: "codex", state: "working", model: null, prompt: null, progress: null, result: null } },
      { id: "u" + i, parentId: "h" + i, at: i * 2 + 2, role: "user", kind: "text", text: "Message " + i });
    }
    bot.messages = transcript;
    bot.activeLeafId = "u9";
    try {
      await render();
      const log = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
      const list = host.querySelector<HTMLElement>("[data-worker-list] ul")!;
      const chatRows = [...log.querySelectorAll("[data-worker-run], [data-mid]")];
      const listed = [...list.querySelectorAll("li")];
      expect(chatRows).toHaveLength(20);
      expect(listed).toHaveLength(10);
      // Simulate a reader one line above the bottom, inside the follow threshold.
      Object.defineProperty(log, "scrollHeight", { value: 900 });
      log.scrollTop = 580;
      list.scrollTop = 64;
      const removed: Node[] = [];
      const observer = new MutationObserver(records => {
        for (const record of records) removed.push(...record.removedNodes);
      });
      observer.observe(log.querySelector('[role="log"]')!, { childList: true });
      observer.observe(list, { childList: true });
      for (let step = 0; step < 20; step++) {
        for (let i = 9; i >= 0; i--) {
          const row = bot.messages[2 * i];
          const state = step % 2 ? "working" : "waiting";
          bot.messages = bot.messages.with(2 * i, { ...row, helper: { ...row.helper!, state, progress: "Update " + step } });
          await render();
          const current = [...log.querySelectorAll("[data-worker-run], [data-mid]")];
          const workers = [...list.querySelectorAll("li")];
          expect(current.length === 20 && current.every((node, index) => node === chatRows[index])).toBe(true);
          expect(workers.length === 10 && workers.every((node, index) => node === listed[index])).toBe(true);
          expect(workers[i].querySelector("[data-worker-state]")?.getAttribute("data-worker-state")).toBe(state);
          expect(log.scrollTop).toBe(580);
          expect(list.scrollTop).toBe(64);
        }
      }
      observer.disconnect();
      expect(removed).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      bot.messages = original;
      bot.activeLeafId = "m2";
      vi.unstubAllGlobals();
    }
  });

  it("opens a Take home task in the private notes view", () => {
    const notes = { threadId: "notes", title: "Notes", createdAt: 1, notesFrom: { id: "room", name: "Design" } };
    const selected = { ...bot, threadId: notes.threadId, tasks: [notes], messages: [
      { id: "local", kind: "note" as const, role: "bot" as const, at: 2, text: "Private line" },
    ] };
    const view = T3Chat({ bot: selected });
    expect(view.type).toBe(ChatView);
    expect(view.props.bot.messages[0].text).toBe("Private line");
  });

  it("shows the webhook reply with the existing return to chat", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    routineRuns.push({ threadId: bot.threadId, sourceThreadId: "owner", routineName: "Delivery", status: "completed" });
    try {
      const html = await markup(createElement(T3Chat, { bot: { ...bot, tasks: [{ threadId: "owner", title: "Chat", createdAt: 1 }] } }));
      expect(html).toContain("Two notes moved into Memory.");
      expect(html).toContain("Back to chat");
    } finally {
      routineRuns.pop();
      vi.unstubAllGlobals();
    }
  });

  it("opens the live terminal from its launch even with a same-named helper", async () => {
    const sessionId = "abc12345-1";
    const onOpenTerminalPane = vi.fn();
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    vi.stubGlobal("ogb", { terminal: { readBot: async () => ({ panes: [{ sessionId }] }) } });
    const host = document.createElement("div");
    const root = createRoot(host);
    rows.push({ id: "h", parentId: "m2", at: 3, role: "bot", kind: "launch", helper: {
      title: "Designer", driver: "codex", state: "working", model: null, prompt: null, progress: null, result: null,
    } }, { id: "p", parentId: "h", at: 4, role: "bot", kind: "launch", text: "Launched Designer\nSession: " + sessionId });
    bot.activeLeafId = "p";
    try {
      await act(async () => root.render(createElement(T3Chat, { bot, onOpenTerminalPane })));
      const launches = host.querySelectorAll<HTMLButtonElement>("[data-orbit-transcript] [data-worker-run] > button:not([aria-expanded])");
      expect(launches).toHaveLength(1);
      await act(async () => launches[0].click());
      expect(onOpenTerminalPane).toHaveBeenCalledWith(sessionId);
    } finally {
      await act(async () => root.unmount());
      rows.splice(2);
      bot.activeLeafId = "m2";
      vi.unstubAllGlobals();
    }
  });

  it("meters the account that accepted the turn when Main moves", async () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    try {
      bot.busy = true;
      bot.trialAccountId = "second";
      const html = await markup(createElement(T3Chat, { bot }));
      expect(html).toContain("63%");
    } finally {
      delete bot.busy;
      delete bot.trialAccountId;
      vi.unstubAllGlobals();
    }
  });

  async function helperRecords() {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const host = document.createElement("div");
    const root = createRoot(host);
    function Workers() {
      const source = useSharedWorkers(bot.threadId);
      return createElement(WorkerPage, { source, maximized: false, onClose: () => {} });
    }
    const helpers = (["starting", "waiting", "done"] as const).map<Message>((state, i) => ({
      id: "worker" + i, parentId: i ? "worker" + (i - 1) : "m2", role: "bot", kind: "launch", at: 3 + i,
      helper: { title: ["Designer", "Tester", "Reviewer"][i], driver: "codex", state, model: null,
        prompt: i === 1 ? "Try the form." : null, progress: null, result: i === 2 ? "Reviewed." : null },
    }));
    rows.push(...helpers);
    bot.activeLeafId = "worker2";
    try {
      await act(async () => root.render([createElement(T3Chat, { key: "chat", bot }), createElement(Workers, { key: "list" })]));
      expect(host.querySelectorAll("[data-orbit-transcript] [data-worker-run]")).toHaveLength(3);
      // A finished helper stays in the chat and leaves the list with its reply.
      expect(host.querySelectorAll("[data-worker-list] li")).toHaveLength(2);
      for (const [surface, title, text] of [["[data-orbit-transcript]", "Reviewer", "Reviewed."], ["[data-worker-list]", "Tester", "Try the form."]]) {
        const button = [...host.querySelectorAll<HTMLButtonElement>(surface + " button")].find(el => el.textContent?.includes(title));
        expect(button).toBeDefined();
        await act(async () => button!.click());
        expect(host.querySelector(surface)?.textContent).toContain(text);
      }
      return host.innerHTML;
    } finally {
      await act(async () => root.unmount());
      rows.splice(2);
      bot.activeLeafId = "m2";
      vi.unstubAllGlobals();
    }
  }

  it("lists native and delegated helpers and opens the record in either surface without a terminal", async () => {
    await helperRecords();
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
  async function chatStyles(html: string) {
    const require = createRequire(import.meta.url);
    const { compile } = await import("tailwindcss");
    const sheet = (path: string) => ({ path, base: dirname(path), content: readFileSync(path, "utf8") });
    const compiler = await compile(["styles.css", "components/T3Chat.css", "components/PaneTray.css"].map((css) => `@import "./src/${css}";`).join("\n"), {
      base: process.cwd(),
      loadStylesheet: async (id, base) => sheet(id === "tailwindcss" ? resolve(dirname(require.resolve("tailwindcss")), "../index.css") : resolve(base, id)),
    });
    return compiler.build([...html.matchAll(/class="([^"]*)"/g)].flatMap(([, names]) => names!.split(" ")));
  }

  it.skipIf(!PLAYWRIGHT)("leaves transcript rows unlined and draws only soft hairlines between listed helpers", async () => {
    const html = await helperRecords();
    const css = await chatStyles(html);
    const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
    const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    try {
      const tab = await browser.newPage();
      for (const skin of ["precision-arcade-light", "astra-dark", "github-dimmed"]) {
        await tab.setContent(`<html data-skin="${skin}"><style>${css}</style><body>${html}</body></html>`);
        const result = await tab.evaluate(() => {
          const borders = (selector: string) => [...document.querySelectorAll(selector)].map(el => getComputedStyle(el))
            .filter(style => style.borderBottomWidth !== "0px").map(style => style.borderBottom);
          const sample = document.createElement("div");
          sample.style.borderBottom = "1px solid color-mix(in oklab, var(--color-hairline) 40%, transparent)";
          document.body.append(sample);
          const record = document.querySelector("[data-worker-list] [data-orbit-worker]")!;
          return {
            chat: borders("[data-orbit-transcript] :is([data-worker-run], [data-worker-run] > button, [data-orbit-worker], [data-orbit-message])"),
            list: borders("[data-worker-list] :is(li, [data-worker-run], [data-worker-run] > button, [data-orbit-worker])"),
            soft: getComputedStyle(sample).borderBottom,
            short: record.clientHeight < parseFloat(getComputedStyle(record).maxHeight),
          };
        });
        expect.soft(result.chat, skin).toEqual([]);
        expect.soft(result.list, skin).toEqual([result.soft, result.soft]);
        expect.soft(result.short, skin).toBe(true);
      }
    } finally { await browser.close(); }
  });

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
    const css = await chatStyles(preview + regular);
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
