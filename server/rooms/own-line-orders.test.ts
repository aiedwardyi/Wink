// Several people write to the same three bots at once, and every answer may tag any other bot.
// The real turn functions run here against stand-in answers, in many orders: nobody may be left waiting.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { freshReplyTags } from "../../shared/room-routing.ts";
import { groupResponders } from "../group-responders.ts";
import { _resetSteerQueue, drainSteeredMessages, queueRoomParticipation } from "../steer-queue.ts";
import { mentionedBots, roomResponders, Store, type GroupRecord } from "../store.ts";
import { ownLineDeps } from "../testing/own-lines.ts";
import { askById, closeAsksDb, configureRoomAsks, hostedTurnRefused, moveAsk, startAsk, type HostedGroup } from "./asks.ts";
import { addPerson, closeRoomsDb, createRoom, recentRoomEntries, setPersonWorks } from "./db.ts";
import { closeInvitesDb } from "./invites.ts";
import { hostedBotAnswered, hostedTurnRoot, publishTurnAnswer } from "./multiplayer.ts";
import { peopleOnlyRoom } from "./people-only.ts";
import { taggedQuestion } from "./question-replies.ts";
import { hostedSend, hostSend } from "./send.ts";

const index = ts.createSourceFile("index.ts", readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8").replace(/\r\n/g, "\n"), ts.ScriptTarget.Latest, true);
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
const source = (name: string) => index.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)!.getText(index);
const load = <T extends Parameters<typeof ownLineDeps>[0]>(name: string, deps: T) => {
  const scope = { ...ownLineDeps(deps), ...deps };
  return new Function(...Object.keys(scope), js(source(name)) + "\nreturn " + name + ";")(...Object.values(scope));
};
const claimed = source("runClaimedGroupMemberTurn");
const chain = claimed.slice(claimed.indexOf("  if (!replyOnly && (vote || !isCancelled?.()) && replyText.trim()"), claimed.lastIndexOf("  return true;"));

