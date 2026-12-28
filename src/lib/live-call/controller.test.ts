import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LIVE_VAD, LIVE_VOICE, type CallLine } from "../../../shared/live-call";
import type { Message } from "@/state/store-types";
import { callTaken } from "./active";
import { asRequest, LiveCall, spokenText, told, VOICE_OUT, type CallAudioPort, type Posted } from "./controller";
import type { LiveEngine, LiveEvents } from "./engine";
import { GeminiLive } from "./gemini";
import { readsBack } from "./guard";
import { GAP_MS } from "./manners";
import type { SpeechGate } from "./speech-gate";

class FakeEngine implements LiveEngine {
  events!: LiveEvents;
  texts: string[] = [];
  contexts: string[] = [];
  results: Array<{ id: string; result: unknown }> = [];
  frames: string[][] = [];
  paused = 0;
  closed = false;
  connect(_session: unknown, events: LiveEvents) { this.events = events; }
  sendAudio() {}
  audioPaused() { this.paused += 1; }
  sendText(text: string) { this.texts.push(text); }
  sendContext(text: string) { this.contexts.push(text); }
  sendToolResult(ids: string[], _name: string, result: unknown) {
    this.frames.push(ids);
    for (const id of ids) this.results.push({ id, result });
  }
  close() { this.closed = true; }
}

function fakeAudio(): CallAudioPort & { flushed: number; cues: string[] } {
  return {
    flushed: 0,
    playing: false,
    async capture() {},
    stopMic() {},
    async heal() { return true; },
    play() {},
    endTurn() {},
    tune() {},
    flush() { this.flushed += 1; },
    close() {},
    boop() { this.cues.push("boop"); },
    cues: [] as string[],
    heardShare: () => 0.5,
    micLevel: () => 0,
    onIdle: () => {},
    onStart: () => {},
  };
}

const flush = () => vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : new Promise((resolve) => setTimeout(resolve, 0));
/** The quiet a held line waits for after the voice talks. */
const gap = () => vi.advanceTimersByTimeAsync(GAP_MS);

const steps = (posts: Array<{ path: string }>) => posts.map((p) => p.path.split("/").at(-1));

function setup(responses: Record<string, Posted | (() => Promise<Posted>)> = {}, audio: CallAudioPort = fakeAudio(), now: (() => number) | null = () => 1_000, opener?: string, room?: { id: string; kind: "host" | "joined" }) {
  const engines: FakeEngine[] = [];
  const posts: Array<{ path: string; body: any }> = [];
  const call = new LiveCall({
    botId: "b1",
    botName: "Nova",
    device: "phone",
    engine: () => { const engine = new FakeEngine(); engines.push(engine); return engine; },
    audio,
    now: now ?? undefined,
    opener,
    ...{ room },
    post: async (path, body) => {
      posts.push({ path, body });
      const hit = Object.entries(responses).find(([suffix]) => path.endsWith(suffix));
      if (hit) return typeof hit[1] === "function" ? hit[1]() : hit[1];
      if (path.endsWith("/call/token")) return { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } };
      return { status: 200, data: {} };
    },
  });
  return { call, engines, posts, engine: () => engines.at(-1)! };
}

/** A call past its greeting: nothing else plays until the greeting's turn ends. */
async function started(responses?: Record<string, Posted | (() => Promise<Posted>)>, audio?: CallAudioPort) {
  const s = setup(responses, audio);
  await s.call.start();
  s.engine().events.ready();
  s.engine().events.turnDone();
  return s;
}

/** A call placed from a team room, past its greeting. */
async function roomCall(kind: "host" | "joined" = "host", responses?: Record<string, Posted | (() => Promise<Posted>)>, audio = fakeAudio()) {
  const s = setup(responses, audio, undefined, undefined, { id: "launch", kind });
  await s.call.start();
  s.engine().events.ready();
  s.engine().events.turnDone();
  return s;
}

type RoomPost = { postOffer?: { text: string; sendId: string }; postFailed?: boolean };
const roomOffer = (call: LiveCall) => (call.state() as RoomPost).postOffer;
const roomSends = (posts: Array<{ path: string; body: any }>) => posts.filter((post) => post.path.endsWith("/send"));
const observeRoom = (call: LiveCall, lines: unknown[]) => (call as unknown as { observeRoom?: (lines: unknown[]) => void }).observeRoom?.(lines);
const answerPost = (call: LiveCall, yes: boolean) => (call as unknown as { answerPost?: (yes: boolean) => Promise<void> }).answerPost?.(yes);

const botRow = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text, at: 2_000, ...extra }) as Message;
const userRow = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", text, at: 2_000, ...extra }) as Message;
const orderRow = (id: string, text: string) => userRow(id, text, { call: { id: "c-0123456789ab", order: true } });

beforeEach(() => { vi.stubGlobal("crypto", { randomUUID: () => "send-1" }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("spokenText", () => {
  it.each(["Set the threshold to < 5", "Keep it <5", "Use <threshold", "Keep x <5 and y >10"])("preserves comparisons and unfinished text: %s", (text) => {
    expect(spokenText(text)).toBe(text);
  });

  it("stays linear on many unclosed markers", () => {
    const start = performance.now();
    expect(spokenText("<a".repeat(100_000))).toHaveLength(200_000);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("drops transcript markers", () => {
    expect(spokenText("<no speech>{pause}")).toBe("");
    expect(spokenText("<no speech")).toBe("");
    expect(spokenText("...")).toBe("");
    expect(spokenText(" Hi {pause} there ")).toBe("Hi there");
  });
});

describe("CALL-YES", () => {
  it("keeps screen instructions for a new question after a completed send", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    call.propose("Save the Samurai theme note.", ["note"]);
    await call.answer(true);
    engine().events.heard("How do I sign in?");
    engine().events.answering();
    const text = "To sign in, click the button on your screen.";
    engine().events.said(text);
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).toHaveBeenCalledOnce();
    await flush();
    expect(linesOf(posts)).toContain(text);
    call.end();
    await flush();
  });

  it("keeps a pending confirmation question when it arrives in chunks", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    call.propose("Open the Orbit folder.", ["open"]);
    engine().events.answering();
    engine().events.said("I'll open the Orbit folder");
    engine().events.audio(new Int16Array([500]));
    expect(play).not.toHaveBeenCalled();
    engine().events.said(", okay?");
    engine().events.turnDone();
    expect(play).toHaveBeenCalledOnce();
    expect(linesOf(posts)).toContain("I'll open the Orbit folder, okay?");
    expect(call.state().pending?.order).toBe("Open the Orbit folder.");
    call.end();
    await flush();
  });

  it("keeps a pending confirmation question streamed after a complete sentence", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    call.propose("Open the Orbit folder.", ["open"]);
    engine().events.answering();
    engine().events.said("Okay. I'll open the Orbit folder");
    engine().events.audio(new Int16Array([500]));
    expect(play).not.toHaveBeenCalled();
    engine().events.said(", okay?");
    engine().events.turnDone();
    expect(play).toHaveBeenCalledOnce();
    expect(linesOf(posts)).toContain("Okay. I'll open the Orbit folder, okay?");
    expect(call.state().pending?.order).toBe("Open the Orbit folder.");
    call.end();
    await flush();
  });

  it("c-93117b5a76ea a reply that lands after End is never spoken", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine } = await started({}, audio);
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Animate the timeline and forum tiles." } }]);
    await call.answer(true);
    const before = engine().texts.length;
    call.end();
    call.observe({ busy: false, messages: [orderRow("o", "Animate the timeline and forum tiles."), botRow("r", "Quick update: the animated timeline and forum tiles are building now.")] });
    await flush();
    engine().events.answering();
    engine().events.said("Quick update: the animated timeline and forum tiles are building now.");
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    await flush();
    expect(engine().texts.slice(before)).toEqual([]);
    expect(play).not.toHaveBeenCalled();
    expect(call.state().status).toBe("ended");
  });

  it("speaks a relayed reply's screen instruction after an accepted send", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Sign in to Drive." } }]);
    await call.answer(true);
    const text = "Click the button on your screen to sign in.";
    call.observe({ busy: false, messages: [orderRow("o", "Sign in to Drive."), botRow("r", text)] });
    await flush();
    expect(engine().texts.at(-1)).toBe(`[Wink] Nova replied: ${text}`);
    engine().events.answering();
    engine().events.said(text);
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).toHaveBeenCalledOnce();
    expect(linesOf(posts)).toContain(text);
    call.end();
    await flush();
  });

  it("cuts a contradictory On it even after a not-sent sentence", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine } = await started({}, audio);
    engine().events.heard("Save the Samurai theme note.");
    engine().events.answering();
    engine().events.said("Not sent. On it.");
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).not.toHaveBeenCalled();
    call.end();
    await flush();
  });

  it("drops two marker-only audio turns after the last real line", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    turn(engine(), "I'm hanging up now.", "Bye.");
    for (let i = 0; i < 2; i++) {
      engine().events.answering();
      engine().events.said("<no ");
      engine().events.audio(new Int16Array([500]));
      engine().events.said("speech>");
      engine().events.turnDone();
    }
    expect(play).not.toHaveBeenCalled();
    await flush();
    expect(linesOf(posts)).toEqual(["I'm hanging up now.", "Bye."]);
    call.end();
    await flush();
  });

  it("cuts On it when no work was sent", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    engine().events.heard("Save the Samurai theme note.");
    engine().events.answering();
    engine().events.said("On it.");
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).not.toHaveBeenCalled();
    expect(linesOf(posts)).not.toContain("On it.");
    call.end();
    await flush();
  });

  it.each(["Do that", "Thank you. Do that.", "yes do it", "go ahead", "please", "응", "해줘", "그래"])("sends the pending note on %s without a tap", async (said) => {
    vi.useFakeTimers();
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "note", name: "propose_work", args: { order: "Add a note about the Samurai theme's mobile polish." } }]);
    engine().events.heard(said);
    await vi.advanceTimersByTimeAsync(LIVE_VAD.silenceDurationMs);
    expect(call.state().pending).toBeUndefined();
    expect(messagesOf(posts).map((post) => post.body.text)).toEqual(["Add a note about the Samurai theme's mobile polish."]);
    expect(engine().results).toContainEqual({ id: "note", result: expect.stringMatching(/^sent\b/) });
    call.end();
    await flush();
  });

  it.each([
    "On it.",
    "On it",
    "That update will start as soon as you confirm the request on your screen.",
    "The update to your auto-notes will start as soon as you approve the prompt on your screen.",
  ])("cuts an unsupported acknowledgement before its audio: %s", async (said) => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({}, audio);
    call.propose("Add a note about the Samurai theme's mobile polish.", ["note"]);
    engine().events.answering();
    engine().events.said(said);
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).not.toHaveBeenCalled();
    expect(linesOf(posts)).not.toContain(said);
    expect(engine().texts.join("\n")).not.toMatch(/on (?:their|your) screen/);
    call.end();
    await flush();
  });

  it("waits for the receipt before accepting On it", async () => {
    let receipt!: (result: Posted) => void;
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({ "/messages": () => new Promise((resolve) => { receipt = resolve; }) }, audio);
    call.propose("Add a note about the Samurai theme's mobile polish.", ["note"]);
    const sent = call.answer(true);
    await flush();
    engine().events.answering();
    engine().events.said("On it.");
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).not.toHaveBeenCalled();
    expect(linesOf(posts)).not.toContain("On it.");
    receipt({ status: 200, data: {} });
    await sent;
    engine().events.answering();
    engine().events.said("On it.");
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).toHaveBeenCalledTimes(1);
    call.end();
    await flush();
  });

  it("holds audio arriving before the words of an unsupported acknowledgement", async () => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine } = await started({}, audio);
    call.propose("Save the Samurai theme note.", ["note"]);
    engine().events.answering();
    engine().events.audio(new Int16Array([500]));
    engine().events.said("On ");
    expect(play).not.toHaveBeenCalled();
    engine().events.said("it.");
    engine().events.turnDone();
    expect(play).not.toHaveBeenCalled();
    call.end();
    await flush();
  });

  it.each([false, true])("allows On it after an accepted receipt with queued=%s", async (queued) => {
    const audio = fakeAudio();
    const play = vi.spyOn(audio, "play");
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { queued } } }, audio);
    call.propose("Save the Samurai theme note.", ["note"]);
    await call.answer(true);
    engine().events.answering();
    engine().events.said("On it.");
    engine().events.audio(new Int16Array([500]));
    engine().events.turnDone();
    expect(play).toHaveBeenCalledOnce();
    expect(linesOf(posts)).toContain("On it.");
    call.end();
    await flush();
  });
});

describe("LiveCall cues", () => {
  it("connects without a ring and boops on a user hang-up", async () => {
    const audio = fakeAudio();
    const { call, engine } = setup({}, audio);
    await call.start();
    expect(audio.cues).toEqual([]);
    engine().events.ready();
    expect(audio.cues).toEqual([]);
    call.end();
    expect(audio.cues).toEqual(["boop"]);
    call.end();
    expect(audio.cues.filter((cue) => cue === "boop")).toHaveLength(1);
  });

  it("ends without a sound or an error once the person talks on another device", async () => {
    const audio = fakeAudio();
    const { call, engine, posts } = setup({}, audio);
    await call.start();
    engine().events.ready();
    engine().events.heard("Fix the login page.");
    call.takenOver();
    expect(call.state()).toMatchObject({ status: "ended", error: undefined });
    expect(audio.cues).toEqual([]);
    engine().events.turnDone();
    await vi.waitFor(() => expect(posts.some(({ path }) => path.endsWith("/call/end"))).toBe(true));
    expect(linesOf(posts)).toContain("Fix the login page.");
  });

  it.each([["went on in another", false, "c-0123456789b0"], ["hung up", true, "c-0123456789b1"], ["lost it", false, "c-0123456789b3"]])("its end says whether the person hung up (%s)", async (how, hungUp, callId) => {
    const { call, engine, posts } = setup({ "/call/token": { status: 200, data: { callId, url: "wss://x", token: "t", model: "m" } } });
    await call.start();
    engine().events.ready();
    if (hungUp) call.end();
    else if (how === "lost it") engine().events.closed(1006, "");
    else {
      callTaken(callId);
      call.takenOver();
    }
    await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ path: "/api/bots/b1/call/end", body: { callId, hungUp } }));
  });

  it("ends a call on the server that opened after the person hung up", async () => {
    let open!: (posted: Posted) => void;
    const { call, posts, engines } = setup({ "/call/token": () => new Promise<Posted>((resolve) => { open = resolve; }) });
    const starting = call.start();
    call.end();
    await flush();
    expect(steps(posts)).toEqual(["token"]);
    open({ status: 200, data: { callId: "c-0123456789b2", url: "wss://x", token: "t", model: "m" } });
    await starting;
    await flush();
    expect(steps(posts)).toEqual(["token", "end"]);
    expect(posts.at(-1)!.body).toMatchObject({ callId: "c-0123456789b2", hungUp: true });
    expect(engines).toEqual([]);
  });

  it("does not go on once taken over before it knew its own id", async () => {
    const { call, engines, posts } = setup({ "/call/token": { status: 200, data: { callId: "c-0123456789ad", url: "wss://x", token: "t", model: "m" } } });
    const starting = call.start();
    callTaken("c-0123456789ad");
    await starting;
    expect(call.state()).toMatchObject({ status: "ended", error: undefined });
    expect(engines).toEqual([]);
    await vi.waitFor(() => expect(posts.at(-1)?.path.endsWith("/call/end")).toBe(true));
  });

  it("plays no boop when the call never connects", async () => {
    const hungUp = fakeAudio();
    const early = setup({}, hungUp);
    await early.call.start();
    early.call.end();
    expect(hungUp.cues).toEqual([]);

    const denied = fakeAudio();
    denied.capture = async () => { throw Object.assign(new Error("x"), { name: "NotAllowedError" }); };
    const blocked = setup({}, denied);
    await blocked.call.start();
    blocked.call.end();
    expect(denied.cues).toEqual([]);

    const noKey = fakeAudio();
    const keyless = setup({ "/call/token": { status: 409, data: {} } }, noKey);
    await keyless.call.start();
    keyless.call.end();
    expect(noKey.cues).toEqual([]);
  });

  it("plays no boop after the call failed", async () => {
    const audio = fakeAudio();
    const { call, engine } = setup({}, audio);
    await call.start();
    engine().events.ready();
    (call as unknown as { fail(error: string): void }).fail("boom");
    call.end();
    expect(audio.cues).not.toContain("boop");
  });

  it("stays silent while muted", async () => {
    const audio = fakeAudio();
    const { call, engine } = setup({}, audio);
    call.mute(true);
    await call.start();
    engine().events.ready();
    call.end();
    expect(audio.cues).toEqual([]);
  });
});

describe("LiveCall voice limit", () => {
  const QUOTA = "You exceeded your current quota, please check your plan and billing details.";

  it("ends softly without a retry when the quota is out at start", async () => {
    const { call, engines, posts } = setup({ "/call/token": { status: 429, data: { error: QUOTA } } });
    await call.start();
    expect(call.state()).toMatchObject({ status: "failed", error: VOICE_OUT });
    expect(engines).toHaveLength(0);
    expect(posts.filter((p) => p.path.endsWith("/call/token"))).toHaveLength(1);
  });

  it("ends softly when the socket closes on quota before the call is live", async () => {
    const { call, engine, engines } = setup();
    await call.start();
    engine().events.closed(1011, QUOTA);
    await flush();
    expect(call.state()).toMatchObject({ status: "failed", error: VOICE_OUT });
    expect(engines).toHaveLength(1);
  });

  it("leaves one line in the chat and hangs up quietly when the quota runs out mid-call", async () => {
    const audio = fakeAudio();
    const { call, engine, engines, posts } = await started({}, audio);
    engine().events.closed(1011, QUOTA);
    await flush();
    expect(call.state().status).toBe("ended");
    expect(engines).toHaveLength(1);
    expect(audio.cues).toEqual([]);
    expect(posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines)).toEqual([expect.objectContaining({ who: "voice", text: "I'm out of voice for today. Keep typing, I'm still on it." })]);
    expect(posts.map((p) => p.path).filter((path) => !/\/call\/(token|lines|end)$/.test(path))).toEqual([]);
  });
});

