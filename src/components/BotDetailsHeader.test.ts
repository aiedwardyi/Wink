import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";
import type { AcceptedSends } from "@/lib/send-accept";
import { currentTurnId, type TurnStreamState } from "@/lib/turn-stage";
import { en, ko } from "@/lib/i18n-catalog";

const acceptedSends: AcceptedSends = {};

const here = dirname(fileURLToPath(import.meta.url));
const chatView = readFileSync(join(here, "ChatView.tsx"), "utf8");
const phoneHeaderName = readFileSync(join(here, "..", "lib", "use-phone-header-name.ts"), "utf8");
const settingsPanel = readFileSync(join(here, "SettingsPanel.tsx"), "utf8");
const verifyCard = readFileSync(join(here, "VerifyCard.tsx"), "utf8");

function headerBlock(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

const chatHeader = headerBlock(chatView, "{/* Header */}", "{findOpen &&");

describe("QA 17 one Bot-details header entry", () => {
  it("does not render usage or working-folder chips in the ChatView header", () => {
    expect(chatHeader).not.toContain("<UsageChip");
    expect(chatHeader).not.toContain("<WorkingFolderChip");
    expect(chatView).not.toContain("function UsageChip");
    expect(chatView).not.toContain("function WorkingFolderChip");
  });

  it("keeps avatar and name as the ChatView header entry that opens Bot details", () => {
    expect(chatHeader).toContain('title={t("chat.openProfile"');
    expect(chatHeader).toContain('onActivate={() => dispatch({ type: "toggleSettings", open: true })}');
    expect(chatHeader).not.toContain("avatar: !isPhone()");
  });

  it("tips the avatar as Bot details & memory with a pointer cursor", () => {
    const avatar = headerBlock(chatHeader, "data-orbit-chat-focus-fallback", "<BotAvatar");
    expect(avatar).toContain('title={t("chat.avatarTip")}');
    expect(avatar).toContain('aria-label={t("chat.avatarTip")}');
    expect(avatar).toContain("cursor-pointer");
    expect(en["chat.avatarTip"]).toBe("Bot details & memory");
    expect(ko["chat.avatarTip"]).toBe("봇 정보 · 메모리");
  });

  it("shows the bot name below md and opens Bot details with no pencil", () => {
    const phoneTitle = 'min-w-0 shrink truncate text-left text-[15px] font-semibold text-ink md:hidden';
    const at = chatHeader.indexOf(phoneTitle);
    expect(at).toBeGreaterThan(-1);
    const phone = chatHeader.slice(at - 240, at + phoneTitle.length);
    expect(phone).toContain('onClick={() => dispatch({ type: "toggleSettings", open: true })}');
    expect(phone).not.toContain("avatar:");
    expect(phone).not.toContain("Pencil");
    expect(phone).not.toContain("showEditButton");
    expect(phone).not.toContain("onDoubleClick");
    expect(phone).not.toContain("w-full");
    expect(chatHeader).toContain("max-md:flex-[0_1000_auto]");
    expect(chatHeader).not.toContain("minmax(4.5rem,1fr)");
    expect(phoneHeaderName).toContain('cluster.style.flex = "0 1000 auto"');
    expect(phoneHeaderName).toContain("phoneHeaderSlots(text, 4 * rem)");
    expect(phoneHeaderName).not.toContain("4.5 * rem");
    expect(phoneHeaderName).not.toContain("aria-label");
    expect(phoneHeaderName).not.toContain("data-chat-terminal");
    expect(chatHeader).not.toContain("data-chat-terminal");
    expect(chatHeader).not.toContain("TerminalSquare");
    expect(chatHeader).toContain("workers={paneSource} />");
    expect(chatView).toContain("onOpenTerminalPane, onOpenTerminal, face: paneFace };");
    expect(chatHeader).toContain('className="min-w-0 flex-1 overflow-hidden max-md:hidden"');
  });

  it("labels the Chief crown without a text pill on desktop and phone", () => {
    const chief = headerBlock(chatHeader, "{bot.chiefOfStaff && (", "</span>");
    expect(chief).toContain('aria-label={t("chrome.chiefOfStaff")}');
    expect(chief).toContain('title={t("chrome.chiefOfStaff")}');
    expect(chief).toContain('<Crown size={14} aria-hidden="true" />');
    expect(chief).not.toContain("<span className=");
    expect(chief).not.toContain("max-md:hidden");
  });

  it("wraps the header controls instead of overlapping at narrow widths", () => {
    expect(chatHeader).toContain("flex min-w-0 flex-wrap items-center justify-between");
    expect(chatHeader).toContain("flex min-w-0 flex-1 items-center");
    expect(chatHeader).not.toContain("max-md:min-w-32");
    expect(chatHeader).toContain("max-md:flex-[0_1000_auto]");
    expect(chatHeader).not.toContain("max-md:flex-[1_0_auto]");
    expect(chatHeader).not.toContain("max-md:min-w-min");
    expect(chatHeader).toContain("max-md:flex-nowrap");
    expect(chatHeader).toContain("rounded-md p-1.5 hover:bg-control max-md:hidden");
    expect(chatHeader).toContain("flex max-w-full shrink-0 flex-wrap items-center justify-end");
  });

  it("gives every header icon button the same soft hover fill", () => {
    const hover = (source: string, marker: string) => headerBlock(source, marker, "/>").match(/hover:bg-[\w-]+/g);
    expect(hover(chatHeader, "data-chat-keep-going")).toEqual(["hover:bg-control"]);
    expect(hover(chatHeader, "onClick={() => find.toggleFind()}")).toEqual(["hover:bg-control"]);
    expect(hover(verifyCard, "data-verify-watch-icon")).toEqual(["hover:bg-control"]);
  });

  it("keeps WorkingFolder on SettingsPanel", () => {
    expect(settingsPanel).toContain("<WorkingFolder bot={bot} />");
  });
});

vi.hoisted(() => {
  Object.defineProperty(globalThis, "window", {
    value: { ogb: undefined, addEventListener() {} },
    configurable: true,
    writable: true,
  });
});

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStoreRead: () => () => actual.initialState,
    useStoreSelect: (select: (state: typeof actual.initialState) => unknown) => select(actual.initialState),
    useTurnClock: () => undefined,
    useStore: () => ({
      state: {
        ...actual.initialState,
        acceptedSends,
        instances: [
          {
            instanceId: "grok",
            driverKind: "grokAgent",
            displayName: "Grok",
            snapshot: { state: "available", authenticated: true, version: "1.0.13" },
            models: { default: "grok-4.6", options: [{ id: "grok-4.6", label: "Grok 4.6" }] },
            capabilities: { effortLevels: ["low", "medium", "high"] },
          },
        ],
        bots: [],
        config: {},
        mascotMotion: null,
      },
      dispatch: () => undefined,
      refreshInstances: async () => undefined,
      turnOrigin: () => undefined,
    }),
    useStoreDispatch: () => () => undefined,
    useStreamSelect: (select: (stream: TurnStreamState) => unknown) => select({
      streaming: { t1: "A reply still streaming\n\n" }, reasoning: {}, signal: {},
      turn: { t1: currentTurnId({}, "t1", "u1") },
    }),
  };
});