const NAMES = ["Ann", "Bee", "Cee"];
const orders = [[0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1], [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/** The same numbers on every run. */
function random(seed: number) {
  return (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
}

function crew(hosted: boolean) {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bots = NAMES.map((name) => store.patchBot(store.createBot().id, { name })!);
  const roomId = hosted ? createRoom("Crew").id : undefined;
  const group = store.createGroup("Crew", bots.map((bot) => bot.id), false, undefined, undefined, roomId ? { roomId } : undefined);
  store.patchGroup(group.id, { setupCompletedAt: 1 });
  const people = roomId ? ["Sora", "Theo"].map((name) => addPerson(roomId, name, NAMES)) : [];
  for (const person of people) setPersonWorks(roomId!, person.id, true);

  const lanes = new Set<string>();
  const operations = new Set<{ cancelled: boolean; instructionId?: string }>();
  const working: { name: string; end: () => void }[] = [];
  let tags: (name: string) => string[] = () => [];
  const nothing = () => {};
  const tagsOf = vi.fn(freshReplyTags);
  const handoff = new Function("store", "groupResponders", "runGroupMemberTurn", "enqueueDrainedRoomTurn", "groupLines", "args", js(`
    const { group, groupId, threadId, bot, hop, spoken, published, isCancelled, dispatchedInstructionId, rootId, asked, turn, messagesAtStart, freshReplyTags } = args;
    let { replyText } = args;
    const { answerId } = asked, continuation = undefined, vote = undefined;
    const replyOnly = false, works = true, webhook = false, unshared = false, awaited = (id) => ">" + id;
    return (async () => { ${chain} return true; })();
  `));
  const operationDeps = {
    beginGroupTurnOperation: (_group: string, _thread: string, instructionId?: string) => {
      const operation = { cancelled: false, instructionId };
      operations.add(operation);
      return operation;
    },
    finishGroupTurnOperation: (_group: string, operation: { cancelled: boolean }) => operations.delete(operation),
  };
  const run = load("runGroupMemberTurn", {
    store, hostedTurnRefused, askById, hostedTurnRoot, hostedBotAnswered, moveAsk, botHasActiveTurn: (id: string) => lanes.has(id), laneKey: (id: string) => id,
    roomLanes: {
      free: (id: string) => !lanes.has(id),
      claim: (id: string) => !lanes.has(id) && Boolean(lanes.add(id)),
      releaser: (id: string) => { let held = true; return () => { if (held) lanes.delete(id); held = false; }; },
    },
    takeStartingHold: () => nothing, newId: () => "limit", roomLimits: { holdingId: () => false, finish: nothing },
    runClaimedGroupMemberTurn: async (...args: any[]) => {
      const [groupId, threadId, botId, hop, spoken, , , isCancelled, , dispatchedInstructionId, , rootId, askId, , chainAsk, turnRootId, , release, , , , turn] = args;
      const bot = store.bot(botId)!;
      if (askId) startAsk(askId);
      await new Promise<void>((resolve) => { working.push({ name: bot.name, end: resolve }); });
      const since = store.messagesFor(threadId).length;
      const replyText = isCancelled?.() ? "" : ["Done.", ...tags(bot.name).map((name) => "@" + name)].join(" ");
      if (replyText) store.appendMessage(threadId, { role: "bot", kind: "text", text: replyText, from: { botId, name: bot.name, color: bot.color }, replyToId: dispatchedInstructionId });
      release();
      // SAFETY: only a shared group has its answers published.
      const published = hosted && replyText ? publishTurnAnswer(store, store.group(groupId) as HostedGroup, threadId, bot, since, askId, turnRootId) : undefined;
      const answerId = hosted ? recentRoomEntries(roomId!, 5).findLast((entry) => entry.author.id === botId)?.id : undefined;
      return handoff(store, groupResponders, run, enqueue, ownLineDeps({ store }).groupLines, {
        group: store.group(groupId), groupId, threadId, bot, hop, spoken, replyText, published, isCancelled, dispatchedInstructionId, rootId, turn,
        messagesAtStart: since, freshReplyTags: tagsOf, asked: { askId: askId ?? chainAsk?.askId, answerId },
      });
    },
    queueBusyRoomMember: load("queueBusyRoomMember", { queueRoomParticipation, store, broadcast: nothing, publicGroupState: (value: GroupRecord) => value }),
    drainQueuedSends: nothing, drainConnectorResumes: nothing, drainSecretResumes: nothing, drainWaitingOn: nothing, commsBus: {}, approvalBus: {}, runDelegatedTurn: nothing,
    paneWake: { settled: nothing }, summaryBuild: { onSettled: nothing }, restBack: { onSettled: nothing }, hostShutdownStarted: false, publishSilentEnd: nothing, endUnstartedTurn: nothing,
  });
  const roomTurnStillAssigned = load("roomTurnStillAssigned", { store });
  const failed = vi.fn(() => false);
  const enqueue = load("enqueueDrainedRoomTurn", { store, ...operationDeps, runGroupMemberTurn: run, roomTurnStillAssigned, hostedTurnRefused, writeChatError: failed, terminalBridgeAccess: {} });
  const startGroupTurn = load("startGroupTurn", {
    store, ...operationDeps, runGroupMemberTurn: run, roomTurnStillAssigned, hostSend, peopleOnlyRoom, groupResponders, taggedQuestion, councilQuestion: () => false, mentionedBots, roomResponders,
    roomSetupPending: () => false, rootForStart: () => null, noteTalked: nothing, resumePaneWakes: nothing, taskPacketForWrite: () => null,
    seedTaskResumePacket: ({ messageId }: { messageId: string }) => ({ instructionId: messageId }), persistTaskPacket: nothing,
  });
  configureRoomAsks({
    store, hostName: () => "Host", instance: () => null, stopTurn: async () => {}, endSession: async () => {},
    dispatch: (ask) => void enqueue(ask.botId, ask.threadId, { groupId: group.id, hop: 0, askId: ask.id, round: ask.entryId }),
  });
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    drainSteeredMessages(store, (bot, thread, _prompt, _user, _exclude, room) => enqueue(bot, thread, room!));
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    working, settle, failed, tagsOf,
    waiting: () => operations.size,
    answer: (next: typeof tags) => { tags = next; },
    stop: () => { for (const operation of operations) operation.cancelled = true; },
    /** The owner first, then the guests. In the owner's own group everyone is the owner. */
    say: (who: number, text: string) => {
      const guest = people[who - 1];
      if (!guest) return void startGroupTurn(group.id, text);
      // SAFETY: only a shared group has guests.
      hostedSend(store.group(group.id) as HostedGroup, { kind: "person", id: guest.id }, text);
    },
  };
}
type Crew = ReturnType<typeof crew>;

const reset = () => {
  configureRoomAsks(null);
  closeInvitesDb();
  closeAsksDb();
  closeRoomsDb();
  _resetSteerQueue();
};
beforeEach(reset);
afterEach(reset);

const line = (bots: readonly number[]) => bots.map((bot) => "@" + NAMES[bot]).join(" ") + " look at this";

/** Lets working bots finish, whichever the numbers pick, until nobody works. Gives up on a chat that never ends. */
async function finish({ working, settle }: Crew, pick: (below: number) => number, most = 200) {
  for (let i = 0; working.length && i < most; i++) {
    working.splice(pick(working.length), 1)[0]!.end();
    await settle();
  }
}

/** Every bot takes a line of its own, and it is over once they answered. */
async function answersFresh(room: Crew) {
  room.answer(() => []);
  room.say(0, line([0]));
  room.say(0, line([1]));
  room.say(0, line([2]));
  await room.settle();
  const started = room.working.map(({ name }) => name).sort();
  await finish(room, () => 0);
  return [...started, room.waiting()];
}

for (const hosted of [false, true]) for (const people of [2, 3]) {
  const first = people * 7919 + Number(hosted);
  // The generator's state every 20 rounds keeps the original orders when the largest case runs in pieces.
  const seeds = hosted && people === 3 ? [first, 1812505225, 1562535822, 917051152, 1906025975] : [first];
  it.each(seeds)(`never leaves a bot waiting when ${people} people write at once in ${hosted ? "a shared group" : "a group"}, whatever the answers tag (seed %i)`, async (seed) => {
    const room = crew(hosted);
    const pick = random(seed);
    const stuck: string[] = [];
    for (let round = 0; round < 100 / seeds.length; round++) {
      const lines = Array.from({ length: people }, () => ({ who: pick(3), bots: orders[pick(orders.length)]! }));
      const told: string[] = [];
      room.answer((name) => {
        const others = NAMES.filter((other) => other !== name);
        const tagged = told.length >= 60 ? [] : [[others[0]!], [others[1]!], others, others.toReversed(), []][pick(5)]!;
        told.push(name + ">" + tagged.join("+"));
        return tagged;
      });
      for (const { who, bots } of lines) {
        room.say(who, line(bots));
        if (pick(2)) await room.settle();
        if (pick(3) === 0 && room.working.length) await finish(room, pick, 1);
      }
      await room.settle();
      const stopped = round % 5 === 4;
      if (stopped) {
        await finish(room, pick, pick(4));
        room.stop();
      }
      await finish(room, pick);
      const what = lines.map(({ who, bots }) => who + ":" + bots.map((bot) => NAMES[bot]).join(",")).join(" / ") + " | " + told.join(" ");
      if (room.waiting()) stuck.push(what);
      else if (stopped) expect([what, ...await answersFresh(room)]).toEqual([what, ...NAMES, 0]);
      if (stuck.length) break;
    }
    expect(room.tagsOf).toHaveBeenCalled();
    expect(stuck).toEqual([]);
    expect(room.failed).not.toHaveBeenCalled();
  }, 60_000);
}