describe("LiveCall a bot rang for", () => {
  const NOTE = "Sign in to Claude on Home so tonight's eval can run.";

  async function rang(opener: string | null = NOTE) {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; } };
    const s = setup({}, audio, () => 1_000, opener ?? undefined);
    await s.call.start();
    s.engine().events.ready();
    return { ...s, audio, frame: (pcm: ArrayBuffer) => frame(pcm) };
  }

  async function exchange(s: Awaited<ReturnType<typeof rang>>, heard: string, said: string) {
    s.engine().events.heard(heard);
    s.engine().events.answering();
    s.engine().events.said(said);
    s.audio.onStart();
    s.engine().events.turnDone();
    s.audio.onIdle();
    await flush();
  }

  it.each([true, false])("carries a ring across voices without repeating the request (heard %s)", async spoken => {
    vi.useFakeTimers();
    const engine = new FakeEngine();
    const send = vi.spyOn(engine, "sendAudio");
    const line = "Hey, can you come sign in real quick for me?";
    const post = vi.fn(async () => ({ status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } }));
    const pcm = new Int16Array(640).fill(1400).buffer;
    const call = new LiveCall({
      botId: "b1", botName: "Nova", device: "phone", engine: () => engine, audio: fakeAudio(), post,
      opener: NOTE, ring: { line, spoken, early: [pcm] }, tookOver: "credit",
    });
    await call.start();
    engine.events.ready();
    expect(send).toHaveBeenCalledWith(pcm);
    if (spoken) {
      expect(engine.texts).toEqual([]);
      expect(post).toHaveBeenCalledWith("/api/bots/b1/call/token", expect.objectContaining({ alreadyAsked: line }));
    } else expect(engine.texts).toEqual([expect.stringContaining(line)]);
    call.end();
  });

  it("opens with the blocker instead of a greeting", async () => {
    const { engine } = await rang();
    expect(engine().texts).toHaveLength(1);
    expect(engine().texts[0]).toContain("sign in to Claude on Home");
    expect(engine().texts[0]).not.toContain(NOTE);
    expect(engine().texts[0]).toMatch(/^\[Wink\] You are the caller/);
  });

  it("has the voice say the blocker as the caller, in first person", async () => {
    const { engine } = await rang();
    const line = engine().texts[0]!;
    expect(line).toContain("in first person");
    expect(line).toContain(`"Hey, can you come sign in`);
    expect(line).not.toMatch(/Nova (?:is|needs)/);
    expect(engine().texts[0]).not.toContain("The call just started");
  });

  it("hangs up after their yes, the voice's reply and two quiet seconds", async () => {
    const s = await rang();
    s.engine().events.turnDone();
    await exchange(s, "Okay.", "Thanks, see you there.");
    await vi.advanceTimersByTimeAsync(1_900);
    expect(s.call.state().status).not.toBe("ended");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.call.state().status).toBe("ended");
  });

  it("still hangs up when a stray sound after the yes brings no words", async () => {
    const s = await rang();
    s.engine().events.turnDone();
    await exchange(s, "Okay.", "Thanks, see you there.");
    s.frame(new Int16Array(640).fill(1_200).buffer);
    await vi.advanceTimersByTimeAsync(9_900);
    expect(s.call.state().status).not.toBe("ended");
    await vi.advanceTimersByTimeAsync(100);
    expect(s.call.state().status).toBe("ended");
  });

  it("gives a slow voice ten seconds to start its reply after the yes", async () => {
    const s = await rang();
    s.engine().events.turnDone();
    s.engine().events.heard("Okay.");
    s.engine().events.turnDone();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(s.call.state().status).not.toBe("ended");
    s.engine().events.answering();
    s.engine().events.said("Thanks.");
    s.audio.onStart();
    s.engine().events.turnDone();
    s.audio.onIdle();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.call.state().status).toBe("ended");
  });

  it("stays on, sending nothing, when their okay brings new work", async () => {
    const s = await rang();
    s.engine().events.turnDone();
    await exchange(s, "Okay, delete the logs.", "Delete all of them?");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(s.call.state().status).not.toBe("ended");
    expect(s.posts.some((p) => p.path === "/api/bots/b1/messages")).toBe(false);
  });

  it("stays on when the voice proposes an order after the yes", async () => {
    const s = await rang();
    s.engine().events.turnDone();
    s.engine().events.heard("Okay.");
    s.engine().events.turnDone();
    s.engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Delete the logs." } }]);
    s.audio.onStart();
    s.audio.onIdle();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(s.call.state().status).not.toBe("ended");
  });

  it("stays on while they ask something back", async () => {
    const s = await rang();
    s.engine().events.turnDone();
    await exchange(s, "Wait, which machine?", "The Home PC.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.call.state().status).toBe("listening");
  });

  it("leaves a plain call on after a yes", async () => {
    const s = await rang(null);
    expect(s.engine().texts[0]).toMatch(/^\[Wink\] The call just started/);
    s.engine().events.turnDone();
    await exchange(s, "Okay.", "Sure.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.call.state().status).toBe("listening");
  });
});

