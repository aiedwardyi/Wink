import { afterEach, expect, it, vi } from "vitest";
import type { Posted } from "./controller";
import { OpenAICall, type VoicePost } from "./openai";

// Offline WebRTC and transport fixture from the earlier voice replay.
function openAiRig() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const track = { enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => stream) } });
  const channel = {
    readyState: "open",
    onmessage: vi.fn<(e: { data: string }) => void>(),
    onclose: vi.fn(),
    send: vi.fn(),
    close: vi.fn(),
  };
  const rtc = {
    addTrack: vi.fn(),
    createDataChannel: vi.fn(() => channel),
    createOffer: vi.fn(async () => ({ type: "offer", sdp: "offer" })),
    setLocalDescription: vi.fn(),
    localDescription: { type: "offer", sdp: "complete-offer" },
    setRemoteDescription: vi.fn(),
    iceGatheringState: "complete",
    ontrack: vi.fn(),
    close: vi.fn(),
  };
  vi.stubGlobal("RTCPeerConnection", class { constructor() { return rtc; } });
  const voice = Object.assign(new EventTarget(), {
    play: vi.fn(async () => { voice.paused = false; }), muted: false, volume: 0.6, paused: true, pause: vi.fn(), srcObject: null,
  });
  const ctx = {
    destination: {},
    createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() })),
    createBufferSource: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), connect: vi.fn() })),
    decodeAudioData: vi.fn(async () => ({})),
    close: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    createMediaStreamSource: () => ({ connect: vi.fn() }),
    createAnalyser: () => ({ fftSize: 16, getFloatTimeDomainData: vi.fn() }),
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) })));
  vi.stubGlobal("Audio", class { constructor() { return voice; } });
  vi.stubGlobal("AudioContext", class { constructor() { return ctx; } });
  const post = vi.fn(async (path: string, _body: VoicePost): Promise<Posted> => path.endsWith("/call/openai")
    ? { status: 200, data: { sdp: "answer" } }
    : { status: 202, data: { ok: true, threadId: "original", queued: true } });
  const call = new OpenAICall({ botId: "bot-1", threadId: "original", sound: { voice: new Audio(), ctx: new AudioContext() }, post, delivery: vi.fn() });
  const event = (type: string, data = {}) => channel.onmessage?.({ data: JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }) });
  const fragment = (delta: string, start_ms: number, end_ms: number) => event("session.input_transcript.delta", { delta, start_ms, end_ms });
  const output = (delta: string, start_ms: number, end_ms: number) => event("session.output_transcript.delta", { delta, start_ms, end_ms });
  const delegate = (id: string, offset_ms: number) => event("session.delegation.created", { delegation: { id }, offset_ms, text: "fabricated" });
  const start = async () => { await call.start(); event("session.started"); };
  const messages = () => post.mock.calls.flatMap(([path, body]) => path.endsWith("/messages") && "text" in body ? [body.text] : []);
  const end = async () => {
    call.end();
    event("session.closed");
    await vi.runAllTimersAsync();
  };
  return { call, fragment, output, delegate, start, messages, end };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([" Wait, never mind.", " Wait, make it Monday."])("keeps an edit already heard when mute follows it (%s)", async edit => {
  const r = openAiRig();
  await r.start();
  r.fragment("Email Alex about Friday.", 10, 420);
  r.delegate("first", 500);
  await vi.advanceTimersByTimeAsync(400);
  r.fragment(edit, 550, 900);
  r.call.mute(true);
  await vi.advanceTimersByTimeAsync(1000);
  const live = r.messages();
  await r.end();
  const expected = edit.includes("never mind") ? [] : ["Email Alex about Friday." + edit];
  expect({ live, final: r.messages() }).toEqual({ live: expected, final: expected });
});

it.each([
  [" Wait, make it Monday.", "Got it, Monday."],
  [" Wait make it Monday.", "Got it, Monday."],
  [" 아니 월요일로 바꿔 줘.", "알겠어요, 월요일로 할게요."],
])("sends one correction whether or not the transcript inserts a comma (%s)", async (edit, ack) => {
  const r = openAiRig();
  await r.start();
  r.fragment("Email Alex about Friday.", 10, 420);
  r.delegate("first", 500);
  await vi.advanceTimersByTimeAsync(400);
  r.fragment(edit, 550, 900);
  r.output(ack, 950, 1300);
  await vi.advanceTimersByTimeAsync(1000);
  const live = r.messages();
  await r.end();
  const corrected = ["Email Alex about Friday." + edit];
  expect({ live, final: r.messages() }).toEqual({ live: corrected, final: corrected });
});

it.each([
  ["내일 회의 일정 정리해 줘.", true],
  ["3시 회의 일정 정리해 줘.", false],
] as const)("keeps a fresh request after a mute with no intervening delegation (%s)", async (request, delegated) => {
  const r = openAiRig();
  await r.start();
  r.fragment("잠깐만요", 10, 400);
  r.call.mute(true);
  r.call.mute(false);
  r.output("네, 듣고 있어요.", 550, 950);
  await vi.advanceTimersByTimeAsync(1500);
  r.fragment(request, 1900, 2800);
  if (delegated) r.delegate("fresh", 2900);
  await vi.advanceTimersByTimeAsync(900);
  const live = r.messages();
  await r.end();
  expect({ live, final: r.messages() }).toEqual({ live: delegated ? [request] : [], final: [request] });
});

it.each([650, 1000])("keeps a new delegated request %i ms after an acknowledged cancellation", async pause => {
  const r = openAiRig();
  await r.start();
  r.fragment("Email Alex about Friday.", 10, 420);
  r.delegate("first", 500);
  await vi.advanceTimersByTimeAsync(400);
  r.fragment(" Wait, never mind.", 550, 900);
  r.output("Okay.", 950, 1100);
  await vi.advanceTimersByTimeAsync(pause);
  r.fragment("Open Maps.", 900 + pause - 400, 900 + pause - 20);
  r.delegate("new", 900 + pause);
  await vi.advanceTimersByTimeAsync(1000);
  const live = r.messages();
  await r.end();
  expect({ live, final: r.messages() }).toEqual({ live: ["Open Maps."], final: ["Open Maps."] });
});
