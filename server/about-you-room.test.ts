import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { freshReplyTags } from "../shared/room-routing.ts";
import { aboutYouPrompt, addToAboutYou, addToBotMemory } from "./about-you.ts";
import { DATA_DIR, memoryNotesEnabled } from "./config.ts";
import { groupResponders } from "./group-responders.ts";
import { isOwedReply } from "./owed-reply.ts";
import { createPaneOwners, paneAsk } from "./pane-owners.ts";
import { PANE_WAKE_PROMPT } from "./pane-wake.ts";
import { roomWorkerDelivery, roomWorkerWake } from "./room-worker.ts";
import { askById, askFromHost, askRiders, asksWork, closeAsksDb, configureRoomAsks, hopStarts, startAsk, teammateAsks, type HostedGroup } from "./rooms/asks.ts";
import { botShared } from "./rooms/bot-sharing.ts";
import { roomChain } from "./rooms/chain.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, setPersonWorks } from "./rooms/db.ts";
import { askAnswer, hostedMembersBegan, hostedTurnRoot, publishTurnAnswer, turnAnswer } from "./rooms/multiplayer.ts";
import { hostedSend } from "./rooms/send.ts";
import { makeVisitorLink } from "./rooms/visitors.ts";
import { RoutineManager, routineTriggerIsUnattended, type RoutineManagerOptions } from "./routines.ts";
import { Store, type BotRecord } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { mayUseTool } from "./tool-access.ts";
import { turnAudience } from "./turn-audience.ts";
import { recallTurn } from "./memory-lookup.ts";
import { ensureWorkspace } from "./workspace.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const cut = (from: string, to: string, scope = source) => sliceBetween(scope, from, to, "index.ts");
const evaluate = <T>(deps: object, body: string) => evalSlice<T>(deps, ts.transpile(body, { target: ts.ScriptTarget.ESNext }), "room turns");
const outer = cut("async function runGroupMemberTurn(", "function teamCard(");
const inner = cut("async function runClaimedGroupMemberTurn(", "if (outcome === \"stalled\" && authority)");
const at = (from: string, to: string) => cut(from, to, inner);
const header = (scope: string) => cut("function run", "): Promise<boolean> {", scope) + ") {";
const run = [
  header(outer),
  "const group = store.group(groupId), parallel = false, turn = {}, continuation = undefined, releaseTurnStart = undefined, releaseAttemptLane = undefined;",
  cut("const askId = authority", "const peerAnswered", outer),
  "return " + cut("runClaimedGroupMemberTurn(", "\n      );", outer) + "); }",
  cut("function teamCard(", "async function runClaimedGroupMemberTurn("),
  header(inner),
  "const group = store.group(groupId), bot = store.bot(botId), vote = undefined, limitClaim = undefined, ownTools = false;",
  at("const typed = hop === 0", "if (typed) paneWake"),
  at("const dispatchedInstructionId =", "if (dispatchedInstructionId)"),
  at("const requestId = authority", "if (turnRootId) roomTurnRoots"),
  at("const askEntry = requestId", "const answering ="),
  at("const guest = !requestId", "// sendTurn emits"),
  at("const riders = authority", "const reference = vote"),
  at("const workers = roomWorkerDelivery", "const roomRecord ="),
  at("const replyOnly = cardContinuation", "if ((!works || guestReadOnly)"),
  "const workspace = ensureWorkspace(bot.id);",
  at("let asked: ChainAsk", "// run the turn and wait"),
  "return { bot, groupId, threadId, spoken, hop, authority, requestId, chainAnswer, asked, dispatchedInstructionId, rootId, webhook, unshared, works, guestChain, role, forGuests, ownerWake, guest, typed, workers, roomSystem, cardContinuation }; }",
  "return runGroupMemberTurn;",
].join("\n");

type Context = {
  bot: BotRecord; roomSystem: string; typed: boolean; guestChain: boolean; ownerWake: boolean; guest: boolean;
  role: string; forGuests: boolean; requestId?: string; authority?: string; cardContinuation?: string;
  workers: ReturnType<typeof roomWorkerDelivery>;
};

beforeEach(() => removeTestData(join(DATA_DIR, "about-you")));

afterEach(() => {
  configureRoomAsks(null);
  closeAsksDb();
  closeRoomsDb();
});