describe("LiveCall", () => {
  it("needs a key on 409 and greets once connected", async () => {
    const needs = setup({ "/call/token": { status: 409, data: { error: "Add a Gemini key to call.", cardId: "k1" } } });
    await needs.call.start();
    expect(needs.call.state().status).toBe("needsKey");
    expect(needs.engines).toHaveLength(0);

    const { call, engine } = await started();
    expect(call.state().status).toBe("listening");
    expect(engine().texts[0]).toMatch(/^\[Wink\] The call just started/);
  });

  it("posts heard and said lines tagged through one route, filtering markers", async () => {
    const { engine, posts } = await started();
    engine().events.heard("Hello ");
    engine().events.heard("there");
    engine().events.answering();
    engine().events.said("<no speech>");
    engine().events.turnDone();
    await flush();
    engine().events.said("Hi, Edward.");
    engine().events.turnDone();
    await flush();
    const lines = posts.filter((p) => p.path.endsWith("/call/lines")).map((p) => p.body);
    expect(lines).toEqual([
      { callId: "c-0123456789ab", lines: [{ id: "send-1", who: "user", text: "Hello there", at: 1_000 }] },
      { callId: "c-0123456789ab", lines: [{ id: "send-1", who: "voice", text: "Hi, Edward.", at: 1_000 }] },
    ]);
  });

  it("captions the line being spoken, keeping the last one after its turn", async () => {
    const { call, engine } = await started();
    expect(call.state().caption).toBeUndefined();
    engine().events.heard("Can you fix ");
    expect(call.state().caption).toEqual({ id: 1, who: "user", text: "Can you fix" });
    engine().events.heard("the login bug?");
    expect(call.state().caption).toEqual({ id: 1, who: "user", text: "Can you fix the login bug?" });
    engine().events.answering();
    engine().events.said("<no speech>");
    expect(call.state().caption?.who).toBe("user");
    engine().events.said("Want me to {pause} fix it?");
    expect(call.state().caption).toEqual({ id: 2, who: "voice", text: "Want me to fix it?" });
    engine().events.turnDone();
    expect(call.state().caption).toEqual({ id: 2, who: "voice", text: "Want me to fix it?" });
    engine().events.said("Next.");
    expect(call.state().caption).toEqual({ id: 3, who: "voice", text: "Next." });
  });

  it("sends an order after a tapped yes, tagged as an order", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    expect(call.state().pending?.order).toBe("Fix the login bug.");
    await call.answer(true);
    const sent = posts.find((p) => p.path === "/api/bots/b1/messages");
    expect(sent?.body).toEqual({ text: "Fix the login bug.", sendId: "send-1", call: { id: "c-0123456789ab", order: true } });
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }]);
    expect(call.state().pending).toBeUndefined();
    expect(call.state().status).toBe("working");
  });

  it("takes a spoken yes in Korean and reports queued", async () => {
    const { engine, posts } = await started({ "/messages": { status: 202, data: { ok: true, queued: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "로그인 버그 고쳐줘" } }]);
    engine().events.heard("은 보내줘.");
    engine().events.answering();
    await flush();
    expect(posts.some((p) => p.path === "/api/bots/b1/messages")).toBe(true);
    expect(engine().results).toEqual([{ id: "t1", result: "queued. They already heard you answer: say nothing more." }]);
  });

  it("declines on a spoken no and ignores ambiguous words", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy." } }]);
    engine().events.heard("hmm let me think");
    engine().events.answering();
    expect(call.state().pending).toBeDefined();
    engine().events.heard("No, wait.");
    engine().events.answering();
    expect(engine().results).toEqual([{ id: "t1", result: "declined. They already heard you answer: say nothing more." }]);
    expect(posts.some((p) => p.path.endsWith("/messages"))).toBe(false);
  });

  it("expires an order after 45 s, replaces one on a new proposal, keeps it on cancel", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "A" } }]);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "B" } }]);
    expect(engine().results).toEqual([]);
    vi.advanceTimersByTime(45_000);
    expect(engine().frames).toEqual([["t1", "t2"]]);
    expect(engine().results.at(-1)).toEqual({ id: "t2", result: "expired: no answer came in time. They did not decline." });
    engine().events.toolCall([{ id: "t3", name: "propose_work", args: { order: "C" } }]);
    engine().events.toolCancel(["t3"]);
    expect(call.state().pending?.order).toBe("C");
    engine().events.toolCall([{ id: "t4", name: "nope", args: {} }]);
    expect(engine().results.at(-1)).toEqual({ id: "t4", result: "unknown tool" });
  });

  it("guards a spoken done while the bot still works, once per turn, en and ko", async () => {
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    await call.answer(true);
    engine().events.said("All done, I fixed it.");
    engine().events.said(" Fixed.");
    engine().events.turnDone();
    engine().events.said("수정했어요.");
    expect(engine().texts.filter((t) => t === "[Wink] Not done yet: Nova is still working.")).toHaveLength(2);
    call.end();
  });

  it("relays the settled reply once, skipping voice, quick and older rows", async () => {
    const { call, engine } = await started({ "/api/tts/prepare": { status: 200, data: { utterances: ["Fixed the bug.", "Tests pass."] } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the bug." } }]);
    await call.answer(true);
    const rows = [
      botRow("old", "before", { at: 10 }),
      botRow("v", "voice", { call: { id: "c-0123456789ab", voice: true } }),
      botRow("q", "quick", { quick: { state: "answer" } }),
      orderRow("o", "Fix the bug."),
      botRow("r", "Fixed the bug. Tests pass."),
    ];
    call.observe({ busy: true, messages: rows });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    call.observe({ busy: false, messages: rows });
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Fixed the bug. Tests pass."]);
  });

  it("typed message reply is not spoken", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [botRow("r", "Here is the plan.")] });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
  });

  it("typed reply is spoken once the voice is quiet", async () => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine } = await started({}, audio);
    const rows = [{ id: "u", role: "user", kind: "text", text: "What broke?", at: 2_000 } as Message, botRow("r", "The login token expired.")];
    audio.onStart();
    audio.playing = true;
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    audio.playing = false;
    engine().events.turnDone();
    call.observe({ busy: false, messages: rows });
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    await gap();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: The login token expired."]);
    expect(engine().contexts).toEqual([]);
  });

  it("voice order reply is spoken", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [botRow("typed", "Typed answer.")] });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [botRow("typed", "Typed answer."), orderRow("o", "Fix it."), botRow("r", "Fixed.")] });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Fixed."]);
  });

  it("voice order reply that went on after a stop is spoken", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o", "Fix it."), botRow("cut", "Fix", { stopped: true }), botRow("r", "Fixed.", { turnLineId: "o" })] });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Fixed."]);
  });

  it.each([
    { what: "a question typed before the call", first: { at: 500 }, also: [] },
    { what: "this call's order", first: { call: { id: "c-0123456789ab", order: true } }, also: ["Blue"] },
    { what: "the last call's order", first: { at: 500, call: { id: "c-ffffffffffff", order: true } }, also: ["Blue"] },
    { what: "a line typed in the call", first: {}, also: ["Blue"] },
  ] satisfies Array<{ what: string; first: Partial<Message>; also: string[] }>)("the rest of the answer to $what never stands in for a newer order's reply", async ({ first, also }) => {
    const asked = [userRow("color", "Which color?", first), botRow("cut", "Let", { at: 500, stopped: true }), orderRow("o", "What is 2 + 2?")];
    const four = botRow("r", "4");
    const late = botRow("late", "Blue", { turnLineId: "color" });
    for (const seen of [[[...asked, four], [...asked, four, late]], [[...asked, four, late]], [[...asked, late, botRow("n", "Note", { kind: "note" }), four]]]) {
      const { call, engine } = await started();
      for (const messages of seen) call.observe({ busy: false, messages });
      await flush();
      engine().events.turnDone();
      expect(engine().texts.filter((t) => t.includes("replied")).sort()).toEqual(["4", ...also].map((text) => `[Wink] Nova replied: ${text}`));
    }
  });

  it("each reply is spoken, a typed one between too", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Do A." } }]);
    await call.answer(true);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Do B." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o1", "Do A."), userRow("u", "What time is it?"), botRow("t", "Noon.")] });
    await flush();
    call.observe({ busy: false, messages: [orderRow("o1", "Do A."), userRow("u", "What time is it?"), botRow("t", "Noon."), orderRow("o2", "Do B."), botRow("b", "B done.")] });
    await flush();
    call.observe({ busy: false, messages: [orderRow("o1", "Do A."), botRow("a", "A done."), userRow("u", "What time is it?"), botRow("t", "Noon."), orderRow("o2", "Do B."), botRow("b", "B done.")] });
    await flush();
    engine().events.turnDone();
    engine().events.turnDone();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Noon.", "[Wink] Nova replied: B done.", "[Wink] Nova replied: A done."]);
    expect(engine().contexts).toEqual([]);
  });

  it("settles a voice order after typed steering with only a chat notice", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Find the login bug." } }]);
    await call.answer(true);
    const rows = [orderRow("o", "Find the login bug.")];
    call.observe({ busy: false, messages: [] });
    rows.push(userRow("u", "Private update", { parentId: "o", steered: true }));
    call.observe({ busy: true, messages: rows });
    rows.push(botRow("r", "Private result", { parentId: "u", replyTurnId: "turn", replySource: "final_answer" }));
    call.observe({ busy: false, messages: rows });
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("There is a reply in the selected chat"))).toHaveLength(1);
    expect(call.state().status).toBe("listening");
    engine().events.turnDone();
    engine().events.heard("Read me the last message.");
    engine().events.answering();
    await flush();
    expect(posts.filter((post) => post.path.endsWith("/prepare"))).toEqual([]);
    expect([...engine().texts, ...engine().contexts].join(" ")).not.toContain("Private");
  });

  it.each(["host", "joined"] as const)("never offers a mixed result to the %s room", async (kind) => {
    const { call, engine, posts } = await roomCall(kind);
    const rows = [orderRow("o", "Find the bug."), botRow("c", "Checking."), userRow("u", "More detail", { steered: true }), botRow("r", "Mixed result")];
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(roomOffer(call)).toBeUndefined();
    expect(posts.some((post) => post.path.endsWith("/prepare"))).toBe(false);
    expect(engine().texts.join(" ")).toContain("There is a reply in the selected chat");
  });

  it.each([true, false])("keeps a mixed ask in chat, then reads the next typed turn (voice first %s)", async (first) => {
    const { call, engine, posts } = await started();
    const ask = askRow("a", "What changed?", { steered: !first });
    const typed = userRow("u", "Private update", { steered: first });
    const rows = [...(first ? [ask, typed] : [typed, ask]), botRow("r", "Mixed result", { replySource: "answer" })];
    call.observe({ busy: false, messages: rows });
    await flush();
    engine().events.turnDone();
    rows.push(userRow("t", "What time is it?"), botRow("time", "Noon.", { replySource: "final_answer" }));
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(posts.filter((post) => post.path.endsWith("/prepare")).map((post) => post.body.text)).toEqual(["Noon."]);
    expect(engine().texts.join(" ")).toContain("There is a reply in the selected chat");
  });

  it("skips commentary and peer turns without losing the direct answer", async () => {
    const { call, engine, posts } = await started();
    const rows = [orderRow("o", "Check it."), botRow("c", "Working.", { replySource: "commentary" })];
    call.observe({ busy: false, messages: rows });
    rows.push(botRow("p", "Peer.", { replyTurnId: "peer", comm: { groupId: "g", withBotId: "b2", withName: "Peer", withColor: "white" } }),
      botRow("p2", "More.", { replyTurnId: "peer", replySource: "final_answer" }));
    call.observe({ busy: false, messages: rows });
    rows.push(botRow("r", "Done.", { replySource: "answer" }), botRow("s", "Summary.", { summarized: true }));
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(posts.filter((post) => post.path.endsWith("/prepare")).map((post) => post.body.text)).toEqual(["Done."]);
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Done."]);
  });

  it("reads a typed-only turn once even when the final is repeated on a new row", async () => {
    const { call, posts } = await started();
    const answer = botRow("r", "Noon.", { replySource: "final_answer", replyTurnId: "t" });
    const messages = [userRow("u", "What time?"), userRow("s", "Local time.", { steered: true }), answer];
    call.observe({ busy: false, messages });
    call.observe({ busy: false, messages: [...messages, { ...answer, id: "again" }] });
    await flush();
    expect(posts.filter((post) => post.path.endsWith("/prepare")).map((post) => post.body.text)).toEqual(["Noon."]);
  });

  it.each([
    { name: "absent send", id: undefined, text: "Check the build.", speak: false },
    { name: "different send", id: "send-other", text: "Check the build.", speak: false },
    { name: "changed question", id: "send-1", text: "Something else", speak: false },
    { name: "accepted request", id: "send-1", text: "Check the build.", speak: true },
  ])("checks the current call request before speaking a tagged final ($name)", async ({ id, text, speak }) => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    const order = { ...orderRow("o", text), sendId: id };
    const final = botRow("r", "Build result", { parentId: "o", replyTurnId: "turn", replySource: "final_answer" });
    call.observe({ busy: false, messages: [order, final] });
    await flush();
    const prepared = posts.filter(post => post.path.endsWith("/prepare")).map(post => post.body.text);
    expect(prepared).toEqual(speak ? ["Build result"] : []);
    if (!speak) {
      engine().events.turnDone();
      engine().events.heard("Read the latest message.");
      engine().events.answering();
      await flush();
      expect([...engine().texts, ...engine().contexts].join(" ")).not.toContain("Build result");
    }
  });

  it("keeps a final linked to a different request in chat", async () => {
    const { call, engine, posts } = await started();
    const messages = [orderRow("o", "Check it."), botRow("r", "Unrelated.", { replySource: "final_answer", replyToId: "other" })];
    call.observe({ busy: false, messages });
    await flush();
    expect(posts.some((post) => post.path.endsWith("/prepare"))).toBe(false);
    expect(engine().texts.join(" ")).toContain("There is a reply in the selected chat");
  });

  it("settles two voice orders sharing one completed turn", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Inspect package.json" } }]);
    await call.answer(true);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Also inspect README" } }]);
    await call.answer(true);
    const rows = [orderRow("o1", "Inspect package.json"), { ...orderRow("o2", "Also inspect README"), steered: true }];
    call.observe({ busy: true, messages: rows });
    rows.push(botRow("r", "Both files are consistent."));
    call.observe({ busy: false, messages: rows });
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Both files are consistent."]);
    expect(call.state().status).toBe("listening");
    engine().events.turnDone();
    engine().events.said("All done.");
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not done yet"))).toEqual([]);
  });

  it("keeps a later queued order pending after a shared turn settles", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true, queued: true } } });
    for (const order of ["Do A.", "Do B.", "Do C."]) {
      engine().events.toolCall([{ id: order, name: "propose_work", args: { order } }]);
      await call.answer(true);
    }
    const rows = [orderRow("o1", "Do A."), { ...orderRow("o2", "Do B."), steered: true }, botRow("ab", "A and B done.")];
    call.observe({ busy: false, messages: rows });
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(call.state().status).toBe("working");
    engine().events.turnDone();
    engine().events.said("All done.");
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not done yet"))).toHaveLength(1);
    rows.push(orderRow("o3", "Do C."), botRow("c", "C done."));
    call.observe({ busy: false, messages: rows });
    await flush();
    engine().events.turnDone();
    await gap();
    expect(call.state().status).toBe("listening");
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: A and B done.", "[Wink] Nova replied: C done."]);
  });

  it("settles an order only once when another reply arrives", async () => {
    const { call, engine } = await started();
    for (const order of ["Do A.", "Do B."]) {
      engine().events.toolCall([{ id: order, name: "propose_work", args: { order } }]);
      await call.answer(true);
    }
    const rows = [orderRow("o1", "Do A."), botRow("a", "A done.")];
    call.observe({ busy: false, messages: rows });
    await flush();
    rows.push(botRow("a2", "A verified."));
    call.observe({ busy: false, messages: rows });
    await flush();
    engine().events.turnDone();
    expect(call.state().status).toBe("working");
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: A done.", "[Wink] Nova replied: A verified."]);
    rows.push(orderRow("o2", "Do B."), botRow("b", "B done."));
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(call.state().status).toBe("listening");
  });

  it("a quick ask during a voice order keeps the order reply spoken", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Do A." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o", "Do A."), userRow("q", "Quick one?", { quick: { state: "asked" } }), botRow("qa", "Yes.", { quick: { state: "answer" } }), botRow("r", "A done.")] });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: A done."]);
    expect(engine().contexts).toEqual([]);
  });

  it("a relayed report is not flagged as an invented done", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Do A." } }]);
    await call.answer(true);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Do B." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o1", "Do A."), botRow("a", "A done.")] });
    await flush();
    engine().events.said("All done, I fixed A.");
    engine().events.turnDone();
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not done yet"))).toHaveLength(0);
    engine().events.said("B is done too.");
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not done yet"))).toHaveLength(1);
  });

  it("a reply to no typed message stays silent context, trimmed", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [botRow("r", "x".repeat(2_000))] });
    expect(engine().contexts[0]!.length).toBeLessThanOrEqual(1_500);
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
  });

  it("keeps held context through a reconnect", async () => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), playing: false };
    const { call, engines, engine } = await started({}, audio);
    audio.onStart();
    audio.playing = true;
    engine().events.turnDone();
    call.observe({ busy: false, messages: [botRow("r", "The token expired.")] });
    engine().events.resumable("h1");
    engine().events.goAway();
    audio.playing = false;
    audio.onIdle();
    await flush();
    engine().events.ready();
    await gap();
    expect(engines[0]!.contexts).toEqual([]);
    expect(engine().contexts).toHaveLength(1);
  });

  it("holds the report until the voice finishes its turn, then a quiet gap", async () => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine } = await started({ "/api/tts/prepare": { status: 200, data: { utterances: ["Fixed."] } } }, audio);
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    await call.answer(true);
    audio.onStart();
    audio.playing = true;
    call.observe({ busy: false, messages: [orderRow("o", "Fix it."), botRow("r", "Fixed.")] });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    engine().events.turnDone();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    audio.playing = false;
    audio.onIdle();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    await gap();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Fixed."]);
  });

  it("tells the voice once when a card waits on the user", async () => {
    const { call, engine } = await started();
    call.observe({ busy: true, messages: [], needs: { id: "n1", short: "approve a command" } });
    call.observe({ busy: true, messages: [], needs: { id: "n1", short: "approve a command" } });
    expect(engine().texts.filter((t) => t.includes("needs you"))).toEqual(["[Wink] Nova needs you in chat: approve a command"]);
  });

  it("a spoken answer to the bot's open question goes to the bot once, never as an order", async () => {
    const { call, engine, posts } = await started();
    const ask = { id: "ask", role: "bot", kind: "options", at: 2_000, card: { title: "Your bot has a question", subtitle: "Restart at 8:15 PM instead?", options: ["Yes, 8:15 PM"], askUser: true } } as Message;
    call.observe({ busy: true, messages: [ask] });
    engine().events.turnDone();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Restart the home PC at 8:15 PM." } }]);
    expect(call.state().pending).toBeUndefined();
    expect(engine().results[0]?.result).toMatch(/^not needed/);
    engine().events.heard("Yeah, that's better.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Restart the home PC at 8:15 PM." } }]);
    expect(call.state().pending).toBeUndefined();
    await flush();
    const sends = posts.filter((p) => p.path === "/api/bots/b1/messages");
    expect(sends.map((p) => p.body)).toEqual([{ text: "Re: “Restart at 8:15 PM instead?”\nYeah, that's better.", sendId: "send-1", call: { id: "c-0123456789ab", ask: true } }]);
    expect(posts.some((p) => p.path.endsWith("/call/lines") && p.body.lines[0].who === "user")).toBe(false);
    engine().events.heard("Also open my Desktop folder.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t3", name: "propose_work", args: { order: "Open my Desktop folder." } }]);
    expect(call.state().pending?.order).toBe("Open my Desktop folder.");
    engine().events.turnDone();
    const rows = [ask, userRow("a", "Yeah, that's better.", { call: { id: "c-0123456789ab", ask: true } }), botRow("r", "Restart set for 8:15 PM.")];
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Restart set for 8:15 PM."]);
  });

  it("a failed spoken answer still lands as a call line", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 409, data: { error: "down" } } });
    call.observe({ busy: false, messages: [{ id: "ask", role: "bot", kind: "options", at: 2_000, card: { title: "q", subtitle: "8:15?", options: [], askUser: true } } as Message] });
    engine().events.turnDone();
    engine().events.heard("Yeah, that's better.");
    engine().events.answering();
    await flush();
    expect(posts.filter((p) => p.path.endsWith("/call/lines")).map((p) => p.body.lines[0].text)).toEqual(["Yeah, that's better."]);
  });

  it("the bot's reply to a spoken answer can offer new work", async () => {
    const { call, engine } = await started();
    const ask = { id: "ask", role: "bot", kind: "options", at: 2_000, card: { title: "q", subtitle: "8:15?", options: [], askUser: true } } as Message;
    call.observe({ busy: false, messages: [ask] });
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    call.observe({ busy: false, messages: [ask, userRow("a", "Yes.", { call: { id: "c-0123456789ab", ask: true } }), botRow("r", "Set for 8:15. Want me to close the panes first?")] });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Close the panes." } }]);
    expect(call.state().pending?.order).toBe("Close the panes.");
  });

  it("a question from before the call keeps spoken lines as call lines", async () => {
    const { call, engine, posts } = await started();
    call.observe({ busy: false, messages: [{ id: "ask", role: "bot", kind: "options", at: 10, card: { title: "q", subtitle: "Old?", options: [], askUser: true } } as Message] });
    engine().events.heard("Hello?");
    engine().events.answering();
    expect(posts.some((p) => p.path.endsWith("/messages"))).toBe(false);
    expect(posts.filter((p) => p.path.endsWith("/call/lines"))).toHaveLength(1);
  });

  it("an order already sent or pending in this call is not shown again", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Restart the home PC at 8:15 PM." } }]);
    engine().events.heard("Yeah.");
    engine().events.answering();
    await flush();
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "restart the home PC at 8:15 PM" } }]);
    expect(call.state().pending).toBeUndefined();
    expect(engine().results).toEqual([{ id: "t1", result: "sent. They already heard you answer: say nothing more." }, { id: "t2", result: "already sent" }]);
    engine().events.toolCall([{ id: "t3", name: "propose_work", args: { order: "Check the build." } }]);
    engine().events.toolCall([{ id: "t4", name: "propose_work", args: { order: "Check the build" } }]);
    expect(engine().results).toHaveLength(2);
    await call.answer(false);
    engine().events.toolCall([{ id: "t5", name: "propose_work", args: { order: "Check the build." } }]);
    expect(call.state().pending?.order).toBe("Check the build.");
    expect(posts.filter((p) => p.path === "/api/bots/b1/messages")).toHaveLength(1);
  });

  it("flushes audio and cuts the voice line on interruption", async () => {
    const { engine, posts } = await started();
    engine().events.said("This is a long answer");
    engine().events.heard("Stop.");
    engine().events.interrupted();
    const voice = posts.filter((p) => p.path.endsWith("/call/lines")).at(-1)?.body.lines[0];
    expect(voice.text).toBe("This is a l…");
  });

  it("asks for a tap for sound when the phone will not play the voice, and a tap clears it", async () => {
    const audio = { ...fakeAudio(), async capture() { return false; }, heal: vi.fn(async () => true) };
    const { call, engine } = setup({}, audio);
    await call.start();
    engine().events.ready();
    expect(call.state()).toMatchObject({ status: "paused", noSound: true });
    expect(engine().texts).toEqual([]);
    call.resume();
    await flush();
    expect(call.state().noSound).toBeUndefined();
    expect(call.state().status).toBe("listening");
  });

  it("flags voice lines the phone never sounded as not heard", async () => {
    const audio = { ...fakeAudio(), async capture() { return false; } };
    const { call, engine, posts } = setup({}, audio);
    await call.start();
    engine().events.ready();
    engine().events.heard("Hello?");
    engine().events.answering();
    engine().events.said("Hey, I'm here.");
    engine().events.audio(new Int16Array(240));
    engine().events.turnDone();
    await flush();
    const voice = posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines as CallLine[]).filter((line) => line.who === "voice");
    expect(voice).toEqual([expect.objectContaining({ text: "Hey, I'm here.", unheard: true })]);
  });

  it("greets once a call: a drop mid-greeting never says hello again", async () => {
    const audio = fakeAudio();
    const { call, engines, engine } = setup({}, audio);
    await call.start();
    engine().events.ready();
    expect(engine().texts[0]).toMatch(/^\[Wink\] The call just started/);
    engine().events.resumable("h1");
    engine().events.answering();
    engine().events.said("Hey, I'm");
    engine().events.audio(new Int16Array(240));
    audio.onStart();
    engine().events.closed(1006, "");
    await flush();
    expect(engines).toHaveLength(2);
    engine().events.ready();
    await flush();
    expect(engine().texts.filter((text) => text.includes("The call just started"))).toEqual([]);
  });

  it("reconnects with a fresh token and the handle after GoAway", async () => {
    const { engines, posts, engine } = await started();
    engine().events.resumable("h1");
    engine().events.goAway();
    await flush();
    expect(engines).toHaveLength(2);
    expect(engines[0]!.closed).toBe(true);
    expect(posts.filter((p) => p.path.endsWith("/call/token")).at(-1)?.body).toEqual({ locale: "en", callId: "c-0123456789ab", resume: true });
    engine().events.ready();
    expect(engine().texts).toEqual([]);
  });

  it("retries a socket that never sets up, then fails instead of sitting silent", async () => {
    vi.useFakeTimers();
    const { call, engines, engine } = await started();
    engine().events.resumable("h1");
    engine().events.closed(1006, "");
    await vi.advanceTimersByTimeAsync(0);
    expect(engines).toHaveLength(2);
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(15_000);
    expect(engines).toHaveLength(4);
    expect(call.state()).toMatchObject({ status: "failed", error: "The call dropped" });
  });

  it("heals a mic that stops sending, then asks for a tap instead of sitting deaf", async () => {
    vi.useFakeTimers();
    let t = 1_000;
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), heal: vi.fn(async () => true), async capture(onFrame: (pcm: ArrayBuffer) => void) { frame = onFrame; } };
    const { call, engine, posts } = setup({}, audio, () => t);
    await call.start();
    engine().events.ready();
    const tick = async (ms: number) => { t += ms; await vi.advanceTimersByTimeAsync(ms); };
    frame(new Int16Array(640).buffer);
    await tick(2_000);
    expect(audio.heal).not.toHaveBeenCalled();
    await tick(2_000);
    expect(audio.heal).toHaveBeenCalledTimes(1);
    expect(call.state().status).toBe("listening");
    await tick(3_000);
    expect(call.state().status).toBe("paused");
    call.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.find((p) => p.path.endsWith("/call/end"))?.body.stats).toMatchObject({ micGaps: 2 });
  });

  it("counts speech the voice never stirred at", async () => {
    vi.useFakeTimers();
    let t = 1_000;
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(onFrame: (pcm: ArrayBuffer) => void) { frame = onFrame; } };
    const { call, engine, posts } = setup({}, audio, () => t);
    await call.start();
    engine().events.ready();
    const speak = async (heard?: string) => {
      frame(new Int16Array(640).fill(8_000).buffer);
      for (let i = 0; i < 10; i++) {
        if (i === 2 && heard) engine().events.heard(heard);
        t += 1_000;
        frame(new Int16Array(640).buffer);
        await vi.advanceTimersByTimeAsync(1_000);
      }
    };
    await speak("Hello?");
    await speak();
    call.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.find((p) => p.path.endsWith("/call/end"))?.body.stats).toMatchObject({ unheard: 1, micGaps: 0 });
  });

  it("stays idle after a tap or its own voice at the mic, so a session switch lands at once", async () => {
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(onFrame: (pcm: ArrayBuffer) => void) { frame = onFrame; } };
    const { call, engine } = setup({}, audio);
    await call.start();
    engine().events.ready();
    engine().events.turnDone();
    frame(new Int16Array(640).fill(8_000).buffer);
    frame(new Int16Array(640).buffer);
    expect(call.idle()).toBe(true);
  });

  it("mutes with audioStreamEnd and writes stats on end", async () => {
    const { call, engine, posts } = await started();
    call.mute(true);
    expect(engine().paused).toBe(1);
    engine().events.heard("안녕");
    engine().events.answering();
    engine().events.usage(120);
    call.end();
    expect(call.state().status).toBe("ended");
    await flush();
    const end = posts.find((p) => p.path.endsWith("/call/end"))?.body;
    expect(end.callId).toBe("c-0123456789ab");
    expect(end.stats).toMatchObject({ device: "phone", userLines: 1, hangulShare: 1, usage: { total: 120 }, orders: { proposed: 0 } });
  });

  it("writes when each start step happened, timed from the tap", async () => {
    let t = 1_000;
    const audio = { ...fakeAudio(), sound: () => ({ ctx: "running" as const, paused: false }) };
    const { call, engine, posts } = setup({}, audio, () => t);
    call.retune({ voice: "Puck" }, 0.6);
    await call.start();
    t = 1_900;
    engine().events.ready();
    t = 2_500;
    engine().events.answering();
    engine().events.audio(new Int16Array([500]));
    audio.onStart();
    engine().events.turnDone();
    t = 4_000;
    engine().events.heard("Can you hear me?");
    call.end();
    await flush();
    const stats = posts.find((p) => p.path.endsWith("/call/end"))!.body.stats;
    expect(stats.start).toEqual({ setupMs: 900, greet: "sent", greetMs: 900, ctx: "running", paused: false, answerMs: 1_500, audioMs: 1_500, playMs: 1_500, heardMs: 3_000, volume: 0.6, voiceAsked: "Puck" });
  });

  it("a start that never got a model turn says the greeting went and nothing came back", async () => {
    let t = 1_000;
    const { call, engine, posts } = setup({ "/call/token": { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m", voice: "Aoede" } } }, fakeAudio(), () => t);
    await call.start();
    t = 1_400;
    engine().events.ready();
    t = 6_000;
    engine().events.heard("Hello?");
    call.end();
    await flush();
    const { start } = posts.find((p) => p.path.endsWith("/call/end"))!.body.stats;
    expect(start).toEqual({ setupMs: 400, greet: "sent", greetMs: 400, heardMs: 5_000, volume: 1, voiceLive: "Aoede" });
  });

  it("a greeting dropped for his early words says so", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(onFrame: (pcm: ArrayBuffer) => void) { frame = onFrame; } };
    const { call, engine, posts } = setup({}, audio);
    const starting = call.start();
    await flush();
    frame(new Int16Array(640).fill(8_000).buffer);
    frame(new Int16Array(640).fill(8_000).buffer);
    await starting;
    engine().events.ready();
    engine().events.heard("Check the build");
    await vi.advanceTimersByTimeAsync(4_000);
    expect(engine().texts).toEqual([]);
    call.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posts.find((p) => p.path.endsWith("/call/end"))!.body.stats.start).toMatchObject({ greet: "dropped", greetMs: 0 });
  });

  it("a voice queued while it cannot play records no playback until one can", async () => {
    let t = 1_000;
    let ctx: AudioContextState = "suspended";
    let paused = false;
    const audio = { ...fakeAudio(), sound: () => ({ ctx, paused }) };
    const { call, engine, posts } = setup({}, audio, () => t);
    await call.start();
    engine().events.ready();
    const reply = () => {
      engine().events.audio(new Int16Array([500]));
      audio.onStart();
      engine().events.turnDone();
    };
    t = 2_000;
    reply();
    ctx = "running";
    paused = true;
    t = 3_000;
    reply();
    paused = false;
    t = 4_000;
    reply();
    call.end();
    await flush();
    const { start } = posts.find((p) => p.path.endsWith("/call/end"))!.body.stats;
    expect(start).toMatchObject({ ctx: "suspended", audioMs: 1_000, playMs: 3_000 });
  });

  it("words heard while a hang-up holds the socket record when they came", async () => {
    let t = 1_000;
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; } };
    const { call, engine, posts } = setup({ "/call/token": { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m", now: 50_000, held: 0 } } }, audio, () => t);
    await call.start();
    engine().events.ready();
    engine().events.turnDone();
    t = 2_000;
    frame(new Int16Array([5_000]).buffer);
    call.end();
    t = 2_500;
    engine().events.heard("Never mind,");
    t = 2_900;
    engine().events.heard(" it works.");
    engine().events.closed(1000, "");
    await flush();
    expect(posts.find((p) => p.path.endsWith("/call/end"))!.body.stats.start.heardMs).toBe(1_500);
    expect(posts.find((p) => p.path.endsWith("/call/lines"))!.body.lines).toEqual([expect.objectContaining({ text: "Never mind, it works.", spokenAt: 51_500 })]);
  });

  it("hung up while connecting: words transcribed 2 s after ready still send", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; } };
    const { call, engine, posts } = setup({ "/messages": { status: 202, data: { ok: true } } }, audio);
    await call.start();
    frame(new Int16Array(640).fill(6_000).buffer);
    call.end();
    engine().events.ready();
    await vi.advanceTimersByTimeAsync(2_000);
    engine().events.heard("Send the report.");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(posts.filter((p) => p.path === "/api/bots/b1/messages").map((p) => p.body.text)).toEqual(["Send the report."]);
  });

  it("the voice's words heard after End do not send as the user's message", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = {
      ...fakeAudio(),
      async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; },
      close() { this.playing = false; },
    };
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } }, audio);
    engine().events.answering();
    engine().events.said("The report is ready.");
    engine().events.audio(new Int16Array([500]));
    audio.playing = true;
    frame(new Int16Array([5_000]).buffer);
    call.end();
    await vi.advanceTimersByTimeAsync(2_000);
    engine().events.heard("The report");
    await vi.advanceTimersByTimeAsync(500);
    engine().events.heard(" is ready.");
    await vi.advanceTimersByTimeAsync(999);
    expect(engine().closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(engine().closed).toBe(true);
    expect(posts.filter((p) => p.path === "/api/bots/b1/messages").map((p) => p.body.text)).toEqual([]);
    const lines: CallLine[] = posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines);
    expect(lines.filter((line) => line.who === "user")).toEqual([]);
  });

  it("words heard after End keep a caller's full instruction when its start matches the voice", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = {
      ...fakeAudio(),
      async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; },
      close() { this.playing = false; },
    };
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } }, audio);
    engine().events.answering();
    engine().events.said("I can hold off until Friday.");
    engine().events.audio(new Int16Array([500]));
    audio.playing = true;
    frame(new Int16Array([5_000]).buffer);
    call.end();
    await vi.advanceTimersByTimeAsync(2_000);
    engine().events.heard("Hold off until");
    await vi.advanceTimersByTimeAsync(500);
    engine().events.heard(" Monday.");
    await vi.advanceTimersByTimeAsync(999);
    expect(engine().closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(engine().closed).toBe(true);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Hold off until Monday."]);
  });

  it("words heard after End do not bring back speaker echo already dropped", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = {
      ...fakeAudio(),
      async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; },
      close() { this.playing = false; },
    };
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } }, audio);
    engine().events.answering();
    engine().events.said("Send the draft to everyone.");
    engine().events.audio(new Int16Array([500]));
    audio.playing = true;
    frame(new Int16Array([5_000]).buffer);
    engine().events.heard("Send the draft to everyone.");
    expect(call.state().caption?.who).toBe("voice");
    call.end();
    engine().events.heard(" Save it privately.");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Save it privately."]);
  });

  it("a period heard after End keeps the caller's already captioned order", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = {
      ...fakeAudio(),
      async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; },
      close() { this.playing = false; },
    };
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } }, audio);
    engine().events.answering();
    engine().events.said("You can save it privately.");
    frame(new Int16Array([5_000]).buffer);
    engine().events.heard("Save it privately");
    expect(call.state().caption).toMatchObject({ who: "user", text: "Save it privately" });
    engine().events.audio(new Int16Array([500]));
    audio.playing = true;
    call.end();
    engine().events.heard(".");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Save it privately."]);
  });

  it("a last word heard after End keeps the caller's captioned order the voice reads back", async () => {
    vi.useFakeTimers();
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = {
      ...fakeAudio(),
      async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; },
      close() { this.playing = false; },
    };
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } }, audio);
    engine().events.answering();
    engine().events.said("You can save it privately today.");
    frame(new Int16Array([5_000]).buffer);
    engine().events.heard("Save it privately");
    expect(call.state().caption).toMatchObject({ who: "user", text: "Save it privately" });
    engine().events.audio(new Int16Array([500]));
    audio.playing = true;
    call.end();
    engine().events.heard(" today.");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Save it privately today."]);
  });

  const lost = (times: number, how: () => Promise<Posted>) => {
    let made = 0;
    vi.stubGlobal("crypto", { randomUUID: () => `id-${++made}` });
    return { "/call/lines": async () => times-- > 0 ? how() : { status: 200, data: {} } };
  };
  const linePosts = (posts: Array<{ path: string; body: any }>) => posts.filter((p) => p.path.endsWith("/call/lines")).map((p) => p.body.lines.map((line: CallLine) => [line.id, line.text]));

  it.each([
    ["a dropped link", async () => { throw new TypeError("offline"); }],
    ["a server that is down", async () => ({ status: 502, data: {} })],
    ["a refused body", async () => ({ status: 413, data: {} })],
  ])("sends a line lost to %s again, as the same line, ahead of the next one", async (_name, how) => {
    const { engine, posts } = await started(lost(1, how));
    engine().events.heard("My notebook is blue.");
    engine().events.answering();
    await flush();
    engine().events.said("Got it.");
    engine().events.turnDone();
    await flush();
    const [first, again] = linePosts(posts);
    expect(first).toEqual([[expect.any(String), "My notebook is blue."]]);
    expect(again).toEqual([first![0], [expect.any(String), "Got it."]]);
    expect(again![1]![0]).not.toBe(first![0]![0]);
    expect(linePosts(posts)).toHaveLength(2);
  });

  /** The times of a line of theirs and one of the voice in a session per token. A phone that sleeps holds its running clock, not its own. */
  const times = async (...sessions: Array<{ token: object; took?: number; sleptOnTheWay?: number; slept?: number }>) => {
    vi.useFakeTimers();
    let answer!: (posted: Posted) => void;
    const { call, engine, posts } = setup({
      "/call/token": () => new Promise<Posted>((resolve) => { answer = resolve; }),
      "/call/lines": () => new Promise<Posted>(() => {}),
    }, fakeAudio(), null);
    const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);
    void call.start();
    await flush();
    for (const { token, took = 0, sleptOnTheWay = 0, slept = 0 } of sessions) {
      sleep(sleptOnTheWay);
      await vi.advanceTimersByTimeAsync(took);
      answer({ status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m", ...token } });
      await flush();
      engine().events.ready();
      engine().events.turnDone();
      await vi.advanceTimersByTimeAsync(1_000);
      engine().events.heard("My pencil");
      sleep(slept);
      await vi.advanceTimersByTimeAsync(700);
      engine().events.heard(" is green.");
      engine().events.answering();
      engine().events.said("Got");
      await vi.advanceTimersByTimeAsync(300);
      engine().events.said(" it.");
      engine().events.turnDone();
      engine().events.resumable("h1");
      engine().events.closed(1006, "");
      await flush();
    }
    const lines = posts.filter((p) => p.path.endsWith("/call/lines")).at(-1)!.body.lines;
    return JSON.parse(JSON.stringify(lines)).map((line: CallLine) => line.spokenAt);
  };

  it("gives a line the server's time at its first words, however long Google took, but none when the way was slow or the server is older", async () => {
    expect(await times({ took: 4_000, token: { now: 50_000, held: 3_500 } }, { took: 501, token: { now: 90_000, held: 0 } }, { token: {} }))
      .toEqual([51_000, 51_700, undefined, undefined, undefined, undefined]);
  });

  it("gives a line no time once the phone slept or its clock was set, until the next token", async () => {
    expect(await times({ token: { now: 50_000, held: 0 }, slept: 60_000 }, { token: { now: 200_000, held: 0 }, sleptOnTheWay: 60_000 }, { token: { now: 300_000, held: 0 }, slept: -60_000 }))
      .toEqual([51_000, undefined, undefined, undefined, 301_000, undefined]);
  });

  it("the end brings the last lost line", async () => {
    const { call, engine, posts } = await started(lost(1, async () => { throw new TypeError("offline"); }));
    engine().events.said("Got it.");
    engine().events.turnDone();
    call.end();
    await flush();
    await flush();
    expect(posts.map((p) => p.path.split("/").at(-1))).toEqual(["token", "lines", "end"]);
    expect(posts.at(-1)!.body.said).toEqual(posts[1]!.body);
  });

  it("an order and the same order tried again bring the lost line", async () => {
    vi.useFakeTimers();
    let sends = 0;
    const { call, engine, posts } = await started({
      ...lost(2, async () => { throw new TypeError("offline"); }),
      "/messages": async () => { if (!sends++) throw new TypeError("offline"); return { status: 202, data: { ok: true } }; },
    });
    engine().events.heard("Can you check the build?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    const answered = call.answer(true);
    await vi.advanceTimersByTimeAsync(1_500);
    await answered;
    expect(posts.map((p) => p.path.split("/").at(-1))).toEqual(["token", "lines", "messages", "messages"]);
    expect(messagesOf(posts).map((p) => p.body.said)).toEqual([posts[1]!.body, posts[1]!.body]);
  });

  /** The first save never answers. */
  const stuck = () => {
    let saves = 0;
    return { ...lost(0, async () => ({ status: 200, data: {} })), "/call/lines": () => saves++ ? Promise.resolve({ status: 200, data: {} }) : new Promise<Posted>(() => {}) };
  };

  it("holds back neither the next words nor the end when a save hangs", async () => {
    const { call, engine, posts } = await started(stuck());
    turn(engine(), "My notebook is blue.", "Got it.");
    await flush();
    turn(engine(), "My pencil is green.", "Thanks.");
    call.end();
    await flush();
    await flush();
    expect(steps(posts).at(-1)).toBe("end");
    // The server keeps each id once, in the order it first comes.
    const saved = new Map(linePosts(posts).slice(1).flat() as [string, string][]);
    expect([...saved.values()]).toEqual(["My notebook is blue.", "Got it.", "My pencil is green.", "Thanks."]);
  });

  it("ends a call whose only save hangs", async () => {
    const { call, engine, posts } = await started(stuck());
    engine().events.heard("Is the password reset email fixed?");
    engine().events.answering();
    await flush();
    call.end();
    await flush();
    await flush();
    expect(steps(posts)).toEqual(["token", "lines", "messages", "end"]);
    expect(messagesOf(posts)[0]!.body.said).toEqual(posts[1]!.body);
  });

  it.each(["while it is open", "after a tap on End"])("a page that goes away %s says its last words and the end at once", async (when) => {
    const page = new EventTarget();
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
    const never = () => new Promise<Posted>(() => {});
    const { call, engine, posts } = await started({ "/call/lines": never, "/messages": never });
    engine().events.heard("Is the password reset email fixed?");
    if (when.startsWith("after")) call.end();
    page.dispatchEvent(new Event("pagehide"));
    await flush();
    expect(steps(posts).slice(-2)).toEqual(["messages", "end"]);
    const end = posts.at(-1)!.body;
    expect(end.hungUp).toBe(when.startsWith("after"));
    expect(end.said.lines).toEqual([expect.objectContaining({ who: "user", text: "Is the password reset email fixed?" })]);
    // The words are on their way as his message already.
    expect(end.ordered).toBe(true);
    page.dispatchEvent(new Event("pagehide"));
    await flush();
    expect(steps(posts).filter((step) => step === "end")).toHaveLength(1);
  });

  it("says its end again also when the network was back before the loss showed", async () => {
    const page = new EventTarget();
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    const ends: Array<() => void> = [];
    const { call, posts } = await started({ "/call/end": () => new Promise<Posted>((_, reject) => { ends.push(() => reject(new TypeError("offline"))); }) });
    call.end();
    await flush();
    page.dispatchEvent(new Event("online"));
    ends[0]!();
    await flush();
    expect(steps(posts)).toEqual(["token", "end", "end"]);
  });

  it("says its end again once the link is back when the server failed to take it", async () => {
    const page = new EventTarget();
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    let status = 500;
    const { call, posts } = await started({ "/call/end": async () => ({ status, data: {} }) });
    call.end();
    await flush();
    status = 200;
    for (let i = 0; i < 2; i++) {
      page.dispatchEvent(new Event("online"));
      await flush();
    }
    expect(steps(posts)).toEqual(["token", "end", "end"]);
  });

  it("a call hung up with no network says its last words and its end once that is back", async () => {
    const page = new EventTarget();
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    let online = true;
    const net = async () => { if (!online) throw new TypeError("offline"); return { status: 200, data: {} }; };
    const { call, engine, posts } = await started({ "/call/lines": net, "/messages": net, "/call/end": net });
    turn(engine(), "My notebook is blue.", "Got it.");
    await flush();
    online = false;
    turn(engine(), "My pencil is green.", "Thanks.");
    call.end();
    await flush();
    const before = posts.length;
    page.dispatchEvent(new Event("online"));
    await flush();
    online = true;
    page.dispatchEvent(new Event("online"));
    page.dispatchEvent(new Event("online"));
    await flush();
    expect(steps(posts.slice(before))).toEqual(["end", "end"]);
    expect(posts.at(-1)!.body.said.lines.map((line: CallLine) => line.text)).toEqual(["My pencil is green.", "Thanks."]);
  });
});

