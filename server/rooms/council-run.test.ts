import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { councilView, hasSeat } from "../../shared/council.ts";
import { isHandPickedEngineKind } from "../../shared/model-selection.ts";
import { answerPrefix } from "../../shared/open-question.ts";
import { fromVisitor, LOCAL_TAG } from "../../shared/room-routing.ts";
import { DATA_DIR } from "../config.ts";
import { createBotChatRoutes } from "../bot-chat-routes.ts";
import { lastMessages, prepareModelContext, replayUnits } from "../context-compaction.ts";
import { createGroupRoutes, groupEdits } from "../group-routes.ts";
import { groupResponders } from "../group-responders.ts";
import { handoffTargets } from "../../shared/bot-chain.ts";
import { createOwedEchoes } from "../owed-echoes.ts";
import { rowsFor } from "../replies.ts";
import { createRoomLanes, laneKey } from "../room-lane.ts";
import { steerRoomSend } from "../room-steer.ts";
import { queuedRoomBotIds } from "../steer-queue.ts";
import { turnEndStamp } from "../stopped-reply.ts";
import { Store, type BotRecord, type GroupRecord, type Message } from "../store.ts";
import { lastUserInstruction, openRoomLines, owedRoomResponders, packetAfterInterruption, roomRepliers, turnCompletionDisposition } from "../task-recovery-flush.ts";
import { saveCutOffBots } from "../task-cut-off.ts";
import { seedTaskResumePacket } from "../task-state-fold.ts";
import { removeTestData } from "../testing/test-home.ts";
import { turnAudience } from "../turn-audience.ts";
import { ownTurnReply } from "../turn-reply.ts";
import { closeAsksDb, configureRoomAsks, type HostedGroup } from "./asks.ts";
import { COUNCIL_LINES, councilPrompt, openVerdict, quickTextFor, shortAnswer } from "./council.ts";
import { closeRoomsDb, createRoom, recentRoomEntries, roomsDatabase } from "./db.ts";
import * as multi from "./multiplayer.ts";
import { createOwnLines } from "./own-line.ts";
import { peopleOnlyRoom } from "./people-only.ts";
import { councilQuestion, RoomReplies, RoomReply, taggedQuestion, type CouncilRun, type ShortAnswer } from "./question-replies.ts";
import { hostedSend, hostSend } from "./send.ts";
import { readVote } from "./verdict.ts";
import { writeRoomEntry } from "./mirror.ts";
import { GUESTS_WROTE, guestsHere } from "./visitor-prompt.ts";

const index = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8").replace(/\r\n/g, "\n");
const between = (from: string, to: string) => {
  const at = index.indexOf(from);
  const end = index.indexOf(to, at + from.length);
  expect(at >= 0 && end > at, from).toBe(true);
  return index.slice(at, end);
};
const built = (code: string, names: string, scope: Record<string, unknown>) =>
  new Function("scope", "with (scope) { " + ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText + "\nreturn { " + names + " }; }")(scope);
const noop = () => {};
/** One made-up AI per bot, kept as the registry keeps it. */
const oneEach = <T,>(make: (bot: BotRecord) => T) => {
  const made = new Map<string, T>();
  return async (bot: BotRecord) => made.get(bot.name) ?? made.set(bot.name, make(bot)).get(bot.name)!;
};
const gate = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const pick = (choice: string, reason = "It fits.") => "**" + choice + "**\n\n" + reason;
const says = (choice: string): ShortAnswer => ({ text: pick(choice), engine: "fake" });
const reading = (prompt: string) => prompt.startsWith("Several people");
const openStore = () => new Store(() => ({ instanceId: "fake", model: "fake" }));

beforeEach(() => {
  closeRoomsDb();
  closeAsksDb();
  removeTestData(DATA_DIR);
});
afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

/** A group and the server's own functions for its short answers, cut out of index.ts; only the AI and the account are made up. */
function room(count = 2, hosted = false) {
  const store = openStore();
  const bots = Array.from({ length: count }, (_, i) => store.patchBot(store.createBot().id, { name: "Bot" + i })!);
  const roomId = hosted ? createRoom("Leaves").id : "";
  const group = store.createGroup("Leaves", bots.map(({ id }) => id), false, undefined, undefined, hosted ? { roomId } : undefined);
  if (hosted) configureRoomAsks({ store, hostName: () => "Sam", instance: () => null, dispatch: vi.fn(), stopTurn: async () => {}, endSession: async () => {} });
  const thread = group.threadId;
  const replies = new RoomReplies(store, noop);
  const seats = bots.map(({ id: botId, name }) => ({ botId, name }));
  const registry = { accountAvailable: () => true, get: (id: string) => ({ driverKind: id === "glimmer" ? "glimmerAgent" : "codex" }) };
  const sitsInCouncil = (bot: BotRecord) => built(between("const sitsInCouncil =", "/** What a restart left owing"), "sitsInCouncil", { isHandPickedEngineKind, registry }).sitsInCouncil(bot);
  const toJennova = (i: number) => store.patchBot(bots[i]!.id, { modelSelection: { instanceId: "glimmer", model: "glimmer-1.5" } });
  const rows = () => store.messagesFor(thread);
  const ask = (text: string, seated = seats): Message => hosted
    ? hostedSend(group as HostedGroup, { kind: "host" }, text, undefined, undefined, [], { council: { seats: seated } }).message
    : store.appendMessage(thread, { role: "user", kind: "text", text, council: { seats: seated } });
  const view = (question: Message) => councilView(question.id, store.row(thread, question.id)!.council!, rows(), replies.live(thread).find(({ id }) => id === question.id));
  const lines = built(between("function sharedLine(", "// Same memory-only wait"), "sharedLine, ownLineOver, endUnstartedTurn", { store, ...multi, hostShutdownStarted: false, queuedRoomBotIds });
  const echoes = (of = store) => createOwedEchoes({ store: of, sideThreads: () => new Set(), owner: () => "Sam" });
  const owedEchoes = echoes();
  const councilRun = (generate: (bot: string, prompt: string, opts: { signal?: AbortSignal }) => Promise<string>, extra: Record<string, unknown> = {}): ((group: GroupRecord, answered: (botId: string) => void) => CouncilRun) =>
    built(between("function councilRun(", "const openCouncil ="), "councilRun", {
      usageBoard: { turnStarted: noop, turnSettled: noop }, store, owedEchoes, rowsFor, registry,
      councilInstance: oneEach((bot) => ({ current: () => true, model: "fake", instance: {
        instanceId: bot.name, ...registry.get(bot.modelSelection.instanceId), adapter: { capabilities: {} },
        generateText: bot.modelSelection.instanceId === "glimmer" ? undefined : (prompt: string, opts: { signal?: AbortSignal }) => generate(bot.name, prompt, opts),
      } })),
      accountReady: () => true, cfg: {}, COUNCIL_LINES, LOCAL_TAG, fromVisitor, guestsHere, turnAudience, sharedBotIds: () => new Set(), roomBotIds: () => new Set(), contextWindowFor: () => 30_000, roomTurnMessages: async (_: unknown, messages: Message[]) => messages,
      prepareModelContext: async (turn: { messages: Message[]; referenceMessages: Message[] }) => ({ status: "ready", transcript: replayUnits(turn.messages, new Set(), "Sam", turn.referenceMessages, true) }),
      roomPersona: () => [], bulletinLine: noop, lessonsPrompt: () => "", aboutYouPrompt: () => "", supportsWorkspaceFiles: () => false, memoryWords: () => "",
      replayMessageText: (message: { text: string }) => message.text, lastMessages, councilPrompt, shortAnswer, quickTextFor, openVerdict,
      groupLines: { busy: noop, leave: noop }, memoryPass: { onSettled: noop }, hostShutdownStarted: false, ...multi, ...lines, ...extra,
    }).councilRun;
  const run = (question: Message, of: ReturnType<typeof councilRun>, dispatch: (member: RoomReply) => Promise<unknown> = async () => {}, cancelled = () => false) =>
    replies.run(store.group(group.id)!, question, bots, () => [], cancelled, dispatch, null, undefined, undefined, of(group, noop));
  const notes = (of = store) => of.messagesFor(bots[0]!.threadId).filter((row) => row.roomEcho).map((row) => row.text!);
  return { store, bots, group, roomId, thread, replies, seats, registry, sitsInCouncil, toJennova, rows, ask, view, lines, echoes, owedEchoes, councilRun, run, notes };
}
const answers = (member: RoomReply, choice: string) => {
  member.save({ role: "bot", kind: "text", text: pick(choice) });
  member.finish();
};
const jobs = (roomId: string, entryId: string) => (roomsDatabase().prepare("SELECT bot_id FROM host_line_jobs WHERE room_id = ? AND entry_id = ?").all(roomId, entryId) as { bot_id: string }[]).map((row) => row.bot_id);

