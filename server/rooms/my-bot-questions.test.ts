import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { postAskUser, type AskUserDeps } from "../ask-user.ts";
import { DATA_DIR } from "../config.ts";
import { createCardAnswers } from "../live-sync/card-claims.ts";
import { Store, type BotRecord } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { addJoinedEntries, closeJoinedDb, myBotJobs, saveJoined, saveMyRoomBot, setJoinedState, type JoinedEntry } from "./joined.ts";
import { ownBotQuestions, settleOwnBotQuestion } from "./my-bot-questions.ts";
import { MyRoomBotTurns, type MyRoomBotDeps } from "./my-room-bots.ts";

const ROOM = "room1";
const ME = { id: "p1", name: "Peter" };
const MINA = { id: "p2", name: "Mina" };
const PETE = { id: "tb-AAAAAAAAAAAAAAAA", name: "Pete-Coder", color: "teal", owner: ME.id };
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  closeJoinedDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  saveJoined(ROOM, "abcdefghijklmnop.wink.test", ME, `wkg_${"k".repeat(43)}`);
  setJoinedState(ROOM, { version: 1, roomName: "Team", instructions: "", host: "Hana", me: ME, people: [ME, MINA], bots: [], teamBots: [PETE] });
});
afterEach(() => closeJoinedDb());

/** Mina's line has started a job of this PC's bot, and the bot asks its owner. */
async function job() {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot({ name: PETE.name } as Partial<BotRecord>);
  saveMyRoomBot(ROOM, PETE.id, bot.id);
  const startTurn = vi.fn(async (..._args: Parameters<MyRoomBotDeps["startTurn"]>) => {});
  const botSend = vi.fn(async (..._args: unknown[]) => ({ ok: true, value: { seq: 9 } }));
  const busy = vi.fn(() => false);
  const start = () => new MyRoomBotTurns({
    client: { botSend, botPicture: vi.fn(), file: vi.fn() }, bot: (id: string) => store.bot(id), busy,
    hasTask: (botId: string, threadId: string) => Boolean(store.taskByThread(botId, threadId)),
    createTask: (botId: string, title: string, claim: (threadId: string) => void) => store.createTask(botId, title, false, undefined, claim),
    startTurn, interrupt: vi.fn(), readOnlyTurns: () => true, messagesFor: (id: string) => store.messagesFor(id), changed: () => {},
  } as unknown as MyRoomBotDeps);
  let turns: MyRoomBotTurns = start();
  const says = async (text: string) => {
    store.appendMessage(startTurn.mock.lastCall![1], { role: "bot", kind: "text", text });
    await turns.settled(startTurn.mock.lastCall![1], true);
    await settle();
  };
  const line: JoinedEntry = { seq: 1, id: "e1", at: Date.now(), author: { kind: "person", ...MINA }, text: "@Pete-Coder book the hall" };
  addJoinedEntries(ROOM, [line], 1);
  turns.heard(ROOM, line);
  await settle();
  const threadId = startTurn.mock.lastCall![1];
  const asks = (question: string, choices: string[]) => {
    const made = postAskUser({
      bot: () => bot, conversation: () => ({}), appendMessage: (id, message) => store.appendMessage(id, message), activePath: (id) => store.activePath(id), patchMessage: (...args) => store.patchMessage(...args),
      cancelHeld: () => false, alertThread: () => threadId, notifyQuestion: () => {}, whenSettled: (_bot, _thread, post) => post(), joinedAsk: (id) => turns.workerAsk(id),
    } satisfies AskUserDeps<BotRecord>, { fromBotId: bot.id, fromThreadId: threadId, question, choices });
    return (made.body as { messageId: string }).messageId;
  };
  const { answer: answerCard } = createCardAnswers();
  const give = (id: string, reply: { choice: string } | { dismissed: true }) => settleOwnBotQuestion({ store, answerCard, turns }, ROOM, id, reply);
  const open = () => ownBotQuestions(store, ROOM, turns);
  const restart = async () => {
    turns = start();
    turns.restarted();
    turns.caughtUp(ROOM);
    await settle();
  };
  return { store, turns, startTurn, botSend, busy, says, line, threadId, asks, give, open, restart };
}