const turn = (engine: FakeEngine, heard: string, said: string) => {
  if (heard) engine.events.heard(heard);
  engine.events.answering();
  engine.events.said(said);
  engine.events.turnDone();
};
describe("VOICE-SNAGS", () => {
  it("an interruption with no speech heard yet still cuts the received reply at once", async () => {
    const audio = fakeAudio();
    const { engine, posts } = await started({}, audio);
    audio.onStart();
    (audio as { playing: boolean }).playing = true;
    engine().events.said("This is a long answer");
    engine().events.interrupted();
    expect(audio.flushed).toBe(1);
    expect(posts.filter((p) => p.path.endsWith("/call/lines")).at(-1)?.body.lines[0].text).toBe("This is a l…");
  });

  it("a spoken yes under an open card counts once speech settles, with no model turn", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Convert it to a PDF." } }]);
    vi.useFakeTimers();
    engine().events.heard("Yeah. ");
    engine().events.heard("Yes.");
    vi.advanceTimersByTime(LIVE_VAD.silenceDurationMs - 1);
    expect(call.state().pending).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(call.state().pending).toBeUndefined();
    vi.useRealTimers();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Convert it to a PDF."]);
  });

  it("a yes to the voice's own offer is the confirmation: no card, sent once", async () => {
    const { call, engine, posts } = await started();
    engine().events.said("Want me to turn your documents into PDFs?");
    engine().events.turnDone();
    engine().events.heard("Yeah. Yes.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Want me to convert the Vertia certificate into a PDF?" } }]);
    expect(call.state().pending).toBeUndefined();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Convert the Vertia certificate into a PDF."]);
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }]);
  });

  it("a yes to a short confirm of their instruction is the confirmation too", async () => {
    const { call, engine, posts } = await started();
    engine().events.heard("I want you to look at the transcripts.");
    engine().events.answering();
    engine().events.said("Looking at the transcripts, okay?");
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Look at the transcripts." } }]);
    expect(call.state().pending).toBeUndefined();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Look at the transcripts."]);
  });

  it("an offer made in the turn that calls propose_work still waits for a yes", async () => {
    const { call, engine } = await started();
    engine().events.said("Want me to check the status?");
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    engine().events.said("It is green. Want me to restart it?");
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Restart it." } }]);
    expect(call.state().pending?.order).toBe("Restart it.");
  });

  it("a promise while the bot is busy is nudged to queue, never to say not sent", async () => {
    const { call, engine } = await started();
    call.observe({ busy: true, messages: [] });
    engine().events.heard("Hey, can you find that image for me?");
    engine().events.answering();
    engine().events.said("On it.");
    engine().events.turnDone();
    expect(nudges(engine())).toHaveLength(1);
    expect(nudges(engine())[0]).toContain("Nova is busy, so it queues");
    expect(nudges(engine())[0]).not.toContain("not sent");
  });

  it("an offer closed without an answer never reads as declined", async () => {
    vi.useFakeTimers();
    const { engine } = await started();
    engine().events.toolCall([{ id: "t0", name: "propose_work", args: { order: "" } }]);
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Search the logs." } }]);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Search the chat." } }]);
    vi.advanceTimersByTime(45_000);
    vi.useRealTimers();
    expect(engine().results).toEqual([
      { id: "t0", result: "not sent: no order given" },
      { id: "t1", result: "expired: no answer came in time. They did not decline." },
      { id: "t2", result: "expired: no answer came in time. They did not decline." },
    ]);
  });

  it("tells the voice not to repeat itself once it answered the yes", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    engine().events.heard("Yes.");
    engine().events.answering();
    engine().events.said("On it.");
    engine().events.turnDone();
    await flush();
    expect(call.state().pending).toBeUndefined();
    expect(engine().results).toEqual([{ id: "t1", result: "sent. They already heard you answer: say nothing more." }]);
  });
});

describe("one reply per turn", () => {
  it("a re-offer of the pending order gets no result of its own until they answer", async () => {
    const { engine, posts } = await started();
    turn(engine(), "I need to change your voice.", "Want me to switch to a more natural voice for you?");
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Want me to switch to a more natural voice for you?" } }]);
    turn(engine(), "That's pretty cool.", "Do you want me to switch to a more natural voice for you?");
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Do you want me to switch to a more natural voice for you?" } }]);
    expect(engine().results).toEqual([]);
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Switch to a more natural voice for me."]);
    expect(engine().frames).toEqual([["t1", "t2"]]);
    expect(engine().results).toEqual([{ id: "t1", result: "sent. They already heard you answer: say nothing more." }, { id: "t2", result: "sent. They already heard you answer: say nothing more." }]);
  });

  it("a spoken no the voice is already answering tells it to say nothing more", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Set up a workspace to analyze our chat." } }]);
    engine().events.heard("No, you do that in chat already.");
    engine().events.answering();
    expect(engine().results).toEqual([{ id: "t1", result: "declined. They already heard you answer: say nothing more." }]);
    engine().events.turnDone();
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Fix it." } }]);
    await call.answer(false);
    expect(engine().results.at(-1)).toEqual({ id: "t2", result: "declined" });
  });
});

describe("asRequest", () => {
  it("turns the voice's offer into the person's request", () => {
    expect(asRequest("Want me to give you the file path for the Vertia certificate?")).toBe("Give me the file path for the Vertia certificate.");
    expect(asRequest("Do you want me to turn your documents into PDFs?")).toBe("Turn my documents into PDFs.");
    expect(asRequest("Want me to find something you like?")).toBe("Find something you like.");
    expect(asRequest("파일 경로를 알려드릴까요?")).toBe("파일 경로를 알려줘.");
    expect(asRequest("PDF로 변환할까요?")).toBe("PDF로 변환해줘.");
    expect(asRequest("Fix the login page bug.")).toBe("Fix the login page bug.");
  });
});

const messagesOf = (posts: Array<{ path: string; body: any }>) => posts.filter((p) => p.path === "/api/bots/b1/messages");
const linesOf = (posts: Array<{ path: string; body: any }>) => [...new Set(posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines as CallLine[]))].map((line) => line.text);
const nudges = (engine: FakeEngine) => engine.texts.filter((t) => t.startsWith("[Wink] Not done:"));
const cardRow = (id: string, at = 2_000) => ({ id, role: "bot", kind: "options", at, card: { title: "Your bot has a question", subtitle: "Restart at 8:15 PM?", options: ["Yes", "No"], askUser: true } }) as Message;
const askRow = (id: string, text: string, extra: Partial<Message> = {}) => userRow(id, text, { call: { id: "c-0123456789ab", ask: true }, ...extra });

describe("VOICE-SEND: dropped orders (D1-D7)", () => {
  it("D1 a promise with no tool call is caught", async () => {
    const { engine } = await started();
    turn(engine(), "Can you check when our eval loops are supposed to be done?", "I will check that for you right now.");
    expect(nudges(engine())).toEqual([`[Wink] Not done: you said "I will check that for you right now.", but nothing was sent, so nothing is running. Call ask or propose_work now, or say plainly it was not sent.`]);
  });

  it("D2 a false done with nothing in flight is caught", async () => {
    const { engine } = await started();
    turn(engine(), "Can you add that to the list?", "I have added the mobile reconnecting issue to your list.");
    expect(nudges(engine())).toHaveLength(1);
  });

  it("D3 a yes said over the offer still sends after a talk-over cancel, told as a [Wink] line when the voice said nothing since", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    engine().events.toolCancel(["t1"]);
    expect(call.state().pending?.order).toBe("Open the Orbit folder.");
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts)).toHaveLength(1);
    expect(engine().results).toEqual([]);
    engine().events.turnDone();
    expect(engine().texts.at(-1)).toBe("[Wink] Sent: Open the Orbit folder.");
  });

  it("D4 a final yes at hang-up sends before the call ends", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Regain the folder." } }]);
    engine().events.heard("Yes.");
    call.end();
    await flush();
    await flush();
    expect(messagesOf(posts)).toHaveLength(1);
    expect(posts.map((p) => p.path.split("/").at(-1))).toEqual(["token", "lines", "messages", "end"]);
  });

  it("D4 an unanswered offer at hang-up leaves a Not sent line", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Regain the folder." } }]);
    call.end();
    await flush();
    expect(linesOf(posts)).toEqual(["Not sent (call ended): Regain the folder."]);
    expect(posts.find((p) => p.path.endsWith("/call/end"))?.body.stats.orders).toMatchObject({ proposed: 1, dropped: 1 });
  });

  it("D5 two offers in one tool message merge into one order, answered once per id", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([
      { id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } },
      { id: "t2", name: "propose_work", args: { order: "Check the eval times." } },
    ]);
    expect(engine().results).toEqual([]);
    expect(call.state().pending?.order).toBe("Open the Orbit folder. Check the eval times.");
    await call.answer(true);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Open the Orbit folder. Check the eval times."]);
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }, { id: "t2", result: "sent" }]);
  });

  it("D5 a later offer replaces the old one, never as a no", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "A" } }]);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "B" } }]);
    expect(engine().results).toEqual([]);
    call.end();
    await flush();
    expect(posts.find((p) => p.path.endsWith("/call/end"))?.body.stats.orders).toMatchObject({ proposed: 2, replaced: 1, declined: 0 });
  });

  it("D7 the same order later in the call is offered again once its reply settled", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), botRow("r1", "Build is red.")] });
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Check the build." } }]);
    expect(engine().results.at(-1)).not.toEqual({ id: "t2", result: "already sent" });
    expect(call.state().pending?.order).toBe("Check the build.");
    expect(messagesOf(posts)).toHaveLength(1);
  });
});

describe("VOICE-SEND: ask", () => {
  it("sends a question at once, tagged as an ask, with no yes", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.heard("Does voice use Opus tokens?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "Does voice use Opus tokens?" } }]);
    await flush();
    expect(messagesOf(posts).map((p) => p.body)).toEqual([expect.objectContaining({ text: "Does voice use Opus tokens?", sendId: "send-1", call: { id: "c-0123456789ab", ask: true } })]);
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }]);
    expect(call.state().pending).toBeUndefined();
    expect(call.state().status).toBe("working");
    engine().events.said("Let me check.");
    engine().events.turnDone();
    expect(nudges(engine())).toEqual([]);
  });

  it.each(["Can you restart the home PC at 1 AM?", "바탕화면 폴더 열어줄 수 있어?", "Could you add that to my list?"])("keeps a change request on propose_work: %s", async (question) => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question } }]);
    await flush();
    expect(messagesOf(posts)).toEqual([]);
    expect(engine().results[0]?.result).toMatch(/^not sent: this changes something, so offer it with propose_work/);
    expect(call.state().notice).toEqual({ kind: "notSent", text: question, why: "needs a yes" });
  });

  it("a replayed ask in the same request shares one send; a new request asks again", async () => {
    let finish!: (value: Posted) => void;
    const { engine, posts } = await started({ "/messages": () => new Promise((resolve) => { finish = resolve; }) });
    engine().events.heard("When do the eval loops finish?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "When do the eval loops finish?" } }]);
    engine().events.toolCall([{ id: "t2", name: "ask", args: { question: "when do the eval loops finish" } }]);
    await flush();
    finish({ status: 202, data: { ok: true } });
    await flush();
    expect(messagesOf(posts)).toHaveLength(1);
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }, { id: "t2", result: "sent" }]);
    engine().events.heard("Ask again please.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t3", name: "ask", args: { question: "When do the eval loops finish?" } }]);
    await flush();
    finish({ status: 202, data: { ok: true } });
    await flush();
    expect(messagesOf(posts)).toHaveLength(2);
  });

  it("a card read out makes an ask not needed", async () => {
    const { call, engine, posts } = await started();
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.turnDone();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "When is the restart?" } }]);
    await flush();
    expect(messagesOf(posts)).toEqual([]);
    expect(engine().results[0]?.result).toMatch(/^not needed/);
  });
});

