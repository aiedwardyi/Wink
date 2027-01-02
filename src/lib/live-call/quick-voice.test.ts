// A quick call: say it and hang up, and the words still land as his message. Fake engine and fake audio port only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallLine } from "../../../shared/live-call";
import { LiveCall, MIC_MISSING, READY_MS, type CallAudioPort, type Posted } from "./controller";
import type { LiveEngine, LiveEvents } from "./engine";
import { route } from "./gemini";

const CALL = "c-0123456789ab";
const GREETING = /^\[Wink\] The call just started/;
// A frame is 40 ms of 16 kHz mic audio; a word's frame carries its index so the fake engine can "hear" it.
const SPEECH = 6_000;

class FakeEngine implements LiveEngine {
  events!: LiveEvents;
  texts: string[] = [];
  frames: Int16Array[] = [];
  paused = 0;
  closed = false;
  private heardUpTo = 0;
  constructor(private readonly words: string[]) {}
  connect(_session: unknown, events: LiveEvents) { this.events = events; }
  sendAudio(pcm: ArrayBuffer) { this.frames.push(new Int16Array(pcm)); }
  audioPaused() { this.paused += 1; }
  sendText(text: string) { this.texts.push(text); }
  sendContext() {}
  sendToolResult() {}
  close() { this.closed = true; }
  /** Google's input transcript: every word in the audio it has received so far. */
  transcribe() {
    const said = this.frames.slice(this.heardUpTo).filter((pcm) => pcm[0]! >= SPEECH).map((pcm) => this.words[pcm[0]! - SPEECH]!);
    this.heardUpTo = this.frames.length;
    if (said.length) this.events.heard(` ${said.join(" ")}`);
  }
}

type Mic = CallAudioPort & { word(index: number): void; hiss(): void; captures: number[]; stops: number };

function fakeAudio(clock: () => number): Mic {
  let frame: (pcm: ArrayBuffer) => void = () => {};
  return {
    playing: false,
    captures: [],
    stops: 0,
    async capture(onFrame) { this.captures.push(clock()); frame = onFrame; },
    async heal() { return true; },
    stopMic() { this.stops += 1; },
    play() {},
    endTurn() {},
    tune() {},
    flush() {},
    close() {},
    boop() {},
    heardShare: () => 1,
    micLevel: () => 0.2,
    onIdle: () => {},
    onStart: () => {},
    word(index) { frame(new Int16Array(640).fill(SPEECH + index).buffer); },
    hiss() { frame(new Int16Array(640).fill(20).buffer); },
  };
}

type Reply = Posted | (() => Posted);

function setup(opts: { words?: string[]; tokenMs?: number; keyless?: number; responses?: Record<string, Reply> } = {}) {
  let t = 0;
  const clock = () => t;
  const audio = fakeAudio(clock);
  const gate = { push() {}, close() {}, onSpeech(_speaking: boolean, _at: number) {} };
  const engines: FakeEngine[] = [];
  const posts: Array<{ path: string; body: any; at: number }> = [];
  let keyless = opts.keyless ?? 0;
  const call = new LiveCall({
    botId: "b1",
    botName: "Nova",
    device: "phone",
    engine: () => { const engine = new FakeEngine(opts.words ?? []); engines.push(engine); return engine; },
    audio,
    gate,
    now: clock,
    post: async (path, body) => {
      posts.push({ path, body, at: t });
      const hit = Object.entries(opts.responses ?? {}).find(([suffix]) => path.endsWith(suffix));
      if (hit) return typeof hit[1] === "function" ? hit[1]() : hit[1];
      if (path.endsWith("/call/token")) {
        if (opts.tokenMs) await new Promise((resolve) => setTimeout(resolve, opts.tokenMs));
        if (keyless-- > 0) return { status: 409, data: {} };
        return { status: 200, data: { callId: CALL, url: "wss://x", token: "t", model: "m", voice: "Aoede" } };
      }
      return { status: 200, data: {} };
    },
  });
  const tick = async (ms: number) => {
    t += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  return { call, audio, gate, engines, engine: () => engines.at(-1)!, posts, tick };
}

const sent = (posts: Array<{ path: string; body: any }>) => posts.filter((p) => p.path === "/api/bots/b1/messages").map((p) => p.body);
const linesOf = (posts: Array<{ path: string; body: any }>) => [...new Set(posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines as CallLine[]))].map((line) => `${line.who}: ${line.text}`);
const ends = (posts: Array<{ path: string }>) => posts.filter((p) => p.path.endsWith("/call/end")).length;
const ACCEPTED: Posted = { status: 202, data: { ok: true } };

