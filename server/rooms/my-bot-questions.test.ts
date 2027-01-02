import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { postAskUser, type AskUserDeps } from "../ask-user.ts";
import { DATA_DIR } from "../config.ts";
import { createCardAnswers } from "../live-sync/card-claims.ts";
import { Store, type BotRecord } from "../store.ts";
import { removeTestData } from "../testing/test-home.ts";
import { addJoinedEntries, closeJoinedDb, saveJoined, saveMyRoomBot, setJoinedState, type JoinedEntry } from "./joined.ts";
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

it.each([false, true])("takes a private answer only while its job may go on, stopped: %s", async (stop) => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot({ name: PETE.name } as Partial<BotRecord>);
  saveMyRoomBot(ROOM, PETE.id, bot.id);
  const startTurn = vi.fn(async (..._args: Parameters<MyRoomBotDeps["startTurn"]>) => {});
  const botSend = vi.fn(async (..._args: unknown[]) => ({ ok: true, value: { seq: 9 } }));
  const turns: MyRoomBotTurns = new MyRoomBotTurns({
    client: { botSend, botPicture: vi.fn(), file: vi.fn() }, bot: (id: string) => store.bot(id), busy: () => false,
    hasTask: (botId: string, threadId: string) => Boolean(store.taskByThread(botId, threadId)),
    createTask: (botId: string, title: string, claim: (threadId: string) => void) => store.createTask(botId, title, false, undefined, claim),
    startTurn, interrupt: vi.fn(), readOnlyTurns: () => true, messagesFor: (id: string) => store.messagesFor(id), changed: () => {},
  } as unknown as MyRoomBotDeps);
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
  const [hall, day] = [asks("Which hall?", ["North", "South"]), asks("Which day?", [])];
  const { answer: answerCard } = createCardAnswers();
  const give = (id: string, reply: { choice: string } | { dismissed: true }) => settleOwnBotQuestion({ store, answerCard, turns }, ROOM, id, reply);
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
