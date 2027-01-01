// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Action, Bot, Group } from "@/state/store";

const mock = vi.hoisted(() => ({ settingsOpen: false, dispatched: [] as unknown[] }));

vi.mock("@/lib/usage-auto-refresh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/usage-auto-refresh")>()),
  useAutoRefresh: () => undefined,
}));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  // One dispatch, as the store has: a new one each render restarts a call's microphone.
  const dispatch = (action: Action) => { mock.dispatched.push(action); };
  return {
    ...actual,
    useStoreDispatch: () => dispatch,
    useStore: () => ({
      state: {
        appSettingsOpen: mock.settingsOpen,
        appSettingsSection: "general",
        bots: [],
        config: {
          composio: { configured: false },
          gemini: { configured: false },
          box: { configured: false },
          vps: { configured: false, sshAlias: "" },
          rooms: { turnTimeoutMinutes: 5 },
          localVm: { mode: "shared", maxInstances: 1 },
          profile: { name: "", email: "" },
          features: { showToolCalls: false },
        },
      },
      dispatch,
    }),
  };
});

vi.mock("./EnginesSettings", () => ({ EnginesSettings: () => null }));
vi.mock("./UsageSection", () => ({ UsageSection: () => null }));

import { I18nProvider } from "@/lib/i18n";
import { currentCall, endCall, startCall } from "@/lib/call";
import { speaker } from "@/lib/tts";
import { CallOverlay } from "./CallView";
import { GroupCallOverlay } from "./GroupCallView";
import { SettingsModal } from "./SettingsModal";

const bot = { id: "bot-1", name: "Ada", messages: [] } as unknown as Bot;
const group = { id: "room-1", name: "Room", messages: [] } as unknown as Group;

let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
  root = null;
  endCall();
  mock.settingsOpen = false;
  mock.dispatched.length = 0;
  document.body.innerHTML = "";
});

async function mount(overlay: "bot" | "group", settingsOpen: boolean) {
  mock.settingsOpen = settingsOpen;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const target = overlay === "bot" ? bot : group;
  await act(async () => startCall(target.id));
  await act(async () =>
    root!.render(
      createElement(
        I18nProvider,
        null,
        overlay === "bot" ? createElement(CallOverlay, { bot }) : createElement(GroupCallOverlay, { group, members: [] }),
        settingsOpen ? createElement(SettingsModal) : null,
      ),
    ),
  );
  return target.id;
}

const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

describe.each([["bot"], ["group"]] as const)("%s call Escape", (overlay) => {
  it("closes Settings and keeps the call live", async () => {
    const id = await mount(overlay, true);
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    await escape();
    expect(mock.dispatched).toContainEqual({ type: "toggleAppSettings", open: false });
    expect(currentCall()).toBe(id);
  });

  it("still hangs up when no modal is open", async () => {
    await mount(overlay, false);
    await escape();
    expect(currentCall()).toBeNull();
  });
});

it.each(["bot", "group"] as const)("%s call reads a question without an options field", async (overlay) => {
  const target = overlay === "bot" ? bot : group;
  const card = { title: "Question", subtitle: "Which region?", requestId: "r1", options: [] };
  Reflect.deleteProperty(card, "options");
  target.messages.push({ id: "q1", role: "bot", kind: "options", at: 1, card });
  const speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
  try {
    await mount(overlay, false);
    expect(speak.mock.calls.map(([line]) => line)).toEqual([overlay === "bot" ? "Ada asks: Which region?" : "A group member asks: Which region?"]);
  } finally {
    speak.mockRestore();
    target.messages.pop();
  }
});