/** Live past its greeting, with the mic quiet. */
async function live(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup({ responses: { "/messages": ACCEPTED }, ...opts });
  await s.call.start();
  s.engine().events.ready();
  s.engine().events.turnDone();
  await s.tick(5_000);
  return s;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("crypto", { randomUUID: () => "send-1" });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("call access lost", () => {
  it("discards early speech even if the token arrives after cleanup", async () => {
    const { call, audio, engines, posts, tick } = setup({ tokenMs: 500 });
    const close = vi.spyOn(audio, "close");
    const start = call.start();
    audio.word(0);
    call.revoke();
    expect(close).toHaveBeenCalledOnce();
    call.end();
    await tick(500);
    await start;
    expect(engines).toHaveLength(0);
    expect(sent(posts)).toEqual([]);
  });

  it("cannot resume a revoked call when its replacement token arrives", async () => {
    const { call, audio, engine, engines, tick } = setup({ tokenMs: 100 });
    const start = call.start();
    await tick(100);
    await start;
    engine().events.ready();
    engine().events.resumable("handle");
    engine().events.closed(1006, "dropped");
    const close = vi.spyOn(audio, "close");
    call.revoke();
    expect(close).toHaveBeenCalledOnce();
    await tick(100);
    expect(engines).toHaveLength(1);
    expect(call.state().status).toBe("ended");
  });

  it("fails on lost input without posting the unfinished line", async () => {
    const { call, engine, audio, posts, tick } = await live();
    engine().events.heard("Check the build");
    audio.onMicEnded?.();
    expect(call.state()).toMatchObject({ status: "failed", error: MIC_MISSING });
    expect(engine().closed).toBe(true);
    call.end();
    await tick(READY_MS);
    expect(linesOf(posts)).toEqual([]);
    expect(sent(posts)).toEqual([]);
  });

  it("closes immediately without draining the transcript or sending an order", async () => {
    const { call, engine, audio, posts, tick } = await live();
    const socket = engine();
    audio.word(0);
    socket.events.heard("Send the report.");
    call.revoke();
    expect(socket.closed).toBe(true);
    audio.word(1);
    socket.events.turnDone();
    call.end();
    await tick(READY_MS);
    expect(socket.frames).toHaveLength(1);
    expect(linesOf(posts)).toEqual([]);
    expect(sent(posts)).toEqual([]);
  });
});

describe("hang-up keeps his words", () => {
  it("does not count the opening greeting as a reply to overlapping speech", async () => {
    const { call, audio, engine, posts, tick } = setup({ responses: { "/messages": ACCEPTED } });
    await call.start();
    engine().events.ready();
    await tick(1_000);
    audio.word(0);
    const turn = { answering: false };
    route({ serverContent: { inputTranscription: { text: "Check the build.", finished: true } } }, engine().events, turn);
    route({ serverContent: { outputTranscription: { text: "Hello, how can I help?" }, turnComplete: true } }, engine().events, turn);
    call.end();
    await tick(3_000);
    expect(sent(posts).map(body => body.text)).toEqual(["Check the build."]);
    expect(linesOf(posts).filter(line => line.startsWith("user:"))).toEqual(["user: Check the build."]);
  });

  it("keeps the first transcript window across output and a second End", async () => {
    const { call, audio, engine, posts, tick } = await live();
    const close = vi.spyOn(audio, "close");
    audio.word(0);
    call.end();
    call.end();
    expect(close).toHaveBeenCalledOnce();
    audio.word(1);
    expect(engine().frames).toHaveLength(1);
    const turn = { answering: false };
    route({ serverContent: { outputTranscription: { text: "Hi." }, turnComplete: true } }, engine().events, turn);
    await tick(1_300);
    route({ serverContent: { inputTranscription: { text: "Check the build.", finished: true } } }, engine().events, turn);
    await tick(1_000);
    expect(sent(posts).map(body => body.text)).toEqual(["Check the build."]);
    expect(linesOf(posts)).toEqual(["user: Check the build."]);
    expect(ends(posts)).toBe(1);
  });

  it("keeps a late correction with the unfinished caption", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    const turn = { answering: false };
    route({ serverContent: { inputTranscription: { text: "Use the blue logo", finished: false } } }, engine().events, turn);
    call.end();
    await tick(1_300);
    route({ serverContent: { inputTranscription: { text: ", not the red one.", finished: true } } }, engine().events, turn);
    await tick(1_000);
    expect(sent(posts).map(body => body.text)).toEqual(["Use the blue logo, not the red one."]);
  });

  it("leaves a notice for detected speech without inventing words", async () => {
    const { call, audio, gate, posts, tick } = await live();
    audio.word(0);
    gate.onSpeech(true, 640);
    call.end();
    await tick(3_000);
    expect(sent(posts)).toEqual([]);
    expect(linesOf(posts)).toEqual(["notice: Not sent (call ended)"]);
  });

  it.each([
    ["calls the words of a refused order not sent, by their line", 409, true],
    ["lets the words of an order that may have landed still reach the bot", 500, false],
  ])("%s", async (_, status, marked) => {
    const { call, engine, posts, tick } = await live({ responses: { "/messages": { status, data: { error: "busy" } } } });
    let n = 0;
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => `0-0-0-0-${++n}`);
    engine().events.heard("Check the build.");
    engine().events.answering();
    call.end();
    await tick(3_000);
    const lines = new Map<string, CallLine>(posts.filter((p) => p.path.endsWith("/call/lines")).flatMap((p) => p.body.lines).map((line: CallLine) => [line.id!, line]));
    const [heard, mark] = [...lines.values()];
    expect(mark!.who).toBe("notice");
    expect(mark!.unsent).toEqual(marked ? [heard!.id] : undefined);
  });

  it("drops the drain if access is revoked after End", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    call.end();
    call.revoke();
    engine().events.heard("Check the build.");
    await tick(3_000);
    expect(sent(posts)).toEqual([]);
    expect(linesOf(posts)).toEqual([]);
    expect(engine().closed).toBe(true);
  });

  it("brings the transcript with his order, so the server can reject both, and shows no notice then", async () => {
    const { call, engine, posts, tick } = await live({ responses: { "/call/lines": { status: 412, data: {} }, "/messages": { status: 403, data: {} } } });
    engine().events.heard("Check the build.");
    call.end();
    await tick(0);
    expect(sent(posts).map((body) => body.said.lines.map((line: CallLine) => line.text))).toEqual([["Check the build."]]);
    expect(linesOf(posts)).toEqual(["user: Check the build."]);
  });

  it("cannot send a partial instruction on a dropped transport", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    engine().events.heard("Delete the branch");
    call.end();
    engine().events.closed(1006, "lost");
    await tick(3_000);
    expect(sent(posts)).toEqual([]);
    expect(linesOf(posts)).toContain("notice: Not sent (call ended)");
  });

  it("does not forward a line cut off by a reconnect", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.resumable("handle");
    engine().events.heard("Delete the branch");
    engine().events.closed(1006, "lost");
    call.end();
    await tick(3_000);
    expect(sent(posts)).toEqual([]);
    expect(ends(posts)).toBe(1);
  });

  it("does not treat a retracted yes as consent", async () => {
    const { call, audio, engine, posts, tick } = await live();
    engine().events.toolCall([{ id: "p", name: "propose_work", args: { order: "Delete the branch." } }]);
    audio.word(0);
    engine().events.heard("Yes.");
    call.end();
    engine().events.heard(" Never mind.");
    await tick(1_000);
    expect(sent(posts)).toEqual([]);
  });

  it("does not act on a partial yes that never finishes", async () => {
    const { call, audio, engine, posts, tick } = await live();
    engine().events.toolCall([{ id: "p", name: "propose_work", args: { order: "Delete the branch." } }]);
    audio.word(0);
    call.end();
    await tick(600);
    route({ serverContent: { inputTranscription: { text: "Yes", finished: false } } }, engine().events, { answering: false });
    await tick(2_400);
    expect(ends(posts)).toBe(1);
    expect(sent(posts)).toEqual([]);
    expect(linesOf(posts)).toContain("notice: Not sent (call ended): Delete the branch.");
  });

  it("does not send an order taken back in the last fragment", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    engine().events.heard("Delete the branch.");
    call.end();
    engine().events.heard(" Never mind.");
    await tick(1_000);
    expect(sent(posts)).toEqual([]);
  });

  it("waits for the last words still in flight and sends the line to the bot as his message", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    engine().events.heard("Hey, rename the logo");
    await tick(200);
    audio.word(0);
    call.end();
    expect(call.state().status).toBe("ended");
    expect(engine().paused).toBe(1);
    await tick(300);
    engine().events.heard(" file real quick.");
    await tick(1_000);
    expect(engine().closed).toBe(true);
    expect(linesOf(posts)).toEqual(["user: Hey, rename the logo file real quick."]);
    expect(sent(posts)).toEqual([expect.objectContaining({ text: "Hey, rename the logo file real quick.", call: { id: CALL, order: true } })]);
    expect(posts.map((p) => p.path.split("/").at(-1))).toEqual(["token", "lines", "messages", "end"]);
  });

  it("waits at most about a second", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    engine().events.heard("Push the branch");
    call.end();
    await tick(900);
    expect(sent(posts)).toEqual([]);
    await tick(200);
    expect(sent(posts).map((body) => body.text)).toEqual(["Push the branch"]);
    expect(ends(posts)).toBe(1);
  });

  it("sends the line the voice was still answering when he hung up", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Merge the picker fix when CI is green.");
    engine().events.answering();
    engine().events.said("Sure, I'll");
    call.end();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["Merge the picker fix when CI is green."]);
  });

  it.each([
    ["sends his own words as a plain message on an open offer", ""],
    ["includes his correction after the offer in the same plain message", "Make it the Wink folder instead."],
  ])("%s", async (_, correction) => {
    const { call, engine, posts, tick } = await live();
    call.observe({ busy: false, messages: [], threadId: "task-1" });
    const request = "Can you pull up the Orbit folder?";
    engine().events.heard(request);
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    engine().events.said("Opening the Orbit folder, okay?");
    engine().events.turnDone();
    if (correction) engine().events.heard(correction);
    call.end();
    call.end();
    await tick(1_100);
    const words = [request, correction].filter(Boolean);
    expect(sent(posts)).toStrictEqual([{ text: words.join(" "), sendId: "send-1", threadId: "task-1", said: expect.objectContaining({ callId: "c-0123456789ab" }) }]);
    expect(linesOf(posts).filter(line => line.startsWith("user:"))).toEqual(words.map(text => `user: ${text}`));
    expect(linesOf(posts).join("\n")).not.toContain("Not sent");
    expect(ends(posts)).toBe(1);
    expect(posts.find(p => p.path.endsWith("/call/end"))?.body.stats.orders).toMatchObject({ proposed: 1, dropped: 1, confirmed: 0 });
  });

  it("joins every line said since the call last dealt with one", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Check the build.");
    engine().events.answering();
    engine().events.interrupted();
    engine().events.heard("And push it if it's green.");
    call.end();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["Check the build. And push it if it's green."]);
  });

  it("sends nothing the bot already has", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("When do the evals finish?");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "ask", args: { question: "When do the evals finish?" } }]);
    await tick(0);
    call.end();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["When do the evals finish?"]);
  });

  it("sends nothing for a line the voice already answered", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Is the build still running?");
    engine().events.answering();
    engine().events.said("Yes, it's on step three.");
    engine().events.turnDone();
    call.end();
    await tick(1_100);
    expect(sent(posts)).toEqual([]);
  });

  it("does not replay a finished input after its answer", async () => {
    const { call, audio, engine, posts, tick } = await live();
    audio.word(0);
    const turn = { answering: false };
    const input = { inputTranscription: { text: "Is the build green?", finished: true } };
    route({ serverContent: input }, engine().events, turn);
    route({ serverContent: { outputTranscription: { text: "Yes." }, turnComplete: true } }, engine().events, turn);
    call.end();
    route({ serverContent: input }, engine().events, turn);
    await tick(3_000);
    expect(sent(posts)).toEqual([]);
    expect(linesOf(posts).filter(line => line.startsWith("user:"))).toEqual(["user: Is the build green?"]);
  });

  it("sends nothing after he said no to the offer", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Delete the old branches.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Delete the old branches." } }]);
    engine().events.turnDone();
    engine().events.heard("No, leave them.");
    call.end();
    await tick(1_100);
    expect(sent(posts)).toEqual([]);
  });

  it("hangs up at once when no words are in flight", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Is the build still running?");
    engine().events.answering();
    engine().events.said("Yes.");
    engine().events.turnDone();
    call.end();
    await tick(0);
    expect(engine().closed).toBe(true);
    expect(ends(posts)).toBe(1);
  });
});

