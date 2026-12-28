// A call the bot answers itself ("Same bot"): what the voice reads out, from the real server's chat rows.
import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import type { LiveEngine, LiveEvents } from "./engine";
import { SameBotCall } from "./same-bot";
import { boot, listed, seed, settled } from "../../../server/testing/start-recovery.ts";

const NOTES = ["I am opening the calendar first.", "The calendar lists three dates, so I compare them with the mail.", "Two of them are old, one is left."];
const ANSWER = "The meeting is on Friday at ten.";

/** A voice that says each line it is given and is then done with it. */
class Voice implements LiveEngine {
  events!: LiveEvents;
  told: string[] = [];
  connect(_session: unknown, events: LiveEvents) { this.events = events; }
  sendAudio() {}
  audioPaused() {}
  sendText(text: string) {
    this.told.push(text.replace("[READ]\n", ""));
    queueMicrotask(() => { this.events.answering(); this.events.audio(new Int16Array(4)); this.events.turnDone(); });
  }
  sendContext() {}
  sendToolResult() {}
  close() {}
}

it("reads the answer to a question asked in a call, not the notes the bot wrote while it worked", async () => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    return { id: bot.id, threadId: bot.threadId };
  }, { FAKE_CODEX_MESSAGES: JSON.stringify([...NOTES.map((text) => ({ text, phase: "commentary" })), { text: ANSWER, phase: "final_answer" }]) });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();

  const voice = new Voice();
  const sends: Array<{ text: string; sendId: string }> = [];
  let mic: ((pcm: ArrayBuffer) => void) | undefined;
  const call = new SameBotCall({
    botId: made.id,
    engine: () => voice,
    audio: {
      playing: false, async capture(onFrame: (pcm: ArrayBuffer) => void) { mic = onFrame; }, stopMic() {}, async heal() { return true; }, play() {}, endTurn() {}, tune() {},
      flush() {}, close() {}, boop() {}, heardShare: () => 1, micLevel: () => 0, onIdle: () => {}, onStart: () => {},
    } as any,
    gate: { push: vi.fn(), close: vi.fn(), onSpeech: () => {} } as any,
    post: async (path: string) => path.endsWith("/call/token") ? { status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } } : { status: 200, data: {} },
    send: (text: string, sendId: string) => { sends.push({ text, sendId }); },
  } as any);
  await call.start();
  voice.events.ready();

  // He asks; Google's own turn for it ends; the call sends it to the bot.
  mic!(new Int16Array(160).fill(4_000).buffer);
  voice.events.heard("When is the meeting?");
  voice.events.answering();
  voice.events.turnDone();
  expect(sends.map((send) => send.text)).toEqual(["When is the meeting?"]);
  expect((await app.call("POST", `bots/${made.id}/messages`, { threadId: made.threadId, ...sends[0] })).status).toBe(202);
  await settled(app, made.id);

  // The same list SameBotSession.tsx hands to the call when the turn is over.
  const { messages } = (await app.call("GET", `threads/${made.threadId}/messages?limit=200`)).body;
  call.observe({ busy: false, messages });
  await new Promise((done) => setTimeout(done, 0));
  expect(voice.told.join(" ")).toContain(ANSWER);
  expect(voice.told).toEqual([ANSWER]);
}, 240_000);