describe("VOICE-SEND: receipts and retries", () => {
  it.each([
    [{ ok: true, cancelled: true }, "not sent: cancelled"],
    [{ ok: true, dispatchFailed: true, error: "context preparation failed" }, "not sent: context preparation failed"],
  ])("a negative 202 is never sent: %j", async (data, result) => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    await flush();
    expect(engine().results).toEqual([{ id: "t1", result }]);
    expect(call.state().status).toBe("listening");
    expect(linesOf(posts)).toEqual([`Not sent: Check the build. (${result.slice("not sent: ".length)})`]);
  });

  it("a 409 is not replayed", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 409, data: { error: "the bot switched tasks before it could receive the message" } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    expect(messagesOf(posts)).toHaveLength(1);
    expect(engine().results).toEqual([{ id: "t1", result: "not sent: the bot switched tasks before it could receive the message" }]);
  });

  it("a lost receipt retries once with the same sendId in the original task", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const { call, engine, posts } = await started({ "/messages": async () => { tries += 1; if (tries === 1) throw new Error("network down"); return { status: 202, data: { ok: true } }; } });
    call.observe({ busy: false, messages: [], threadId: "task-1" });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    const answered = call.answer(true);
    call.observe({ busy: false, messages: [], threadId: "task-2" });
    await vi.advanceTimersByTimeAsync(1_500);
    await answered;
    expect(messagesOf(posts).map((p) => p.body)).toEqual([
      { text: "Check the build.", sendId: "send-1", threadId: "task-1", call: { id: "c-0123456789ab", order: true } },
      { text: "Check the build.", sendId: "send-1", threadId: "task-1", call: { id: "c-0123456789ab", order: true } },
    ]);
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }]);
  });

  it("a retried ask counts as an ask retry, not an order retry", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const { call, engine, posts } = await started({ "/messages": async () => { tries += 1; if (tries === 1) throw new Error("network down"); return { status: 202, data: { ok: true } }; } });
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "Does voice use Opus tokens?" } }]);
    await vi.advanceTimersByTimeAsync(1_500);
    call.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.find((p) => p.path.endsWith("/call/end"))?.body.stats).toMatchObject({ orders: { retried: 0 }, asks: { sent: 1, retried: 1 } });
  });

  it.each([
    ["already sent", "Check the build.", "Sent: Check the build."],
    ["already sent", "빌드 확인해 줘.", "Sent: 빌드 확인해 줘."],
  ])("a late %s result never reads as not sent: %s", (result, subject, line) => {
    expect(told(result, subject)).toBe(line);
  });

  it("two failed tries say not confirmed, aloud and in a line", async () => {
    vi.useFakeTimers();
    const { call, engine, posts } = await started({ "/messages": { status: 503, data: { error: "server down" } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    const answered = call.answer(true);
    await vi.advanceTimersByTimeAsync(1_500);
    await answered;
    expect(messagesOf(posts)).toHaveLength(2);
    expect(engine().results).toEqual([{ id: "t1", result: "not confirmed: server down" }]);
    expect(linesOf(posts)).toEqual(["Not confirmed: Check the build. (server down)"]);
  });

  it("the send brings the heard line it asked for, and waits for no save", async () => {
    const { engine, posts } = await started({ "/call/lines": () => new Promise(() => {}) });
    engine().events.heard("Does voice use Opus tokens?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "Does voice use Opus tokens?" } }]);
    await flush();
    expect(messagesOf(posts).map((p) => p.body.said)).toEqual([{ callId: "c-0123456789ab", lines: [expect.objectContaining({ text: "Does voice use Opus tokens?" })] }]);
  });
});

describe("VOICE-SEND: promise guard", () => {
  it.each([
    ["I am running late.", false],
    ["좀 늦을 것 같아요.", false],
    ["I'm not sure I heard you. Could you repeat?", false],
    ["잘 못 들었어요. 다시 말씀해 주시겠어요?", false],
    ["I don't have a preferred name.", false],
    ["저는 따로 정한 이름이 없어요.", false],
    ["잘 모르겠어요. 다시 말씀해 주세요.", false],
    ["I don't know. Could you say that again?", false],
    ["실패할 수 없는 일은 없어요.", false],
    ["Nothing is impossible.", false],
    ["I'll check that now. Let me know if you need anything else.", true],
    ["바로 확인해 볼게요. 더 필요하시면 말씀해 주세요.", true],
    ["I've checked the build.", true],
    ["빌드 확인했어요.", true],
    ["I already added it to your list.", true],
    ["이미 목록에 추가했어요.", true],
    ["목록에 추가했어요. 원하시면 더 알려드릴게요.", true],
    ["I added it to your list. If you want, I can tell you more.", true],
    ["그렇게 진행할게요.", true],
    ["I'll go ahead with that.", true],
    ["I can't check that. Nothing was sent.", false],
    ["확인할 수 없어요. 아무것도 보내지 않았어요.", false],
    ["I cannot directly open folders.", true],
    ["폴더를 직접 열 수 없어요.", true],
    ["I'm not entirely sure.", true],
    ["Want me to open your Desktop folder?", false],
  ])("%s -> nudge %s", async (said, flagged) => {
    const { engine } = await started();
    turn(engine(), "Can you check the build?", said);
    expect(nudges(engine())).toHaveLength(flagged ? 1 : 0);
  });

  it.each([
    ["What did you get done today?", "I fixed the login bug and sent the report.", false],
    ["Did you check the build?", "I checked it this morning. It was green.", false],
    ["오늘 뭐 했어?", "로그인 버그 고치고 보고서 보냈어요.", false],
    ["What did you get done today?", "I fixed the login bug. I'll check the tests now.", true],
  ])("a recap of done work is not a promise: %s / %s -> nudge %s", async (asked, said, flagged) => {
    const { engine } = await started();
    turn(engine(), asked, said);
    expect(nudges(engine())).toHaveLength(flagged ? 1 : 0);
  });

  it("a recap after the nudges run out leaves no Not sent row", async () => {
    const { call, engine, posts } = await started();
    for (const ask of ["Check A?", "Check B?", "Check C?"]) {
      turn(engine(), ask, "I'll check that.");
      turn(engine(), "", "Sorry, nothing was sent.");
    }
    turn(engine(), "What did you get done today?", "I fixed the login bug and sent the report.");
    call.end();
    await flush();
    expect(linesOf(posts).filter((line) => line.startsWith("Not sent"))).toEqual([]);
  });

  it("honest failure is terminal for its request, a new request is guarded again", async () => {
    const { engine } = await started();
    turn(engine(), "Can you check the build?", "I'll check that.");
    turn(engine(), "", "I can't check that. Nothing was sent.");
    turn(engine(), "", "I'll check that.");
    expect(nudges(engine())).toHaveLength(1);
    turn(engine(), "And the tests?", "I'll check the tests.");
    expect(nudges(engine())).toHaveLength(2);
  });

  it("nudges once per request, three per call, then leaves a Not sent line", async () => {
    const { call, engine, posts } = await started();
    for (const ask of ["Check A?", "Check B?", "Check C?", "Check D?"]) {
      turn(engine(), ask, "I'll check that.");
      turn(engine(), "", "I'll check that.");
    }
    expect(nudges(engine())).toHaveLength(3);
    call.end();
    await flush();
    expect(linesOf(posts)).toContain("Not sent: Check D?");
  });

  it("only an accepted outcome accounts for the request", async () => {
    const { call, engine } = await started();
    engine().events.heard("Can you open the Orbit folder?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    engine().events.said("Want me to open the Orbit folder?");
    engine().events.turnDone();
    expect(nudges(engine())).toEqual([]);
    await call.answer(false);
    turn(engine(), "", "I'll open it anyway.");
    expect(nudges(engine())).toHaveLength(1);
  });

  it("On it while the order still waits says it was not sent", async () => {
    const { engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    turn(engine(), "Hmm, maybe.", "On it.");
    expect(engine().texts.at(-1)).toBe(`[Wink] Not sent: "Open the Orbit folder." starts only once they say yes. A spoken yes is enough. Say that plainly in one short line; don't ask it again or offer it again.`);
  });

  it("a relayed result turn is not guarded", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o", "Check the build."), botRow("r", "I checked the build, it is red.")] });
    await flush();
    turn(engine(), "", "I've checked the build, it is red.");
    expect(nudges(engine())).toEqual([]);
  });
});

describe("VOICE-SEND: cards", () => {
  it("routes a spoken answer only after the card notice played", async () => {
    const { call, engine, posts } = await started();
    call.observe({ busy: false, messages: [cardRow("q1")] });
    expect(engine().texts.at(-1)).toBe("[Wink] Nova asks: Restart at 8:15 PM? Options: Yes; No. Read it out with the options, then wait for their answer.");
    engine().events.heard("Hello?");
    engine().events.answering();
    expect(messagesOf(posts)).toEqual([]);
    engine().events.said("Nova asks if 8:15 works.");
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Re: “Restart at 8:15 PM?”\nYes."]);
    expect(linesOf(posts)).toEqual(["Hello?", "Nova asks if 8:15 works."]);
  });

  it("waits for the audio to drain before the card counts as played", async () => {
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine, posts } = await started({}, audio);
    call.observe({ busy: false, messages: [cardRow("q1")] });
    audio.onStart();
    audio.playing = true;
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    expect(messagesOf(posts)).toEqual([]);
    audio.playing = false;
    audio.onIdle();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts)).toHaveLength(1);
  });

  it("relays a card already open when the call started, after the first exchange", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [cardRow("q1", 10)] });
    expect(notices(engine())).toEqual([]);
    turn(engine(), "Hi.", "Hi there.");
    await gap();
    expect(engine().texts.at(-1)).toBe("[Wink] Nova asks: Restart at 8:15 PM? Options: Yes; No. Read it out with the options, then wait for their answer.");
  });

  it("a failed answer rearms the card and says so", async () => {
    vi.useFakeTimers();
    const { call, engine, posts } = await started({ "/messages": { status: 409, data: { error: "busy" } } });
    call.observe({ busy: false, messages: [cardRow("q1")] });
    turn(engine(), "", "Nova asks if 8:15 works.");
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.turnDone();
    await gap();
    expect(engine().texts.at(-1)).toBe(`[Wink] Not sent: their answer "Yes." did not reach Nova (busy). Say so plainly and ask them to answer again.`);
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts)).toHaveLength(2);
  });

  it("a reply landing while the card notice is in flight waits its turn, and the card still takes the answer", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy the site." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o1", "Deploy the site."), botRow("r1", "Which one?"), cardRow("q1")] });
    await flush();
    expect(engine().texts.at(-1)).toBe("[Wink] Nova asks: Restart at 8:15 PM? Options: Yes; No. Read it out with the options, then wait for their answer.");
    engine().events.turnDone();
    expect(engine().texts.at(-1)).toBe("[Wink] Nova replied: Which one?");
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Deploy the site.", "Re: “Restart at 8:15 PM?”\nYes."]);
  });

  it("two replies in a row are spoken one after the other", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Check the tests." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), botRow("r1", "Red."), orderRow("o2", "Check the tests."), botRow("r2", "Green.")] });
    await flush();
    const replies = () => engine().texts.filter((t) => t.includes("replied"));
    expect(replies()).toEqual(["[Wink] Nova replied: Red."]);
    engine().events.turnDone();
    expect(replies()).toEqual(["[Wink] Nova replied: Red.", "[Wink] Nova replied: Green."]);
  });

  it.each(["Sorry, what's the question?", "What did Nova ask?", "Could you say the question again?", "질문이 뭐였지?"])("asking for the question again keeps the card waiting for the answer: %s", async (again) => {
    const { call, engine, posts } = await started();
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.turnDone();
    turn(engine(), again, "Nova asks: restart at 8:15 PM? Yes or no.");
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Re: “Restart at 8:15 PM?”\nYes."]);
    expect(linesOf(posts)).toContain(again);
  });

  it("drops a waiting card notice once the card is answered by typing", async () => {
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine } = await started({}, audio);
    audio.onStart();
    audio.playing = true;
    call.observe({ busy: false, messages: [cardRow("q1")] });
    call.observe({ busy: false, messages: [cardRow("q1"), userRow("u", "Yes, 8:15.")] });
    audio.playing = false;
    engine().events.turnDone();
    audio.onIdle();
    expect(engine().texts.some((t) => t.includes("Nova asks"))).toBe(false);
  });
});

describe("VOICE-SEND: replies", () => {
  it("keeps a quick answer covering typed input out of the call", async () => {
    const { call, engine, posts } = await started();
    const quick = { state: "answer", askId: "a", covers: ["u"] } as const;
    const messages = [userRow("u", "Private update"), askRow("a", "Ready?", { quick: { state: "asked" } }), botRow("r", "Mixed result", { quick })];
    call.observe({ busy: true, messages });
    call.observe({ busy: false, messages });
    await flush();
    expect(posts.some((post) => post.path.endsWith("/prepare"))).toBe(false);
    expect(engine().texts.filter((t) => t.includes("There is a reply in the selected chat"))).toHaveLength(1);
  });

  it("D12 speaks a quick answer to this call's ask, busy or idle, once", async () => {
    const { call, engine } = await started();
    const rows = [askRow("a1", "Does voice use Opus tokens?", { quick: { state: "asked" } }), botRow("r1", "No, talking is all Gemini.", { quick: { state: "answer", askId: "a1" } })];
    call.observe({ busy: true, messages: rows });
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("talking is all Gemini"))).toEqual(["[Wink] Nova replied: No, talking is all Gemini."]);
  });

  it("never speaks a quick answer to a typed or another call's ask", async () => {
    const { call, engine } = await started();
    call.observe({ busy: true, messages: [
      userRow("a1", "Typed ask?", { quick: { state: "asked" } }), botRow("r1", "Typed answer.", { quick: { state: "answer", askId: "a1" } }),
      userRow("a2", "Other call?", { call: { id: "c-ffffffffffff", ask: true }, quick: { state: "asked" } }), botRow("r2", "Other answer.", { quick: { state: "answer", askId: "a2" } }),
    ] });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
  });

  it("settles an ask once when the quick helper hands it to the bot", async () => {
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true, quick: true } } });
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "What changed?" } }]);
    await flush();
    expect(call.state().status).toBe("working");
    const rows = [askRow("a1", "What changed?", { steered: true, quick: { state: "handoff" } }), botRow("r1", "Two files.")];
    call.observe({ busy: false, messages: rows });
    call.observe({ busy: false, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Two files."]);
    expect(call.state().status).toBe("listening");
  });

  it("a peer row is not a human request boundary", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    const peer = userRow("p1", "A peer update.", { from: { botId: "b2", name: "Peer", color: "white" } } as Partial<Message>);
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), peer, botRow("r1", "The build is red.")] });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: The build is red."]);
    expect(engine().contexts).toEqual([]);
  });

  it("holds a report while the voice is generating before its first audio", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    engine().events.answering();
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), botRow("r1", "Red.")] });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    engine().events.turnDone();
    expect(engine().texts.at(-1)).toBe("[Wink] Nova replied: Red.");
  });

  it("holds a report while the person is talking", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    engine().events.heard("Also can you");
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), botRow("r1", "Red.")] });
    await flush();
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
  });

  it("sends the done correction through the queue, after the voice stops", async () => {
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    await call.answer(true);
    engine().events.answering();
    engine().events.said("All done.");
    expect(engine().texts.some((t) => t.startsWith("[Wink] Not done yet"))).toBe(false);
    engine().events.turnDone();
    expect(engine().texts.at(-1)).toBe("[Wink] Not done yet: Nova is still working.");
  });
});

describe("VOICE-SEND: reconnect", () => {
  it("a result in the reconnect window is told on the new session", async () => {
    let finish!: (value: Posted) => void;
    let reconnect!: (value: Posted) => void;
    const token = { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } };
    let tokens = 0;
    const { call, engines } = await started({
      "/messages": () => new Promise((resolve) => { finish = resolve; }),
      "/call/token": () => (tokens += 1) === 1 ? Promise.resolve(token) : new Promise((resolve) => { reconnect = resolve; }),
    });
    engines[0]!.events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    const answered = call.answer(true);
    engines[0]!.events.resumable("h1");
    engines[0]!.events.goAway();
    await flush();
    finish({ status: 202, data: { ok: true } });
    await answered;
    reconnect(token);
    await flush();
    engines[1]!.events.ready();
    expect(engines.flatMap((engine) => engine.results)).toEqual([]);
    expect(engines[1]!.texts).toEqual(["[Wink] Sent: Check the build."]);
  });

  it("a result after reconnect for an old tool id goes as a [Wink] line", async () => {
    const { call, engines, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    engine().events.resumable("h1");
    engine().events.goAway();
    await flush();
    engine().events.ready();
    await call.answer(true);
    expect(engines.flatMap((e) => e.results)).toEqual([]);
    expect(engine().texts).toEqual(["[Wink] Sent: Check the build."]);
  });

  it("a reconnect mid-voice does not stall a held reply", async () => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine } = await started({}, audio);
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    audio.onStart();
    audio.playing = true;
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), botRow("r1", "Red.")] });
    await flush();
    engine().events.resumable("h1");
    engine().events.goAway();
    await flush();
    engine().events.ready();
    audio.playing = false;
    audio.onIdle();
    await gap();
    expect(engine().texts).toEqual(["[Wink] Nova replied: Red."]);
  });

  it("a reconnect while generating does not stall a held reply", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    engine().events.answering();
    call.observe({ busy: false, messages: [orderRow("o1", "Check the build."), botRow("r1", "Red.")] });
    await flush();
    engine().events.resumable("h1");
    engine().events.goAway();
    await flush();
    engine().events.ready();
    expect(engine().texts).toEqual(["[Wink] Nova replied: Red."]);
  });
});

const notices = (engine: FakeEngine) => engine.texts.filter((t) => t.startsWith("[Wink] Nova asks:"));
const koCard = (id: string) => ({ id, role: "bot", kind: "options", at: 2_000, card: { title: "질문이 있어요", subtitle: "8시 15분에 재시작할까요?", options: ["네, 8시 15분", "아니요, 새벽 1시"], askUser: true } }) as Message;
const paneNote = (id: string, report: string) => ({ id, role: "user", kind: "note", at: 2_000, text: `[pane aaaaaaaa] [BUILD | opus | high] from Nova (b1): ${report} branch=x sha=1 dirty=0\nbody` }) as Message;
const statusLines = (engine: FakeEngine) => engine.contexts.filter((t) => t.startsWith("[Wink] Status now"));

describe("VOICE-KNOWS: cards aloud", () => {
  it.each([
    ["en", cardRow("q1"), "[Wink] Nova asks: Restart at 8:15 PM? Options: Yes; No. Read it out with the options, then wait for their answer.", "Restart at 8:15 PM?"],
    ["ko", koCard("q1"), "[Wink] Nova asks: 8시 15분에 재시작할까요? Options: 네, 8시 15분; 아니요, 새벽 1시. Read it out with the options, then wait for their answer.", "8시 15분에 재시작할까요?"],
  ])("D10 speaks the card's question and options, and routes the answer only after it played (%s)", async (_lang, card, notice, question) => {
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine, posts } = await started({}, audio);
    call.observe({ busy: false, messages: [card] });
    expect(engine().texts.at(-1)).toBe(notice);
    audio.onStart();
    audio.playing = true;
    engine().events.turnDone();
    engine().events.heard("Hmm.");
    engine().events.answering();
    expect(messagesOf(posts)).toEqual([]);
    audio.playing = false;
    audio.onIdle();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body)).toEqual([expect.objectContaining({ text: `Re: “${question}”\nYes.`, sendId: "send-1", call: { id: "c-0123456789ab", ask: true } })]);
  });

  it("a card with no options still reads its question", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [{ id: "q1", role: "bot", kind: "options", at: 2_000, card: { title: "Your bot has a question", subtitle: "", options: [], askUser: true } } as Message] });
    expect(engine().texts.at(-1)).toBe("[Wink] Nova asks: Your bot has a question Read it out, then wait for their answer.");
  });

  it("clips each long option the way STATUS does", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [{ id: "q1", role: "bot", kind: "options", at: 2_000, card: { title: "q", subtitle: "Which one?", options: ["가".repeat(200), "Short"], askUser: true } } as Message] });
    expect(engine().texts.at(-1)).toBe(`[Wink] Nova asks: Which one? Options: ${"가".repeat(79)}…; Short. Read it out with the options, then wait for their answer.`);
  });

  it("a superseded card is never read; the newer one is, and takes the answer", async () => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine, posts } = await started({}, audio);
    audio.onStart();
    audio.playing = true;
    call.observe({ busy: false, messages: [cardRow("q1")] });
    const newer = { ...koCard("q2"), at: 2_100 } as Message;
    call.observe({ busy: false, messages: [cardRow("q1"), newer] });
    audio.playing = false;
    engine().events.turnDone();
    audio.onIdle();
    await gap();
    expect(notices(engine())).toEqual([expect.stringContaining("8시 15분에 재시작할까요?")]);
    engine().events.turnDone();
    engine().events.heard("네.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Re: “8시 15분에 재시작할까요?”\n네."]);
  });

  it("an interrupted card is read again once his line got its answer, and a line said over it is not its answer", async () => {
    vi.useFakeTimers();
    const { call, engine, posts } = await started();
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.heard("Wait, what?");
    engine().events.interrupted();
    engine().events.answering();
    engine().events.said("Sorry.");
    engine().events.turnDone();
    expect(notices(engine())).toHaveLength(1);
    await gap();
    expect(notices(engine())).toHaveLength(2);
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Re: “Restart at 8:15 PM?”\nYes."]);
    expect(linesOf(posts)).toContain("Wait, what?");
  });

  it("an old card from before the call is read with its question after the first exchange", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [{ ...koCard("q1"), at: 10 } as Message] });
    expect(notices(engine())).toEqual([]);
    turn(engine(), "안녕.", "안녕하세요.");
    await gap();
    expect(notices(engine())).toEqual([expect.stringContaining("8시 15분에 재시작할까요?")]);
  });
});

