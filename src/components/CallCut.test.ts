// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { completedVoiceAnswer } from "../../server/testing/voice-answer";
import { StoreProvider, useStoreSelect, type Bot } from "@/state/store";
import { answerCall, answerOnThread, claimCall, dropCall, endTaken, placeCall, useActiveCall, useCallNote, useEndCallUnlessAllowed } from "@/lib/live-call/active";

import { callAudio } from "@/lib/live-call/warm-audio";
import { CallHostSlot } from "./CallSlots";
import { ChatView } from "./ChatView";
import { post } from "./LiveCallBar";

// oxlint-disable-next-line anti-slop/no-module-mocking -- Markdown highlighting is not what this test checks.
vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// SAFETY: a fixture with the Bot fields the chat reads; the rest stay unset.
const atlas = {
  id: "atlas", threadId: "thread-atlas", name: "Atlas", title: "", description: "", notifications: false,
  color: "iris", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [], hasMore: false,
} as unknown as Bot;
const beta = {
  id: "beta", threadId: "thread-beta", name: "Beta", title: "", description: "", notifications: false,
  color: "mint", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [], hasMore: false,
} as unknown as Bot;

let mountedChat: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => mountedChat?.unmount());
  mountedChat = undefined;
  vi.restoreAllMocks();
  posts.length = 0;
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
  document.body.innerHTML = "";
});

const posts: string[] = [];
let sse: { onmessage: ((event: { data: string; lastEventId: string }) => void) | null } | undefined;

async function mount(voiceCalls: boolean, openaiTrial = false) {
  vi.stubGlobal("EventSource", class { onmessage = null; constructor() { sse = this; } close() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    posts.push(path);
    if (path === "/api/instances") return Response.json({ instances: [] });
    if (path === "/api/routines") return Response.json({ routines: [], runs: [] });
    if (path === "/api/config") return Response.json({ gemini: { configured: true }, features: { voiceCalls }, liveCall: { openaiTrial } });
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [atlas], groups: [], computerControl: {} });
    return new Response("{}", { status: 404 });
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("AudioContext", class { resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({}) } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mountedChat = root;
  let hydrated = false;
  function Chat() {
    hydrated = useStoreSelect((state) => state.hydrated);
    return createElement(ChatView, { bot: atlas });
  }
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Chat), createElement(CallHostSlot))));
  await act(async () => sse!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:0" }), lastEventId: "qa:0" }));
  await vi.waitFor(() => expect(hydrated).toBe(true));
  await act(async () => sse!.onmessage?.({ data: JSON.stringify({ kind: "config", cursor: "qa:1", gemini: { configured: true }, features: { voiceCalls }, liveCall: { openaiTrial } }), lastEventId: "qa:1" }));
  return host;
}

it("starts a team member's OpenAI call on the tap, without another question", async () => {
  const host = await mount(true, true);
  const mic = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(() => new Promise(() => {}));
  const button = await vi.waitFor(() => {
    const call = host.querySelector<HTMLButtonElement>('button[aria-label="Call Atlas"]');
    expect(call).toBeTruthy();
    return call!;
  });
  expect(mic).not.toHaveBeenCalled();
  await act(async () => {
    button.click();
    await import("./OpenAILiveSession");
  });
  await vi.waitFor(() => expect(mic).toHaveBeenCalledOnce());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  // Nothing goes out before the microphone is allowed.
  expect(posts.filter((path) => path.includes("/call/"))).toEqual([]);
});