describe("hang-up keeps his words, review cases", () => {
  it("sends nothing after he tapped No on the offer", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Delete the old branches.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Delete the old branches." } }]);
    await call.answer(false);
    call.end();
    await tick(1_100);
    expect(sent(posts)).toEqual([]);
  });

  it("never sends twice an order whose receipts were lost", async () => {
    const { call, engine, posts, tick } = await live({ responses: { "/messages": { status: 502, data: { error: "bad gateway" } } } });
    engine().events.heard("Open the Orbit folder.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await tick(2_000);
    call.end();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["Open the Orbit folder.", "Open the Orbit folder."]);
  });

  it("does not replay a rejected order as a fresh message on hang-up", async () => {
    let tries = 0;
    const { call, engine, posts, tick } = await live({ responses: { "/messages": () => (tries++ ? ACCEPTED : { status: 409, data: { error: "switched tasks" } }) } });
    engine().events.heard("Open the Orbit folder.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    engine().events.turnDone();
    engine().events.heard("Yes.");
    engine().events.answering();
    await tick(0);
    call.end();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["Open the Orbit folder."]);
    expect(linesOf(posts)).toContain("notice: Not sent: Open the Orbit folder. (switched tasks)");
  });

  it("never resends an answer to the bot's question bare on hang-up", async () => {
    let tries = 0;
    const { call, engine, posts, tick } = await live({ responses: { "/messages": () => (tries++ ? ACCEPTED : { status: 409, data: { error: "switched tasks" } }) } });
    call.observe({ busy: false, messages: [{ id: "ask", role: "bot", kind: "options", at: 6_000, card: { title: "q", subtitle: "Ship 1.0.264 now?", options: ["Ship it", "Wait"], askUser: true } } as never] });
    engine().events.answering();
    engine().events.turnDone();
    engine().events.heard("Ship it.");
    engine().events.answering();
    await tick(0);
    call.end();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["Re: “Ship 1.0.264 now?”\nShip it."]);
  });

  it("leaves a Not sent line, before the call ends, when the hang-up message fails", async () => {
    const { call, engine, posts, tick } = await live({ responses: { "/messages": { status: 409, data: { error: "switched tasks" } } } });
    engine().events.heard("Rename the logo file.");
    call.end();
    await tick(1_100);
    expect(linesOf(posts)).toEqual(["user: Rename the logo file.", "notice: Not sent: Rename the logo file. (switched tasks)"]);
    expect(posts.map((p) => p.path.split("/").at(-1))).toEqual(["token", "lines", "messages", "lines", "end"]);
  });

  it("counts an unconfirmed offer as dropped even before the voice speaks", async () => {
    const { call, engine, posts, tick } = await live();
    engine().events.heard("Open the Orbit folder.");
    engine().events.answering();
    engine().events.toolCall([{ id: "t1", name: "propose_work", args: { order: "Open the Orbit folder." } }]);
    call.end();
    await tick(1_100);
    expect(posts.find((p) => p.path.endsWith("/call/end"))?.body.stats.orders).toMatchObject({ proposed: 1, dropped: 1 });
  });

  it("still sends what he said when he hangs up before the call connected", async () => {
    const words = ["rename", "the", "logo"];
    const { call, audio, engines, engine, posts, tick } = setup({ words, tokenMs: 800, responses: { "/messages": ACCEPTED } });
    const started = call.start();
    for (let i = 0; i < words.length; i++) {
      audio.word(i);
      await tick(150);
    }
    call.end();
    expect(engines).toHaveLength(0);
    await tick(400);
    await started;
    expect(engines).toHaveLength(1);
    engine().events.ready();
    expect(engine().paused).toBe(1);
    expect(engine().texts).toEqual([]);
    engine().transcribe();
    await tick(1_100);
    expect(engine().closed).toBe(true);
    expect(sent(posts)).toEqual([expect.objectContaining({ text: "rename the logo", call: { id: CALL, order: true } })]);
  });

  it("still sends what he said when he hangs up while the voice connects", async () => {
    const words = ["push", "it"];
    const { call, audio, engine, posts, tick } = setup({ words, tokenMs: 100, responses: { "/messages": ACCEPTED } });
    const started = call.start();
    audio.word(0);
    await tick(100);
    await started;
    audio.word(1);
    call.end();
    engine().events.ready();
    engine().transcribe();
    await tick(1_100);
    expect(sent(posts).map((body) => body.text)).toEqual(["push it"]);
  });
});

