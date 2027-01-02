// Every place that takes a bot's turn out of its own chat: what each hands on of the same turn.
import { expect, it, vi } from "vitest";

import { waitForPeerReply } from "../../server/ask-bot.ts";
import type { RuntimeEvent } from "../../server/contracts.ts";
import { roomEchoRow, searchOwnerChats } from "../../server/one-mind.ts";
import { turnAnswer } from "../../server/rooms/multiplayer.ts";
import { Store, type Message } from "../../server/store.ts";
import { ownTurnReply } from "../../server/turn-reply.ts";
import type { LiveEngine, LiveEvents } from "./live-call/engine";
import { SameBotCall } from "./live-call/same-bot";

type Line = [source: NonNullable<Message["replySource"]>, text: string];
const ASK = "Where do we order the green paint?";
const NOTE = "I am opening the three supplier lists first.";
const LINK = "The newest list is at https://example.com/list";
const SHORT = "Compared all three lists by price per can.";
const ANSWER = "Order twelve big cans from Nordlack.";

const chat = (turn: readonly Line[]) => {
  const store = new Store(() => ({ instanceId: "codex", model: "m" }));
  const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
  const from = { botId: bot.id, name: "Blue", color: "" };
  store.appendMessage(bot.threadId, { role: "user", kind: "text", text: ASK });
  const rows = turn.map(([replySource, text]) => store.appendMessage(bot.threadId, { role: "bot", kind: "text", text, from, replySource, replyTurnId: "turn-1" }));
  return { store, bot, rows };
};

const ways = {
  search: async (turn: readonly Line[]) => {
    const { store, bot } = chat(turn);
    return /You replied: (.*)/.exec(await searchOwnerChats(store, [bot.threadId], "green paint", "Edward"))?.[1];
  },
  "asking bot": async (turn: readonly Line[]) => {
    let listener!: (event: RuntimeEvent) => void;
    const asked = waitForPeerReply({
      threadId: "t1", botName: "Blue", userName: () => "Edward",
      subscribe: (listen) => { listener = listen; return () => {}; },
      fold: ownTurnReply(() => false).fold,
      start: async () => {}, adopt: () => undefined, fail: () => {},
    });
    const feed = (event: object) => listener({ threadId: "t1", turnId: "turn-1", provider: "codex", createdAt: "", eventId: "e", ...event } as unknown as RuntimeEvent);
    feed({ type: "turn.started" });
    for (const [source, text] of turn) feed({ type: "item.completed", itemType: "assistant_text", text, ...(source === "summary" ? { summarized: true } : source === "answer" ? {} : { phase: source }) });
    feed({ type: "turn.completed", ok: true });
    return (await asked).text;
  },
  "group echo": async (turn: readonly Line[]) => /You answered: (.*)/.exec(roomEchoRow({ id: "g1", name: "Shop" }, { name: "Edward", text: ASK }, chat(turn).rows).text!)?.[1],
  room: async (turn: readonly Line[]) => {
    const { store, bot } = chat(turn);
    return turnAnswer(store, bot.threadId, bot.id, 0).text;
  },
  call: async (turn: readonly Line[]) => {
    const told: string[] = [];
    let events!: LiveEvents;
    const voice: LiveEngine = {
      connect: (_session, on) => { events = on; }, sendAudio() {}, audioPaused() {}, sendContext() {}, sendToolResult() {}, close() {},
      sendText: (text) => { told.push(text.replace("[READ]\n", "")); queueMicrotask(() => { events.answering(); events.audio(new Int16Array(4)); events.turnDone(); }); },
    };
    let mic!: (pcm: ArrayBuffer) => void;
    let sendId = "";
    const call = new SameBotCall({
      botId: "b1", engine: () => voice,
      audio: {
        playing: false, async capture(onFrame: typeof mic) { mic = onFrame; }, stopMic() {}, async heal() { return true; }, play() {}, endTurn() {}, tune() {},
        flush() {}, close() {}, boop() {}, heardShare: () => 1, micLevel: () => 0, onIdle: () => {}, onStart: () => {},
      },
      gate: { push() {}, close() {}, onSpeech: () => {} },
      post: async () => ({ status: 200, data: { callId: "c-0123456789ab", url: "wss://x", token: "t", model: "m" } }),
      send: (_text, id) => { sendId = id; },
    });
    await call.start();
    events.ready();
    mic(new Int16Array(160).fill(4_000).buffer);
    events.heard(ASK);
    events.answering();
    events.turnDone();
    const rows = turn.map(([replySource, text], at) => ({ id: `r${at}`, role: "bot" as const, kind: "text" as const, text, at: 2_000, replySource, replyTurnId: "turn-1" }));
    call.observe({ busy: false, messages: [{ id: "u1", role: "user", kind: "text", text: ASK, at: 1_000, sendId }, ...rows] });
    await vi.waitFor(() => expect(call.state().status).not.toBe("connecting"));
    await new Promise((done) => setTimeout(done, 0));
    call.end();
    return told.join(" ");
  },
};