it.each([[502, true], [502, false], [409, true]] as const)("a refused OpenAI call goes to the voice this PC had (status %s, Gemini key %s)", async (status, gemini) => {
  localStorage.removeItem("wink.liveCall.intro");
  const host = await mount(true, true);
  const track = { stop: vi.fn(), addEventListener: vi.fn(), enabled: true };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] })),
  } });
  const close = vi.fn(async () => {});
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1, setTargetAtTime: vi.fn() }, fftSize: 16, getFloatTimeDomainData: vi.fn(), stream: { getTracks: () => [] } });
  vi.stubGlobal("AudioContext", class {
    resume = async () => {};
    close = close;
    createAnalyser = node;
    createGain = node;
    createMediaStreamDestination = node;
    createMediaStreamSource = node;
  });
  vi.stubGlobal("Audio", class extends EventTarget { play = async () => {}; pause = vi.fn(); });
  vi.stubGlobal("RTCPeerConnection", class {
    createDataChannel = () => ({ close: vi.fn() });
    addTrack = vi.fn();
    iceGatheringState = "complete";
    localDescription = { sdp: "offer" };
    createOffer = async () => this.localDescription;
    setLocalDescription = vi.fn();
    close = vi.fn();
  });
  const mountedFetch = globalThis.fetch;
  let token = "";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/call/token")) token = String(init?.body);
    if (!String(input).endsWith("/call/openai")) return mountedFetch(input, init);
    posts.push(String(input));
    return Response.json({ error: "Voice session unavailable", why: "key" }, { status });
  });
  await act(async () => sse!.onmessage?.({ data: JSON.stringify({ kind: "config", cursor: "qa:2", gemini: { configured: gemini }, features: { voiceCalls: true }, liveCall: { openaiTrial: true } }), lastEventId: "qa:2" }));
  const button = await vi.waitFor(() => {
    const entry = host.querySelector<HTMLButtonElement>('button[aria-label="Call Atlas"]');
    expect(entry).not.toBeNull();
    return entry!;
  });
  await act(async () => {
    button.click();
    await import("./OpenAILiveSession");
  });
  await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
  if (gemini && status === 502) {
    const start = await vi.waitFor(() => {
      expect(document.querySelector("[data-call-intro]")).not.toBeNull();
      return Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Start call")!;
    });
    expect(close).not.toHaveBeenCalled();
    await act(async () => start.click());
    await vi.waitFor(() => expect(posts.filter(path => path.includes("/call/")).map(path => path.split("/").at(-1))).toEqual(["openai", "end", "token"]));
    expect(JSON.parse(token).tookOver).toBe("key");
  } else {
    await vi.waitFor(() => expect(document.body.textContent).toContain("Check the OpenAI voice connection"));
    expect(document.querySelector("[data-call-intro]")).toBeNull();
    expect(posts.filter(path => path.includes("/call/")).map(path => path.split("/").at(-1))).toEqual(["openai", "end"]);
  }
});

it.each(["bot", "thread", "team", "trial"])("ends a starting trial on loss of the %s", async (loss) => {
  const host = await mount(true, true);
  const stop = vi.fn();
  let grant = () => {};
  const permission = new Promise<void>(resolve => { grant = resolve; });
  const mic = vi.fn(async () => {
    await permission;
    return { getTracks: () => [{ stop }] };
  });
  Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: mic });
  const sound = callAudio();
  const close = vi.spyOn(sound.ctx, "close");
  await act(async () => {
    placeCall(atlas, sound, undefined, undefined, undefined, true);
    await import("./OpenAILiveSession");
  });
  await vi.waitFor(() => expect(mic).toHaveBeenCalledOnce());
  const frame = loss === "bot" ? { kind: "bot.deleted", botId: atlas.id }
    : loss === "thread" ? { kind: "bot", bot: { ...atlas, threadId: "new" } }
    : { kind: "config", features: { voiceCalls: loss !== "team" }, liveCall: { openaiTrial: loss !== "trial" } };
  await act(async () => sse!.onmessage?.({ data: JSON.stringify({ ...frame, cursor: "qa:2" }), lastEventId: "qa:2" }));
  expect(close).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(host.querySelector("[data-call-box]")).toBeNull());
  await act(async () => grant());
  expect(stop).toHaveBeenCalledOnce();
  expect(posts.some(path => path.includes("/call/"))).toBe(false);
});