describe("the mic is live from the tap", () => {
  const WORDS = ["hey", "do", "this", "real", "quick", "rename", "the", "logo", "file", "please"];

  // Five fake-engine runs: the token takes 150-900 ms, the socket 250 ms more; a word every 100 ms from the tap.
  it.each([150, 300, 500, 700, 900])("keeps every word said in the first second (token %i ms)", async (tokenMs) => {
    const { call, audio, engine, engines, posts, tick } = setup({ words: WORDS, tokenMs });
    const started = call.start();
    let connectAt: number | undefined;
    let ready = false;
    for (let at = 0; !ready || at < 1_000; at += 50) {
      if (at % 100 === 0 && at < 1_000) audio.word(at / 100);
      else audio.hiss();
      await tick(50);
      if (engines.length && connectAt === undefined) connectAt = at + 50;
      if (!ready && connectAt !== undefined && at + 50 >= connectAt + 250) {
        engine().events.ready();
        ready = true;
      }
    }
    await started;
    engine().transcribe();
    engine().events.answering();
    expect(linesOf(posts)).toEqual([`user: ${WORDS.join(" ")}`]);
  });

  it("opens the mic before the call token comes back", async () => {
    const { call, audio, tick } = setup({ tokenMs: 400 });
    const started = call.start();
    await tick(0);
    expect(audio.captures).toEqual([0]);
    await tick(400);
    await started;
    expect(audio.captures).toEqual([0]);
  });

  it("turns the mic back off for a keyless call even when the mic failed to start", async () => {
    const { call, audio, tick } = setup({ keyless: 1 });
    audio.capture = async () => { throw new Error("Playback blocked"); };
    await call.start();
    await tick(0);
    expect(call.state().status).toBe("needsKey");
    expect(audio.stops).toBe(1);
  });

  it("drops what was said in the keyless try when the call starts again", async () => {
    const { call, audio, engine, tick } = setup({ words: ["hello"], tokenMs: 100, keyless: 1 });
    const keyless = call.start();
    audio.word(0);
    await tick(100);
    await keyless;
    expect(call.state().status).toBe("needsKey");
    const started = call.start();
    await tick(100);
    await started;
    engine().events.ready();
    expect(engine().frames).toEqual([]);
    expect(engine().texts.filter((text) => GREETING.test(text))).toHaveLength(1);
  });

  it("turns the mic back off when the call needs a key", async () => {
    const { call, audio, tick } = setup({ responses: { "/call/token": { status: 409, data: {} } } });
    await call.start();
    await tick(0);
    expect(call.state().status).toBe("needsKey");
    expect(audio.stops).toBe(1);
  });
});