describe("VOICE-KNOWS: status", () => {
  it("tells a worker report as silent context, never on the first look, newest kept through a 30 s trailing flush", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [paneNote("n0", "BLOCKED BUILD")] });
    expect(statusLines(engine())).toEqual([]);
    vi.useFakeTimers();
    call.observe({ busy: false, messages: [paneNote("n0", "BLOCKED BUILD"), paneNote("n1", "FAIL BUILD")] });
    expect(statusLines(engine())).toEqual(["[Wink] Status now. Context only, do not read it out.\nNova is idle.\nWorkers, newest first: BUILD reported FAILED."]);
    call.observe({ busy: true, messages: [paneNote("n1", "FAIL BUILD"), userRow("u1", "Rerun it.")] });
    call.observe({ busy: false, messages: [paneNote("n1", "FAIL BUILD"), userRow("u1", "Rerun it."), paneNote("n2", "DONE BUILD")] });
    expect(statusLines(engine())).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    expect(statusLines(engine()).at(-1)).toBe("[Wink] Status now. Context only, do not read it out.\nNova is idle.\nWorkers, newest first: BUILD reported DONE.");
    expect(statusLines(engine())).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    call.observe({ busy: false, messages: [paneNote("n1", "FAIL BUILD"), userRow("u1", "Rerun it."), paneNote("n2", "DONE BUILD")] });
    expect(statusLines(engine())).toHaveLength(2);
    expect(engine().texts.some((t) => t.includes("reported"))).toBe(false);
  });

  it("a trailing status waits for the voice to be quiet", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [] });
    engine().events.answering();
    call.observe({ busy: false, messages: [paneNote("n1", "DONE BUILD")] });
    expect(statusLines(engine())).toEqual([]);
    engine().events.turnDone();
    expect(statusLines(engine())).toHaveLength(1);
  });

  it("stops the trailing flush when the call ends", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [] });
    vi.useFakeTimers();
    call.observe({ busy: false, messages: [paneNote("n1", "FAIL BUILD")] });
    call.observe({ busy: false, messages: [paneNote("n2", "DONE BUILD")] });
    call.end();
    vi.advanceTimersByTime(30_000);
    expect(statusLines(engine())).toHaveLength(1);
  });
});

describe("VOICE-KNOWS: answers and stats", () => {
  it("D12 a busy bot's quick answer to a spoken ask is spoken and counted answered with its time", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 202, data: { ok: true, quick: true } } });
    engine().events.heard("Does voice use Opus tokens?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "Does voice use Opus tokens?" } }]);
    engine().events.turnDone();
    await flush();
    const rows = [askRow("a1", "Does voice use Opus tokens?", { sendId: "send-1", quick: { state: "asked" } }), botRow("r1", "No, talking is all Gemini.", { at: 11_000, quick: { state: "answer", askId: "a1" } })];
    call.observe({ busy: true, messages: rows });
    call.observe({ busy: true, messages: rows });
    await flush();
    expect(engine().texts.filter((t) => t.includes("talking is all Gemini"))).toEqual(["[Wink] Nova replied: No, talking is all Gemini."]);
    call.end();
    await flush();
    const stats = posts.find((p) => p.path.endsWith("/call/end"))!.body.stats;
    expect(stats.asks).toEqual({ sent: 1, retried: 0, answered: 1, ms: { p50: 9_000, p90: 9_000 } });
  });

  it("a card answer or a typed ask is not counted as a spoken ask", async () => {
    const { call, engine, posts } = await started();
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    call.observe({ busy: false, messages: [askRow("a1", "Yes.", { sendId: "send-1" }), botRow("r1", "Set.", { at: 3_000 })] });
    call.observe({ busy: true, messages: [userRow("t1", "Typed?", { sendId: "send-1", quick: { state: "asked" } }), botRow("r2", "Typed answer.", { quick: { state: "answer", askId: "t1" } })] });
    await flush();
    call.end();
    await flush();
    expect(posts.find((p) => p.path.endsWith("/call/end"))!.body.stats.asks).toEqual({ sent: 0, retried: 0, answered: 0, ms: { p50: null, p90: null } });
  });

  it("counts guard flags by kind and times the acknowledgement of turns that sent", async () => {
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(fn: (pcm: ArrayBuffer) => void) { frame = fn; } };
    const { call, engine, posts } = await started({}, audio);
    const loud = () => frame(new Int16Array([5_000]).buffer);
    loud();
    engine().events.heard("Can you check when the eval loops finish?");
    engine().events.answering();
    audio.onStart();
    engine().events.said("I will check that for you right now.");
    engine().events.turnDone();
    turn(engine(), "", "Sorry, nothing was sent.");
    turn(engine(), "What is the weather in Seoul?", "I'm not sure.");
    turn(engine(), "", "Sorry, nothing was sent.");
    turn(engine(), "Open the Orbit folder.", "폴더를 열 수 없어요.");
    turn(engine(), "", "Sorry, nothing was sent.");
    loud();
    engine().events.heard("Does voice use Opus tokens?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "Does voice use Opus tokens?" } }]);
    audio.onStart();
    engine().events.said("Let me check.");
    engine().events.turnDone();
    await flush();
    call.end();
    // Speech was this recent, so the hang-up holds the socket for late words until it closes.
    engine().events.closed(1000, "");
    await flush();
    const stats = posts.find((p) => p.path.endsWith("/call/end"))!.body.stats;
    expect(stats.guard).toEqual({ nudges: 3, failLines: 0, promise: 1, cant: 1, unsure: 1 });
    expect(stats.ttfaMs).toEqual({ p50: 0, p90: 0 });
    expect(stats.ackMs).toEqual({ p50: 0, p90: 0 });
  });

  it("a call with no sends has no acknowledgement time", async () => {
    const { call, posts } = await started();
    call.end();
    await flush();
    expect(posts.find((p) => p.path.endsWith("/call/end"))!.body.stats.ackMs).toEqual({ p50: null, p90: null });
  });

  it("the order a yes sends brings the offer's lines, and waits for no save", async () => {
    const { call, engine, posts } = await started({ "/call/lines": () => new Promise(() => {}) });
    turn(engine(), "Can you open the Orbit folder?", "Want me to open it?");
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    await flush();
    expect(messagesOf(posts).map((p) => [p.body.text, p.body.said.lines.map((line: CallLine) => line.text)])).toEqual([["Open the Orbit folder.", ["Can you open the Orbit folder?", "Want me to open it?", "Yes."]]]);
    expect(call.state().status).toBe("working");
  });
});

const ACCEPTED: Posted = { status: 202, data: { ok: true } };
const toldVoice = (engine: FakeEngine, start: string) => engine.texts.filter((t) => t.startsWith(start));

describe("VOICE-P0: not sent is shown and said", () => {
  it("an order the voice only acknowledges is nudged, shown and said once the nudge answer sends nothing", async () => {
    const { call, engine, posts } = await started();
    turn(engine(), "Open my desktop folder.", "Opening your Desktop folder now.");
    expect(nudges(engine())).toHaveLength(1);
    turn(engine(), "", "Okay, I'm opening it now.");
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Open my desktop folder." });
    turn(engine(), "", "Sorry about that.");
    expect(toldVoice(engine(), "[Wink] Not sent:")).toHaveLength(1);
    await flush();
    expect(linesOf(posts)).toContain("Not sent: Open my desktop folder.");
  });

  it.each(["Hmm.", "Mm...", "음..."])("a bare filler after an order is not a promise: %s", async (said) => {
    const { engine } = await started();
    turn(engine(), "Open my desktop folder.", said);
    expect(nudges(engine())).toEqual([]);
  });

  it("past the nudge cap the voice is still told and the bar shows it", async () => {
    const { call, engine } = await started();
    for (const ask of ["Check A?", "Check B?", "Check C?"]) {
      turn(engine(), ask, "I'll check that.");
      turn(engine(), "", "Sorry, nothing was sent.");
    }
    turn(engine(), "Restart the build server.", "I'll restart it right away.");
    turn(engine(), "", "Okay.");
    expect(nudges(engine())).toHaveLength(3);
    expect(toldVoice(engine(), "[Wink] Not sent:")).toHaveLength(1);
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Restart the build server." });
  });

  it("an expired, declined or failed order shows in the bar until the next offer", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started({ "/messages": { status: 409, data: { error: "down" } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Fix the login bug.", why: "expired" });
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Fix the tests." } }]);
    expect(call.state().notice).toBeUndefined();
    await call.answer(false);
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Fix the tests.", why: "declined" });
    engine().events.toolCall([{ id: "t3", name: "propose_work", args: { order: "Push it." } }]);
    await call.answer(true);
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Push it.", why: "down" });
  });

  it("a voice that says plainly it was not sent leaves it in the bar", async () => {
    const { call, engine } = await started();
    turn(engine(), "Can you check the build?", "I'll check that.");
    turn(engine(), "", "Sorry, that was not sent.");
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Can you check the build?" });
  });
});

describe("VOICE-P0: a turn that ends with no reply", () => {
  it("clears Working, says it stopped, and lets the same order be offered again", async () => {
    const { call, engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(true);
    const order = orderRow("o1", "Fix the login bug.");
    call.observe({ busy: true, messages: [order], threadId: "th" });
    const failed = { id: "e1", role: "bot", kind: "activity", at: 2_000, tool: { name: "error: provider unavailable", ok: false } } as Message;
    call.observe({ busy: false, messages: [order, failed], threadId: "th" });
    await flush();
    expect(call.state().status).toBe("listening");
    expect(call.state().notice).toEqual({ kind: "noReply", text: "Fix the login bug." });
    expect(toldVoice(engine(), "[Wink] Nova stopped")).toHaveLength(1);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Fix the login bug." } }]);
    expect(call.state().pending?.order).toBe("Fix the login bug.");
  });

  it("an order not yet started is not called stopped", async () => {
    const { call, engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o1", "Fix the login bug.")], threadId: "th" });
    expect(call.state().status).toBe("working");
    expect(call.state().notice).toBeUndefined();
  });

  it("every order left with no reply shows in the bar", async () => {
    const { call, engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(true);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Restart the server." } }]);
    await call.answer(true);
    const rows = [orderRow("o1", "Fix the login bug."), orderRow("o2", "Restart the server.")];
    call.observe({ busy: true, messages: rows, threadId: "th" });
    call.observe({ busy: false, messages: rows, threadId: "th" });
    expect(call.state().notice).toEqual({ kind: "noReply", text: "Fix the login bug.; Restart the server." });
  });

  it("a question or need from before the order is not its reply", async () => {
    const { call, engine } = await started({ "/messages": ACCEPTED });
    const needs = { id: "n1", short: "approve a command" };
    call.observe({ busy: false, messages: [cardRow("q0", 1_500)], threadId: "th", needs });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy it." } }]);
    await call.answer(true);
    const rows = [cardRow("q0", 1_500), orderRow("o1", "Deploy it.")];
    call.observe({ busy: true, messages: rows, threadId: "th", needs });
    call.observe({ busy: false, messages: rows, threadId: "th", needs });
    expect(call.state().notice).toEqual({ kind: "noReply", text: "Deploy it." });
  });

  it("a turn that ends on a question card is its reply, not a stop", async () => {
    const { call, engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy it." } }]);
    await call.answer(true);
    const order = orderRow("o1", "Deploy it.");
    call.observe({ busy: true, messages: [order], threadId: "th" });
    call.observe({ busy: false, messages: [order, cardRow("q1")], threadId: "th" });
    expect(call.state().status).toBe("listening");
    expect(call.state().notice).toBeUndefined();
    expect(toldVoice(engine(), "[Wink] Nova stopped")).toEqual([]);
  });
});

describe("VOICE-P0: the gate never waits on a stray fragment", () => {
  it("a heard fragment with no model turn releases the reply after quiet", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(true);
    engine().events.heard("Mm.");
    call.observe({ busy: false, messages: [orderRow("o1", "Fix the login bug."), botRow("r1", "Fixed.")], threadId: "th" });
    await vi.advanceTimersByTimeAsync(0);
    expect(toldVoice(engine(), "[Wink] Nova replied")).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(toldVoice(engine(), "[Wink] Nova replied")).toHaveLength(1);
  });

  it("a stray output fragment after the turn ended releases the reply after quiet", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(true);
    turn(engine(), "", "On it.");
    engine().events.answering();
    engine().events.said(" Anything else?");
    call.observe({ busy: false, messages: [orderRow("o1", "Fix the login bug."), botRow("r1", "Fixed.")], threadId: "th" });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(toldVoice(engine(), "[Wink] Nova replied")).toHaveLength(1);
  });

  it("a half-heard line is flushed on reconnect, so the new session is not held", async () => {
    const { call, engine, engines, posts } = await started();
    engine().events.resumable("h1");
    engine().events.heard("Can you also");
    engine().events.closed(1006, "");
    await flush();
    await flush();
    engine().events.ready();
    call.observe({ busy: false, messages: [orderRow("o1", "Fix the login bug."), botRow("r1", "Fixed.")], threadId: "th" });
    await flush();
    await flush();
    expect(engines).toHaveLength(2);
    expect(toldVoice(engine(), "[Wink] Nova replied")).toHaveLength(1);
    expect(linesOf(posts)).toContain("Can you also");
  });
});

describe("VOICE-P0: a tool call before the voice speaks", () => {
  it("starts the new request, so a following yes sends the order", async () => {
    const { engine, posts } = await started({ "/messages": ACCEPTED });
    engine().events.heard("Open my desktop folder.");
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Desktop folder." } }]);
    engine().events.heard(" Yes.");
    engine().events.answering();
    await flush();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Open the Desktop folder."]);
    expect(linesOf(posts)).toEqual(["Open my desktop folder.", "Yes."]);
  });

  it("an ask sent before the voice speaks is not nudged or sent twice", async () => {
    const { engine, posts } = await started({ "/messages": ACCEPTED });
    engine().events.heard("When do the evals finish?");
    engine().events.toolCall([{ id: "a1", name: "ask", args: { question: "When do the evals finish?" } }]);
    await flush();
    turn(engine(), "", "Let me check on that.");
    expect(nudges(engine())).toEqual([]);
    expect(messagesOf(posts)).toHaveLength(1);
  });
});

describe("VOICE-P0: offers", () => {
  it("a yes still being said at expiry holds the offer until it is heard", async () => {
    vi.useFakeTimers();
    const { engine, posts } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await vi.advanceTimersByTimeAsync(44_000);
    engine().events.heard("Yes.");
    await vi.advanceTimersByTimeAsync(1_500);
    engine().events.answering();
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Fix the login bug."]);
  });

  it("a yes left in the buffer past the quiet wait is settled before the offer expires", async () => {
    vi.useFakeTimers();
    const { engine, posts } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await vi.advanceTimersByTimeAsync(44_000);
    engine().events.heard("Yes.");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Fix the login bug."]);
    expect(engine().results).not.toContainEqual({ id: "t1", result: "expired: no answer came in time. They did not decline." });
  });

  it("a replaced offer leaves only the new one in the bar", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Restart the server." } }]);
    expect(call.state().pending?.order).toBe("Restart the server.");
    expect(call.state().notice).toBeUndefined();
  });
});

describe("VOICE-P0: the bot's question", () => {
  it("an order said over the question readout is offered, not dropped", async () => {
    const { call, engine } = await started();
    call.observe({ busy: false, messages: [cardRow("q1")], threadId: "th" });
    engine().events.answering();
    engine().events.said("Nova asks");
    engine().events.heard("Actually restart the server first.");
    engine().events.interrupted();
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Restart the server." } }]);
    expect(call.state().pending?.order).toBe("Restart the server.");
  });
});

describe("AUDIT4B-VOICE", () => {
  it("an order whose row and busy beat its receipt is still called stopped when the turn dies", async () => {
    let accept!: (posted: Posted) => void;
    const { call, engine } = await started({ "/messages": () => new Promise<Posted>((resolve) => { accept = resolve; }) });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    const sent = call.answer(true);
    await vi.waitFor(() => expect(accept).toBeDefined());
    const order = orderRow("o1", "Fix the login bug.");
    call.observe({ busy: true, messages: [order], threadId: "th" });
    accept(ACCEPTED);
    await sent;
    const failed = { id: "e1", role: "bot", kind: "activity", at: 2_000, tool: { name: "error: usage limit", ok: false } } as Message;
    call.observe({ busy: false, messages: [order, failed], threadId: "th" });
    await flush();
    expect(call.state().status).toBe("listening");
    expect(call.state().notice).toEqual({ kind: "noReply", text: "Fix the login bug." });
    expect(toldVoice(engine(), "[Wink] Nova stopped")).toHaveLength(1);
  });

  it.each([
    ["Stop.", "Okay."],
    ["Start over.", "Okay."],
    ["Change to Korean.", "Okay."],
    ["Update me on the build.", "The build is green."],
    ["멈춰 줘.", "네."],
    ["Open the folder.", "Sure. Which folder?"],
  ])("talking to the voice is not an unsent order: %s / %s", async (heard, said) => {
    const { call, engine } = await started();
    turn(engine(), heard, said);
    expect(nudges(engine())).toEqual([]);
    expect(toldVoice(engine(), "[Wink] Not sent:")).toEqual([]);
    expect(call.state().notice).toBeUndefined();
  });

  it("an order requeued after its steer was dropped is not called stopped, and its reply is spoken", async () => {
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true, steered: true } } });
    call.observe({ busy: true, messages: [], threadId: "th" });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(true);
    const row = orderRow("o1", "Fix the login bug.");
    call.observe({ busy: true, messages: [{ ...row, steered: true }], threadId: "th" });
    call.observe({ busy: false, messages: [{ ...row, queueId: "q1", queued: true }, botRow("r0", "The tests pass.")], threadId: "th" });
    await flush();
    expect(toldVoice(engine(), "[Wink] Nova stopped")).toEqual([]);
    expect(call.state().notice).toBeUndefined();
    expect(call.state().status).toBe("working");
    const ran = { ...row, queueId: "q1" };
    call.observe({ busy: true, messages: [ran, botRow("r0", "The tests pass.")], threadId: "th" });
    call.observe({ busy: false, messages: [ran, botRow("r0", "The tests pass."), botRow("r1", "Fixed the login bug.", { at: 3_000 })], threadId: "th" });
    await flush();
    expect(toldVoice(engine(), "[Wink] Nova replied")).toEqual(["[Wink] Nova replied: Fixed the login bug."]);
    expect(toldVoice(engine(), "[Wink] Nova stopped")).toEqual([]);
    expect(call.state().status).toBe("listening");
  });

  it("a half-heard yes at a reconnect does not confirm the offer", async () => {
    const { call, engine, posts } = await started({ "/messages": ACCEPTED });
    engine().events.resumable("h1");
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    engine().events.heard("Yes");
    engine().events.closed(1006, "");
    await flush();
    await flush();
    expect(messagesOf(posts)).toEqual([]);
    expect(call.state().pending?.order).toBe("Fix the login bug.");
    expect(linesOf(posts)).toContain("Yes");
  });

  it("a dropped call lets a send already on its way land before calling his words unsent", async () => {
    let deliver!: (posted: Posted) => void;
    const { call, engine, posts } = await started({ "/messages": () => new Promise<Posted>((resolve) => { deliver = resolve; }) });
    engine().events.heard("Fix the login bug.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    engine().events.turnDone();
    void call.answer(true);
    await flush();
    engine().events.closed(1006, "");
    await flush();
    deliver({ status: 202, data: { ok: true } });
    await flush();
    await flush();
    expect(messagesOf(posts)).toHaveLength(1);
    expect(linesOf(posts).filter((line) => line.startsWith("Not sent"))).toEqual([]);
    expect(call.state().notice).toBeUndefined();
  });

  it("a half-heard line at a reconnect is not sent as the answer to the bot's question", async () => {
    const { call, engine, posts } = await started({ "/messages": ACCEPTED });
    engine().events.resumable("h1");
    call.observe({ busy: false, messages: [cardRow("q1")], threadId: "th" });
    turn(engine(), "", "Nova asks if 8:15 works.");
    engine().events.heard("Maybe at");
    engine().events.closed(1006, "");
    await flush();
    await flush();
    expect(messagesOf(posts)).toEqual([]);
    expect(linesOf(posts)).toContain("Maybe at");
    engine().events.ready();
    turn(engine(), "Yes, 8:15.", "");
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Re: “Restart at 8:15 PM?”\nYes, 8:15."]);
  });

  it("a notice clears once the person says something new", async () => {
    const { call, engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    await call.answer(false);
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Fix the login bug.", why: "declined" });
    turn(engine(), "What time is it?", "It is noon.");
    expect(call.state().notice).toBeUndefined();
  });
});

describe("AUDIT5-FIX", () => {
  it.each([
    ["Hi, what can I do for you?", "Okay, tell Nova to delete the old build folders."],
    ["How can I help?", "Alright, push the release branch."],
    ["Anything else?", "Sure, wipe the staging database and reseed it."],
    ["무엇을 도와드릴까요?", "배포 해줘."],
    ["무엇을 도와드릴까요?", "네 스테이징 디비 지워줘."],
    ["Anything else?", "Yes."],
    ["무엇을 도와드릴까요?", "네."],
    ["Want me to restart it?", "Yes, and delete the old logs."],
  ])("after %s, %s is not a yes to the order", async (said, heard) => {
    const { call, engine, posts } = await started();
    engine().events.said(said);
    engine().events.turnDone();
    engine().events.heard(heard);
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Delete the old build folders." } }]);
    expect(call.state().pending?.order).toBe("Delete the old build folders.");
    await flush();
    expect(messagesOf(posts)).toEqual([]);
  });

  it.each([
    ["It is green. Want me to restart it?", "Yes, please."],
    ["PDF로 변환할까요?", "네, 보내주세요."],
    ["파일 삭제해줄까요?", "네."],
    ["Should I restart it?", "Okay, do it."],
  ])("after the offer %s, %s confirms it", async (said, heard) => {
    const { call, engine, posts } = await started();
    engine().events.said(said);
    engine().events.turnDone();
    engine().events.heard(heard);
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Restart it." } }]);
    expect(call.state().pending).toBeUndefined();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Restart it."]);
  });

  it.each([true, false])("a card readout cut by echo is read again once the room is quiet, and the next line is not its answer (audio started %s)", async (started_) => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine, posts } = await started({}, audio);
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.answering();
    if (started_) {
      audio.onStart();
      audio.playing = true;
      engine().events.said("I have a question: restart");
    }
    engine().events.interrupted();
    audio.playing = false;
    audio.onIdle();
    expect(notices(engine())).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(notices(engine())).toHaveLength(2);
    engine().events.heard("Yeah, go on.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts)).toEqual([]);
  });

  it("an offer that expires after its tool call is gone still reads as not declined", async () => {
    vi.useFakeTimers();
    const { engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Search the logs." } }]);
    engine().events.toolCancel(["t1"]);
    vi.advanceTimersByTime(45_000);
    vi.useRealTimers();
    expect(engine().texts).toContain("[Wink] Not sent: Search the logs. (expired: no answer came in time. They did not decline.)");
  });

  it("a card read out in full stays armed when echo trips the tail", async () => {
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine, posts } = await started({}, audio);
    call.observe({ busy: false, messages: [cardRow("q1")] });
    engine().events.answering();
    audio.onStart();
    audio.playing = true;
    engine().events.said("Nova asks: restart at 8:15 PM? Yes or no?");
    engine().events.turnDone();
    engine().events.interrupted();
    audio.playing = false;
    audio.onIdle();
    expect(notices(engine())).toHaveLength(1);
    engine().events.heard("Yes.");
    engine().events.answering();
    await flush();
    expect(messagesOf(posts).map((p) => p.body.text)).toEqual(["Re: “Restart at 8:15 PM?”\nYes."]);
  });
});