it.each(["idle first", "proof first", "late row", "access lost", "edit before proof", "edit after proof", "two proofs"])("routes the completed answer to the automatic delegation (%s)", async mode => {
  const host = await mount(true, true);
  const sent: string[] = [];
  const channel = {
    readyState: "open", send: (data: string) => sent.push(data), close: vi.fn(),
    onmessage: vi.fn<(e: { data: string }) => void>(),
  };
  const track = { stop: vi.fn(), addEventListener: vi.fn() };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
  } });
  vi.stubGlobal("AudioContext", class {
    resume = async () => {};
    close = async () => {};
    createAnalyser = () => ({ fftSize: 16, getFloatTimeDomainData: vi.fn() });
    createMediaStreamSource = () => ({ connect: vi.fn() });
  });
  vi.stubGlobal("Audio", class extends EventTarget { play = async () => {}; pause = vi.fn(); });
  const ready = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    createDataChannel = () => channel;
    addTrack = vi.fn();
    iceGatheringState = "complete";
    localDescription = { sdp: "offer" };
    createOffer = async () => this.localDescription;
    setLocalDescription = vi.fn();
    setRemoteDescription = ready;
    close = vi.fn();
  });
  const { threadId, id: botId } = atlas;
  const requests: string[] = [];
  const saved: object[] = [];
  const mountedFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/call/openai")) return Response.json({ sdp: "answer" });
    if (String(input).endsWith("/messages?limit=200")) return Response.json({ messages: saved });
    if (!String(input).endsWith("/messages")) return mountedFetch(input, init);
    requests.push(String(init?.body));
    return Response.json({ ok: true, threadId }, { status: 202 });
  });
  const call = await act(async () => placeCall(atlas, callAudio(), undefined, undefined, undefined, true));
  try {
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    const emit = (type: string, data = {}) => channel.onmessage({ data: JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }) });
    await act(async () => {
      emit("session.started");
      emit("session.input_transcript.delta", { delta: "Check sample A", start_ms: 1, end_ms: 420 });
      emit("session.delegation.created", { delegation: { id: "work" }, offset_ms: 500 });
    });
    expect(host.querySelector("[data-live-call-order]")).toBeNull();
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 2000 });
    const request = JSON.parse(requests[0]!);
    const ask = { ...request, id: "ask", role: "user", kind: "text", parentId: null, at: 1 };
    const reply = { id: "reply", role: "bot", kind: "text", text: "아니요. 17%는 추정치입니다.", at: 2,
      parentId: ask.id, replySource: "final_answer", replyTurnId: "turn" } as const;
    const proof = completedVoiceAnswer(botId, ask, reply);
    saved.push(ask, reply);
    let seq = 1;
    const frame = <T extends { kind: string }>(value: T) => act(async () => {
      const cursor = "qa:" + ++seq;
      sse!.onmessage?.({ data: JSON.stringify({ ...value, cursor }), lastEventId: cursor });
    });
    const busy = (busy: boolean) => frame({ kind: "bot", bot: { id: botId, threadId, busy } });
    const patch = () => frame({ kind: "message.patch", threadId, message: { ...reply, text: "Synthetic replacement" } });
    const commentary = () => sent.map(raw => JSON.parse(raw)).filter(e => e.type === "session.commentary.append" && !e.content.startsWith("The request was passed on"));
    if (mode !== "late row") await busy(true);
    await frame({ kind: "message", threadId, message: ask });
    if (mode === "late row") await frame(proof);
    await frame({ kind: "message", threadId, message: { ...reply, voiceAnswer: proof } });
    await frame({ kind: "runtime", event: { type: "turn.completed", threadId, turnId: "turn", ok: true } });
    if (mode === "idle first") await busy(false);
    if (mode !== "late row") {
      await frame({ ...proof, botId: "someone-else" });
      expect(sent.join("")).not.toContain(reply.text);
      if (mode === "edit before proof") await patch();
      await frame(proof);
      if (mode === "edit after proof") await patch();
    }
    const expected = [{ delegation_id: "work", content: JSON.stringify({ answer: reply.text }) }];
    if (mode === "two proofs") {
      await act(async () => {
        emit("session.input_transcript.delta", { delta: "Check the next sample", start_ms: 600, end_ms: 880 });
        emit("session.delegation.created", { delegation: { id: "second" }, offset_ms: 1000 });
      });
      await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 2000 });
      const next = { ...ask, ...JSON.parse(requests[1]!), id: "next", parentId: reply.id, at: 3 };
      const last = { ...reply, id: "last", parentId: next.id, at: 4, replyTurnId: "second", text: "Sample B" };
      await frame({ kind: "message", threadId, message: next });
      await frame({ kind: "message", threadId, message: last });
      await frame(completedVoiceAnswer(botId, next, last));
      expected.push({ delegation_id: "second", content: JSON.stringify({ answer: last.text }) });
    }
    if (mode !== "idle first" && mode !== "late row") {
      expect(sent.join("")).not.toContain(reply.text);
      expect(commentary()).toEqual([]);
      if (mode === "access lost") await frame({ kind: "config", features: { voiceCalls: false }, liveCall: { openaiTrial: false } });
      await busy(false);
    }
    if (mode === "proof first" || mode === "access lost") await frame(proof);
    if (mode === "access lost" || mode.startsWith("edit")) {
      // An answer that changed is not read. The call still hears once that a reply is in the chat.
      if (mode !== "access lost") await vi.waitFor(() => expect(commentary()).toHaveLength(1));
      expect(commentary().map(e => e.content)).toEqual(mode === "access lost" ? [] : [expect.stringContaining("There is a reply")]);
      expect(sent.join("")).not.toContain(reply.text);
      expect(sent.join("")).not.toContain("Synthetic replacement");
    } else {
      await vi.waitFor(() => expect(commentary()).toEqual(expected.map(answer => ({
        type: "session.commentary.append", event_id: expect.any(String), ...answer,
      }))));
    }
  } finally {
    await act(async () => dropCall(call));
  }
});