const turns: Record<string, { said: Line[]; out: Record<keyof typeof ways, string> }> = {
  "notes and an answer": {
    said: [["commentary", NOTE], ["commentary", SHORT], ["final_answer", ANSWER]],
    out: { search: ANSWER, "asking bot": ANSWER, "group echo": JSON.stringify(ANSWER), room: ANSWER, call: ANSWER },
  },
  "only notes": {
    said: [["commentary", NOTE], ["commentary", SHORT]],
    out: { search: NOTE, "asking bot": `${NOTE}\n${SHORT}`, "group echo": JSON.stringify(`${NOTE}\n\n${SHORT}`), room: `${NOTE}\n\n${SHORT}`, call: `${NOTE} ${SHORT}` },
  },
  "a short version and an answer": {
    said: [["summary", SHORT], ["answer", ANSWER]],
    out: { search: ANSWER, "asking bot": `[Engine summary] ${SHORT}\n${ANSWER}`, "group echo": JSON.stringify(ANSWER), room: ANSWER, call: ANSWER },
  },
  "a note that alone holds the link": {
    said: [["commentary", NOTE], ["commentary", LINK], ["final_answer", ANSWER]],
    out: { search: ANSWER, "asking bot": ANSWER, "group echo": JSON.stringify(ANSWER), room: `${LINK}\n\n${ANSWER}`, call: ANSWER },
  },
  "a short version that alone holds the link": {
    said: [["summary", LINK], ["answer", ANSWER]],
    out: { search: ANSWER, "asking bot": `[Engine summary] ${LINK}\n${ANSWER}`, "group echo": JSON.stringify(ANSWER), room: ANSWER, call: ANSWER },
  },
};

it.each(Object.entries(turns).flatMap(([turn, { said, out }]) => (Object.keys(ways) as Array<keyof typeof ways>).map((way) => [turn, way, said, out[way]] as const)))("%s, handed on by: %s", async (_turn, way, said, out) => {
  expect(await ways[way](said)).toBe(out);
});

it.each([
  ["with its turn's answer", [["final_answer", ANSWER]] as Line[], ANSWER],
  ["alone when its turn has none", [], undefined],
])("search finds a working note by its own words, %s", async (_name, end, reply) => {
  const { store, bot } = chat([["commentary", "Zarnix quoted 900 euros."], ["commentary", NOTE], ...end]);
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Green paint is out.", from: { botId: "b2", name: "Green", color: "" }, replySource: "final_answer", replyTurnId: "turn-2" });
  const found = await searchOwnerChats(store, [bot.threadId], "Zarnix", "Edward");
  expect(found).toContain("Zarnix quoted 900 euros.");
  expect(/replied: (.*)/.exec(found)?.[1]).toBe(reply);
});