// a static render runs no effects, so the rows' later commit never comes
vi.mock("./MemoryMapStage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./MemoryMapStage")>()),
  useStage: (last: number) => last,
}));

vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({
    capabilities: {
      host: { platform: "other", homeDir: undefined },
      toasts: { available: false },
      dictation: { available: false },
      localComputer: { available: false, support: "unsupported" },
    },
    ready: true,
  }),
}));

vi.mock("./VoiceSettings", () => ({
  VoiceSettings: () => null,
}));

vi.mock("./BotProfileAvatarCard", () => ({
  BotProfileAvatarCard: () => null,
}));

vi.mock("./LocalComputerAutoWarning", () => ({
  LocalComputerAutoWarning: () => null,
}));

const botWithUsage = {
  id: "bot-1",
  threadId: "t1",
  name: "Friend",
  title: "",
  description: "",
  notifications: false,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "grok", model: "grok-4.6", mode: "automatic" },
  messages: [],
  tasks: [
    {
      threadId: "t1",
      title: "Task",
      createdAt: 0,
      cwd: "/tmp/friend",
      usage: { input: 10_000, output: 2_400, costUsd: 0.06, turns: 3 },
    },
  ],
} as Bot;

describe("ChatView mid-turn sends", () => {
  it("streams the live reply above the label and gives placeholders no transcript controls", async () => {
    const { ChatView } = await import("./ChatView");
    // u0 is an edited-away version of u1, so u1 carries the branch switcher
    const bot: Bot = {
      ...botWithUsage, busy: true, activeLeafId: "u1",
      messages: [
        { id: "u0", role: "user", kind: "text", text: "Earlier prompt", at: 0 },
        { id: "u1", role: "user", kind: "text", text: "First prompt", at: 1 },
      ],
    };
    expect(renderToStaticMarkup(createElement(ChatView, { bot }))).toContain("Responding");
    acceptedSends.t1 = [{ sendId: "s1", kind: "sends-next", text: "Follow-up", at: 42 }];
    try {
      const pending = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(pending).toContain("Follow-up");
      expect(pending).toContain("Responding");
      expect(pending).toContain("A reply still streaming");
      // the line still in flight copies, but takes no Reply or Edit until it is stored
      expect(pending.match(/data-message-hover-actions/g)).toHaveLength(2);
      expect(pending.match(/aria-label="Copy message"/g)).toHaveLength(2);
      expect(pending.match(/aria-label="Reply to message"/g)).toHaveLength(1);
      expect(pending.match(/class="tabular-nums"/g)).toHaveLength(1);
      const confirmed = renderToStaticMarkup(createElement(ChatView, {
        bot: { ...bot, activeLeafId: "u2", messages: [...bot.messages, { id: "u2", sendId: "s1", parentId: "u1", role: "user", kind: "text", text: "Follow-up", at: 42 }] },
      }));
      expect(confirmed.match(/data-message-hover-actions/g)).toHaveLength(2);
    } finally {
      delete acceptedSends.t1;
    }
  });
});

