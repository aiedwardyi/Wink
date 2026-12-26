// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot } from "@/state/store";

// oxlint-disable-next-line anti-slop/no-module-mocking -- Voice controls need a host audio device.
vi.mock("./VoiceSettings", () => ({ VoiceSettings: () => null }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- The avatar picker is outside the Instructions field.
vi.mock("./BotProfileAvatarCard", () => ({ BotProfileAvatarCard: () => null }));

import { SettingsPanel } from "./SettingsPanel";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-1", threadId: "t1", name: "Mentor", title: "", description: "Summarize.", notifications: false,
  color: "green", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
};
const refused = () => Response.json({ error: "no" }, { status: 500 });
const saved = (description: string) => Response.json({ bot: { ...bot, description } });

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  const sent: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("/api/bots?messages=")) return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (String(url) !== `/api/bots/${bot.id}` || init?.method !== "PATCH") return Response.json({ error: "not in this test" }, { status: 404 });
    sent.push(JSON.parse(String(init.body)).description);
    return new Promise<Response>((resolve) => answers.push(resolve));
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    const current = store.state.bots.find((each) => each.id === bot.id);
    return current ? createElement(SettingsPanel, { bot: current }) : null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Instructions"]')!;
  await vi.waitFor(() => expect(field()).not.toBeNull());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    field,
    sent,
    error: () => store.state.error,
    write: (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    }),
    answer: (at: number, response: Response) => act(async () => answers[at]!(response)),
  };
}

describe("Instructions the PC could not save", () => {
  it("stay in the field, and the next words are saved with them", async () => {
    const ui = await mount();
    await ui.write("Be brief.");
    await vi.waitFor(() => expect(ui.sent).toEqual(["Be brief."]));
    await ui.answer(0, refused());
    await vi.waitFor(() => expect(ui.error()).not.toBeNull());
    expect(ui.field().value).toBe("Be brief.");

    await ui.write("Be brief. Use lists.");
    await vi.waitFor(() => expect(ui.sent).toEqual(["Be brief.", "Be brief. Use lists."]));
    await ui.answer(1, saved("Be brief. Use lists."));
    expect(ui.field().value).toBe("Be brief. Use lists.");
  });

  it("never replace what was typed since", async () => {
    const ui = await mount();
    await ui.write("Be brief.");
    await vi.waitFor(() => expect(ui.sent).toEqual(["Be brief."]));
    await ui.write("Be brief. Use lists.");
    await ui.answer(0, refused());
    await vi.waitFor(() => expect(ui.sent).toEqual(["Be brief.", "Be brief. Use lists."]));
    expect(ui.error()).not.toBeNull();
    expect(ui.field().value).toBe("Be brief. Use lists.");
    await ui.answer(1, saved("Be brief. Use lists."));
    expect(ui.field().value).toBe("Be brief. Use lists.");
  });
});