it("a team PC renders the Call entry point", async () => {
  const host = await mount(true);
  expect(host.querySelector("[data-orbit-composer-frame]")).not.toBeNull();
  await vi.waitFor(() => expect(host.querySelector('button[aria-label="Call Atlas"]')).not.toBeNull());
});

it("never falls through to Gemini if the mic is blocked", async () => {
  const host = await mount(true, true);
  const denied = new Error("no permission");
  denied.name = "NotAllowedError";
  const mic = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockRejectedValue(denied);
  const button = await vi.waitFor(() => {
    const entry = host.querySelector<HTMLButtonElement>('button[aria-label="Call Atlas"]');
    expect(entry).not.toBeNull();
    return entry!;
  });
  await act(async () => {
    button.click();
    await import("./OpenAILiveSession");
  });
  await vi.waitFor(() => expect(mic).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Microphone is off for Wink"));
  expect(posts.filter((path) => path.includes("/call/"))).toEqual(["/api/bots/atlas/call/end"]);
});

it.each([false, true])("calls stay team-only even with the trial configured (%s)", async (trial) => {
  const host = await mount(false, trial);
  expect(host.querySelector("[data-orbit-composer-frame]")).not.toBeNull();
  expect(host.querySelector('button[aria-label="Call Atlas"]')).toBeNull();
  expect(host.querySelector('button[aria-label="Call settings"]')).toBeNull();
  expect(host.querySelector("[data-call-box], [data-live-call-bar]")).toBeNull();
});

it("a tapped call push opens the chat without placing a call on a non-team PC", () => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({}) } });
  vi.stubGlobal("AudioContext", class { state = "running"; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  const placed = answerCall(atlas, "Sign in to Claude", false);
  if (placed) dropCall(placed);
  expect(placed).toBeNull();
});

it("a tapped call push still rings once the PC reports it is a team member", () => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({}) } });
  vi.stubGlobal("AudioContext", class { state = "running"; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  const bots = [{ ...atlas, threadId: "t1" }];
  expect(answerOnThread(bots, undefined, { botId: "atlas", threadId: "t1", opener: "Sign in to Claude" })).toBeNull();
  const placed = answerOnThread(bots, true);
  if (placed) dropCall(placed);
  expect(placed).not.toBeNull();
});

