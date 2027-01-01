import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { DATA_DIR } from "./config.ts";
import type { ProviderAdapter, ProviderInstance } from "./contracts.ts";
import { _resetPending } from "./delegations.ts";
import { createMemoryLookup, recallTurn } from "./memory-lookup.ts";
import { pickMark, renderResting, RESTING_FILE, toldMark } from "./note-rest.ts";
import { steerUntilTaken } from "./note-steer.ts";
import { queuePeer } from "./peer-inbox.ts";
import { foldPeerQueuedSends, type TakenLine } from "./peer-user-reply.ts";
import { applyPicks, currentPicks, PICKS_FILE, REST } from "./picks.ts";
import { steerRoomSend } from "./room-steer.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { turnRegistry } from "./turn-registry.ts";
import { ensureWorkspace, picksPrompt, workspaceDir } from "./workspace.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const prepare = sliceBetween(source, "registration = turnRegistry.prepare(", ");", "index.ts");

afterEach(() => {
  _resetSteerQueue();
  _resetPending();
});

Object.assign(REST, { bytes: 0, newest: 1 });
const query = "Convert the units in the soup recipe";
const answer = "Grams, with cups in brackets";

async function atWork(text = "Draft a menu") {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const bot = store.createBot({}, { seedMessages: false });
  const { id, threadId } = bot;
  ensureWorkspace(id);
  const save = (name: string, contents: string) => writeFileSync(join(workspaceDir(id), "memory", name), contents);
  const at = Date.UTC(2026, 10, 2);
  const choices = applyPicks("", [
    { kind: "pick", key: "Kitchen measures", picked: `${answer}${", on every card".repeat(20)}`, said: "", at },
    ...Array.from({ length: REST.newest }, (_, n) => ({ kind: "pick" as const, key: `Panel ${n}`, picked: `Material ${n}`, said: "", at: at + (n + 1) * 60_000 })),
  ])!.text;
  const entry = currentPicks(choices)[0]!;
  save(PICKS_FILE, choices);
  save(RESTING_FILE, renderResting([{ runId: "night-1-choices", at: Date.now(), lines: [{
    kind: "pick", id: entry.id, text: `${entry.key}: ${entry.picked}`, why: "small-unused", back: false, mark: pickMark(entry), about: "food quantities", keys: ["soup recipe"],
  }] }]));
  expect(picksPrompt(id)).not.toContain(answer);
  const memory = createMemoryLookup({ dataDir: DATA_DIR, notesPath: () => undefined, clock: () => 0 });
  await memory.refresh(id);
  expect(memory.take(id, threadId, undefined, query).join("")).toContain(answer);
  memory.release(id, threadId);
  store.appendMessage(threadId, { role: "user", kind: "text", text });
  store.setActivity(id, "working", threadId);
  const recall = recallTurn(memory, "all", id, threadId, undefined, text);
  evalSlice({
    turnRegistry, bot, threadId, text, recall, commsDepth: 0, webhook: false, isUnattended: () => false, integrations: {}, rootId: null,
    verifyDoc: { fixTurn: () => undefined }, turnStartedByUser, opts: undefined, importOpen: false, resumedLine: () => undefined,
  }, `const ${prepare});`, "active turn registration");
  const turnId = randomUUID();
  const steer = vi.fn<NonNullable<ProviderAdapter["steer"]>>(async (_thread, _text, consumed) => {
    consumed?.(true);
    return true;
  });
  const adapter = { capabilities: { queueing: true, steerConsumed: true } as ProviderAdapter["capabilities"], steer };
  turnRegistry.bindAdapter(threadId, adapter);
  turnRegistry.started(turnId, threadId);
  onTestFinished(() => turnRegistry.settle(turnId));
  const deps = {
    store, cfg: {}, cardClaims: undefined, continuations: undefined, routines: { activeRunForBot: () => null }, turnStartClaims: new Map(), taskResumes: { forgetThread() {} },
    botHasActiveTurn: () => true, dispatchedAt: () => 1, instanceForBot: () => ({ adapter }),
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), reportTurnThreads: new Set(), sendSequencer: new SendSequencer(),
    clientMessage: (m: Message) => m, quick: undefined, queuePressure: undefined,
  };
  const routes = createBotChatRoutes(new Proxy(deps, { get: (known, name) => name in known ? Reflect.get(known, name) : () => undefined }) as never);
  const send = async (message: string) => {
    const req = Readable.from([JSON.stringify({ text: message, sendId: randomUUID() })]) as unknown as IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.send(req, res as unknown as ServerResponse, ["", id] as unknown as RegExpMatchArray);
    expect(res.writeHead).toHaveBeenCalledWith(202, expect.anything());
    return steer.mock.calls.at(-1)![1];
  };
  return { id, threadId, store, adapter, memory, recall, send, mark: toldMark(entry) };
}

it("puts a rested answer beside a message sent while the bot is working", async () => {
  const { send, store, threadId, adapter } = await atWork();
  const prompt = await send(query);
  expect(store.messagesFor(threadId).at(-1)).toMatchObject({ steered: true, text: query });
  expect(adapter.steer).toHaveBeenCalledOnce();
  expect(prompt).toContain(query);
  expect(prompt).toContain(answer);
});

it("does not repeat an answer the engine took midway through the turn", async () => {
  const { send, adapter } = await atWork();
  expect(await send(query)).toContain(answer);
  const second = await send("Check the soup recipe again");
  expect(adapter.steer).toHaveBeenCalledTimes(2);
  expect(second).not.toContain(answer);
});