it.each([false, true])("takes a private answer only while its job may go on, stopped: %s", async (stop) => {
  const { store, turns, startTurn, botSend, says, line, threadId, asks, give } = await job();
  const [hall, day] = [asks("Which hall?", ["North", "South"]), asks("Which day?", [])];
  if (stop) {
    await turns.stopMine(ROOM);
    await turns.settled(threadId, false);
    expect(await give(hall, { choice: "North" })).toBe(false);
    expect(await give(hall, { choice: "South" })).toBe(false);
    expect(ownBotQuestions(store, ROOM, turns)).toEqual([]);
    expect(store.messagesFor(threadId).some((row) => row.answersCard)).toBe(false);
    expect(startTurn).toHaveBeenCalledTimes(1);
    return;
  }
  await says("I asked Peter.");
  expect(ownBotQuestions(store, ROOM, turns)).toEqual([
    expect.objectContaining({ id: hall, botId: PETE.id, text: "Which hall?", options: ["North", "South"], askId: line.id, own: true }),
    expect.objectContaining({ id: day, text: "Which day?", options: [] }),
  ]);

  expect(await give("host-card", { choice: "North" })).toBeUndefined();
  expect(await give(hall, { choice: " " })).toBe(false);
  expect(await Promise.all([give(hall, { choice: "Neither, use West" }), give(hall, { choice: "South" })])).toEqual([true, false]);
  await settle();
  expect(ownBotQuestions(store, ROOM, turns).map(({ id }) => id)).toEqual([day]);
  expect(startTurn).toHaveBeenCalledTimes(2);
  const [first, second] = startTurn.mock.calls;
  expect([second![1], second![5], second![6], second![10]]).toEqual([threadId, first![5], true, true]);
  expect(second![2]).toContain("answered your question: Re: “Which hall?”\nNeither, use West");
  await says("The north hall is booked.");
  expect(botSend.mock.calls.map((call) => [call[2], call[3]])).toEqual([["I asked Peter.", line.id], ["The north hall is booked.", line.id]]);

  expect(await give(day, { dismissed: true })).toBe(true);
  expect(await give(day, { choice: "Monday" })).toBe(false);
  expect(ownBotQuestions(store, ROOM, turns)).toEqual([]);
  expect(startTurn).toHaveBeenCalledTimes(2);
});

it("takes no new order of somebody else for the answer to a question", async () => {
  const { store, threadId, startTurn, says, asks, give, open } = await job();
  const hall = asks("Which hall?", []);
  await says("I asked Peter.");
  store.appendMessage(threadId, { role: "user", kind: "text", text: "@Pete-Coder count the chairs", guest: true });
  expect(open().map(({ id }) => id)).toEqual([hall]);
  expect(await give(hall, { choice: "North" })).toBe(true);
  await settle();
  expect(startTurn.mock.lastCall![2]).toContain("answered your question: North");
});

it("asks nothing more for somebody who left the group", async () => {
  const { store, threadId, startTurn, says, asks, give, open } = await job();
  const hall = asks("Which hall?", ["North", "South"]);
  await says("I asked Peter.");
  setJoinedState(ROOM, { version: 2, roomName: "Team", instructions: "", host: "Hana", me: ME, people: [ME], bots: [], teamBots: [PETE] });
  expect(open()).toEqual([]);
  expect(await give(hall, { choice: "North" })).toBe(false);
  expect(store.messagesFor(threadId).some((row) => row.answersCard)).toBe(false);
  expect(startTurn).toHaveBeenCalledOnce();
});

it("brings an answer that waited for its bot over a restart, once", async () => {
  const { startTurn, botSend, busy, says, line, asks, give, restart } = await job();
  const hall = asks("Which hall?", ["North", "South"]);
  await says("I asked Peter.");
  busy.mockReturnValue(true);
  expect(await give(hall, { choice: "North" })).toBe(true);
  await restart();
  expect(startTurn).toHaveBeenCalledOnce();
  await restart();
  busy.mockReturnValue(false);
  await restart();
  expect(startTurn).toHaveBeenCalledTimes(2);
  expect(startTurn.mock.lastCall![2]).toContain("answered your question: North");
  await says("The north hall is booked.");
  expect(botSend.mock.lastCall!.slice(2, 4)).toEqual(["The north hall is booked.", line.id]);
  await restart();
  expect(startTurn).toHaveBeenCalledTimes(2);
  expect(botSend).toHaveBeenCalledTimes(2);
});

it("keeps a waiting answer when its bot is busy again at the start, and drops it once it is stopped", async () => {
  const { turns, startTurn, busy, says, asks, give, restart } = await job();
  const hall = asks("Which hall?", ["North", "South"]);
  await says("I asked Peter.");
  startTurn.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "BOT_BUSY" }));
  expect(await give(hall, { choice: "North" })).toBe(true);
  await settle();
  expect(myBotJobs()).toEqual([expect.objectContaining({ running: false, cardId: hall })]);
  busy.mockReturnValue(true);
  await turns.stopMine(ROOM);
  expect(myBotJobs()).toEqual([]);
  busy.mockReturnValue(false);
  await restart();
  expect(startTurn).toHaveBeenCalledTimes(2);
});