it.each([11, 15])("marks only the rows left out of a vote after a summary and %i lines", async (count) => {
  const { ask, councilRun, run, store, thread } = room();
  const seed = store.appendMessage(thread, { role: "user", kind: "text", text: "Use the blue door." });
  store.appendCompaction(thread, {
    v: 1, summary: seed.text!, coveredThroughId: seed.id, firstKeptId: null,
    contextWindow: 30_000, estimatedTokensBefore: 1_000, sourceMessageCount: 1,
  });
  for (let i = 1; i < count; i++) store.appendMessage(thread, { role: "user", kind: "text", text: `Note ${i}.` });
  const prompts: string[] = [];
  await run(ask("@Bot0 @Bot1 Which door?"), councilRun(async (_, prompt) => {
    if (!reading(prompt)) prompts.push(prompt);
    return pick("North");
  }, { prepareModelContext }));
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain("Use the blue door.");
    expect(prompt).toContain("Which door?");
    if (count <= COUNCIL_LINES) expect(prompt).not.toContain("left out");
    else {
      expect(prompt).toContain("left out 3 earlier messages. They are still saved in this chat.");
      expect(prompt).not.toContain("everything after it follows verbatim");
    }
  }
});

it("keeps a private question and quotes of it with the bot that asked it during a vote", async () => {
  const { ask, councilRun, run, store, thread, bots } = room();
  const { id: botId, name, color } = bots[0]!;
  const card = store.appendMessage(thread, {
    role: "bot", kind: "options", from: { botId, name, color },
    card: { title: "Q", subtitle: "Auburn binder?", options: ["Keep", "Return"], askUser: true },
  });
  const answer = store.appendMessage(thread, { role: "user", kind: "text", text: answerPrefix(card) + "Keep", answersCard: card.id });
  store.appendMessage(thread, { role: "user", kind: "text", text: "Check it", replyToId: answer.id });
  const prompts = new Map<string, string>();
  await run(ask("@Bot0 @Bot1 Which map?"), councilRun(async (bot, prompt) => {
    if (!reading(prompt)) prompts.set(bot, prompt);
    return pick("North");
  }));
  expect(prompts.get("Bot0")).toContain("Auburn binder");
  expect(prompts.get("Bot1")).toContain("Keep");
  expect(prompts.get("Bot1")).not.toContain("Auburn binder");
});

it("keeps the host's profile out of a teammate's vote", async () => {
  const { ask, councilRun, run, store, thread } = room(2, true);
  const question = ask("@Bot0 @Bot1 Which map?");
  store.patchMessage(thread, question.id, { author: { kind: "person", id: "p1", name: "Lake" }, guest: true });
  const profile = vi.fn(() => "Private host profile");
  const calls = vi.fn(async () => pick("North"));
  await run(question, councilRun(calls, { aboutYouPrompt: profile }));
  expect(calls).toHaveBeenCalled();
  expect(profile).not.toHaveBeenCalled();
});

it("keeps each of two questions asked at once in a private note of its own", async () => {
  const { ask, councilRun, run, notes } = room();
  const [first, started] = [gate(), gate()];
  const council = councilRun(async (bot, prompt) => {
    if (prompt.includes("Which color?")) return pick("Blue");
    if (bot === "Bot0") { started.resolve(); await first.promise; }
    return pick("Bus");
  });
  const trip = run(ask("@Bot0 @Bot1 Which trip?"), council);
  await started.promise;
  await run(ask("@Bot0 @Bot1 Which color?"), council);
  first.resolve();
  await trip;
  const [color, bus, ...more] = notes();
  expect(more).toEqual([]);
  expect(color).toMatch(/Which color\?[^]*Blue/);
  expect(bus).toMatch(/Which trip\?[^]*Bus/);
  expect(bus).not.toMatch(/color|Blue/);
});

it("keeps one private note when a bot looks something up first, also after a restart", async () => {
  const { ask, councilRun, run, notes, owedEchoes, echoes, thread, group, rows } = room();
  await run(ask("@Bot0 @Bot1 Which map?"), councilRun(async (bot) => bot === "Bot0" ? "LOOKUP" : pick("South")), async (member) => {
    const owed = owedEchoes.start({ bot: member.bot.id, thread, room: group.id, ask: member.questionId, since: rows().at(-1)!.id });
    answers(member, "North");
    owedEchoes.settle(owed);
    owedEchoes.drop(owed);
  });
  const again = openStore();
  echoes(again).retry();
  expect(notes(again)).toEqual([expect.stringMatching(/Which map\?[^]*North/)]);
});

it("writes the note a power cut left out from that one answer", async () => {
  const { ask, councilRun, run, notes, echoes } = room();
  const [first, started] = [gate(), gate()];
  const council = (extra = {}) => councilRun(async (bot, prompt) => {
    if (prompt.includes("Which color?")) return pick("Blue");
    if (bot === "Bot0") { started.resolve(); await first.promise; }
    return pick("Bus");
  }, extra);
  const trip = run(ask("@Bot0 @Bot1 Which trip?"), council({ sharedLine: () => { throw new Error("power cut"); } })).catch(noop);
  await started.promise;
  await run(ask("@Bot0 @Bot1 Which color?"), council());
  first.resolve();
  await trip;
  const again = openStore();
  echoes(again).retry();
  const bus = notes(again).filter((note) => note.includes("Bus"));
  expect(bus).toEqual([expect.stringMatching(/Which trip\?/)]);
  expect(bus[0]).not.toMatch(/color|Blue/);
  expect(notes(again)).toHaveLength(2);
});

