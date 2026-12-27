// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot } from "@/state/store";
import { I18nProvider, useI18n, type LocaleId } from "@/lib/i18n";
import type { LiveEvents } from "@/lib/live-call/engine";

import { CallHostSlot, CallWidgetSlot } from "./CallSlots";
import { CallSettings } from "./CallSettings";
import { ChatView } from "./ChatView";
import { failedText, OrderCard, type Live } from "./LiveCallBar";
import { dropCall, fallBack, placeCall, switchAnswer, useActiveCall, type ActiveCall } from "@/lib/live-call/active";
import { callAudio } from "@/lib/live-call/warm-audio";

const fakes = vi.hoisted(() => ({ engines: [] as Array<{ events: LiveEvents; closed: boolean }>, sse: undefined as { onmessage: ((event: { data: string; lastEventId: string }) => void) | null } | undefined, puts: [] as unknown[], clips: [] as Array<{ src: string; paused: boolean; onended: (() => void) | null }> }));
vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));
vi.mock("@/lib/live-call/gemini", () => ({
  GeminiLive: class {
    events!: LiveEvents;
    closed = false;
    connect(_session: unknown, events: LiveEvents) { this.events = events; fakes.engines.push(this); }
    sendAudio() {}
    audioPaused() {}
    sendText() {}
    sendContext() {}
    sendToolResult() {}
    close() { this.closed = true; }
  },
}));
vi.mock("@/lib/live-call/audio", () => ({
  CallAudio: class {
    playing = false;
    onIdle = () => {};
    onStart = () => {};
    async capture() {}
    stopMic() {}
    play() {}
    endTurn() {}
    tune() {}
    flush() {}
    close() {}
    boop() {}
    heardShare() { return 1; }
    level() { return 0; }
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string) => ({
  id, threadId: `thread-${id}`, name, title: "", description: "", notifications: false,
  color: "iris", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [], hasMore: false,
}) as unknown as Bot;
const atlas = bot("atlas", "Atlas");
const juno = bot("juno", "Juno");
const CONFIG: { gemini: { configured: boolean }; liveCall: { voice: string; language: string }; features: { voiceCalls: boolean } } = { gemini: { configured: true }, features: { voiceCalls: true }, liveCall: { voice: "Aoede", language: "auto" } };

const posts: string[] = [];
const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  posts.push(path);
  if (path === "/api/config" && init?.method === "PUT") {
    const body = JSON.parse(String(init.body));
    fakes.puts.push(body);
    return Response.json({ ...CONFIG, liveCall: { ...CONFIG.liveCall, ...body.liveCall } });
  }
  if (path === "/api/config") return Response.json(CONFIG);
  if (path.endsWith("/call/token")) return Response.json({ callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" });
  if (path.endsWith("/messages")) return Response.json({ ok: true }, { status: 202 });
  if (path.startsWith("/api/bots?")) return Response.json({ bots: [atlas, juno], groups: [], computerControl: {} });
  return new Response("{}", { status: 404 });
};

function Selected() {
  const { state } = useStore();
  return createElement("output", { "data-selected": state.selectedId });
}

let root: Root;
let host: HTMLElement;
let changeLocale: (locale: LocaleId) => void;
function Locale() {
  changeLocale = useI18n().setPreference;
  return null;
}
const render = (chat: Bot | null) => act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null,
  createElement(Locale),
  chat ? createElement(ChatView, { bot: chat }) : null,
  createElement("aside", { "data-test-sidebar": true }, createElement(CallWidgetSlot as (props: object) => ReactNode, {})),
  createElement("section", { "data-test-settings": true }, createElement(CallSettings, { bot: juno })),
  createElement(CallHostSlot),
  createElement(Selected),
))));

