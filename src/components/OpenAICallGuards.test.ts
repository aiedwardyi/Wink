// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot, Message } from "@/state/store";
import type * as Active from "@/lib/live-call/active";

type TestStore = { config: { features?: { voiceCalls: boolean }; liveCall?: { openaiTrial: boolean; answer?: string } }; placed: Parameters<typeof Active.placeCall>[]; call?: Active.ActiveCall };
const store = vi.hoisted((): TestStore => ({ config: {}, placed: [] }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- The store's network and streams are not what these tests check.
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStoreSelect: (select: (state: unknown) => unknown) => select({ bots: [], groups: [] }),
  useStore: () => ({ state: { bots: [], config: store.config }, dispatch: () => {} }),
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Only watches what the Call button asks for; the real call is placed.
vi.mock("@/lib/live-call/active", async (importOriginal) => {
  const real = await importOriginal<typeof Active>();
  return { ...real, placeCall: (...args: Parameters<typeof real.placeCall>) => { store.placed.push(args); return store.call = real.placeCall(...args); } };
});

import { dropCall, placeCall } from "@/lib/live-call/active";
import { callAudio } from "@/lib/live-call/warm-audio";
import { OpenAICall } from "@/lib/live-call/openai";
import { useCallControls } from "./CallControls";
import { OpenAILiveSession } from "./OpenAILiveSession";

const bot: Bot = {
  id: "bot-1", threadId: "thread-1", name: "Atlas", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
};
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
const room = { id: "room-1", kind: "host", name: "Sample group" } as const;
let root: ReturnType<typeof createRoot> | undefined;

function sound() {
  vi.stubGlobal("AudioContext", class {
    resume = async () => {};
    close = async () => {};
    createAnalyser = () => ({ fftSize: 16, getFloatTimeDomainData: vi.fn() });
    createMediaStreamSource = () => ({ connect: vi.fn() });
  });
  vi.stubGlobal("Audio", class extends EventTarget { play = async () => {}; pause = vi.fn(); });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  if (store.call) dropCall(store.call);
  store.placed.length = 0;
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

const draw = async (element: ReturnType<typeof createElement>) => {
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(element));
};

it.each([["a one-to-one call", undefined, undefined, true], ["a group call", undefined, room, undefined], ["a Same bot call", "bot", undefined, undefined]] as const)("the Call button asks for OpenAI only in a one-to-one call (%s)", async (_, answer, where, openai) => {
  sound();
  store.config = { features: { voiceCalls: true }, liveCall: { openaiTrial: true, answer } };
  let start: (() => void) | undefined;
  await draw(createElement(function Button() { start = useCallControls(bot, false, where).composer.onCall; return null; }));
  await act(async () => start!());
  expect(store.placed).toHaveLength(1);
  expect(store.placed[0]![5]).toBe(openai);
});

it("a call stays off OpenAI in a group, with Same bot and when the bot rang, even when asked for", () => {
  sound();
  const place = (...rest: [string?, typeof room?, "bot"?]) => {
    const call = placeCall(bot, callAudio(), rest[0], rest[1], rest[2], true);
    dropCall(call);
    return call.openaiTrial;
  };
  expect(place()).toBe(true);
  expect(place("A question")).toBeUndefined();
  expect(place(undefined, room)).toBeUndefined();
  expect(place(undefined, undefined, "bot")).toBeUndefined();
});

it.each([true, false])("closing the tab ends the call here and at OpenAI, said again once the network is back (network: %s)", async network => {
  sound();
  store.config = { features: { voiceCalls: true }, liveCall: { openaiTrial: true } };
  const track = { stop: vi.fn(), addEventListener: vi.fn(), enabled: true };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }) } });
  const sent: string[] = [];
  const channel = { readyState: "open", send: (data: string) => sent.push(JSON.parse(data).type), close: vi.fn(), onmessage: vi.fn<(event: { data: string }) => void>() };
  const connected = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    createDataChannel = () => channel;
    addTrack = vi.fn();
    iceGatheringState = "complete";
    localDescription = { sdp: "offer" };
    createOffer = async () => this.localDescription;
    setLocalDescription = vi.fn();
    setRemoteDescription = connected;
    close = vi.fn();
  });
  const requests: { path: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    requests.push({ path, init });
    if (!network && path.endsWith("/call/openai/end") && requests.filter(request => request.path === path).length === 1) throw new TypeError("offline");
    return Response.json({ sdp: "answer" });
  });
  const active = placeCall(bot, callAudio(), undefined, undefined, undefined, true);
  await draw(createElement(OpenAILiveSession, { active, bot }));
  await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
  await act(async () => channel.onmessage({ data: JSON.stringify({ type: "session.started", event_id: "e1" }) }));
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(track.stop).toHaveBeenCalled();
  expect(sent.at(-1)).toBe("session.close");
  const offer = requests.find(({ path }) => path.endsWith("/call/openai"))!;
  const ends = () => requests.filter(({ path }) => path.endsWith("/call/openai/end"));
  expect(ends()).toHaveLength(1);
  const record = requests.find(({ path }) => path.endsWith("/call/end"))!;
  expect(JSON.parse(String(record.init!.body)).hungUp).toBe(false);
  for (let i = 0; i < 2; i++) await act(async () => window.dispatchEvent(new Event("online")));
  expect(ends()).toHaveLength(network ? 1 : 2);
  const end = ends().at(-1)!;
  expect(end.init).toMatchObject({ method: "POST", keepalive: true });
  expect(JSON.parse(String(end.init!.body)).callId).toBe(JSON.parse(String(offer.init!.body)).callId);
});

it("an answer missing after a gap is only read from the version of the chat on the screen", async () => {
  sound();
  const row = (id: string, parentId: string | null, text = id): Message => ({ id, parentId, role: "bot", kind: "text", text, at: 1 });
  const page = [row("ask", null), row("left", "ask"), row("shown", "ask"), row("late", "shown"), row("left on", "left")];
  vi.stubGlobal("fetch", async () => Response.json({ messages: page, hasMore: false }));
  const observe = vi.spyOn(OpenAICall.prototype, "observe");
  vi.spyOn(OpenAICall.prototype, "start").mockResolvedValue();
  const active = placeCall(bot, callAudio(), undefined, undefined, undefined, true);
  await draw(createElement(OpenAILiveSession, { active, bot: { ...bot, messages: page, activeLeafId: "left" } }));
  await act(async () => root!.render(createElement(OpenAILiveSession, { active, bot: { ...bot, messages: page, activeLeafId: "shown" } })));
  const { setup }: { setup: { rows: () => Promise<Message[]> } } = Object(observe.mock.contexts[0]);
  expect((await setup.rows()).map(({ id }) => id)).toEqual(["ask", "shown", "late"]);
  await act(async () => root!.render(createElement(OpenAILiveSession, { active, bot: { ...bot, messages: page, activeLeafId: "elsewhere" } })));
  expect(await setup.rows()).toEqual([]);
  vi.restoreAllMocks();
});