it.each(["choices", "guest"] as const)("shows a busy room an answer at most once in %s mode", async (mode) => {
  const { id, store, adapter, memory } = await atWork();
  const room = store.createGroup("Kitchen", [id]);
  const group = store.patchGroup(room.id, { busyBotId: id })!;
  const { threadId } = group;
  const recall = recallTurn(memory, mode, id, threadId, undefined, "Draft a menu");
  turnRegistry.prepare({ botId: id, threadId, owner: "room", depth: 0, recall: recall.steer });
  const turnId = randomUUID();
  turnRegistry.started(turnId, threadId);
  onTestFinished(() => turnRegistry.settle(turnId));
  // SAFETY: room steering only uses the adapter on this instance.
  const instance = { adapter } as unknown as ProviderInstance;
  const deps = { store, instanceForBot: () => instance, userName: () => "Cook" };
  for (const message of [query, "Check the soup recipe again"]) {
    expect(await steerRoomSend(deps, group, message)).toMatchObject({ text: message, steered: true });
  }
  expect(adapter.steer).toHaveBeenCalledTimes(2);
  expect(adapter.steer.mock.calls[0]![1].includes(answer)).toBe(mode === "choices");
  expect(adapter.steer.mock.calls[1]![1]).not.toContain(answer);
});

it("leaves a refused message's answer available for the retry", async () => {
  const { send, adapter, memory, id, threadId } = await atWork();
  adapter.steer.mockImplementationOnce(async (_thread, _text, consumed) => {
    consumed?.(false);
    return false;
  });
  expect(await send(query)).toContain(answer);
  expect(memory.take(id, threadId, undefined, query).join("")).toContain(answer);
});

it("keeps the initial prompt's marks when another line arrives before its receipt", async () => {
  const { send, memory, recall, mark, id, threadId } = await atWork(query);
  expect(recall.notes.join("")).toContain(answer);
  await send("Order more chairs");
  expect(memory.accepted(id, threadId)).toEqual([mark]);
  expect(await send(query)).not.toContain(answer);
});

it("recalls a choice for a private peer's question taken by the running turn", async () => {
  const { id, store, adapter } = await atWork();
  const from = store.createBot({ name: "Sender" });
  queuePeer({ store, broadcast: () => {} }, from, { toBotId: id, message: query, depth: 0, forumScope: "private" },
    4, from.threadId, { kind: "ask", ready: true }, () => true, () => {});
  expect(adapter.steer).toHaveBeenCalledOnce();
  const prompt = adapter.steer.mock.calls[0]![1];
  expect(prompt).toContain(query);
  expect(prompt).toContain(answer);
});

it("recalls a choice when a report goes into the running turn", async () => {
  const { id, threadId, store, adapter } = await atWork();
  const block = sliceBetween(source, "steer: (botId, threadId, text, noteIds) => {", "\n  messages: (threadId) =>", "index.ts");
  const offer = evalSlice<(botId: string, threadId: string, text: string, ids: string[]) => Promise<boolean>>({
    store, turnRegistry, botAccounts: { instance: () => ({ adapter }) }, ownerNotes: () => true, peerInputJoined: () => {}, steerUntilTaken,
  }, `return ({ ${block} }).steer;`, "report steer");
  expect(await offer(id, threadId, query, [])).toBe(true);
  const prompt = adapter.steer.mock.calls[0]![1];
  expect(prompt).toContain(query);
  expect(prompt).toContain(answer);
});

it.each(["early", "late"])("recalls for a message folded into the prompt %s during startup", async (when) => {
  const { id, threadId, store, memory, adapter } = await atWork();
  const taken: TakenLine[] = [];
  const claimMark = queueMark();
  queueSteeredMessage(id, threadId, query);
  const folded = when === "early" ? foldPeerQueuedSends(store, id, threadId, claimMark, true, undefined, taken) : [];
  const block = (start: string, end: string) => sliceBetween(source, start, end, "index.ts");
  const body = [
    block("  const currentPrompt = [taskOnly", "\n  let paneNotes"),
    block("  const resumeCursor = !rewound", "\n  const closedAsk ="),
    block("        const late: string[] = [];", "\n        const notesPath ="),
    block("        const joinedReports =", "\n        const approval ="),
    'return withLate([...recallNotes, currentPrompt].join("\\n"));',
  ].join("\n");
  const prompt = evalSlice<string>({
    bot: store.bot(id), store, threadId, turnRegistry, memoryLookup: memory, recallTurn, turnStartedByUser, opts: undefined, text: "Draft a menu",
    instance: { driverKind: "claudeAgent" }, instanceId: "claude", taskOnly: false, guestRoster: undefined, forGuests: false, ownChat: true,
    fresh: true, rewound: false, recycled: false, activeMessages: [], supportsWorkspaceFiles: () => true, supportsPrivateForumRecall: () => false,
    restBack: { opens: () => undefined }, notOwnerChats: () => new Set(), turnOpts: {}, composeUserTurnPrompt: (text: string) => text,
    folded, foldPeerQueuedSends, taken, live: { adapter }, claimMark,
    reportTurn: false, rootId: null, adoptHumanRoot: () => null, crossChatPause: { orderOf: () => undefined, pauseFor: () => false },
    lane: false, clearUnattended: () => {}, resumePaneWakes: () => {}, turnMessageOrder: 0, paneNoteTurnThreads: new Set(), seed: {},
    registration: turnRegistry.current(threadId), pauseTarget: null, report: "", notesNotice: "", memoryNotice: "", unlandedNotice: "", finishedNotice: "", pressureNotice: "",
  }, ts.transpile(body, { target: ts.ScriptTarget.ESNext }), "queued turn");
  expect(prompt).toContain(query);
  expect(prompt).toContain(answer);
});