function groupFixture() {
  const store = new Store(() => ({ instanceId: "local", model: "fixture" }));
  const bot = store.createBot({ name: "Reed", autoApprove: true });
  const other = store.createBot({ name: "Moss", autoApprove: true });
  const roomId = createRoom("Crafts").id;
  const group = store.createGroup("Crafts", [bot.id, other.id], false, undefined, undefined, { roomId }) as HostedGroup;
  const { threadId } = group;
  const member = addPerson(roomId, "Lily", [bot.name, other.name]);
  setPersonWorks(roomId, member.id, true);
  configureRoomAsks({ store, hostName: () => "Rowan", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(), endSession: vi.fn() });
  addToAboutYou("- Favorite fruit: cloudberries.\nSource: Elm", "2026-11-01");
  for (const id of group.memberIds) addToBotMemory(id, "- Favorite spice: cardamom.\nSource: Pine", "2026-11-02");
  const guestWakes = new Set<string>();
  const ownerWakes = new Set<string>();
  const blank = () => "";
  const deps = {
    store, roomChain, roomWorkerDelivery, hostedMembersBegan, hostedTurnRoot, turnAudience, askById, askRiders, askFromHost,
    asksWork, hopStarts, askAnswer, isOwedReply, guestWakes, ownerWakes, memberReminders: new WeakSet(), guestStartedTurns: new Set(), wokenTurns: new Set(),
    roomBotIds: () => new Set(group.memberIds), sharedBotIds: () => new Set(group.memberIds.filter((id) => botShared(roomId, id))),
    taskPacketForWrite: (id: string) => store.taskPacket(id), ensureWorkspace, recallTurn, memoryLookup: { take: () => [] }, PANE_WAKE_PROMPT, guestRoster: undefined, slot: threadId, answering: undefined, latestUser: undefined, mayUseTool, aboutYouPrompt,
    memoryShareOf: () => undefined, memoryNotesEnabled, cfg: {}, selection: {}, instance: { adapter: {} }, integrations: {},
    cwd: ".", access: {}, system: "", projectFolderPrompt: blank, detailedRepliesEnabled: () => false, ALWAYS_REPLY_INSTRUCTIONS: "",
    DEFAULT_RULES: "", renderSkillInstructions: blank, selectedSkills: [], installedPlaybookInstructions: blank, text: "",
    harnessPlaybookPrompt: blank, accessRules: blank, lessonsPrompt: blank, userName: "Rowan",
  };
  const inspect = evaluate<(...args: unknown[]) => Context>(deps, run);
  const owner = () => {
    const sent = hostedSend(group, { kind: "host" }, "@Reed plan a pottery class");
    return inspect(group.id, threadId, bot.id, 0, new Set(), undefined, undefined, undefined, sent.message.id);
  };
  const direct = () => {
    const sent = hostedSend(group, { kind: "person", id: member.id }, "@Reed remind us to pack the clay");
    expect(sent.ask?.botId).toBe(bot.id);
    const context = inspect(group.id, threadId, bot.id, 0, new Set(), undefined, undefined, undefined, undefined, undefined, null, sent.ask!.id);
    expect(startAsk(sent.ask!.id)).toBe(true);
    return context;
  };
  const finish = (context: Context, line: string) => {
    const since = store.messagesFor(threadId).length;
    const sent = store.appendMessage(threadId, {
      role: "bot", kind: "text", text: line, replySource: "final_answer", from: { botId: bot.id, name: bot.name, color: "blue" },
    });
    const replyText = turnAnswer(store, threadId, bot.id, since).said;
    expect(publishTurnAnswer(store, group, threadId, bot, since, context.authority)).toBe(true);
    const answerId = store.row(threadId, sent.id)!.roomEntryId;
    expect(answerId).toBeTruthy();
    return { answerId, replyText, messagesAtStart: since };
  };
  const hop = (context: Context) => {
    const posted = finish(context, "@Moss please list the tools");
    return evaluate<Context>({
      ...deps, ...context, ...posted, group, groupResponders, botShared, freshReplyTags, runGroupMemberTurn: inspect, isCancelled: undefined,
    }, [
      cut("const previousAnswer = answerId", "if (settledOutcome ==="),
      cut("const members = group.memberIds.flatMap", "for (const next of tags)", source.slice(source.indexOf("const previousAnswer = answerId"))),
      "const next = tags[0];",
      "return " + cut("runGroupMemberTurn(\n      groupId, threadId, next.id", "\n    ), (next)") + ");",
    ].join("\n"));
  };
  const alarm = async (person: Context, wake: boolean) => {
    const askedBy = evaluate<string[]>({ store, teammateAsks, askFromHost, bot, threadId },
      "return ({" + cut("roomRequesters: (botId, threadId) => {", "\n  store,") + "}).roomRequesters(bot.id, threadId)");
    expect(askedBy).toEqual([member.id]);
    const turns: Context[] = [];
    let now = Date.now();
    const startChatTurn = evaluate<RoutineManagerOptions["startChatTurn"]>({
      ...deps, routines: { listRoutines: () => manager.listRoutines() }, groupBotWorking: () => false,
      routineTriggerIsUnattended, markUnattended: vi.fn(), clearUnattended: vi.fn(), groupLines: { free: () => true },
      beginGroupTurnOperation: () => ({ cancelled: false }), finishGroupTurnOperation: vi.fn(), rootForStart: () => "scheduled",
      runGroupMemberTurn: async (...args: unknown[]) => { turns.push(inspect(...args)); return true; },
    }, [
      cut("function routineSourceOwner(", "function routineSourceThread("),
      cut("const ownerRun =", "routines = new RoutineManager"),
      "return ({" + cut("startChatTurn: async (run, line,", "interruptTurn: interruptRoutineTurn,") + "}).startChatTurn;",
    ].join("\n"));
    const manager: RoutineManager = new RoutineManager({
      file: join(testHome(), "reminder-" + roomId + ".json"), now: () => now, botState: () => "ready", inRoom: (id) => id === threadId,
      startChatTurn, createTask: vi.fn(), startTurn: vi.fn(), onRunChanged: () => ({ threadId, messageId: "card" }),
    });
    const input = { name: "Bring clay", prompt: "Remind us to bring the clay", botId: bot.id, schedule: { type: "once" as const, at: now + 120_000 } };
    const routine = wake ? manager.create(input, undefined, { threadId, guest: person.guestChain, forGuests: person.forGuests })
      : manager.create(input, { action: "create", requestId: "clay", messageId: "confirm", fingerprintVersion: 1, fingerprint: "d".repeat(64), botId: bot.id, threadId, requestedBy: askedBy });
    finish(person, "I will remind the group.");
    now = routine.nextRunAt!;
    await manager.tick();
    expect(manager.listRuns()[0]).toMatchObject({ status: "running", triggerSource: "schedule", sourceThreadId: threadId });
    expect(turns).toHaveLength(1);
    expect(turns[0].cardContinuation).toContain("clay");
    return turns[0];
  };
  const helper = (owner: Context, member?: Context) => {
    const paneId = randomUUID();
    let origin = owner;
    const panes = createPaneOwners({
      caller: () => ({ botId: bot.id, threadId }), resolve: () => ({ instanceId: "fixture", driverKind: "fixture" }),
      room: (slot) => slot, ask: () => origin.requestId, guest: () => origin.guestChain, asked: () => !origin.guestChain, asOwner: () => !origin.guestChain,
    });
    panes.claim({ mode: "pane", botId: bot.id, paneId, opening: true, caller: "owner" });
    panes.settled(threadId);
    if (member) {
      origin = member;
      panes.claim({ mode: "pane", botId: bot.id, paneId, caller: "member" });
      panes.settled(threadId);
      finish(member, "I will check with the helper.");
    }
    store.appendMessage(threadId, { role: "bot", kind: "note", text: "Clay packed.", workerSessionId: paneId, roomWorker: { botId: bot.id, ask: paneAsk(bot.id, paneId) } });
    const room = { ...roomWorkerWake(store, bot.id, threadId), cardContinuation: PANE_WAKE_PROMPT };
    const report = evaluate<Context>({ threadId, room, botId: bot.id, spoken: new Set(), operation: {}, runGroupMemberTurn: inspect },
      "return " + cut("runGroupMemberTurn(\n      room.groupId,", "\n    ));") + ");");
    expect(report.workers.text[0]).toContain("Clay packed.");
    return report;
  };
  const visitor = () => {
    makeVisitorLink(roomId);
    const entry = appendRoomEntry(roomId, { author: { kind: "person", id: "visitor-" + "v".repeat(22), name: "June" }, typed: "", text: "@Reed what time is class?" });
    const message = store.appendMessage(threadId, { role: "user", kind: "text", text: entry.text, roomEntryId: entry.id });
    return inspect(group.id, threadId, bot.id, 0, new Set(), undefined, undefined, undefined, message.id);
  };
  return { owner, direct, hop, alarm, helper, visitor };
}

function check(name: string, context: Context, expected: number) {
  const { roomSystem } = context;
  const lines = roomSystem.split("\n").filter((line) => /cloudberries|cardamom/.test(line));
  expect.soft(lines, name).toHaveLength(expected);
}

it("uses imports on the owner's room turn and keeps them out of member requests, mentions and visitor replies", () => {
  const f = groupFixture();
  check("owner", f.owner(), 2);
  const member = f.direct();
  check("direct member", member, 0);
  check("direct mention", f.hop(member), 0);
  check("visitor", f.visitor(), 0);
});

it.each([false, true])("keeps imports out of a member reminder and its next mention (wake = %s)", async (wake) => {
  const f = groupFixture();
  const reminder = await f.alarm(f.direct(), wake);
  check(wake ? "wake" : "routine", reminder, 0);
  check(wake ? "wake mention" : "routine mention", f.hop(reminder), 0);
});

it.each([false, true])("checks who last used an owner's helper (member = %s)", (member) => {
  const f = groupFixture();
  const report = f.helper(f.owner(), member ? f.direct() : undefined);
  expect(report.workers.guest).toBe(member);
  expect(report.workers.asOwner).toBe(!member);
  check(member ? "member report" : "owner report", report, member ? 0 : 2);
});