describe("SettingsPanel still owns folder and usage", () => {
  beforeAll(() => {
    if (typeof document === "undefined") {
      Object.defineProperty(globalThis, "document", {
        value: { documentElement: { lang: "en", dataset: {} } },
        configurable: true,
      });
    }
  });

  it("renders an optional project folder in Bot details and keeps Usage behind Advanced", async () => {
    const { SettingsPanel } = await import("./SettingsPanel");
    const { I18nProvider } = await import("@/lib/i18n");
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsPanel, { bot: botWithUsage }),
      ),
    );
    expect(html).toContain("Project Folder");
    expect(html).toContain("This task uses");
    expect(html).not.toContain("Working folder");
    expect(html).not.toContain("Where this bot runs its shell and file tools.");
    expect(html).not.toContain("All Bots");
  });

  it("reads both folder lines in one font, with each path in ink", async () => {
    const { SettingsPanel } = await import("./SettingsPanel");
    const { I18nProvider } = await import("@/lib/i18n");
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsPanel, { bot: { ...botWithUsage, rememberedProjectCwd: "/tmp/next" } }),
      ),
    );
    expect(html).toMatch(/This task uses <span class="text-ink">\/tmp\/friend<\/span>\./);
    expect(html).toMatch(/Next task uses <span class="text-ink">\/tmp\/next<\/span>\./);
    expect(html).not.toContain("font-mono");
  });

  it("presents an empty cwd as an optional private workspace", async () => {
    const { SettingsPanel } = await import("./SettingsPanel");
    const { I18nProvider } = await import("@/lib/i18n");
    const botWithoutCwd = { ...botWithUsage, cwd: undefined };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsPanel, { bot: botWithoutCwd }),
      ),
    );
    expect(html).toContain("Project Folder");
    expect(html).toContain("Private bot workspace");
    expect(html).toContain("This task uses");
    expect(html).not.toMatch(/you must configure where tools run/i);
    expect(html).not.toContain("Where this bot runs its shell and file tools.");
  });

  it("keeps model selection in the conversation header", async () => {
    const { SettingsPanel } = await import("./SettingsPanel");
    const { I18nProvider } = await import("@/lib/i18n");
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SettingsPanel, { bot: botWithUsage }),
      ),
    );
    expect(html).not.toContain("Stays on the active engine by default, or choose a specific one");
    expect(settingsPanel).not.toContain("<ModelPicker");
    expect(chatView).toContain("<ModelPicker bot={bot}");
  });
});
