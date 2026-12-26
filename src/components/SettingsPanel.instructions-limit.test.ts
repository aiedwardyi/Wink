// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import { setSaveStatus } from "@/state/description-save-status";
import type { Bot } from "@/state/store";

const { mockDispatch } = vi.hoisted(() => ({ mockDispatch: vi.fn() }));

// oxlint-disable-next-line anti-slop/no-module-mocking -- Bot details reads the shared store; this harness only records the patch.
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStoreDispatch: () => mockDispatch,
    useStore: () => ({
      state: { instances: [], bots: [], routines: [], config: {}, mascotMotion: null },
      dispatch: mockDispatch,
      refreshInstances: async () => undefined,
    }),
  };
});

// oxlint-disable-next-line anti-slop/no-module-mocking -- Desktop capability probes need a packaged host.
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({
    capabilities: {
      host: { platform: "other", homeDir: undefined },
      toasts: { available: false },
      localComputer: { available: false, support: "unsupported" },
    },
    ready: true,
  }),
}));

// oxlint-disable-next-line anti-slop/no-module-mocking -- Voice controls need a host audio device.
vi.mock("./VoiceSettings", () => ({ VoiceSettings: () => null }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- The avatar picker is outside the Instructions field.
vi.mock("./BotProfileAvatarCard", () => ({ BotProfileAvatarCard: () => null }));

import { SettingsPanel } from "./SettingsPanel";

const TOO_LONG = "Use 4,000 characters or fewer";
// SAFETY: the panel reads id, name, description and modelSelection; the rest of Bot stays unused.
const bot = {
  id: "bot-1",
  threadId: "t1",
  name: "Mentor",
  title: "",
  description: "saved rules",
  notifications: false,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "claude", model: "claude-3-5-sonnet", mode: "automatic" },
  messages: [],
} as Bot;

const text = (length: number) => "a".repeat(length - 3) + "END";

describe("SettingsPanel Instructions limit", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Instructions"]')!;
  const descriptionPatches = () =>
    mockDispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "updateBot" && "description" in action.patch)
      .map(({ type, botId, patch }) => ({ type, botId, patch }));
  // a paste lands as one insertText edit; the browser trims it to maxlength before React sees it
  const paste = (value: string) =>
    act(async () => {
      const box = field();
      const max = box.maxLength;
      const kept = max >= 0 ? value.slice(0, max) : value;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, kept);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

  beforeEach(async () => {
    mockDispatch.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ text: "", truncated: false, topics: [] }))));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(SettingsPanel, { bot }))));
  });

  afterEach(() => {
    root.unmount();
    host.remove();
    vi.unstubAllGlobals();
    persistPreference("en");
  });

  it.each([4_001, 5_000])("keeps all %i characters in the field, shows the limit and saves nothing", async (length) => {
    await act(async () => setSaveStatus(bot.id, "saved"));
    await paste(text(length));
    expect([field().value.length, field().value.endsWith("END")]).toEqual([length, true]);
    expect(host.textContent).toContain(TOO_LONG);
    expect(host.textContent).not.toContain("Saved");
    expect(descriptionPatches()).toEqual([]);
  });

  it.each([3_999, 4_000])("saves all %i characters", async (length) => {
    await paste(text(length));
    expect(descriptionPatches()).toEqual([{ type: "updateBot", botId: bot.id, patch: { description: text(length) } }]);
    expect(host.textContent).not.toContain(TOO_LONG);
  });

  it("saves again once the text is back under the limit", async () => {
    await paste(text(5_000));
    await paste(text(4_000));
    expect(host.textContent).not.toContain(TOO_LONG);
    expect(descriptionPatches()).toEqual([{ type: "updateBot", botId: bot.id, patch: { description: text(4_000) } }]);
  });
});