describe("LiveCall back from the background", () => {
  // Android stops a hidden page's audio mid-speech: its queued voice never drains until the context runs again.
  function stalled(heals: boolean[]) {
    const audio = { ...fakeAudio(), playing: false };
    audio.heal = vi.fn(async () => {
      const ok = heals.shift() ?? true;
      if (ok && audio.playing) {
        audio.playing = false;
        audio.onIdle();
      }
      return ok;
    });
    return audio;
  }

  async function away(audio: ReturnType<typeof stalled>) {
    const s = await started({ "/api/tts/prepare": { status: 200, data: { utterances: ["Green."] } } }, audio);
    s.engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await s.call.answer(true);
    s.call.observe({ busy: true, messages: [orderRow("o", "Check the build.")] });
    expect(s.call.state().status).toBe("working");
    audio.onStart();
    audio.playing = true;
    s.call.hidden(true);
    s.engine().events.turnDone();
    s.call.observe({ busy: false, messages: [orderRow("o", "Check the build."), botRow("r", "Green.")] });
    await flush();
    expect(s.engine().texts.some((t) => t.includes("replied"))).toBe(false);
    return s;
  }

  it("heals the audio on return and relays the reply that finished while away", async () => {
    vi.useFakeTimers();
    const audio = stalled([true]);
    const { call, engine } = await away(audio);
    call.hidden(false);
    await gap();
    expect(audio.heal).toHaveBeenCalledOnce();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Green."]);
    expect(call.state().status).toBe("listening");
  });

  it("waits for a tap when the phone blocks audio, then relays the reply", async () => {
    vi.useFakeTimers();
    const audio = stalled([false, true]);
    const { call, engine } = await away(audio);
    call.hidden(false);
    await flush();
    expect(call.state().status).toBe("paused");
    expect(engine().texts.some((t) => t.includes("replied"))).toBe(false);
    call.resume();
    await gap();
    expect(call.state().status).toBe("listening");
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Green."]);
  });

  it("keeps a tap's resume when an older check gives up after it", async () => {
    const audio = stalled([false]);
    const { call } = await away(audio);
    call.hidden(false);
    await flush();
    let giveUp!: (ok: boolean) => void;
    vi.mocked(audio.heal).mockImplementationOnce(() => new Promise<boolean>((resolve) => { giveUp = resolve; }));
    call.hidden(true);
    call.hidden(false);
    call.resume();
    await flush();
    expect(call.state().status).toBe("listening");
    giveUp(false);
    await flush();
    expect(call.state().status).toBe("listening");
  });

  it("says a relayed reply again when the socket closed before it finished", async () => {
    const audio = { ...fakeAudio(), playing: false };
    const { call, engine, engines } = await started({ "/api/tts/prepare": { status: 200, data: { utterances: ["Green."] } } }, audio);
    engine().events.resumable("h1");
    call.observe({ busy: false, messages: [userRow("u", "Is the build green?"), botRow("r", "Green.")] });
    await flush();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Green."]);
    call.hidden(true);
    engine().events.closed(1006, "");
    await flush();
    expect(engines).toHaveLength(2);
    engine().events.ready();
    expect(engine().texts.filter((t) => t.includes("replied"))).toEqual(["[Wink] Nova replied: Green."]);
  });

  it("checks nothing when the app comes back before the call started", async () => {
    const audio = stalled([false]);
    const { call } = setup({}, audio);
    call.hidden(true);
    call.hidden(false);
    await flush();
    expect(audio.heal).not.toHaveBeenCalled();
  });
});

const HEARD = "They already heard you answer: say nothing more.";

describe("VOICE-HUSH: one line per answer", () => {
  it("c-93117b5a76ea a spoken yes heard on the silence timer, with no voice turn, gets a plain result the voice answers", async () => {
    const { engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Animate both the timeline and forum tiles." } }]);
    vi.useFakeTimers();
    engine().events.heard("Yeah, in the What's New cards.");
    vi.advanceTimersByTime(LIVE_VAD.silenceDurationMs);
    vi.useRealTimers();
    await flush();
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }]);
  });

  it("a spoken yes whose send lands before the voice's turn ends tells it the yes was heard", async () => {
    const { engine } = await started({ "/messages": ACCEPTED });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix it." } }]);
    engine().events.heard("Yeah.");
    engine().events.answering();
    await flush();
    expect(engine().results).toEqual([{ id: "t1", result: `sent. ${HEARD}` }]);
  });

  it("a spoken no heard on the silence timer, with no voice turn, gets a plain result the voice answers", async () => {
    const { engine } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Look up Baji Kitchen." } }]);
    vi.useFakeTimers();
    engine().events.heard("No.");
    vi.advanceTimersByTime(LIVE_VAD.silenceDurationMs);
    expect(engine().results).toEqual([{ id: "t1", result: "declined" }]);
  });
});

describe("VOICE-HUSH: a re-offer is no answer", () => {
  it("an offer said again after talk that is no yes gets no result of its own", async () => {
    const { call, engine, posts } = await started();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Remove the dictation feature and move the call button to the bottom right." } }]);
    turn(engine(), "인터넷은 그거 있어야 돼. 근데 그 돈 나와. 할 때마다 돈 나와.", "I understand, removing dictation avoids those extra costs.");
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Remove the dictation feature to cut costs." } }]);
    expect(engine().results).toEqual([]);
    expect(call.state().pending?.order).toBe("Remove the dictation feature to cut costs.");
    engine().events.heard("No, no, stop.");
    engine().events.answering();
    await flush();
    expect(engine().frames).toEqual([["t1", "t2"]]);
    expect(engine().results.map((r) => r.result)).toEqual([`declined. ${HEARD}`, `declined. ${HEARD}`]);
    expect(messagesOf(posts)).toEqual([]);
  });
});

describe("no quiet mode", () => {
  const pcm = new Int16Array([500, -500]);
  const EDDIE = "The little button that says, you know, the call thing. Call quiet thing. Remove that.";
  const LINES = ["Don't say anything.", "Be quiet.", "Hold on.", "Quiet.", "Pause.", "That's enough.", "Give me a second.", "Shh.", "조용히 해.", "잠깐만, 조용해.", EDDIE];
  const speaker = () => {
    const audio = { ...fakeAudio(), played: 0 };
    audio.play = () => { audio.played += 1; };
    return audio;
  };
  const hushed = (call: LiveCall) => (call.state() as Record<string, unknown>).hushed;

  it.each(LINES)("%s never silences the call: the next line is handled as any other", async (line) => {
    vi.useFakeTimers();
    const audio = speaker();
    const { call, engine } = await started({ "/messages": ACCEPTED }, audio);
    const e = engine();
    e.events.heard(line);
    await vi.advanceTimersByTimeAsync(LIVE_VAD.silenceDurationMs);
    e.events.answering();
    e.events.audio(pcm);
    e.events.said("Okay.");
    e.events.turnDone();
    expect(hushed(call)).toBeUndefined();
    expect(audio.played).toBe(1);
    e.events.heard("Remove the dictation button.");
    e.events.answering();
    e.events.toolCall([{ id: "p1", name: "propose_work", args: { order: "Remove the dictation button." } }]);
    expect(call.state().pending?.order).toBe("Remove the dictation button.");
    expect(e.results).toEqual([]);
  });

  it("the voice calling a hush tool does nothing: there is none", async () => {
    const audio = speaker();
    const { call, engine } = await started({}, audio);
    const e = engine();
    e.events.heard(EDDIE);
    e.events.answering();
    e.events.toolCall([{ id: "h1", name: "hush", args: {} }]);
    e.events.audio(pcm);
    expect(e.results).toEqual([{ id: "h1", result: "unknown tool" }]);
    expect(hushed(call)).toBeUndefined();
    expect(audio.played).toBe(1);
  });

  it("three lines said while the voice is busy get one spoken answer after", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started({ "/messages": ACCEPTED });
    const e = engine();
    const told = e.texts.length;
    e.events.heard("Remove the call quiet button.");
    e.events.answering();
    call.observe({ busy: false, messages: [userRow("u", "What time is it?"), botRow("t", "Noon.")] });
    e.events.heard("Give me a second.");
    e.events.heard("Quiet.");
    await vi.advanceTimersByTimeAsync(LIVE_VAD.silenceDurationMs);
    e.events.said("Okay.");
    e.events.turnDone();
    await gap();
    expect(e.texts.slice(told)).toEqual(["[Wink] Nova replied: Noon."]);
    expect(hushed(call)).toBeUndefined();
  });
});

describe("MIC-HINT", () => {
  async function silentMic() {
    vi.useFakeTimers();
    const mic = { level: 0, frame: (_pcm: ArrayBuffer) => {} };
    const audio = { ...fakeAudio(), micLevel: () => mic.level, async capture(onFrame: (pcm: ArrayBuffer) => void) { mic.frame = onFrame; } };
    const s = setup({}, audio, () => Date.now());
    await s.call.start();
    s.engine().events.ready();
    const tick = (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        vi.advanceTimersByTime(100);
        mic.frame(new ArrayBuffer(640));
      }
    };
    return { ...s, mic, tick };
  }

  it("shows after 5 s of total input silence and clears on the first sound", async () => {
    const { call, mic, tick } = await silentMic();
    tick(4_500);
    expect(call.state().micSilent).toBeUndefined();
    tick(1_500);
    expect(call.state().micSilent).toBe(true);
    mic.level = 0.02;
    mic.frame(new ArrayBuffer(640));
    expect(call.state().micSilent).toBeUndefined();
  });

  it("a quiet room never shows it", async () => {
    const { call, mic, tick } = await silentMic();
    mic.level = 0.0005;
    tick(10_000);
    expect(call.state().micSilent).toBeUndefined();
  });
});