async function mount(chat: Bot) {
  localStorage.setItem("wink.liveCall.intro", "1");
  vi.stubGlobal("EventSource", class { onmessage = null; constructor() { fakes.sse = this; } close() {} });
  vi.stubGlobal("fetch", vi.fn(fetchImpl));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("Audio", class {
    paused = true;
    onended: (() => void) | null = null;
    constructor(public src: string) { fakes.clips.push(this); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  });
  vi.stubGlobal("AudioContext", class { resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({}) } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(chat);
  await act(async () => fakes.sse!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:1" }), lastEventId: "qa:1" }));
  await vi.waitFor(() => expect(posts.some((path) => path.startsWith("/api/bots?"))).toBe(true));
  await act(async () => fakes.sse!.onmessage?.({ data: JSON.stringify({ kind: "config", cursor: "qa:2", ...CONFIG }), lastEventId: "qa:2" }));
}

const button = (scope: ParentNode, label: string) => scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const widget = () => host.querySelector<HTMLElement>("[data-test-sidebar] [data-call-widget]");
const settings = () => host.querySelector<HTMLElement>("[data-test-settings]")!;
const preview = (name: string) => button(settings(), `Play ${name}`) ?? button(settings(), `Stop ${name}`);
const pills = (label: string) => [...settings().querySelectorAll<HTMLElement>(`[role=radiogroup][aria-label="${label}"] [role=radio]`)];

async function call() {
  await act(async () => button(host, "Call Atlas")!.click());
  await vi.waitFor(() => expect(fakes.engines).toHaveLength(1));
  await act(async () => fakes.engines[0]!.events.ready());
  await vi.waitFor(() => expect(host.querySelector("[data-call-box]")).not.toBeNull());
  return fakes.engines[0]!;
}

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  posts.length = 0;
  fakes.engines.length = 0;
  fakes.puts.length = 0;
  fakes.sse = undefined;
  fakes.clips.length = 0;
  CONFIG.gemini.configured = true;
  Reflect.deleteProperty(navigator, "mediaDevices");
});

describe("call follows you", () => {
  it.each([true, false])("never mounts a trial approval card or timer (narrow %s)", async narrow => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const pending = { order: "Draft a reply", expiresAt: Date.now() + 30_000 };
    const state = { status: "listening" as const, muted: false, pending };
    const live: Live = {
      call: { state: () => state, subscribe: () => () => {}, resume() {}, end() {}, mute() {} },
      level: () => 0, trial: true,
    };
    await act(async () => root.render(createElement(OrderCard, { live, bot: atlas, narrow })));
    expect(host.querySelector("[data-live-call-order]")).toBeNull();
    expect(host.querySelector("button")).toBeNull();
  });

  it.each(["delete", "task", "access", "key"])("cuts a background call on %s and allows a fresh call", async loss => {
    await mount(atlas);
    const first = await call();
    await render(juno);
    const frame = <T extends { kind: string }>(event: T, cursor: string) => act(async () => {
      fakes.sse!.onmessage?.({ data: JSON.stringify({ ...event, cursor }), lastEventId: cursor });
    });
    await frame({ kind: "bot.deleted", botId: "other" }, "qa:3");
    expect(first.closed).toBe(false);
    await act(async () => first.events.heard("Check the report."));
    await frame(loss === "delete" ? { kind: "bot.deleted", botId: atlas.id }
      : loss === "task" ? { kind: "bot", bot: { ...atlas, threadId: "next" } }
      : loss === "key" ? { kind: "config", ...CONFIG, gemini: { configured: false } }
      : { kind: "config", ...CONFIG, features: { voiceCalls: false } }, "qa:4");
    expect(first.closed).toBe(true);
    await act(async () => first.events.turnDone());
    await frame({ kind: "config", ...CONFIG }, "qa:5");
    expect(posts.some(path => path.endsWith("/call/lines") || path.endsWith("/messages"))).toBe(false);
    expect(fakes.engines).toHaveLength(1);
    await act(async () => button(host, "Call Juno")!.click());
    await vi.waitFor(() => expect(fakes.engines).toHaveLength(2));
  });

  it("survives a chat switch and a room, with the widget only outside the call's chat", async () => {
    await mount(atlas);
    const engine = await call();
    expect(widget()).toBeNull();

    await render(juno);
    expect(engine.closed).toBe(false);
    expect(host.querySelector("[data-call-box]")).toBeNull();
    const shown = widget()!;
    expect(shown.textContent).toContain("Atlas");
    expect(shown.textContent).toMatch(/0:0\d/);
    expect(shown.querySelector("[data-call-dot]")).not.toBeNull();
    expect(button(shown, "Mute")).not.toBeNull();

    await render(null);
    expect(engine.closed).toBe(false);
    expect(widget()).not.toBeNull();

    await render(atlas);
    expect(engine.closed).toBe(false);
    expect(widget()).toBeNull();
    expect(host.querySelector("[data-call-box]")).not.toBeNull();
  });

  it.each([
    ["key", "OpenAI turned your key down. Gemini is answering.", "OpenAI가 키를 거절해서 Gemini가 받았어요."],
    ["credit", "Your OpenAI credit is used up. Gemini is answering.", "OpenAI 크레딧이 떨어져서 Gemini가 받았어요."],
    ["access", "OpenAI didn't answer. Gemini is.", "OpenAI가 응답이 없어 Gemini가 받았어요."],
    ["other", "OpenAI didn't answer. Gemini is.", "OpenAI가 응답이 없어 Gemini가 받았어요."],
  ] as const)("says why Gemini answers a call placed on OpenAI, in its chat and in the widget (%s)", async (why, en, ko) => {
    await mount(atlas);
    await act(async () => { fallBack(placeCall(atlas, callAudio(), undefined, undefined, undefined, true), false, why); });
    await vi.waitFor(() => expect(fakes.engines).toHaveLength(1));
    await act(async () => fakes.engines[0]!.events.ready());
    await vi.waitFor(() => expect(host.querySelector("[data-live-call]")?.textContent).toContain(en));
    await render(juno);
    expect(widget()!.textContent).toContain(en);
    await act(async () => changeLocale("ko"));
    expect(widget()!.textContent).toContain(ko);
    await act(async () => changeLocale("en"));
  });

  it("forgets why Gemini answered once the person picks who answers", async () => {
    let active: ActiveCall | null = null;
    const Probe = () => { active = useActiveCall(); return null; };
    await mount(atlas);
    await act(async () => root.render(createElement(Probe)));
    try {
      await act(async () => { fallBack(placeCall(atlas, callAudio(), undefined, undefined, undefined, true), false, "credit"); });
      expect(active!.tookOver).toBe("credit");
      // SAFETY: the test's own drop only revokes the audio handed over.
      await act(async () => { switchAnswer(active!, "bot", { audio: { revoke() {} } as NonNullable<ActiveCall["handoff"]>["audio"], muted: false }); });
      expect(active!.answer).toBe("bot");
      expect(active!.tookOver).toBeUndefined();
    } finally {
      await act(async () => dropCall(active!));
    }
  });

  it("names no other voice on a call placed on Gemini", async () => {
    await mount(atlas);
    await call();
    expect(host.querySelector("[data-live-call-took-over]")).toBeNull();
  });

  it("keeps talking through a chat switch and a voice change, and shows the saved voice", async () => {
    await mount(atlas);
    const engine = await call();
    await render(juno);
    await act(async () => pills("Voice")[1]!.click());
    await act(async () => fakes.sse!.onmessage?.({ data: JSON.stringify({ kind: "config", cursor: "qa:3", ...CONFIG, liveCall: { voice: "Alnilam", language: "auto" } }), lastEventId: "qa:3" }));
    expect(pills("Voice")[1]!.getAttribute("aria-checked")).toBe("true");
    expect(fakes.engines).toEqual([engine]);
    expect(engine.closed).toBe(false);
    expect(button(widget()!, "Mute")).not.toBeNull();
  });

  it("leaves only a dismissible notice when a call drops in another chat", async () => {
    await mount(atlas);
    const engine = await call();
    await render(juno);
    await act(async () => engine.events.closed(1006, ""));
    const shown = widget()!;
    expect(shown.querySelector("[role=alert]")?.textContent).toBe("Call failed: The call dropped");
    expect(shown.textContent).not.toMatch(/\d:\d\d/);
    expect(engine.closed).toBe(true);
    expect(button(shown, "End")).toBeNull();
    await act(async () => button(shown, "Dismiss")!.click());
    expect(widget()).toBeNull();
    await render(atlas);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("a dropped call shows the words it never sent beside the failure", async () => {
    await mount(atlas);
    const engine = await call();
    await render(juno);
    await act(async () => engine.events.heard("Fix the login bug."));
    await act(async () => engine.events.closed(1006, ""));
    expect(widget()!.querySelector("[role=alert]")?.textContent).toBe("Call failed: The call dropped. Not sent: Fix the login bug. (call ended)");
  });

  it("a reason that ends in a period gets no second one", () => {
    const notice = { kind: "notSent" as const, text: "Fix the login bug.", why: "call ended" };
    expect(failedText({ error: "Could not reach Google: fetch failed", notice }, "en")).toBe("Call failed: Couldn't reach Google. Check your internet and try again. Not sent: Fix the login bug. (call ended)");
    expect(failedText({ error: "The call dropped." }, "en")).toBe("Call failed: The call dropped");
  });

  it.each([
    ["Could not reach Google: fetch failed", ": Couldn't reach Google. Check your internet and try again", ": Google에 연결하지 못했어요. 인터넷을 확인한 뒤 다시 해 보세요"],
    ["Google refused the call token (400 INVALID_ARGUMENT): Request contains an invalid argument.", ": Google couldn't use these call settings", ": Google에서 이 통화 설정을 사용할 수 없어요"],
    ...["INVALID_ARGUMENT: provider configuration invalid", "call failed (500)", "AbortError: Timeout starting audio source", "Error: mic failed", "invalid room", ""].map((unknown) =>
      [unknown, ": Wink couldn't finish that. Try again", ": Wink가 작업을 마치지 못했어요. 다시 시도해 주세요"]),
    ["The call dropped", ": The call dropped", ": 중간에 연결이 끊겼어요"],
    ["The call is no longer available.", ": The call is no longer available", ": 이 통화는 더 이상 사용할 수 없어요"],
    ["The call went on elsewhere.", ": The call went on elsewhere", ": 다른 곳에서 통화가 이어졌어요"],
    ["Voice calls unavailable.", ": Voice calls unavailable", ": 음성 통화를 사용할 수 없어요"],
    ["no such bot", ": That bot isn't here anymore. It may have been deleted or moved", ": 그 봇은 이제 없어요. 삭제되거나 옮겨졌을 수 있어요"],
    ["OpenAI ended the call.", ": OpenAI ended the call", ": OpenAI가 통화를 끝냈어요"],
    ["OpenAI 음성 연결을 확인해 주세요.", ": Check the OpenAI voice connection", ": OpenAI 음성 연결을 확인해 주세요"],
  ])("says why a call failed in the app's language, never in a service's words: %s", (error, english, korean) => {
    expect(failedText({ error }, "en")).toBe(`Call failed${english}`);
    expect(failedText({ error }, "ko")).toBe(`통화 실패${korean}`);
  });

  it("opens the call's chat from the widget and hangs up from it", async () => {
    await mount(atlas);
    const engine = await call();
    await render(juno);
    await act(async () => button(widget()!, "Back to the call with Atlas")!.click());
    expect(host.querySelector("[data-selected]")!.getAttribute("data-selected")).toBe("atlas");
    await act(async () => button(widget()!, "End")!.click());
    await vi.waitFor(() => expect(widget()).toBeNull());
    expect(engine.closed).toBe(true);
    expect(button(host, "Call Juno")).not.toBeNull();
  });

  it("keeps the normal Call and Send in another chat during a call", async () => {
    await mount(atlas);
    await call();
    await render(juno);
    const frame = () => host.querySelector<HTMLElement>("[data-orbit-composer-frame]")!;
    const corner = () => [...frame().querySelectorAll("button")].at(-1)!;
    expect(corner().getAttribute("aria-label")).toBe("Call Juno");
    expect(button(frame(), "End")).toBeNull();
    const input = host.querySelector<HTMLTextAreaElement>("textarea[data-orbit-composer]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "hi");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(corner().getAttribute("aria-label")).toBe("Send message");
  });

  it("switches to another bot's call once the switch is confirmed", async () => {
    await mount(atlas);
    const first = await call();
    await render(juno);
    await act(async () => button(host, "Call Juno")!.click());
    expect(fakes.engines).toHaveLength(1);
    expect(first.closed).toBe(false);
    const confirm = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((btn) => btn.textContent === "Switch call");
      expect(found).toBeTruthy();
      return found!;
    });
    await act(async () => confirm.click());
    await vi.waitFor(() => expect(fakes.engines).toHaveLength(2));
    expect(first.closed).toBe(true);
    await act(async () => fakes.engines[1]!.events.ready());
    await vi.waitFor(() => expect(host.querySelector("[data-call-box]")).not.toBeNull());
    expect(fakes.engines[1]!.closed).toBe(false);
  });

  it("answers the order from the widget in another chat", async () => {
    await mount(atlas);
    const engine = await call();
    await render(juno);
    await act(async () => engine.events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login page bug." } }]));
    const order = widget()!.querySelector<HTMLElement>("[data-live-call-order]")!;
    expect([...order.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Ask Atlas to do this?", "Fix the login page bug."]);
    await act(async () => [...order.querySelectorAll("button")].find((b) => b.textContent === "Yes")!.click());
    await vi.waitFor(() => expect(posts).toContain("/api/bots/atlas/messages"));
  });

  it("shows a Not sent notice in the widget", async () => {
    await mount(atlas);
    const engine = await call();
    await render(juno);
    await act(async () => engine.events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login page bug." } }]));
    await act(async () => [...widget()!.querySelectorAll("button")].find((b) => b.textContent === "No")!.click());
    expect(widget()!.querySelector("[data-live-call-notice=notSent]")?.textContent).toBe("Not sent: Fix the login page bug. (declined)");
  });

  it("calls on a plain click and right-click on Call opens nothing", async () => {
    await mount(atlas);
    const right = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => button(host, "Call Atlas")!.dispatchEvent(right));
    expect(right.defaultPrevented).toBe(false);
    expect(document.querySelector("[data-call-settings-menu]")).toBeNull();
    expect(fakes.engines).toHaveLength(0);
    await call();
  });
});

describe("call voice menu", () => {
  it("labels the voices in Korean", async () => {
    await mount(atlas);
    await act(async () => changeLocale("ko"));
    try {
      await render(atlas);
      const text = settings().textContent!;
      for (const word of ["Jenn", "Eddie", "아델"]) expect(text).toContain(word);
      await act(async () => button(settings(), "Jenn 들어보기")!.click());
      expect(fakes.clips.map((clip) => clip.src)).toEqual(["/voice-preview/Aoede-ko.mp3"]);
      await act(async () => button(settings(), "아델 들어보기")!.click());
      expect(fakes.clips.map((clip) => clip.src)).toEqual(["/voice-preview/Aoede-ko.mp3", "/voice-preview/Erinome-ko.mp3"]);
    } finally {
      await act(async () => changeLocale("en"));
    }
  });

  it("labels the composer call button in Korean", async () => {
    await mount(atlas);
    await act(async () => changeLocale("ko"));
    try {
      await render(atlas);
      const frame = host.querySelector<HTMLElement>("[data-orbit-composer-frame]")!;
      expect(button(host, "Atlas 통화 시작")).toBeNull();
      await act(async () => button(frame, "Atlas에게 전화")!.click());
      await vi.waitFor(() => expect(fakes.engines).toHaveLength(1));
      await act(async () => fakes.engines[0]!.events.ready());
      await vi.waitFor(() => expect(button(frame, "종료")).not.toBeNull());
      expect(button(host, "Atlas 통화 끊기")).toBeNull();
    } finally {
      await act(async () => changeLocale("en"));
    }
  });

  it("previews without selecting, one clip at a time, loading none until asked", async () => {
    await mount(atlas);
    expect(fakes.clips).toHaveLength(0);
    await act(async () => preview("Eddie")!.click());
    expect(fakes.puts).toEqual([]);
    expect(pills("Voice")[0]!.getAttribute("aria-checked")).toBe("true");
    expect(fakes.clips.map((clip) => [clip.src, clip.paused])).toEqual([["/voice-preview/Alnilam-en.mp3", false]]);
    expect(preview("Eddie")!.getAttribute("aria-label")).toBe("Stop Eddie");
    await act(async () => preview("Jenn")!.click());
    expect(fakes.clips.map((clip) => clip.paused)).toEqual([true, false]);
    expect(preview("Eddie")!.getAttribute("aria-label")).toBe("Play Eddie");
    await act(async () => fakes.clips[1]!.onended?.());
    expect(preview("Jenn")!.getAttribute("aria-label")).toBe("Play Jenn");
    await act(async () => preview("Jenn")!.click());
    await act(async () => root.render(createElement(StoreProvider, null)));
    expect(fakes.clips.at(-1)!.paused).toBe(true);
  });

  it("plays with no Gemini key", async () => {
    CONFIG.gemini.configured = false;
    await mount(atlas);
    await act(async () => preview("Jenn")!.click());
    expect(fakes.clips.map((clip) => [clip.src, clip.paused])).toEqual([["/voice-preview/Aoede-en.mp3", false]]);
  });

  it("stops and hides the preview during a live call", async () => {
    await mount(atlas);
    await act(async () => preview("Jenn")!.click());
    await call();
    expect(fakes.clips[0]!.paused).toBe(true);
    expect(preview("Jenn")).toBeNull();
    expect(preview("Eddie")).toBeNull();
  });
});