it.each(["it runs", "it lost its line"])("a call ends as on End, with no error, once the person talks on another device (%s)", async (when) => {
  const host = await mount(true, true);
  const track = { stop: vi.fn(), addEventListener: vi.fn() };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
  } });
  vi.stubGlobal("AudioContext", class {
    resume = async () => {};
    close = async () => {};
    createAnalyser = () => ({ fftSize: 16, getFloatTimeDomainData: vi.fn() });
    createMediaStreamSource = () => ({ connect: vi.fn() });
  });
  vi.stubGlobal("Audio", class extends EventTarget { play = async () => {}; pause = vi.fn(); });
  const channel = { readyState: "open", send: vi.fn(), close: vi.fn(), onmessage: vi.fn<(e: { data: string }) => void>(), onclose: vi.fn() };
  const ready = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    createDataChannel = () => channel;
    addTrack = vi.fn();
    iceGatheringState = "complete";
    localDescription = { sdp: "offer" };
    createOffer = async () => this.localDescription;
    setLocalDescription = vi.fn();
    setRemoteDescription = ready;
    close = vi.fn();
  });
  let callId = "";
  const mountedFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/call/openai")) return mountedFetch(input, init);
    callId = JSON.parse(String(init?.body)).callId;
    return Response.json({ sdp: "answer" });
  });
  const call = await act(async () => placeCall(atlas, callAudio(), undefined, undefined, undefined, true));
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
  await act(async () => channel.onmessage({ data: JSON.stringify({ type: "session.started", event_id: "e1" }) }));
  let seq = 1;
  const frame = (value: object) => act(async () => {
    const cursor = "qa:" + ++seq;
    sse!.onmessage?.({ data: JSON.stringify({ ...value, cursor }), lastEventId: cursor });
  });
  const failed = () => host.querySelector('p[role="alert"]');
  try {
    if (when === "it lost its line") {
      await frame({ kind: "config", gemini: { configured: false }, features: { voiceCalls: true }, liveCall: { openaiTrial: true } });
      await act(async () => channel.onclose());
      expect(failed()).not.toBeNull();
    } else {
      await frame({ kind: "voice.taken", callId: "c-someoneelse0" });
      expect(track.stop).not.toHaveBeenCalled();
    }
    await frame({ kind: "voice.taken", callId });
    await vi.waitFor(() => expect(host.querySelector("[data-call-box]")).toBeNull());
    expect(track.stop).toHaveBeenCalled();
    expect(failed()).toBeNull();
  } finally {
    await act(async () => dropCall(call));
  }
});

it.each([undefined, true] as const)("hangs up a live call when the PC stops being a team member (trial %s)", async (trial) => {
  vi.stubGlobal("AudioContext", class { state = "running"; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  let live: unknown = null;
  function Probe({ voiceCalls }: { voiceCalls: boolean }) {
    const active = useActiveCall();
    useEndCallUnlessAllowed(active, voiceCalls);
    live = active;
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe, { voiceCalls: true })));
  const sound = callAudio();
  const close = vi.spyOn(sound.ctx, "close");
  await act(async () => { placeCall(atlas, sound, undefined, undefined, undefined, trial); });
  expect(live).not.toBeNull();
  await act(async () => root.render(createElement(Probe, { voiceCalls: false })));
  expect(live).toBeNull();
  expect(close).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});

it("confirms before another chat's Call button replaces a live call", async () => {
  vi.stubGlobal("EventSource", class { onmessage = null; constructor() { sse = this; } close() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    posts.push(path);
    if (path === "/api/config") return Response.json({ gemini: { configured: true }, features: { voiceCalls: true } });
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [atlas, beta], groups: [], computerControl: {} });
    return new Response("{}", { status: 404 });
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("AudioContext", class { state = "running"; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({}) } });

  const activeRef: { current: ReturnType<typeof useActiveCall> } = { current: null };
  function ActiveSpy() {
    activeRef.current = useActiveCall();
    return null;
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const first = placeCall(atlas, callAudio());
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(ChatView, { bot: beta }), createElement(ActiveSpy))));
    await act(async () => sse!.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:0" }), lastEventId: "qa:0" }));
    await vi.waitFor(() => expect(posts.some((path) => path.startsWith("/api/bots?"))).toBe(true));
    await act(async () => sse!.onmessage?.({ data: JSON.stringify({ kind: "config", cursor: "qa:1", gemini: { configured: true }, features: { voiceCalls: true } }), lastEventId: "qa:1" }));

    const callButton = await vi.waitFor(() => {
      const btn = host.querySelector<HTMLButtonElement>('button[aria-label="Call Beta"]');
      expect(btn).not.toBeNull();
      return btn!;
    });

    await act(async () => { callButton.click(); });
    expect(activeRef.current?.botId).toBe("atlas");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain("Atlas");
    expect(dialog!.textContent).toContain("Beta");

    const cancel = [...dialog!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === "Cancel")!;
    await act(async () => { cancel.click(); });
    expect(activeRef.current?.botId).toBe("atlas");

    await act(async () => { callButton.click(); });
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((btn) => btn.textContent === "Switch call")!;
    await act(async () => { confirm.click(); });
    expect(activeRef.current?.botId).toBe("beta");
  } finally {
    if (activeRef.current) dropCall(activeRef.current);
    dropCall(first);
    await act(async () => root.unmount());
  }
});