it.each([
  ["bot", "speech-not-authorized", true],
  ["bot", "recognizer-unavailable", false],
  ["group", "mic-not-authorized", true],
  ["group", "helper-exited", false],
] as const)("%s call blames permission only when permission is the reason (%s)", async (overlay, reason, permission) => {
  let end: (info: { code: number; reason?: string }) => void = () => {};
  Object.assign(window, { ogb: { onSpeechTranscript: () => () => {}, onSpeechEnd: (cb: typeof end) => { end = cb; return () => {}; }, speechStart: async () => {}, speechStop: async () => {} } });
  try {
    await mount(overlay, false);
    await act(async () => end({ code: 1, reason }));
    expect(document.body.textContent!.includes("Dictation needs Microphone + Speech Recognition access")).toBe(permission);
    expect(document.body.textContent!.includes("Wink couldn't finish that. Try again.")).toBe(!permission);
  } finally {
    await act(async () => root?.unmount());
    root = null;
    Reflect.deleteProperty(window, "ogb");
  }
});

describe("a question answered aloud on a group call", () => {
  const question = { id: "q1", role: "bot", kind: "options", at: 1, card: { title: "Question", subtitle: "Which region?", requestId: "r1" } };
  const room = { ...group, threadId: "t1", defaultResponder: { kind: "everyone" }, messages: [question] } as unknown as Group;
  let hear: (line: { text: string; partial: boolean }) => void = () => {};
  let spoken: string[] = [];
  const pass = () => act(() => vi.advanceTimersByTimeAsync(200));
  const show = async (next: Group) => {
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(GroupCallOverlay, { group: next, members: [] }))));
    await pass();
  };
  const say = async (text: string) => { await act(async () => hear({ text, partial: false })); await pass(); };
  const sent = () => mock.dispatched as { type: string; message?: string; text?: string; onError?: (error: string) => void }[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    spoken = [];
    vi.spyOn(speaker, "speak").mockImplementation(async (line) => { spoken.push(line); });
    Object.assign(window, { ogb: { onSpeechTranscript: (cb: typeof hear) => { hear = cb; return () => {}; }, onSpeechEnd: () => () => {}, speechStart: async () => {}, speechStop: async () => {} } });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    startCall(room.id);
    await show(room);
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "ogb");
  });

  it("says when the answer could not be saved, and takes the next words for it", async () => {
    await say("Europe");
    await act(async () => sent().at(-1)!.onError?.("Wink is offline."));
    await pass();
    expect(spoken.at(-1)).toBe("I couldn't save that answer: Wink is offline. Please try again.");
    await say("America");
    expect(sent().map(({ type, message }) => [type, message])).toEqual([["decideRequest", "Europe"], ["decideRequest", "America"]]);
  });

  it("is not asked again when somebody writes before the answer is saved", async () => {
    await say("Europe");
    await show({ ...room, messages: [...room.messages, { id: "m2", role: "bot", kind: "text", text: "Done.", at: 2 }] } as Group);
    expect(spoken).toEqual(["A group member asks: Which region?", "Done."]);
  });

  it("is asked again once an approval that came up in between is answered", async () => {
    const approval = { id: "a1", role: "bot", kind: "options", at: 2, card: { title: "Allow", subtitle: "Run it?", requestId: "p1", tool: "Bash", options: ["Allow", "Deny"] } };
    await show({ ...room, messages: [question, approval] } as unknown as Group);
    await say("yes");
    await show(room);
    expect(spoken.at(-1)).toBe("A group member asks: Which region?");
    await say("Europe");
    expect(sent().at(-1)).toMatchObject({ requestId: "r1", behavior: "answer", message: "Europe" });
  });
});

it.each(["bot", "group"] as const)("%s call stays quiet when a question scrolls in", async (overlay) => {
  const speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
  try {
    await mount(overlay, false);
    const page: Pick<Bot, "messages" | "pageHead"> = {
      pageHead: "tail",
      messages: [
        { id: "q", role: "bot", kind: "options", at: 1, card: { title: "Question", subtitle: "Which?", requestId: "r", options: [] } },
        { id: "tail", role: "user", kind: "text", text: "Next", at: 2 },
      ],
    };
    await act(async () => root!.render(createElement(I18nProvider, null, overlay === "bot"
      ? createElement(CallOverlay, { bot: { ...bot, ...page } })
      : createElement(GroupCallOverlay, { group: { ...group, ...page }, members: [] }))));
    expect(speak).not.toHaveBeenCalled();
  } finally {
    speak.mockRestore();
  }
});