it("sends nothing and notes nothing for a bot stopped while its question is made ready", async () => {
  const { ask, councilRun, run, notes, echoes, replies, thread, store, bots, owedEchoes, group, view } = room();
  const [ready, release] = [gate(), gate()];
  const calls = vi.fn(async () => pick("Late"));
  let stopped = false;
  const question = ask("@Bot0 @Bot1 Which trip?");
  const council = councilRun(calls, { prepareModelContext: async () => { ready.resolve(); await release.promise; return { status: "ready", transcript: [{ text: question.text }] }; } });
  const outcomes: Promise<ShortAnswer>[] = [];
  const done = run(question, (...args) => {
    const seats = council(...args);
    return { ...seats, answer: (member) => { const outcome = seats.answer(member); outcomes.push(outcome); return outcome; } };
  }, undefined, () => stopped);
  await ready.promise;
  stopped = true;
  for (const member of replies.in(thread)) member.finish("cancelled");
  replies.wake();
  await done;
  release.resolve();
  await Promise.all(outcomes);
  expect(calls).not.toHaveBeenCalled();
  expect(view(question).seats.map(({ state }) => state)).toEqual(["stopped", "stopped"]);
  const later = store.appendMessage(thread, { role: "user", kind: "text", text: "@Bot0 Which color?" });
  const owed = owedEchoes.start({ bot: bots[0]!.id, thread, room: group.id, ask: later.id, since: later.id });
  store.appendMessage(thread, { role: "bot", kind: "text", from: { botId: bots[0]!.id, name: "Bot0", color: "blue" }, turnLineId: later.id, text: "Amber" });
  owedEchoes.settle(owed);
  owedEchoes.drop(owed);
  const again = openStore();
  echoes(again).retry();
  expect(notes(again)).toEqual([expect.stringContaining("Amber")]);
});

function stopping(f: ReturnType<typeof room>) {
  const slots: string[] = [];
  const roomLanes = createRoomLanes();
  const epochs = built(between("function currentTurnEpoch(", "function markThreadInterrupted(") + between("function onRoomLane(", "function liveDivertedThread("), "bumpTurnEpoch, currentTurnEpoch, onRoomLane", { turnEpochByBot: new Map(), startHeldTurn: noop, roomLanes, laneKey });
  let cancelled = false;
  const deps = {
    store: f.store, replies: f.replies, registry: { get: () => ({ adapter: { interruptTurn: async (slot: string) => { slots.push(slot); } } }) }, cancelGroupTurnOperations: () => { cancelled = true; },
    taskResumes: { forgetThread: noop }, bumpTurnEpoch: epochs.bumpTurnEpoch, markThreadInterrupted: noop, onRoomLane: epochs.onRoomLane, flushInterruptedTask: noop, closeOpenApprovals: noop, releaseInterruptedBot: noop,
  } as unknown as Parameters<typeof createGroupRoutes>[0];
  const routes = createGroupRoutes(deps);
  // SAFETY: the route reads the body stream and writes one answer.
  const stop = () => routes.interrupt(Readable.from([]) as unknown as IncomingMessage, { writeHead: noop, end: noop } as unknown as ServerResponse, ["", f.group.id] as unknown as RegExpMatchArray);
  const wait = gate<ShortAnswer>();
  const card = () => f.replies.run(f.store.group(f.group.id)!, f.ask("@Bot0 @Bot1 Tea or coffee?"), f.bots, () => [], () => cancelled, async () => {}, null, undefined, undefined, { answer: () => wait.promise, over: noop, judge: async () => undefined });
  return { slots, roomLanes, routes, stop, card, wait, epoch: epochs.currentTurnEpoch as (key: string) => number };
}

it("leaves a bot's private chat alone when Stop ends its short answer in a group", async () => {
  const f = room();
  const { stop, card, epoch, slots } = stopping(f);
  const done = card();
  await stop();
  await done;
  expect(epoch(f.bots[0]!.id)).toBe(0);
  expect(slots).toEqual([]);
  expect(f.replies.in(f.thread)).toEqual([]);
});

it("ends a bot's short answer and its own turn in the same group with one Stop", async () => {
  const f = room();
  const { stop, card, slots, roomLanes, epoch } = stopping(f);
  const id = f.bots[0]!.id;
  f.store.patchGroup(f.group.id, { busyBotId: id });
  roomLanes.claim(id, f.thread);
  const done = card();
  await stop();
  await done;
  expect(slots).toEqual([f.thread]);
  expect(epoch(laneKey(id))).toBe(1);
  expect(epoch(id)).toBe(0);
});

it("ends every short answer of a bot taken out of the group", async () => {
  const f = room(3);
  const { card, routes, wait } = stopping(f);
  const id = f.bots[0]!.id;
  const both = [card(), card()];
  const calls = f.replies.in(f.thread).filter((member) => member.bot.id === id);
  await groupEdits({ store: f.store, replies: f.replies } as unknown as Parameters<typeof groupEdits>[0], routes.stopMember).save(f.group, { memberIds: f.bots.slice(1).map((bot) => bot.id) });
  expect(calls.map((member) => member.abort.signal.aborted)).toEqual([true, true]);
  wait.resolve(says("Tea"));
  await Promise.all(both);
  expect(f.rows().filter((row) => row.from?.botId === id)).toEqual([]);
});

it("gives each of two questions answered at the same moment its own answers in the team's room", async () => {
  const { ask, councilRun, run, roomId } = room(2, true);
  const [trip, color] = [ask("@Bot0 @Bot1 Which trip?"), ask("@Bot0 @Bot1 Which color?")];
  const [together, all] = [gate(), gate()];
  let started = 0;
  const council = councilRun(async (_, prompt) => {
    if (reading(prompt)) return "NONE";
    if (++started === 4) all.resolve();
    await together.promise;
    return pick(prompt.includes("Which color?") ? "Blue" : "Bus");
  });
  const done = Promise.all([run(trip, council), run(color, council)]);
  await all.promise;
  together.resolve();
  await done;
  const under = (question: Message) => recentRoomEntries(roomId, 50).filter((entry) => entry.author.kind === "bot" && entry.turnRootId === question.roomEntryId).map((entry) => entry.text);
  expect(under(trip)).toEqual([pick("Bus"), pick("Bus")]);
  expect(under(color)).toEqual([pick("Blue"), pick("Blue")]);
});