it("shows the words an OpenAI call could not send", async () => {
  vi.stubGlobal("AudioContext", class { state = "running"; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  let shown: ReturnType<typeof useCallNote> = null;
  function Note() { shown = useCallNote(atlas); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Note)));
  // SAFETY: a call that is only dropped touches no more of its sound.
  const placed = placeCall(atlas, { ctx: new AudioContext(), voice: new Audio() } as never, undefined, undefined, undefined, true);
  const notice = { kind: "notSent" as const, text: "Call the bank" };
  await act(async () => dropCall(placed, { status: "failed", muted: false, error: "OpenAI ended the call.", notice }));
  expect(shown).toMatchObject({ error: "OpenAI ended the call.", notice });
  await act(async () => root.unmount());
});

it("tells the server with the next call which one ended here, unless that went on elsewhere", async () => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return Response.json({}); }));
  const call = (callId: string) => {
    // SAFETY: a call that is only dropped touches no more of its sound.
    const active = placeCall(atlas, { ctx: { close: async () => {} }, voice: new Audio() } as never);
    claimCall(active, { callId, revoke() {}, takenOver() {} });
    return active;
  };
  dropCall(call("c-hungup"));
  await post("/api/bots/atlas/call/token", {});
  const taken = call("c-taken");
  endTaken(taken);
  dropCall(taken);
  await post("/api/bots/atlas/call/openai", { sdp: "offer" });
  const replaced = call("c-replaced");
  dropCall(call("c-next"));
  dropCall(replaced);
  await post("/api/bots/atlas/call/end", {});
  await post("/api/bots/atlas/call/token", {});
  expect(bodies.map((body) => body.ended)).toEqual(["c-hungup", "c-hungup", undefined, "c-next"]);
});

it("lets the last words of a call outlive the page while they are small enough", async () => {
  const sent: (boolean | undefined)[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { sent.push(init.keepalive); return Response.json({}); }));
  await post("/api/bots/atlas/call/lines", { recordOnly: true, lines: ["short"], ms: undefined });
  await post("/api/bots/atlas/call/lines", { recordOnly: true, lines: ["short"], ms: 20 });
  await post("/api/bots/atlas/call/lines", { recordOnly: true, lines: ["가".repeat(30_000)], ms: 20 });
  await post("/api/bots/atlas/messages", { text: "short" });
  await post("/api/bots/atlas/call/end", { callId: "c-0123456789ab" });
  await post("/api/bots/atlas/call/openai", { sdp: "offer" });
  expect(sent).toEqual([false, true, false, true, true, false]);
});

it("counts the last words still under way, for the browser refuses more than 64 KB of them together", async () => {
  const sent: (boolean | undefined)[] = [], answers: (() => void)[] = [];
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((resolve, reject) => {
    sent.push(init.keepalive);
    answers.push(sent.length === 1 ? () => reject(new TypeError("offline")) : () => resolve(Response.json({})));
  })));
  const words = () => post("/api/bots/atlas/messages", { text: "a".repeat(40_000) });
  const first = words(), second = words();
  answers[0]!();
  await expect(first).rejects.toThrow();
  const third = words();
  answers[1]!();
  answers[2]!();
  await Promise.all([second, third]);
  void words();
  expect(sent).toEqual([true, false, true, true]);
});