describe("say it and hang up", () => {
  it("talks from the tap, hangs up, and the bot gets his words as his message with no greeting", async () => {
    const words = ["hey", "do", "this", "real", "quick"];
    const { call, audio, engine, posts, tick } = setup({ words, tokenMs: 500, responses: { "/messages": ACCEPTED } });
    const started = call.start();
    for (let i = 0; i < words.length; i++) {
      audio.word(i);
      await tick(200);
    }
    await started;
    engine().events.ready();
    expect(engine().texts).toEqual([]);
    engine().transcribe();
    call.end();
    expect(call.state().status).toBe("ended");
    await tick(1_100);
    expect(sent(posts)).toEqual([expect.objectContaining({ text: "hey do this real quick", call: { id: CALL, order: true } })]);
    expect(engine().texts).toEqual([]);
    expect(ends(posts)).toBe(1);
  });
});

describe("a quick call never waits on the greeting", () => {
  it("drops the greeting when he is already talking as the call connects", async () => {
    const { call, audio, engine, tick } = setup({ words: ["rename", "it"], tokenMs: 300 });
    const started = call.start();
    audio.word(0);
    await tick(100);
    audio.word(1);
    await tick(300);
    await started;
    engine().events.ready();
    expect(engine().texts.filter((text) => GREETING.test(text))).toEqual([]);
    engine().transcribe();
    engine().events.answering();
    engine().events.said("Renaming it.");
    engine().events.turnDone();
    await tick(5_000);
    expect(engine().texts.filter((text) => GREETING.test(text))).toEqual([]);
  });

  it("still greets a quiet room", async () => {
    const { call, audio, engine, tick } = setup({ tokenMs: 300 });
    const started = call.start();
    audio.hiss();
    await tick(300);
    await started;
    engine().events.ready();
    expect(engine().texts.filter((text) => GREETING.test(text))).toHaveLength(1);
  });

  it("drops a greeting still waiting its turn once he speaks", async () => {
    const { call, engine, tick } = setup();
    await call.start();
    (call as unknown as { stalled: boolean }).stalled = true;
    engine().events.ready();
    expect(engine().texts).toEqual([]);
    engine().events.heard("Check the build.");
    engine().events.answering();
    engine().events.said("It's green.");
    engine().events.turnDone();
    call.resume();
    await tick(5_000);
    expect(engine().texts.filter((text) => GREETING.test(text))).toEqual([]);
  });
});