it("leaves a question about a guest's line to the whole turn, and tells a short answer only that guests wrote", async () => {
  const f = room(2, true);
  const group = f.group as HostedGroup;
  const guest = writeRoomEntry(f.store, group, { author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" }, text: "qorvex", typed: "" }).entry;
  const prompts: string[] = [];
  const whole: string[] = [];
  const answered = async (replyToId?: string) => {
    const { message } = hostedSend(group, { kind: "host" }, "@Bot0 @Bot1 what do we say?", replyToId, undefined, [], { council: { seats: f.seats } });
    await f.run(message, f.councilRun(async (_, prompt) => { prompts.push(prompt); return pick("Friday"); }), async (member) => { whole.push(member.bot.name); member.finish(); });
  };
  await answered(guest.id);
  expect([whole.sort(), prompts]).toEqual([["Bot0", "Bot1"], []]);
  await answered();
  expect(whole).toHaveLength(2);
  expect(prompts.filter((prompt) => !reading(prompt)).map((prompt) => prompt.includes(GUESTS_WROTE))).toEqual([true, true]);
  expect(prompts.join()).not.toMatch(/qorvex|Kim/);
});

it("starts no bot with a tag in a short answer", async () => {
  const f = room(2, true);
  const question = f.ask("@Bot0 @Bot1 Which color?");
  await f.run(question, f.councilRun(async (bot) => bot === "Bot0" ? "**Blue**\n\n@Builder check the shade." : pick("Blue")));
  const entry = recentRoomEntries(f.roomId, 50).find((one) => one.text.includes("Builder"))!;
  const builder = { id: "builder", name: "Builder" };
  expect(entry.turnRootId).toBe(question.roomEntryId);
  expect(entry.requestIds).toEqual([]);
  expect(handoffTargets(entry, [builder], [])).toEqual([]);
  expect(handoffTargets({ ...entry, typed: undefined }, [builder], [])).toEqual([builder]);
});

it("gives an answer saved right before a power cut its room line, and asks only the others again", () => {
  const { ask, bots, group, roomId, rows, store, thread } = room(2, true);
  const question = ask("@Bot0 @Bot1 Which trip?");
  multi.keepHostJobs(roomId, question.roomEntryId!, bots.map(({ id }) => id));
  const member = new RoomReply(store, group, bots[0]!, question, { messages: rows(), reference: rows(), packet: null }, noop);
  member.save({ role: "bot", kind: "text", text: pick("Bus"), engine: "fake", turnEnd: true, vote: member.read([pick("Bus")]) });
  closeRoomsDb();
  const again = openStore();
  multi.linkShortAnswers?.(again);
  expect(multi.endInterruptedHostJobs(again).map((job) => job.bots.map(({ name }) => name))).toEqual([["Bot1"]]);
  const entry = recentRoomEntries(roomId, 10).find((one) => one.author.kind === "bot");
  expect(entry).toMatchObject({ text: pick("Bus"), turnRootId: question.roomEntryId });
  expect(again.messagesFor(thread).find((row) => row.vote)?.roomEntryId).toBe(entry!.id);
  // before the waiting lines are read, or the bot would be asked twice
  expect(index.indexOf("\nlinkShortAnswers(store);")).toBeLessThan(index.indexOf("endInterruptedHostJobs(store)"));
});

it("gives an answer no second room line when the power went between the line and its link", () => {
  const { ask, bots, group, roomId, rows, store } = room(2, true);
  const question = ask("@Bot0 @Bot1 Which trip?");
  multi.keepHostJobs(roomId, question.roomEntryId!, bots.map(({ id }) => id));
  const member = new RoomReply(store, group, bots[0]!, question, { messages: rows(), reference: rows(), packet: null }, noop);
  const long = pick("Bus", "It is cheap. ".repeat(4_000));
  const row = member.save({ role: "bot", kind: "text", text: long, engine: "fake", turnEnd: true, vote: member.read([long]) })!;
  const cut = { patchMessage: () => { throw new Error("power cut"); } } as unknown as Store;
  expect(() => multi.publishShortAnswer(cut, group as HostedGroup, row, question.roomEntryId!)).toThrow("power cut");
  const logged = () => recentRoomEntries(roomId, 50).filter((entry) => entry.author.kind === "bot").map(({ id }) => id);
  const before = logged();
  expect(before.length).toBeGreaterThan(1);
  closeRoomsDb();
  const again = openStore();
  multi.linkShortAnswers(again);
  expect(logged()).toEqual(before);
  expect(again.messagesFor(group.threadId).find(({ id }) => id === row.id)).toMatchObject({ roomEntryId: before[0], roomParts: before.slice(1) });
});

/** startGroupRound with its own queue; \`turn\` stands for a normal turn. */
function rounds(f: ReturnType<typeof room>, councilRunOf: unknown, turn: (member: RoomReply | undefined, line: { before?: Promise<unknown>; release: () => void }, botId: string) => Promise<unknown> | unknown) {
  const { store, replies } = f;
  const queues = new Map<string, Promise<void>>();
  const groupSpeakers = new Map<string, { botId: string; name: string }>();
  const roomLanes = createRoomLanes();
  const groupLines = createOwnLines({ group: (id: string) => store.group(id), queues, replies, live: () => false, speaker: (slot: string) => groupSpeakers.get(slot) } as unknown as Parameters<typeof createOwnLines>[0]);
  const scope: Record<string, unknown> = {
    ...multi, ...f.lines, store, randomUUID, queuedRoomBotIds, groupSpeakers, groupLines, roomLanes, roomReplies: replies, hostShutdownStarted: false, roomTurnStillAssigned: () => true, publicGroupState: noop, broadcast: noop, botOutputRoots: () => [],
    turnRegistry: { cancel: noop }, forgetTurnThread: noop, drainQueuedSends: noop, drainSecretResumes: noop, drainConnectorResumes: noop, settleGroupRecovery: noop,
    councilRun: councilRunOf, sitsInCouncil: f.sitsInCouncil,
    runGroupMemberTurn: async (...args: unknown[]) => {
      const botId = args[2] as string;
      const member = args.find((arg): arg is RoomReply => arg instanceof RoomReply);
      const line = groupLines.take(f.group.id, botId, args[4] as Set<string>);
      try { return await turn(member, line, botId); } finally { line.release(); }
    },
  };
  for (const name of ["askMessageByRequest", "roomTurnInstruction", "roomTurnLines", "roomTurnRoots", "turnCwdByThread", "statsTurns", "lastReply", "runningTurnIdByThread"]) scope[name] = new Map();
  const api = built(between("const groupTurnOperations =", "const stoppedSenders") + between("function settleRoomReply(", "function startGroupCardContinuation(") + between("function startGroupRound(", "function resolveReplyTarget("), "startGroupRound, groupIsWorking, groupTurnOperations", scope);
  const start = (line: Message, council = true) => {
    api.startGroupRound(f.group.id, f.thread, f.bots, line.id, null, new Set(), undefined, council ? { message: line, packet: null, council: true } : undefined);
    return queues.get(f.group.id)!;
  };
  return { ...api, start, groupLines, groupSpeakers, queues };
}

it("leaves an older request of the same bots waiting when a newer question is answered", async () => {
  const f = room(2, true);
  const { store, group, bots, roomId } = f;
  const [blocked, prior] = [gate(), gate()];
  const { start, groupLines } = rounds(f, f.councilRun(async () => pick("Tea"), { groupLines: { busy: noop, leave: noop } }), async (_member, line) => { blocked.resolve(); await line.before; return false; });
  const held = groupLines.take(group.id, bots[0]!.id);
  void prior.promise.then(() => held.release());
  const work = hostedSend(group as HostedGroup, { kind: "host" }, "@Bot0 @Bot1 Please build the site.", undefined, undefined, []).message;
  const old = start(work, false);
  await blocked.promise;
  expect(jobs(roomId, work.roomEntryId!)).toHaveLength(2);
  const question = f.ask("@Bot0 @Bot1 Tea or coffee?");
  start(question);
  await vi.waitFor(() => expect(store.messagesFor(f.thread).filter((row) => row.vote)).toHaveLength(2));
  await vi.waitFor(() => expect(jobs(roomId, question.roomEntryId!)).toEqual([]));
  expect(jobs(roomId, work.roomEntryId!)).toHaveLength(2);
  prior.resolve();
  await old;
});

it("frees the group when a bot that must look something up finds no model any more", async () => {
  const f = room();
  const late = gate();
  const question = f.ask("@Bot0 @Bot1 Tea?");
  const council: CouncilRun = { answer: async (member) => { if (member.bot.name === "Bot1") await late.promise; return { turn: "lookup" }; }, over: noop, judge: async () => undefined };
  const { start, groupIsWorking, groupLines, groupSpeakers } = rounds(f, () => council, async (member) => {
    if (member!.bot.name === "Bot1") return true;
    f.store.patchGroup(f.group.id, { busyBotId: member!.bot.id });
    answers(member!, "Tea");
    const complete = between("groupSpeakers.delete(event.threadId);\n          member?.release();", "summaryBuild.onSettled(speaker.botId);");
    built("function complete() { " + complete + " }", "complete", { groupSpeakers, event: { threadId: member!.slot }, member, store: f.store, group: f.group, groupLines, roomThreadId: f.thread, addedMessage: true }).complete();
    late.resolve();
    return true;
  });
  await start(question);
  expect(f.store.group(f.group.id)!.busyBotId ?? null).toBeNull();
  expect(groupIsWorking(f.store.group(f.group.id))).toBe(false);
});

it("steers a line into a bot's work while the bot also answers a question in short", async () => {
  const f = room();
  const hold = gate<ShortAnswer>();
  const steer = vi.fn(async () => true);
  const group = f.store.patchGroup(f.group.id, { busyBotId: f.bots[0]!.id })!;
  const done = f.replies.run(group, f.ask("@Bot0 @Bot1 Which?"), f.bots, () => [], () => false, async () => {}, null, undefined, undefined, { answer: () => hold.promise, over: noop, judge: async () => undefined });
  const row = await steerRoomSend({ store: f.store, replies: f.replies, userName: () => "Sam", instanceForBot: () => ({ adapter: { capabilities: { queueing: true }, steer } }) as never }, group, "@Bot0 correct the date");
  expect(row).toMatchObject({ steered: true });
  expect(steer).toHaveBeenCalledWith(f.thread, "@Bot0 correct the date", expect.any(Function), { fromUser: true, approval: "ask" });
  hold.resolve(says("Coffee"));
  await done;
});

it("lets a bot take its next line as soon as its own short answer is in", async () => {
  const f = room();
  const hold = gate<string>();
  const lines: { groupLines?: ReturnType<typeof createOwnLines> } = {};
  const council = f.councilRun(async (bot) => bot === "Bot0" ? pick("Tea") : hold.promise);
  const { start, groupLines } = rounds(f, council, noop);
  lines.groupLines = groupLines;
  const done = start(f.ask("@Bot0 @Bot1 Tea or coffee?"));
  await vi.waitFor(() => expect(f.rows().filter((row) => row.vote)).toHaveLength(1));
  expect(groupLines.free(f.group.id, f.bots[0]!.id)).toBe(true);
  expect(groupLines.free(f.group.id, f.bots[1]!.id)).toBe(false);
  hold.resolve(pick("Tea"));
  await done;
  expect(groupLines.free(f.group.id, f.bots[1]!.id)).toBe(true);
});

it("extends a loaded search window through each question it brings in", () => {
  const f = room();
  const ask = () => f.ask("@everyone Which?");
  const vote = (question: Message) => f.store.appendMessage(f.thread, { role: "bot", kind: "text", text: "Tea", vote: {}, turnLineId: question.id });
  const first = ask();
  const second = ask();
  vote(first);
  const third = ask();
  vote(second);
  vote(third);
  const expected = f.rows().map((row) => row.id);
  vote(ask());
  const { messageWindow } = built(between("function messageWindow(", "// ── SSE fan-out"), "messageWindow", {
    store: f.store, chatRow: () => (row: Message) => row.id, slimMessage: noop,
  });
  expect(messageWindow(f.thread, first.id, 1)).toEqual({ messages: expected, hasMore: false });
});

it.each([
  { end: "failed", early: false }, { end: "failed", early: true },
  { end: "answered", early: false }, { end: "answered", early: true },
  { end: "interrupted", early: true }, { end: "skipped", early: false },
])("opens the next seat only after a good Continue ($end, early $early)", async ({ end, early }) => {
  const f = room();
  const [first, second] = f.bots;
  const question = f.store.appendMessage(f.thread, { role: "user", kind: "text", text: "@Bot0 @Bot1 Which?", council: { seats: f.seats, ends: { [second!.id]: "stopped" } } });
  const asked: string[] = [];
  const council: CouncilRun = { answer: async (member) => { asked.push(member.bot.name); return says("Tea"); }, over: noop, judge: async () => undefined };
  const api = rounds(f, () => council, (_member, _line, botId) => { asked.push(botId); });
  const over = gate();
  const botId = first!.id, threadId = f.thread;
  const resume = { groupId: f.group.id, botId, lineId: question.id, spoken: new Set([botId]), over: over.promise, operation: { cancelled: false }, line: api.groupLines.take(f.group.id, botId), prompt: "Continue" };
  const event = { type: "turn.completed", threadId, turnId: "mine", ok: end !== "failed" };
  const { startOwedGroupRounds, start } = built(
    between("function stoppedTurnEnd(", "const stoppedReply =") +
    between("function startOwedGroupRounds(", "function startGroupTurn(") +
    "function start(){ let failure;" + between("return groupLines.hand(group.id, botId, room.line,", "    }\n    if (bot.threadId !== threadId)") + "}\n" +
    "async function runGroupMemberTurn(){ if (skipped) return true; let cut = false, answered = false, done = false, outcome; const resolve = value => { outcome = value };\n" +
    between('const finish = (value: "settled"', "    unsub = bus.subscribe") +
    "function receive(e) {" + between("const step = reply.fold(e);", "// Waiting on a person is not turn work") + "}\n" +
    "receive({...event, turnId: 'other', ok: !event.ok}); if (beforeClaim) receive(event);\n" +
    between("        boardTurnStarted(bot.id, threadId, started.turnId);", "      })\n      .catch((err) => {") +
    "if (!beforeClaim) receive(event);\n" +
    between('if (outcome === "stalled" && authority)', "  } finally {\n    const setupFailed = Boolean(accountHold);") + "}",
    "startOwedGroupRounds, start", {
    ...api, hasSeat, sitsInCouncil: f.sitsInCouncil, store: f.store, groupResponders, openRoomLines, roomRepliers, owedRoomResponders, openCouncil: (_: string, message: Message) => ({ message, packet: null, council: true }),
    groupTaskResumes: new Map([[`${botId}\0${threadId}`, resume]]), room: resume, group: f.group, bot: first, botId, threadId, rootForStart: noop,
    beforeClaim: early, event, skipped: end === "skipped", started: { turnId: event.turnId }, boardTurnStarted: noop, reply: ownTurnReply(() => false),
    turnCompletionDisposition, turnInterruptedAt: new Map(), turnDispatchedAt: new Map(), interruptedTurnIds: new Set(end === "interrupted" ? ["mine"] : []),
    liveTurnIdByThread: new Map(), settledTurnIdByThread: new Map(), currentTurnEpoch: () => 0, turnKey: botId, epoch: 0, isCancelled: () => false,
    deadline: { stop: noop }, unsub: noop, unregisterStall: noop, hostShutdownStarted: false, ownTurn: {}, vote: false, member: undefined,
    spoken: resume.spoken, cardContinuation: resume.prompt, replyOnly: false, authority: undefined, continuation: undefined, askOwner: undefined, works: true, lead: undefined,
    chainAnswer: undefined, owedEcho: undefined, messagesAtStart: 0, turnAnswer: () => ({ said: "" }),
  });
  startOwedGroupRounds(f.group.id, f.thread, question.id);
  await start();
  resume.line.release();
  over.resolve();
  await api.queues.get(f.group.id);
  expect(asked).toEqual(end === "answered" ? [second!.name] : []);
});

/** The bots a line still owes an answer when a person chooses Continue. */
const owed = (f: ReturnType<typeof room>, line: Message) => {
  const asked: string[][] = [];
  built(between("function startOwedGroupRounds(", "function startGroupTurn("), "startOwedGroupRounds", {
    hasSeat, sitsInCouncil: f.sitsInCouncil, store: f.store, groupResponders, openRoomLines, roomRepliers, owedRoomResponders, openCouncil: noop, groupTaskResumes: new Map(), groupTurnOperations: new Map(),
    startGroupRound: (_group: string, _thread: string, bots: { name: string }[]) => { asked.push(bots.map(({ name }) => name)); },
  }).startOwedGroupRounds(f.group.id, f.thread, line.id);
  return asked;
};

it("asks the seats of an open question from an earlier version again, but no bot that joined since", () => {
  const f = room(3);
  expect(owed(f, f.ask("@everyone Which?", f.seats.slice(0, 2)))).toEqual([["Bot0", "Bot1"]]);
});

/** startGroupTurn, for a line the person sends. */
const sending = (f: ReturnType<typeof room>, api: ReturnType<typeof rounds>): ((groupId: string, text: string) => Message) =>
  built(between("function startGroupTurn(", "/** Who the bot is in this group"), "startGroupTurn", {
    ...api, store: f.store, registry: f.registry, sitsInCouncil: f.sitsInCouncil, groupResponders, councilQuestion, taggedQuestion, fromVisitor, peopleOnlyRoom, hostSend,
    roomSetupPending: () => false, rootForStart: () => null, noteTalked: noop, resumePaneWakes: noop, taskPacketForWrite: () => null, seedTaskResumePacket, persistTaskPacket: noop,
  }).startGroupTurn;

/** A question that was cut off before anyone answered; the last bot joins after it. */
const cutOffQuestion = (f: ReturnType<typeof room>) => {
  const ids = f.bots.map(({ id }) => id);
  f.store.patchGroup(f.group.id, { memberIds: ids.slice(0, -1) });
  const line = sending(f, { ...rounds(f, noop, noop), startGroupRound: noop })(f.group.id, "@everyone Train or bus?");
  f.store.patchGroup(f.group.id, { memberIds: ids });
  return line;
};

it.each(["Jennova", "another AI"])("does not ask a bot on %s that joined after the question", (ai) => {
  const f = room(3);
  if (ai === "Jennova") f.toJennova(2);
  expect(owed(f, cutOffQuestion(f))).toEqual([["Bot0", "Bot1"]]);
});

it.each([{ bots: 3, card: false }, { bots: 4, card: true }])("asks a bot on Jennova that still owes its answer (card $card)", ({ bots, card }) => {
  const f = room(bots);
  f.toJennova(bots - 2);
  const line = cutOffQuestion(f);
  expect(Boolean(line.council)).toBe(card);
  expect(owed(f, line)).toEqual([f.bots.slice(0, -1).map(({ name }) => name)]);
});

it.each([false, true])("closes the card without a bot on Jennova, whose answer is a normal message (shared %s)", async (shared) => {
  const f = room(3, shared);
  f.toJennova(2);
  const late = gate();
  const turns: string[] = [];
  const api = rounds(f, f.councilRun(async () => pick("Train")), async (member) => {
    turns.push(member!.bot.name);
    await late.promise;
    answers(member!, "Bus");
    return true;
  });
  const question = sending(f, api)(f.group.id, "@everyone Train or bus?");
  expect(question.council?.seats.map(({ name }) => name)).toEqual(["Bot0", "Bot1"]);
  await vi.waitFor(() => expect(turns).toEqual(["Bot2"]));
  await vi.waitFor(() => expect(f.replies.live(f.thread)).toEqual([]));
  expect(f.view(question)).toMatchObject({ total: 2, missing: 0, decided: true, percent: 100 });
  late.resolve();
  await api.queues.get(f.group.id);
  expect(f.rows().filter((row) => row.from?.botId === f.bots[2]!.id).map(({ text, turnEnd, vote }) => ({ text, turnEnd, vote }))).toEqual([{ text: pick("Bus"), turnEnd: true, vote: undefined }]);
  expect(f.view(question)).toMatchObject({ total: 2, percent: 100 });
});

it("asks two tagged bots as on any line when one of them runs on Jennova", async () => {
  const f = room();
  f.toJennova(1);
  const api = rounds(f, f.councilRun(async () => { throw new Error("no short answer expected"); }), (member) => { answers(member!, "Tea"); return true; });
  const question = sending(f, api)(f.group.id, "@Bot0 @Bot1 Tea or coffee?");
  expect(question.council).toBeUndefined();
  await api.queues.get(f.group.id);
  expect(f.rows().flatMap(({ from, turnEnd, vote }) => from ? [[from.name, turnEnd, vote]] : []).sort()).toEqual([["Bot0", true, undefined], ["Bot1", true, undefined]]);
});

it.each([3, 2])("takes the seat of a bot that moved to Jennova before it is asked again (%i tagged)", async (tagged) => {
  const f = room(tagged);
  const question = f.ask("@everyone Tea or coffee?");
  f.toJennova(tagged - 1);
  const turns: string[] = [];
  await rounds(f, f.councilRun(async () => pick("Tea")), (member) => { turns.push(member!.bot.name); answers(member!, "Tea"); return true; }).start(question);
  const card = tagged > 2 ? ["Bot0", "Bot1"] : [];
  expect((f.store.row(f.thread, question.id)!.council?.seats ?? []).map(({ name }) => name)).toEqual(card);
  expect(f.rows().flatMap((row) => row.vote ? [row.from!.name] : []).sort()).toEqual(card);
  expect(turns.sort()).toEqual(tagged > 2 ? ["Bot2"] : ["Bot0", "Bot1"]);
});

it("closes the card without a bot whose turn starts on Jennova", async () => {
  const f = room(3);
  const late = gate();
  const question = f.ask("@everyone Tea or coffee?");
  const { start } = rounds(f, f.councilRun(async (bot) => bot === "Bot2" ? "LOOKUP" : pick("Tea")), async (member) => {
    const selection = f.toJennova(2)!.modelSelection;
    built("function starts() { " + between("if (member?.votes && ", "roomLimit?.track(live);") + " }", "starts", { member, bot: member!.bot, selection, groupId: f.group.id, roomThreadId: f.thread, roomReplies: f.replies, sitsInCouncil: f.sitsInCouncil }).starts();
    await late.promise;
    answers(member!, "Coffee");
    return true;
  });
  const done = start(question);
  await vi.waitFor(() => expect(f.replies.live(f.thread)).toEqual([]));
  expect(f.view(question)).toMatchObject({ total: 2, missing: 0, decided: true, percent: 100 });
  late.resolve();
  await done;
  expect(f.rows().flatMap((row) => row.from ? [[row.from.name, Boolean(row.vote)]] : []).sort()).toEqual([["Bot0", true], ["Bot1", true], ["Bot2", false]]);
});

it.each([3, 2])("readies only the bots that will vote while a tag is typed (%i in the group)", async (members) => {
  const f = room(members);
  f.toJennova(members - 1);
  const readied: string[] = [];
  const { prewarmCouncil } = built(between("async function prewarmCouncil(", "/** The short answers to one question"), "prewarmCouncil", {
    store: f.store, sitsInCouncil: f.sitsInCouncil, accountReady: () => true, COUNCIL_SYSTEM: "", quickTextFor,
    councilInstance: async (bot: BotRecord) => ({ model: "fake", instance: { driverKind: "codex", keepText: () => readied.push(bot.name) } }),
  });
  await prewarmCouncil(f.group);
  expect(readied).toEqual(members > 2 ? ["Bot0", "Bot1"] : []);
});

it.each(["file", "lookup"])("continues the interrupted %s question after another poll finishes", async (kind) => {
  const f = room();
  const { group, store, thread, replies } = f;
  const bot = f.bots[0]!;
  const job = f.ask(kind === "file" ? '@everyone Which logo?\n<attached-file path="logo.txt" />' : "@everyone Which logo?");
  const roomTurnInstruction = new Map<string, string>();
  const { flushInterruptedTask } = built(between("function seedFromLastUser(", "function releaseInterruptedBot("), "flushInterruptedTask", {
    store, roomReplies: replies, roomTurnInstruction, roomTurnLines: new Map(), lastUserInstruction, packetAfterInterruption, saveCutOffBots,
    taskPacketForWrite: store.taskPacket.bind(store), persistTaskPacket: store.writeTaskPacket.bind(store),
  });
  await replies.run(group, job, [bot], () => [], () => false, async (member) => {
    member.active = true;
    roomTurnInstruction.set(member.slot, job.id);
    const poll = f.ask("@everyone Tea or coffee?");
    store.writeTaskPacket(seedTaskResumePacket({ threadId: thread, botId: bot.id, text: poll.text!, messageId: poll.id, now: poll.at, turnsAtWrite: 0 }));
    await f.run(poll, f.councilRun(async () => pick("Tea")));
    flushInterruptedTask(thread, bot.id, "shutdown");
    member.finish("cancelled");
    member.release();
  }, null, undefined, undefined, f.councilRun(async () => "LOOKUP")(group, noop));
  store.flushSaves();
  const resume = vi.fn();
  const routes = createBotChatRoutes({
    store: openStore(), startGroupCardContinuation: resume, startOwedGroupRounds: noop, settleGroupRecovery: noop, drainQueuedSends: noop,
    taskResumes: { request: async () => ({ pending: false }) },
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  await routes.resumeTask({ writeHead: noop, end: noop } as unknown as ServerResponse, ["", bot.id, thread] as RegExpMatchArray);
  expect(resume).toHaveBeenCalledWith(group.id, thread, bot.id, expect.stringContaining(job.text!), job.id);
});

it("keeps a bot's waiting work when its look-up for a newer question cannot start", async () => {
  const f = room(2, true);
  const { store, bots, roomId } = f;
  const work = hostedSend(f.group as HostedGroup, { kind: "host" }, "@Bot0 Please build the site.", undefined, undefined, []).message;
  multi.keepHostJobs(roomId, work.roomEntryId!, [bots[0]!.id]);
  const question = f.ask("@Bot0 @Bot1 Tea or coffee?");
  const council: CouncilRun = { answer: async (member) => {
    if (member.bot.name === "Bot1") return says("Tea");
    store.patchBot(bots[0]!.id, { cwd: "C:/elsewhere" });
    return { turn: "lookup" };
  }, over: noop, judge: async () => undefined };
  const { start } = rounds(f, () => council, () => { throw new Error("no turn expected"); });
  await start(question);
  expect(jobs(roomId, question.roomEntryId!)).not.toContain(bots[0]!.id);
  expect(jobs(roomId, work.roomEntryId!)).toEqual([bots[0]!.id]);
});

it("leaves a bot's short answer alone when a teammate's own ask of it ends", async () => {
  const f = room();
  const { card, routes, wait } = stopping(f);
  f.store.patchGroup(f.group.id, { busyBotId: f.bots[0]!.id });
  const done = card();
  await routes.stopMember(f.thread, f.bots[0]!.id, async () => {});
  expect(f.replies.in(f.thread).map((member) => member.end)).toEqual([undefined, undefined]);
  wait.resolve(says("Tea"));
  await done;
  expect(f.rows().filter((row) => row.vote)).toHaveLength(2);
});

it("has the answers read by a bot still in the group, and counts the use on that bot", async () => {
  const f = room(3);
  const [gone, , last] = f.bots;
  const kinds: Record<string, string> = { Bot0: "claudeAgent", Bot1: "grokAgent", Bot2: "codex" };
  const [ready, finish] = [gate(), gate()];
  const readers: string[] = [];
  const used: string[] = [];
  let started = 0;
  const council = f.councilRun(async () => "", {
    councilInstance: oneEach((bot) => ({ current: () => true, model: "fake", instance: {
      driverKind: kinds[bot.name], instanceId: bot.name, adapter: { capabilities: {} },
      generateText: async (prompt: string, opts: { signal: AbortSignal }) => {
        if (reading(prompt)) { readers.push(bot.name); return "VERDICT: Salad\nREASON: Green\nAGREE: 1, 2"; }
        if (++started === 3) ready.resolve();
        if (bot.name === "Bot0") return new Promise((over) => opts.signal.addEventListener("abort", () => over("")));
        await finish.promise;
        return pick(bot.name === "Bot1" ? "Bean" : "Corn");
      },
    } })),
    usageBoard: { turnStarted: (turn: { turnId: string; botId: string; accountId: string }) => { if (turn.turnId.startsWith("council:")) used.push(turn.botId, turn.accountId); }, turnSettled: noop },
  });
  const done = f.run(f.ask("@everyone Where for lunch?"), council);
  await ready.promise;
  for (const member of f.replies.in(f.thread)) if (member.bot.id === gone!.id) member.finish("cancelled");
  f.store.patchGroup(f.group.id, { memberIds: f.bots.slice(1).map((bot) => bot.id) });
  finish.resolve();
  await done;
  expect(readers).toEqual(["Bot2"]);
  expect(used).toEqual([last!.id, "Bot2"]);
});

it("shows the answers to no AI a bot was moved away from, and to none another account signed in to", async () => {
  const f = room(3);
  const readers: string[] = [];
  const accounts: Record<string, { instanceId: string; driverKind: string; account: { generation: number }; adapter: object; generateText: (prompt: string) => Promise<string> }> = {};
  for (const [name, driverKind] of [["Bot0", "claudeAgent"], ["Bot1", "claudeAgent"], ["Bot2", "codex"], ["other", "claudeAgent"]] as const) {
    accounts[name] = { instanceId: name, driverKind, account: { generation: 1 }, adapter: { capabilities: {} }, generateText: async (prompt) => {
      if (reading(prompt)) { readers.push(name); return "NONE"; }
      if (name === "Bot2") { moved.Bot0 = "other"; accounts.Bot1!.account.generation = 2; }
      return pick(name === "Bot0" ? "Bean" : name === "Bot1" ? "Corn" : "Rice");
    } };
  }
  const moved: Record<string, string> = {};
  await f.run(f.ask("@everyone Where for lunch?"), f.councilRun(async () => "", { councilInstance: async (bot: { name: string }) => ({ current: () => true, model: "fake", instance: accounts[moved[bot.name] ?? bot.name] }) }));
  expect(readers).toEqual(["Bot2"]);
});

it.each(["removed", "switched", "signed out", "replaced", "generation changed"])("skips a reader %s while another seat reloads", async (change) => {
  const f = room();
  const [first, second] = f.bots;
  const [waiting, release] = [gate(), gate()];
  const readers: string[] = [];
  const instances = f.bots.map(({ id, name }, i) => {
    f.store.patchBot(id, { modelSelection: { instanceId: name, model: "small" } });
    return { instanceId: name, driverKind: i ? "codex" : "claudeAgent", account: { generation: 1 }, generateText: async (prompt: string) => {
      if (reading(prompt)) { readers.push(name); return "NONE"; }
      return pick(i ? "Elm" : "Oak");
    } };
  });
  const registry = { get: (id: string) => instances.find((instance) => instance.instanceId === id) };
  const judging = () => f.replies.live(f.thread)[0]?.judging;
  const { councilInstance } = built(between("async function councilInstance(", "async function prewarmCouncil("), "councilInstance", {
    registry, engineReady: noop, resolvedBotSelection: async (bot: typeof first) => bot!.modelSelection,
    providerReload: { wait: (id: string) => { if (judging() && id === second!.name) return release.promise; } },
  });
  let blocked = false;
  const accountReady = (bot: typeof first) => {
    if (judging() && bot === first) waiting.resolve();
    return bot !== first || !blocked;
  };
  const done = f.run(f.ask("@everyone Which tree?"), f.councilRun(async () => "", { registry, councilInstance, accountReady }));
  await waiting.promise;
  if (change === "removed") f.store.patchGroup(f.group.id, { memberIds: [second!.id] });
  if (change === "switched") f.store.patchBot(first!.id, { modelSelection: { ...first!.modelSelection, model: "large" } });
  if (change === "signed out") blocked = true;
  if (change === "replaced") instances[0] = { ...instances[0]! };
  if (change === "generation changed") instances[0]!.account.generation++;
  release.resolve();
  await done;
  expect(readers).toEqual([second!.name]);
});

it("gives the question to a bot's normal turn when the bot was moved to another AI while it was made ready", async () => {
  const f = room();
  let moved = false;
  const asked: string[] = [];
  const instances = ["old", "new"].map((instanceId) => ({ instanceId, driverKind: "codex", adapter: { capabilities: {} }, generateText: async () => { asked.push(instanceId); return pick("Bus"); } }));
  const turns: string[] = [];
  await f.run(f.ask("@Bot0 @Bot1 Which trip?"), f.councilRun(async () => "", {
    councilInstance: async () => ({ current: () => true, model: "fake", instance: instances[moved ? 1 : 0] }),
    prepareModelContext: async () => { moved = true; return { status: "ready", transcript: [{ text: "Which trip?" }] }; },
  }), async (member) => { turns.push(member.bot.name); answers(member, "Bus"); });
  expect(asked.filter((id) => id === "old")).toEqual([]);
  expect(turns).toContain("Bot0");
});

it("asks no signed-out AI, says so in its seat and decides from the others", async () => {
  const f = room(4);
  const registry = { accountAvailable: (id: string) => id !== "Bot0" };
  const { accountReady } = built(between("function accountReady(", "async function councilInstance("), "accountReady", { registry, limitWaits: { held: () => false }, exhaustedWindow: noop, rateLimitsByInstance: new Map() });
  const asked: string[] = [];
  const question = f.ask("@everyone Tea or coffee?");
  await f.run(question, f.councilRun(async (bot) => { asked.push(bot); return pick("Tea"); }, { registry, accountReady }), async (member) => { member.finish("failed"); });
  expect(asked.sort()).toEqual(["Bot1", "Bot2", "Bot3"]);
  expect(f.view(question).seats.map(({ state }) => state)).toEqual(["failed", "in", "in", "in"]);
  expect(f.view(question)).toMatchObject({ decided: true, total: 3, percent: 100 });
});

it("shows the reader no key that stands in the question", async () => {
  const f = room();
  const key = "sk-ant-api03-" + "abcdefghij0123456789".repeat(4);
  const prompts: string[] = [];
  await f.run(f.ask(`@Bot0 @Bot1 What do we call the box with ${key}?`), f.councilRun(async (bot, prompt) => {
    if (reading(prompt)) prompts.push(prompt);
    return reading(prompt) ? "NONE" : pick(bot === "Bot0" ? "Amber" : "Teal");
  }));
  expect(prompts).toEqual([expect.stringContaining("What do we call the box with")]);
  expect(prompts[0]).not.toContain(key);
});

it("tells a turn on a question with a file no more than a turn without a card", async () => {
  const f = room();
  const told: boolean[] = [];
  const line = index.split("\n").find((one) => one.includes('voteInstruction : ""'))!.trim().slice("text: ".length, -1);
  await f.run(f.ask('@Bot0 @Bot1 Which logo?\n<attached-file path="logo.txt" />'), f.councilRun(async () => { throw new Error("no short answer expected"); }), async (member) => {
    const { output } = built("const output = " + line, "output", { accountNote: { text: "" }, topics: "", atWork: "", roomRecall: { notes: [] }, restNote: undefined, forGuests: false, duoNote: noop, group: f.group, roomThreadId: f.thread, latestUser: undefined, store: f.store, guests: { here: "", quote: "" }, finishedNotice: "", roomPauseNotice: () => "", detailedRepliesEnabled: () => true, cfg: {}, member, voteInstruction: "HOW TO VOTE", sharing: [], text: "" });
    told.push(String(output).includes("HOW TO VOTE"));
    answers(member, "Logo");
  });
  expect(told).toEqual([false, false]);
  expect(f.rows().flatMap((row) => row.vote?.pick ?? [])).toEqual(["logo", "logo"]);
  expect(f.rows().filter((row) => row.vote).every((row) => row.vote!.full)).toBe(true);
});

it("keeps a seat's answer when its bot is tagged again under the same question", () => {
  const f = room();
  const question = f.ask("@Bot0 @Bot1 Which animal?");
  const say = (i: number, text: string, full?: true) => f.store.appendMessage(f.thread, { role: "bot", kind: "text", from: { botId: f.bots[i]!.id, name: "Bot" + i, color: "blue" }, turnLineId: question.id, text, vote: { ...readVote([text], question.text!), full } });
  const goat = say(0, pick("Goat"));
  say(1, pick("Sheep"), true);
  say(0, pick("Sheep"), true);
  expect(f.view(question)).toMatchObject({ percent: 50, seats: [{ rowId: goat.id }, {}] });
  const from = { botId: f.bots[0]!.id, name: "Bot0", color: "blue" };
  const row = f.store.appendMessage(f.thread, { role: "bot", kind: "text", from, turnLineId: question.id, text: pick("Sheep") });
  expect(turnEndStamp([row], { from, turnLineId: question.id } as Parameters<typeof turnEndStamp>[1], undefined, f.store.row(f.thread, question.id)!, true)!.patch.vote).toBeUndefined();
});

it("counts only the bots that were asked, whoever else answers under the question", () => {
  const f = room(3);
  const question = f.ask("@Bot0 @Bot1 Yes or no?", f.seats.slice(0, 2));
  const say = (i: number, text: string) => {
    const from = { botId: f.bots[i]!.id, name: "Bot" + i, color: "blue" };
    const row = f.store.appendMessage(f.thread, { role: "bot", kind: "text", from, turnLineId: question.id, text });
    const end = turnEndStamp([row], { from, turnLineId: question.id } as Parameters<typeof turnEndStamp>[1], undefined, f.store.row(f.thread, question.id)!)!;
    f.store.patchRow(f.thread, end.id, end.patch);
    return f.store.row(f.thread, row.id)!;
  };
  expect(say(0, pick("Yes")).vote).toMatchObject({ pick: "yes" });
  say(1, pick("No"));
  expect(say(2, pick("Yes")).vote).toBeUndefined();
  expect(f.view(question)).toMatchObject({ total: 2, percent: 50, decided: false, tie: true });
  // the same answer from a build that gave it a vote
  f.store.patchRow(f.thread, f.rows().at(-1)!.id, { vote: { pick: "yes", decision: "Yes" } });
  expect(f.view(question)).toMatchObject({ total: 2, percent: 50, decided: false });
});