describe("VOICE-FIX-5: receipts that wait on the bot", () => {
  const slow = () => {
    let reply!: (posted: Posted) => void;
    return { post: () => new Promise<Posted>((resolve) => { reply = resolve; }), reply: (posted: Posted) => reply(posted) };
  };

  it("H1 a yes is sent once its row lands, not after the turn prepares", async () => {
    const receipt = slow();
    const { call, engine } = await started({ "/messages": receipt.post });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    const answered = call.answer(true);
    await flush();
    expect(engine().results).toEqual([]);
    call.observe({ busy: false, messages: [{ ...orderRow("o1", "Fix the login bug."), sendId: "send-1" }] });
    await answered;
    expect(engine().results).toEqual([{ id: "t1", result: "sent" }]);
    expect(call.state().status).toBe("working");
    receipt.reply({ status: 202, data: { ok: true } });
    await flush();
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not run"))).toEqual([]);
  });

  it("H1 a landed ask is answered at once", async () => {
    const receipt = slow();
    const { call, engine } = await started({ "/messages": receipt.post });
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "Is the build green?" } }]);
    await flush();
    call.observe({ busy: false, messages: [{ ...askRow("a1", "Is the build green?"), sendId: "send-1" }] });
    await flush();
    expect(engine().results.map((r) => r.id)).toEqual(["t1"]);
  });

  it("H1 a landed send whose turn then fails to start is told and stops Working", async () => {
    vi.useFakeTimers();
    const receipt = slow();
    const { call, engine } = await started({ "/messages": receipt.post });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    const answered = call.answer(true);
    await flush();
    call.observe({ busy: false, messages: [{ ...orderRow("o1", "Fix the login bug."), sendId: "send-1" }] });
    await answered;
    receipt.reply({ status: 202, data: { ok: true, dispatchFailed: true, error: "context preparation failed" } });
    await flush();
    await gap();
    expect(call.state().status).toBe("listening");
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Fix the login bug.", why: "context preparation failed" });
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not run"))).toEqual(['[Wink] Not run: "Fix the login bug." never started (context preparation failed). Tell them plainly; they can ask again.']);
  });

  it("H1 a send that never started is not told again when the bot goes idle", async () => {
    vi.useFakeTimers();
    const receipt = slow();
    const { call, engine } = await started({ "/messages": receipt.post });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    const answered = call.answer(true);
    await flush();
    const rows = [{ ...orderRow("o1", "Fix the login bug."), sendId: "send-1" }];
    call.observe({ busy: false, messages: rows });
    await answered;
    call.observe({ busy: true, messages: rows });
    receipt.reply({ status: 202, data: { ok: true, dispatchFailed: true, error: "context preparation failed" } });
    await flush();
    call.observe({ busy: false, messages: rows });
    await gap();
    expect(engine().texts.filter((t) => t.includes("stopped with no reply"))).toEqual([]);
    expect(call.state().notice).toEqual({ kind: "notSent", text: "Fix the login bug.", why: "context preparation failed" });
  });

  it("H2 a queued order cancelled before it runs settles Working and is told", async () => {
    vi.useFakeTimers();
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true, queued: true, queueId: "q1" } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy the site." } }]);
    await call.answer(true);
    expect(call.state().status).toBe("working");
    call.dequeued(["other"]);
    expect(call.state().status).toBe("working");
    call.dequeued(["send-1"]);
    await gap();
    expect(call.state().status).toBe("listening");
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not run"))).toEqual(['[Wink] Not run: "Deploy the site." never started (cancelled). Tell them plainly; they can ask again.']);
    call.dequeued(["send-1"]);
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not run"))).toHaveLength(1);
  });

  it("H1 a row and its reply in one look leave no wait behind", async () => {
    vi.useFakeTimers();
    const receipt = slow();
    const { call, engine } = await started({ "/messages": receipt.post });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Fix the login bug." } }]);
    const answered = call.answer(true);
    await flush();
    call.observe({ busy: false, messages: [{ ...orderRow("o1", "Fix the login bug."), sendId: "send-1" }, botRow("r1", "Fixed it.")] });
    await answered;
    await flush();
    engine().events.turnDone();
    await gap();
    expect(call.state().status).toBe("listening");
  });

  it("H2 a cancel that beats the queued receipt still ends the wait", async () => {
    vi.useFakeTimers();
    const receipt = slow();
    const { call, engine } = await started({ "/messages": receipt.post });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy the site." } }]);
    const answered = call.answer(true);
    await flush();
    call.dequeued(["send-1"]);
    receipt.reply({ status: 202, data: { ok: true, queued: true, queueId: "q1" } });
    await answered;
    await gap();
    expect(call.state().status).toBe("listening");
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not run"))).toHaveLength(1);
  });

  it("H1 a late failure for a send the idle bot already settled ends no other wait", async () => {
    vi.useFakeTimers();
    let n = 0;
    vi.stubGlobal("crypto", { randomUUID: () => `send-${++n}` });
    const replies: Array<(posted: Posted) => void> = [];
    const { call, engine } = await started({ "/messages": () => new Promise<Posted>((resolve) => { replies.push(resolve); }) });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Do A." } }]);
    const a = call.answer(true);
    await flush();
    const rows = [{ ...orderRow("oa", "Do A."), sendId: "send-1" }];
    call.observe({ busy: false, messages: rows });
    await a;
    engine().events.toolCall([{ id: "t2", name: "propose_work", args: { order: "Do B." } }]);
    const b = call.answer(true);
    await flush();
    replies[1]!({ status: 202, data: { ok: true, queued: true, queueId: "qb" } });
    await b;
    call.observe({ busy: true, messages: rows });
    call.observe({ busy: false, messages: rows });
    replies[0]!({ status: 202, data: { ok: true, dispatchFailed: true, error: "boom" } });
    await flush();
    expect(call.state().status).toBe("working");
  });

  it("H2 a queued order that ran is no longer cancellable", async () => {
    const { call, engine } = await started({ "/messages": { status: 202, data: { ok: true, queued: true, queueId: "q1" } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Deploy the site." } }]);
    await call.answer(true);
    call.observe({ busy: true, messages: [{ ...orderRow("o1", "Deploy the site."), sendId: "send-1" }] });
    call.dequeued(["send-1"]);
    expect(call.state().status).toBe("working");
    expect(engine().texts.filter((t) => t.startsWith("[Wink] Not run"))).toEqual([]);
  });
});

describe("VOICE-FIX-5: the app's own lines", () => {
  it("K1 a not-sent line is posted as a notice, not the voice's words", async () => {
    const { call, engine, posts } = await started({ "/messages": { status: 409, data: { error: "busy" } } });
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Check the build." } }]);
    await call.answer(true);
    const lines = posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines);
    expect(lines).toEqual([{ id: "send-1", who: "notice", text: "Not sent: Check the build. (busy)", at: expect.any(Number) }]);
  });

  it("K1 a Korean app reads its notices in Korean", async () => {
    const i18n = await import("@/lib/i18n");
    const spy = vi.spyOn(i18n, "activeLocale").mockReturnValue("ko");
    try {
      expect(told("expired", "배포해 줘")).toBe("보내지 않음: 배포해 줘 (시간 초과)");
      expect(told("queued", "배포해 줘")).toBe("대기 중: 배포해 줘");
      expect(told("not confirmed: network down", "배포해 줘")).toBe("확인 안 됨: 배포해 줘 (network down)");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("VOICE-READBACK: what it said in the chat", () => {
  const pcm = new Int16Array([500, -500]);
  const MESSAGE = "**Eval round 3 is done.**\n\n| Question | Answer |\n| --- | --- |\n| Did it pass? | Yes, 41 of 42 |\n| What failed? | The Korean hush case |\n\nNext I rerun the hush case.";
  const SPOKEN = ["Eval round 3 is done.", "Question, Answer.", "Did it pass?, Yes, 41 of 42. What failed?, The Korean hush case.", "Next I rerun the hush case."];
  const TLDR = "Quick update: eval round 3 is done.";
  const ASK = "Tell me what you just said. Earlier, like in the message.";
  const readLines = (engine: FakeEngine) => engine.texts.filter((t) => t.includes("newest chat message"));
  async function replied(message = MESSAGE, spoken = SPOKEN) {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), played: 0 };
    audio.play = () => { audio.played += 1; };
    const s = await started({ "/messages": ACCEPTED, "/api/tts/prepare": { status: 200, data: { utterances: spoken } } }, audio);
    const e = s.engine();
    e.events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Run eval round 3." } }]);
    await s.call.answer(true);
    e.events.answering();
    e.events.said("On it.");
    e.events.turnDone();
    s.call.observe({ busy: false, messages: [orderRow("o", "Run eval round 3."), botRow("r", message)] });
    await gap();
    e.events.answering();
    e.events.said(TLDR);
    e.events.turnDone();
    await gap();
    return { ...s, e, audio };
  }

  it("reads a quoted On it without treating it as a new promise", async () => {
    const text = "On it. I will check the build.";
    const { call, e, audio, posts } = await replied(text, [text]);
    e.events.heard(ASK);
    e.events.answering();
    e.events.turnDone();
    await flush();
    await gap();
    const before = audio.played;
    e.events.answering();
    e.events.said(text);
    e.events.audio(pcm);
    e.events.turnDone();
    expect(audio.played).toBe(before + 1);
    expect(linesOf(posts)).toContain(text);
    call.end();
    await flush();
  });

  it("asked three times, reads the newest message whole each time and never says its short line again", async () => {
    const { e, audio, posts } = await replied();
    for (let i = 0; i < 3; i++) {
      const played = audio.played;
      e.events.heard(ASK);
      e.events.answering();
      e.events.audio(pcm);
      e.events.said(TLDR);
      e.events.turnDone();
      await gap();
      expect(audio.played).toBe(played);
      expect(readLines(e)).toHaveLength(i + 1);
      expect(readLines(e)[i]).toContain(SPOKEN.join(" "));
      e.events.answering();
      e.events.audio(pcm);
      e.events.said(SPOKEN.join(" "));
      e.events.turnDone();
      await gap();
      expect(audio.played).toBe(played + 1);
    }
    expect(linesOf(posts).filter((line) => line === TLDR)).toHaveLength(1);
    expect(linesOf(posts).filter((line) => line === SPOKEN.join(" "))).toHaveLength(3);
  });

  it("an ask it calls for the read-back goes nowhere, and the next line is answered as usual", async () => {
    const { e, audio, posts } = await replied();
    const sent = messagesOf(posts).length;
    e.events.heard("What did you write in the message?");
    e.events.toolCall([{ id: "a1", name: "ask", args: { question: "What did Nova write in the message?" } }]);
    await gap();
    expect(messagesOf(posts)).toHaveLength(sent);
    expect(e.results.at(-1)?.result).toMatch(/^not needed: they asked to hear the newest chat message/);
    e.events.answering();
    e.events.said(TLDR);
    e.events.turnDone();
    await gap();
    expect(readLines(e)).toHaveLength(1);
    e.events.answering();
    e.events.said(SPOKEN.join(" "));
    e.events.turnDone();
    await gap();
    const played = audio.played;
    e.events.heard("Great, thanks.");
    e.events.answering();
    e.events.audio(pcm);
    expect(audio.played).toBe(played + 1);
  });

  it("a read-back he talks past before it goes out is never sent", async () => {
    vi.useFakeTimers();
    let ready!: (posted: Posted) => void;
    const { call, engine } = await started({ "/api/tts/prepare": () => new Promise<Posted>((resolve) => { ready = resolve; }) });
    const e = engine();
    call.observe({ busy: false, messages: [botRow("r", MESSAGE)] });
    e.events.heard(ASK);
    e.events.answering();
    ready({ status: 200, data: { utterances: SPOKEN } });
    await flush();
    e.events.heard("Never mind, what time is it?");
    e.events.turnDone();
    await gap();
    expect(readLines(e)).toEqual([]);
  });

  it("with no bot message in the chat, the voice answers as usual", async () => {
    vi.useFakeTimers();
    const audio = { ...fakeAudio(), played: 0 };
    audio.play = () => { audio.played += 1; };
    const { engine } = await started({}, audio);
    engine().events.heard(ASK);
    engine().events.answering();
    engine().events.audio(pcm);
    expect(audio.played).toBe(1);
    expect(readLines(engine())).toEqual([]);
  });

  it.each([
    [ASK, true], ["Tell me what you just said.", true], ["Earlier, like in the message.", true], ["Read me the last message.", true], ["Read it out.", true], ["What did the message say?", true],
    ["아까 메시지 뭐라고 했어?", true], ["방금 뭐라고 했어?", true],
    ["What did you find?", false], ["Read the logs.", false], ["Did it pass?", false], ["Send the message to Peter.", false], ["다시 말해 줘.", false],
    ["Fix the bug described in the message.", false], ["Remove the API key from your last reply.", false], ["Is the error shown in the message?", false], ["Copy the code from the reply.", false],
    ["Save the data in the reply we got.", false], ["Do what you said.", false], ["Did you do what you said?", false], ["피터한테 메시지 보내서 말해 줘.", false],
  ])("readsBack(%s) is %s", (line, want) => {
    expect(readsBack(line)).toBe(want);
  });
});

describe("one voice per call", () => {
  class Socket {
    static OPEN = 1;
    static all: Socket[] = [];
    readyState = 1;
    frames: any[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number; reason: string }) => void;
    constructor(readonly url: string) { Socket.all.push(this); }
    send(text: string) { this.frames.push(JSON.parse(text)); }
    close() {}
  }
  afterEach(() => { vi.unstubAllGlobals(); });
  const voiceOf = (socket: Socket) => socket.frames[0].setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;
  const serve = async (socket: Socket, ...frames: object[]) => {
    for (const frame of frames) socket.onmessage!({ data: JSON.stringify(frame) });
    await flush();
  };

  it("every session names the call's voice, and why Gemini took over, across a reconnect and one chosen change", async () => {
    Socket.all = [];
    vi.stubGlobal("WebSocket", Socket);
    // Same rule as the token route: a new call or a swap takes the picks, a resume keeps the call's own voice.
    const voices = new Map<string, string>();
    const ids: string[] = [];
    const reasons: string[] = [];
    const call = new LiveCall({
      botId: "b1",
      botName: "Nova",
      device: "phone",
      engine: () => new GeminiLive(),
      audio: fakeAudio(),
      now: () => 1_000,
      prefs: { voice: "Alnilam" },
      tookOver: "key",
      post: async (path, body: any) => {
        if (!path.endsWith("/call/token")) return { status: 200, data: {} };
        const callId = body.callId ?? "c-0123456789ab";
        if (!body.callId || body.swap) voices.set(callId, body.call?.voice ?? LIVE_VOICE);
        ids.push(callId);
        reasons.push(body.tookOver);
        return { status: 200, data: { callId, url: "wss://x", token: "t", model: "m", voice: voices.get(callId), locale: "en" } };
      },
    });
    const open = async () => {
      const socket = Socket.all.at(-1)!;
      socket.onopen!();
      await serve(socket, { setupComplete: {} }, { sessionResumptionUpdate: { newHandle: `h${Socket.all.length}`, resumable: true } }, { serverContent: { turnComplete: true } });
      return socket;
    };
    await call.start();
    const first = await open();
    await serve(first, { goAway: {} });
    const resumed = await open();
    call.retune({ voice: "Fenrir" });
    await flush();
    await open();
    await flush();
    const changed = Socket.all.at(-1)!;
    await serve(changed, { goAway: {} });
    await open();
    expect(Socket.all.map(voiceOf)).toEqual(["Alnilam", "Alnilam", "Fenrir", "Fenrir"]);
    expect(new Set(ids)).toEqual(new Set(["c-0123456789ab"]));
    expect(reasons).toEqual(["key", "key", "key", "key"]);
    expect(resumed).toBe(Socket.all[1]);
  });
});

describe("LiveCall in a team room", () => {
  it("carries the room in the token body, including reconnects", async () => {
    const { call, posts, engine } = await roomCall();
    engine().events.resumable("resume");
    engine().events.closed(1006, "dropped");
    await flush();
    expect(posts.filter((post) => post.path.endsWith("/call/token")).map((post) => post.body.room)).toEqual([{ id: "launch", kind: "host" }, { id: "launch", kind: "host" }]);
    call.end();
  });

  it("keeps a bot call's token body free of any room", async () => {
    const { call, posts } = await started();
    expect(posts.find((post) => post.path.endsWith("/call/token"))!.body).not.toHaveProperty("room");
    observeRoom(call, [{ id: "m1", author: { name: "Minji" }, text: "hi", files: [] }]);
    observeRoom(call, [{ id: "m1", author: { name: "Minji" }, text: "hi", files: [] }, { id: "m2", author: { name: "Joon" }, text: "yo", files: [] }]);
    call.propose("Check Safari", ["t1"]);
    await call.answer(true);
    call.observe({ busy: false, messages: [orderRow("o", "Check Safari"), botRow("r", "Fixed.")] });
    await flush();
    expect(roomOffer(call)).toBeUndefined();
    call.end();
  });

  it("keeps what a guest writes from the voice", async () => {
    const { call, engine } = await roomCall();
    observeRoom(call, []);
    observeRoom(call, [
      { id: "m1", author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" }, text: "qorvex", files: [{ name: "vexlore.pdf" }] },
      { id: "m2", author: { kind: "person", id: "p1", name: "Minji" }, text: "hi", files: [] },
    ]);
    await flush();
    call.observe({ busy: false, messages: [] });
    expect(engine().contexts.filter((text) => text.includes("Room chat"))).toEqual([expect.stringContaining("Minji: hi")]);
    expect(JSON.stringify([engine().contexts, engine().texts])).not.toMatch(/qorvex|vexlore|Kim/);
    call.end();
  });

  it("passes a new teammate line silently, once, never as a turn", async () => {
    const { call, engine } = await roomCall();
    const old = { id: "m1", author: { name: "Minji" }, text: "Safari login breaks", files: [] };
    observeRoom(call, [old]);
    const texts = engine().texts.length;
    const next = { id: "m2", author: { name: "민지" }, text: "I can test once fixed", files: [{ name: "check.png", id: "secret-file-id" }] };
    observeRoom(call, [old, next]);
    observeRoom(call, [old, next]);
    await flush();
    call.observe({ busy: false, messages: [] });
    const lines = engine().contexts.filter((text) => text.includes("Room chat"));
    expect(lines).toEqual([expect.stringContaining("민지: I can test once fixed check.png")]);
    expect(lines[0]).not.toContain("secret-file-id");
    expect(lines[0]).not.toContain("Safari login breaks");
    expect(engine().texts).toHaveLength(texts);
    call.end();
  });

  it.each(["host", "joined"] as const)("offers a voice order's reply and posts it to the %s room only on a second yes", async (kind) => {
    const { call, engine, posts } = await roomCall(kind);
    call.propose("Check Safari", ["t1"]);
    await call.answer(true);
    expect(posts.find((post) => post.path.endsWith("/messages"))?.path).toBe("/api/bots/b1/messages");
    call.observe({ busy: false, messages: [orderRow("o1", "Check Safari"), botRow("r1", "Found a cookie setting.")] });
    await flush();
    expect(roomOffer(call)?.text).toBe("Nova: Found a cookie setting.");
    expect(roomSends(posts)).toEqual([]);
    engine().events.heard("응, 올려줘");
    engine().events.answering();
    await flush();
    expect(roomSends(posts)).toEqual([{ path: `/api/${kind === "joined" ? "joined/" : ""}rooms/launch/send`, body: { text: "Nova: Found a cookie setting.", sendId: "send-1" } }]);
    expect(roomOffer(call)).toBeUndefined();
    engine().events.heard("yes");
    engine().events.answering();
    await flush();
    expect(roomSends(posts)).toHaveLength(1);
    call.end();
  });

  it("hears a yes that asks for new work as that ask, not as a room post", async () => {
    const { call, engine, posts } = await roomCall();
    call.observe({ busy: false, messages: [orderRow("o", "Check Safari"), botRow("r", "Found a cookie setting.")] });
    await flush();
    expect(roomOffer(call)?.text).toBe("Nova: Found a cookie setting.");
    engine().events.heard("Okay, check Firefox too");
    engine().events.answering();
    await flush();
    expect(roomSends(posts)).toEqual([]);
    expect(roomOffer(call)?.text).toBe("Nova: Found a cookie setting.");
    engine().events.heard("Yes, post it.");
    engine().events.answering();
    await flush();
    expect(roomSends(posts)).toHaveLength(1);
    call.end();
  });

  it("declines a room post, and typed or asked replies are never offered", async () => {
    const { call, engine, posts } = await roomCall();
    call.observe({ busy: false, messages: [userRow("typed", "What broke?"), botRow("reply", "The cookie.")] });
    await flush();
    expect(roomOffer(call)).toBeUndefined();
    call.observe({ busy: false, messages: [userRow("typed", "What broke?"), botRow("reply", "The cookie."), orderRow("o", "Check"), botRow("r", "Fixed.")] });
    await flush();
    expect(roomOffer(call)?.text).toBe("Nova: Fixed.");
    engine().events.heard("아니, 취소");
    engine().events.answering();
    await flush();
    expect(roomOffer(call)).toBeUndefined();
    expect(roomSends(posts)).toEqual([]);
    call.end();
  });

  it("caps the posted result and retries with the same sendId", async () => {
    let tries = 0;
    const { call, posts } = await roomCall("joined", {
      "/api/tts/prepare": { status: 200, data: { utterances: ["Fixed. ".repeat(400)] } },
      "/send": async () => ({ status: ++tries === 1 ? 503 : 200, data: {} }),
    });
    call.observe({ busy: false, messages: [orderRow("o", "Check"), botRow("r", "raw reply")] });
    await flush();
    expect(roomOffer(call)!.text.length).toBeLessThanOrEqual(1_500);
    expect(roomOffer(call)!.text).toMatch(/^Nova: Fixed\./);
    await answerPost(call, true);
    expect((call.state() as RoomPost).postFailed).toBe(true);
    await Promise.all([answerPost(call, true), answerPost(call, true)]);
    const sent = roomSends(posts);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(roomOffer(call)).toBeUndefined();
    call.end();
  });
});

describe("end of his speech", () => {
  class FakeGate implements SpeechGate {
    frames = 0;
    closed = false;
    onSpeech = (_speaking: boolean, _at: number) => {};
    push() { this.frames += 1; }
    close() { this.closed = true; }
  }
  const loudFrame = () => new Int16Array(640).fill(8_000).buffer;
  const quietFrame = () => new Int16Array(640).buffer;

  async function gated(live = true) {
    let frame!: (pcm: ArrayBuffer) => void;
    const audio = { ...fakeAudio(), async capture(onFrame: (pcm: ArrayBuffer) => void) { frame = onFrame; } };
    const gate = new FakeGate();
    const engines: FakeEngine[] = [];
    const call = new LiveCall({
      botId: "b1",
      botName: "Nova",
      device: "phone",
      engine: () => { const engine = new FakeEngine(); engines.push(engine); return engine; },
      audio,
      gate,
      post: async (path) => path.endsWith("/call/token") ? { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } } : { status: 200, data: {} },
    });
    await call.start();
    if (live) {
      engines.at(-1)!.events.ready();
      engines.at(-1)!.events.turnDone();
    }
    return { call, gate, audio, frame, engine: () => engines.at(-1)! };
  }

  it("speech then quiet with nothing back from Google ends his turn", async () => {
    const { gate, frame, engine } = await gated();
    frame(loudFrame());
    gate.onSpeech(true, 512);
    frame(quietFrame());
    gate.onSpeech(false, 1_024);
    expect(gate.frames).toBe(2);
    expect(engine().paused).toBe(1);
  });

  it("words said while it connects reach the gate at ready, and their quiet ends the turn", async () => {
    const { gate, frame, engine } = await gated(false);
    frame(loudFrame());
    frame(loudFrame());
    frame(quietFrame());
    expect(gate.frames).toBe(0);
    engine().events.ready();
    expect(gate.frames).toBe(3);
    gate.onSpeech(true, 512);
    gate.onSpeech(false, 1_536);
    expect(engine().paused).toBe(1);
  });

  it("Google's own end of his turn stands: no second one", async () => {
    const { gate, engine } = await gated();
    gate.onSpeech(true, 512);
    engine().events.heard("Is the build done?");
    engine().events.answering();
    gate.onSpeech(false, 1_024);
    expect(engine().paused).toBe(0);
  });

  it("speech over the voice is left to Google", async () => {
    const { gate, audio, engine } = await gated();
    audio.playing = true;
    gate.onSpeech(true, 512);
    audio.playing = false;
    gate.onSpeech(false, 1_024);
    expect(engine().paused).toBe(0);
  });

  it("a mute already ended the stream, so the quiet after it sends nothing more", async () => {
    const { call, gate, engine } = await gated();
    gate.onSpeech(true, 512);
    call.mute(true);
    call.mute(false);
    gate.onSpeech(false, 1_024);
    expect(engine().paused).toBe(1);
  });

  it("a quiet the gate heard before he spoke again leaves his turn open; his final quiet ends it", async () => {
    const { gate, frame, engine } = await gated();
    frame(loudFrame());
    frame(quietFrame());
    frame(loudFrame());
    gate.onSpeech(true, 512);
    gate.onSpeech(false, 1_024);
    expect(engine().paused).toBe(0);
    frame(quietFrame());
    gate.onSpeech(true, 1_536);
    gate.onSpeech(false, 2_048);
    expect(engine().paused).toBe(1);
  });

  it("a gate running behind sends no turn end for words the voice already answered", async () => {
    const { gate, frame, engine } = await gated();
    frame(loudFrame());
    frame(quietFrame());
    engine().events.heard("Is the build done?");
    engine().events.answering();
    engine().events.turnDone();
    gate.onSpeech(true, 512);
    gate.onSpeech(false, 1_024);
    expect(engine().paused).toBe(0);
    frame(loudFrame());
    frame(quietFrame());
    gate.onSpeech(true, 1_536);
    gate.onSpeech(false, 2_048);
    expect(engine().paused).toBe(1);
  });

  it("closes the gate with the call", async () => {
    const { call, gate } = await gated();
    call.end();
    expect(gate.closed).toBe(true);
  });
});