describe("hang-up drain: his words and the voice's reply in any order", () => {
  const order = "Send the report.";
  async function early(path: "early" | "lateConnect") {
    const s = setup({ words: [order], tokenMs: path === "lateConnect" ? 500 : 0, responses: { "/messages": ACCEPTED } });
    const start = s.call.start();
    await s.tick(10);
    s.audio.word(0);
    s.call.end();
    expect(s.call.state().status).toBe("ended");
    if (path === "lateConnect") await s.tick(500);
    await start;
    return s;
  }

  for (const path of ["early", "lateConnect", "normal"] as const) {
    for (const reply of ["answering", "turnDone"] as const) {
      it(`${path}: his words after the voice's ${reply} still send whole`, async () => {
        const s = path === "normal" ? await live() : await early(path);
        if (path === "normal") {
          s.audio.word(0);
          s.engine().events.heard("Send the");
          s.call.end();
        } else s.engine().events.ready();
        const socket = s.engine();
        const turn = { answering: false };
        await s.tick(100);
        route({ serverContent: reply === "answering" ? { outputTranscription: { text: "Okay." } } : { turnComplete: true } }, socket.events, turn);
        await s.tick(100);
        route({ serverContent: { inputTranscription: { text: path === "normal" ? " report." : order } } }, socket.events, turn);
        await s.tick(1_000);
        expect(sent(s.posts).map((body) => body.text)).toEqual([order]);
        expect(linesOf(s.posts)).toContain(`user: ${order}`);
        expect(ends(s.posts)).toBe(1);
      });
    }
  }

  for (const path of ["early", "lateConnect"] as const) {
    it(`${path}: a voice ready near READY_MS still gets time to hear him`, async () => {
      const s = await early(path);
      await s.tick(14_800);
      s.engine().events.ready();
      expect(s.engine().frames.length).toBe(1);
      await s.tick(400);
      s.engine().transcribe();
      s.engine().events.answering();
      await s.tick(1_000);
      expect(sent(s.posts).map((body) => body.text)).toEqual([order]);
    });
  }

  for (const noise of [false, true]) {
    it(`holds the socket and the end ${noise ? "3 s after noise that never comes back as words" : "not at all when he said nothing"}`, async () => {
      const s = await live();
      const mic = vi.spyOn(s.audio, "close");
      if (noise) s.audio.word(0);
      s.call.end();
      expect(s.call.state().status).toBe("ended");
      expect(mic).toHaveBeenCalledTimes(1);
      await s.tick(0);
      if (noise) {
        await s.tick(2_999);
        expect([s.engine().closed, ends(s.posts)]).toEqual([false, 0]);
        await s.tick(1);
      }
      expect([s.engine().closed, ends(s.posts)]).toEqual([true, 1]);
      expect(sent(s.posts)).toEqual([]);
    });
  }

  it("words already back with no reply send a second after the hang-up", async () => {
    const s = await live();
    s.audio.word(0);
    s.engine().events.heard(order);
    s.call.end();
    await s.tick(999);
    expect(sent(s.posts)).toEqual([]);
    await s.tick(1);
    expect(sent(s.posts).map((body) => body.text)).toEqual([order]);
  });

  for (const words of ["oops", order]) {
    it(`a hang-up before connect is finished 1.1 s after ready: "${words}"`, async () => {
      const s = setup({ words: [words], tokenMs: 800, responses: { "/messages": ACCEPTED } });
      const start = s.call.start();
      s.audio.word(0);
      await s.tick(300);
      s.call.end();
      await s.tick(500);
      await start;
      s.engine().events.ready();
      s.engine().transcribe();
      await s.tick(1_100);
      expect(ends(s.posts)).toBe(1);
      const atFinish = sent(s.posts).map((body) => body.text);
      await s.tick(READY_MS);
      expect(sent(s.posts).map((body) => body.text)).toEqual(atFinish);
      expect(atFinish).toEqual(words === order ? [order] : []);
    });
  }

  for (const waiting of ["token", "ready"] as const) {
    it(`a silent hang-up while waiting for the ${waiting} ends at once`, async () => {
      const s = setup({ tokenMs: waiting === "token" ? 500 : 0 });
      const start = s.call.start();
      await s.tick(10);
      const mic = vi.spyOn(s.audio, "close");
      s.call.end();
      expect(mic).toHaveBeenCalledOnce();
      expect(s.call.state().status).toBe("ended");
      expect(s.engines.every((engine) => engine.closed)).toBe(true);
      await s.tick(1_000);
      await start;
      expect(s.engines.every((engine) => engine.closed)).toBe(true);
      expect(sent(s.posts)).toEqual([]);
    });
  }

  it("a new call can start while the last one still drains", async () => {
    const s = await live();
    s.audio.word(0);
    s.call.end();
    expect(s.engine().closed).toBe(false);
    const next = setup();
    await next.call.start();
    next.engine().events.ready();
    expect(next.call.state().status).toBe("listening");
    expect(s.engine().closed).toBe(false);
    next.call.end();
  });
});
