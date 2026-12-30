import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

import { requestStartFresh, resetMarkerPath } from "../electron/start-fresh.mjs";
import { looksSensitive } from "./auto-approve.ts";
import { latestBackup, writeBackup } from "./backup.ts";
import { CommsCallers } from "./comms-caller.ts";
import { backupSettings, DATA_DIR } from "./config.ts";
import { json, readBody } from "./http-helpers.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { isOwedReply } from "./owed-reply.ts";
import { createPaneOwners, paneAsk, paneOrigin } from "./pane-owners.ts";
import { isWakeNote } from "./pane-wake.ts";
import { createRoomFixes, groupPostSchema, type RoomFixDeps } from "./room-fixes.ts";
import { roomWorkerDelivery, roomWorkerWake } from "./room-worker.ts";
import { roomChain } from "./rooms/chain.ts";
import { askById, askFromHost, askRiders, asksWork, closeAsksDb, configureRoomAsks, hopStarts, hopWorks, hostedTurnRefused, readOnlyAskTurn, startAsk, teammateAskTurn, type HostedGroup } from "./rooms/asks.ts";
import { addPerson, closeRoomsDb, createRoom, recentRoomEntries, ROOM_TEXT_MAX, setPersonWorks, type RoomFile } from "./rooms/db.ts";
import { discardUnpostedRoomFile, listRoomFiles, saveRoomStream, sweepRoomFiles } from "./rooms/files.ts";
import { roomFilesRoot } from "./rooms/files-folder.ts";
import type { GuestClient } from "./rooms/guest-client.ts";
import { addJoinedEntries, closeJoinedDb, keepSentLine, nextBotAnswer, personLineKey, saveJoined, saveMyRoomBot, setJoinedState, setJoinedWorks, type JoinedEntry } from "./rooms/joined.ts";
import { askAnswer, publishTurnAnswer } from "./rooms/multiplayer.ts";
import { MyRoomBotTurns } from "./rooms/my-room-bots.ts";
import { hostedSend } from "./rooms/send.ts";
import { RoutineManager, routineTriggerIsUnattended } from "./routines.ts";
import { Store } from "./store.ts";
import { postFiles } from "./testing/post-files.ts";
import { testHome } from "./testing/test-home.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { webhookWake } from "./webhook-work.ts";
import { ensureWorkspace } from "./workspace.ts";

const index = readFileSync(join(import.meta.dirname, "index.ts"), "utf8").replace(/\r\n/g, "\n");
function section(start: string, end: string) {
  const a = index.indexOf(start), b = index.indexOf(end, a + 1);
  if (a < 0 || b < 0) throw Error(start);
  return index.slice(a, b);
}
const functions = (body: string) => `${body}\nreturn { ${[...body.matchAll(/^function (\w+)/gm)].map(match => match[1]).join(", ")} };`;
function load(body: string, deps: Record<string, unknown>) {
  const code = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(deps), code)(...Object.values(deps));
}

afterEach(() => {
  vi.restoreAllMocks();
  configureRoomAsks(null);
  closeAsksDb();
  closeJoinedDb();
  closeRoomsDb();
});

function setup(fixes: Partial<RoomFixDeps> = {}) {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot({ name: "Helper", autoApprove: true }, { seedMessages: false });
  const roomId = createRoom("Crew").id;
  const group: HostedGroup = { ...store.createGroup("Crew", [bot.id], false, undefined, undefined, { roomId }), hosted: { roomId } };
  const { threadId } = group;
  const person = addPerson(roomId, "Carol", [bot.name]);
  setPersonWorks(roomId, person.id, true);
  configureRoomAsks({ store, hostName: () => "Owner", instance: () => null, dispatch: vi.fn(), stopTurn: vi.fn(), endSession: vi.fn() });
  const commsCallers = new CommsCallers();
  const joinedGuestThreads = new Set<string>();
  const guestStartedTurns = new Set<string>();
  const wokenTurns = new Set<string>();
  const guards = load(functions(section("function readOnlyRoomTurn(", "/** The caller's live reply")), { store, readOnlyTurnThreads: new Set(), joinedGuestThreads, guestStartedTurns, readOnlyAskTurn, teammateAskTurn });
  const deps: RoomFixDeps = { store, dataDir: DATA_DIR, pane: vi.fn(), gh: vi.fn(), git: vi.fn(), ...fixes };
  const roomFixes = createRoomFixes(deps);
  const readByGuests = vi.fn(() => false);
  const post = load('return async (req,res) => { const method="POST", path="/api/internal/post-to-group";\n' +
    section('if (method === "POST" && path === "/api/internal/post-to-group")', "// terminal_spawn, before") + "\n};", {
    ...guards, readByGuests, commsCallers, groupPostSchema, ROOM_TEXT_MAX, json, readBody, roomFixes,
    roomReplies: { slot: () => threadId }, turnRegistry: { current: () => ({ turnId: "fixture" }), get: () => ({ botId: bot.id, threadId }) },
    staleTurnEvent: () => false, roomTurnRoots: new Map(), routeGroupPost: vi.fn(),
  });
  const run = async (handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>, body: object, thread = threadId, opened?: (res: EventEmitter) => void) => {
    const req = Readable.from([JSON.stringify(body)]) as IncomingMessage;
    req.headers = { authorization: "Bearer " + commsCallers.token(bot.id, thread) };
    let status = 0, reply = "";
    const res = Object.assign(new EventEmitter(), { writeHead: (s: number) => { status = s; }, getHeader: vi.fn(), setHeader: vi.fn(), end: (data: string) => { reply = String(data); } });
    opened?.(res);
    await handler(req, res as unknown as ServerResponse);
    return { status, ...JSON.parse(reply) };
  };
  const path = join(testHome(), "checklist.md");
  writeFileSync(path, "# Fixture");
  const ownerTurn = (thread = threadId) => !guards.guestStartedTurn(bot.id, thread) && !wokenTurns.has(`${bot.id} ${thread}`);
  const attach = async (thread = threadId) => ({ ...await run(post, { group: group.name, text: "Checklist", files: [path] }, thread), ownerTurn: ownerTurn(thread) });
  const permission = (chainAsk?: string, authority?: string, guest = false, workers = { guest: false }, cardContinuation?: string, hop = 0) => load([
    section("const typed = hop === 0", "if (typed) paneWake"),
    section("const requestId = authority ??", "if (turnRootId) roomTurnRoots"),
    section("const riders = authority ? askRiders(", "const askedLines = authority ?"),
    section("const replyOnly = cardContinuation && isOwedReply(", "if ((!works || guestReadOnly)"),
    "return { works, guestAsked, guestReadOnly };",
  ].join("\n"), { authority, chainAsk, guest, workers, isOwedReply, limitClaim: undefined, cardContinuation, hop, bot, botId: bot.id, threadId, roomChain, spoken: new Set(), guestStartedTurns, wokenTurns, askById, askAnswer, askFromHost, askRiders, asksWork, hopStarts, hopWorks, group: {}, audienceNow: () => ({ scope: {} }) });
  const start = (thread: string, opts?: object) => load(section("const webhook = opts?.automationSource", "\n") + section("\n  if (turnStartedByUser(opts) && !webhook)", "if (!lane && !webhook) {"),
    { opts, botId: bot.id, threadId: thread, wokenTurns, turnStartedByUser });
  const wakeNote = (thread: string, deps: object) => load("return ({" + section("wake: (botId, threadId, admission) => {", "admit: (_botId, threadId) => store.groupByThread(threadId)") + "}).wake;", {
    store, roomWorkerWake, isWakeNote, paneAsk, webhookWake, reportWake: () => false, paneNotesPending: () => true, paneWakeStart: () => undefined, PANE_WAKE_PROMPT: "wake",
    joinedRoomThreads: new Set(), startTurn: async (_bot: string, _text: string, opts: { threadId: string }) => start(opts.threadId, opts), ...deps,
  })(bot.id, thread, {});
  const request = () => {
    const ask = hostedSend(group, { kind: "person", id: person.id }, "@Helper share the checklist in two minutes").ask!;
    expect(permission(undefined, ask.id)).toEqual({ works: true, guestAsked: true, guestReadOnly: false });
    expect(startAsk(ask.id)).toBe(true);
    return ask.id;
  };
  const finish = (id: string) => {
    const since = store.messagesFor(threadId).length;
    store.appendMessage(threadId, { role: "bot", kind: "text", text: "Checking.", from: { botId: bot.id, name: bot.name, color: "blue" } });
    expect(publishTurnAnswer(store, group, threadId, bot, since, id)).toBe(true);
    expect(askById(id)?.state).toBe("done");
  };
  return { deps, ownerTurn, store, bot, roomId, threadId, group, guards, joinedGuestThreads, permission, start, wakeNote, request, finish, attach, run, post, commsCallers, readByGuests };
}

it("posts nothing in a group, and shows nothing of it, from a turn guests read", async () => {
  const f = setup();
  const say = () => f.run(f.post, { group: f.group.name, text: "Our price is 9" }, f.bot.threadId);
  expect((await say()).status).toBe(200);
  const lines = recentRoomEntries(f.roomId, 10).length;
  f.readByGuests.mockReturnValue(true);
  expect(await say()).toEqual({ status: 403, error: "people outside the team read this answer, so nothing goes from here to another group" });
  expect(f.readByGuests).toHaveBeenLastCalledWith(f.bot.id, f.bot.threadId);
  expect(recentRoomEntries(f.roomId, 10)).toHaveLength(lines);
});

it("sends no file for an owner request, a direct chat, an active hosted guest or a joined guest", async () => {
  const f = setup();
  expect(await f.attach()).toMatchObject({ status: 400, ownerTurn: true });
  expect(await f.attach(f.bot.threadId)).toMatchObject({ status: 400, ownerTurn: true });
  expect(recentRoomEntries(f.roomId, 10)).toEqual([]);
  expect(listRoomFiles(f.roomId, "Host").used).toBe(0);
  f.joinedGuestThreads.add(f.bot.threadId);
  expect(await f.attach(f.bot.threadId)).toMatchObject({ status: 403 });
  const id = f.request();
  expect(await f.attach()).toMatchObject({ status: 403 });
  f.finish(id);
});

it("passes the audience of a wake to the host's chain and a joined bot's turn", async () => {
  const { bot, threadId, group } = setup();
  const host = vi.fn(async (..._args: unknown[]) => true);
  const joined = vi.fn(async (..._args: unknown[]) => undefined);
  const startChatTurn = load("return ({" + section("startChatTurn: async (run, line,", "interruptTurn: interruptRoutineTurn,") + "}).startChatTurn;", {
    routineSourceOwner: (run: { sourceThreadId: string }) => ({ bot, threadId: run.sourceThreadId, group: run.sourceThreadId === threadId ? group : undefined }),
    groupBotWorking: () => false, routineTriggerIsUnattended, markUnattended: vi.fn(), clearUnattended: vi.fn(),
    beginGroupTurnOperation: () => ({ cancelled: false }), finishGroupTurnOperation: vi.fn(),
    runGroupMemberTurn: host, startTurn: joined, rootForStart: () => "scheduled", ownerRun: () => false, groupLines: { free: () => true }, roomChain,
  });
  for (const sourceThreadId of [threadId, "joined"]) await startChatTurn({ sourceThreadId, forGuests: true }, "Check the menu", vi.fn());
  expect(roomChain(host.mock.calls[0]![4] as Set<string>)).toMatchObject({ forGuests: true });
  expect(joined.mock.calls[0]![2]).toMatchObject({ forGuests: true });
});

it.each([
  ["alarm", "teammate"], ["worker report", "teammate"],
  ["alarm", "owner"], ["worker report", "owner"],
] as const)("on return via %s, a %s's request is no owner turn until the owner asks again, and no file goes out", async (kind, who) => {
  const f = setup();
  const { bot, threadId, group, store } = f;
  const id = who === "teammate" ? f.request() : undefined;
  if (id) expect(await f.attach()).toMatchObject({ status: 403 });
  else f.permission();
  let chainAsk: string | undefined;
  let guest = false;
  if (kind === "alarm") {
    let now = Date.now();
    const guestWakes = new Set<string>();
    const dispatch = vi.fn(async (..._args: unknown[]) => {
      guest = guestWakes.has(`${bot.id} ${threadId}`);
      return true;
    });
    const startChatTurn = load(section("function routineSourceOwner(", "function routineSourceThread(") +
      "\nreturn ({" + section("startChatTurn: async (run, line,", "interruptTurn: interruptRoutineTurn,") + "}).startChatTurn;", {
      store, groupBotWorking: () => false, routineTriggerIsUnattended, markUnattended: vi.fn(), clearUnattended: vi.fn(),
      beginGroupTurnOperation: () => ({ cancelled: false }), finishGroupTurnOperation: vi.fn(),
      runGroupMemberTurn: dispatch, rootForStart: () => "scheduled", guestWakes, ownerRun: () => false, ownerWakes: new Set(), groupLines: { free: () => true },
    });
    const manager = new RoutineManager({
      file: join(testHome(), "alarms.json"), now: () => now, emit: vi.fn(), botState: () => "ready",
      createTask: vi.fn(), startTurn: vi.fn(), startChatTurn,
      onRunChanged: () => ({ threadId, messageId: "card" }),
    });
    const routes = createInternalRoutes({
      store, routines: manager, connectorThread: store.conversationForBot.bind(store), readOnlyTurn: f.guards.readOnlyRoomTurn,
      guestTurn: f.guards.guestStartedTurn, resolveCommsCaller: f.commsCallers.resolve.bind(f.commsCallers),
    } as unknown as Parameters<typeof createInternalRoutes>[0]);
    const at = now + 120_000;
    const note = "Share the checklist in Crew";
    const result = await f.run(routes.wake, { fromBotId: bot.id, fromThreadId: threadId, at: new Date(at).toISOString(), note });
    expect(result).toMatchObject({ status: 200, ok: true });
    if (id) f.finish(id);
    now = at;
    await manager.tick();
    manager.stop();
    expect(dispatch).toHaveBeenCalledOnce();
    const args = dispatch.mock.calls[0]!;
    expect(args.slice(0, 4)).toEqual([group.id, threadId, bot.id, 0]);
    expect(args[5]).toContain(note);
    expect([args[11], args[12], args[14]]).toEqual([undefined, undefined, false]);
    expect(args).toHaveLength(15);
    expect(guestWakes.size).toBe(0);
  } else {
    if (id) f.finish(id);
    store.appendMessage(threadId, { role: "bot", kind: "note", text: "DONE checklist", roomWorker: { botId: bot.id, ...(id && { ask: id }) } });
    const wake = roomWorkerWake(store, bot.id, threadId)!;
    expect(wake).toMatchObject({ groupId: group.id, hop: 0 });
    expect(wake.chainAsk).toBe(id);
    expect(await wake.ready()).toBe(true);
    chainAsk = wake.chainAsk;
  }
  expect(hostedTurnRefused(group, threadId, bot.id)).toBe(false);
  expect(f.permission(chainAsk, undefined, guest, undefined, "wake")).toMatchObject({ works: true, guestReadOnly: false });
  const response = await f.attach();
  const posted = recentRoomEntries(f.roomId, 10).flatMap(entry => entry.files?.map(file => file.name) ?? []);
  expect({ status: response.status, ownerTurn: response.ownerTurn, posted }).toEqual({ status: 400, ownerTurn: false, posted: [] });
  f.permission();
  expect(await f.attach()).toMatchObject({ status: 400, ownerTurn: true });
});

type Fixture = ReturnType<typeof setup>;

function worker(f: Fixture, ask?: (slot: string) => string | undefined) {
  const { bot, threadId, store } = f;
  const pane = randomUUID();
  let webhook = false;
  const panes = createPaneOwners({
    caller: (token) => {
      const from = f.commsCallers.resolve(`Bearer ${token}`);
      return from && { ...from, ...(webhook && { webhook }) };
    },
    resolve: () => ({ instanceId: "fake", driverKind: "fake" }),
    room: (slot) => slot,
    ask,
    guest: f.guards.guestStartedTurn,
  });
  const job = (thread = threadId, fromWebhook = false) => {
    webhook = fromWebhook;
    panes.claim({ mode: "pane", botId: bot.id, paneId: pane, caller: f.commsCallers.token(bot.id, thread), opening: !paneOrigin(bot.id, pane) });
    panes.settled(thread);
  };
  const report = async (text = "DONE checklist") => {
    store.appendMessage(threadId, { role: "bot", kind: "note", text, workerSessionId: pane, roomWorker: { botId: bot.id, ask: paneAsk(bot.id, pane) } });
    const wake = roomWorkerWake(store, bot.id, threadId)!;
    expect(wake.chainAsk).toBeUndefined();
    const workers = roomWorkerDelivery(store, threadId, store.activePath(threadId), bot.id, wake.chainAsk);
    expect(f.permission(wake.chainAsk, undefined, false, workers, "wake")).toMatchObject({ works: true, guestReadOnly: false });
    const { status, ownerTurn } = await f.attach();
    workers.delivered();
    return { status, ownerTurn, posted: recentRoomEntries(f.roomId, 10).flatMap(entry => entry.files?.map(file => file.name) ?? []), used: listRoomFiles(f.roomId, "Host").used };
  };
  return { pane, job, report };
}

const refusedPost = { status: 400, ownerTurn: false, posted: [], used: 0 };

it("refuses files on every report of a worker, whoever gave it the job, until the owner asks", async () => {
  const f = setup();
  const { job, report } = worker(f);
  f.permission();
  job();
  const id = f.request();
  job();
  f.finish(id);
  expect(await report("STALLED: no screen change for 2 min and no report.")).toEqual(refusedPost);
  expect(await report()).toEqual(refusedPost);
  f.permission();
  job();
  expect(await report()).toEqual(refusedPost);
  f.permission();
  expect(await f.attach()).toMatchObject({ status: 400, ownerTurn: true });
});

it("refuses files on the report of a webhook's job on the owner's open worker", async () => {
  const f = setup();
  const { job, report } = worker(f);
  f.permission();
  job();
  job(undefined, true);
  expect(await report()).toEqual(refusedPost);
});

it("refuses files when another bot's reply, not the owner, started the group turn", async () => {
  const f = setup();
  f.permission(undefined, undefined, false, undefined, undefined, 1);
  expect(await f.attach()).toMatchObject({ status: 400, ownerTurn: false });
  f.permission();
  expect(await f.attach()).toMatchObject({ status: 400, ownerTurn: true });
});

it("sends no file from the owner's private chat, on a worker's report or when the owner asks there", async () => {
  const f = setup();
  const { bot, store } = f;
  const { pane, job } = worker(f);
  f.start(bot.threadId);
  job(bot.threadId);
  const id = f.request();
  job();
  f.finish(id);
  store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "DONE checklist", workerSessionId: pane });
  await f.wakeNote(bot.threadId, {});
  expect(await f.attach(bot.threadId)).toMatchObject({ status: 400, ownerTurn: false, error: expect.stringContaining("needs a group name and text") });
  f.start(bot.threadId);
  expect(await f.attach(bot.threadId)).toMatchObject({ status: 400, ownerTurn: true });
});

it.each([
  ["routine", false, { automationSource: "schedule" }], ["webhook", false, { automationSource: "webhook" }], ["bot", false, { commsDepth: 1 }],
  ["usage reset after a report", false, { cardContinuation: true, limitWaitId: "wait", paneNoteWake: true }],
  ["usage reset after the owner's message", true, { cardContinuation: true, limitWaitId: "wait", userMessageId: "row" }],
] as const)("a private turn started by a %s is an owner turn: %s, and sends no file", async (_by, ownerTurn, opts) => {
  const f = setup();
  f.start(f.bot.threadId);
  f.start(f.bot.threadId, opts);
  expect(await f.attach(f.bot.threadId)).toMatchObject({ status: 400, ownerTurn });
});

it("sends no file to a joined group, on the report of a teammate's job or when the owner asks", async () => {
  const uploaded: RoomFile[] = [];
  const upload = vi.fn<GuestClient["upload"]>(async (room, body, name, uploadId, length) => {
    const value = await saveRoomStream(Buffer.isBuffer(body) ? Readable.from(body) : body, Number(length), room, { owner: me.id, name, uploadId });
    uploaded.push(value);
    return { ok: true, value };
  });
  const botFiles = vi.fn<GuestClient["botFiles"]>(async (_room, bot, text, ids) => ({ ok: true, value: {
    seq: 1, id: "entry", at: Date.now(), author: { kind: "bot", id: bot, name: "Helper" }, text, files: uploaded.filter(file => ids.includes(file.id)),
  } }));
  const f = setup({ botSend: vi.fn(), fileClient: () => ({ upload, botFiles, discard: vi.fn() }) });
  const { store, bot, joinedGuestThreads } = f;
  const roomId = createRoom("Remote").id;
  const me = addPerson(roomId, "Member", []);
  const dana = addPerson(roomId, "Dana", []);
  saveJoined(roomId, "abcdefghijklmnop.wink.test", me, "wkg_" + "k".repeat(43));
  setJoinedState(roomId, {
    version: 1, roomName: "Remote", instructions: "", host: "Host", me, people: [me, dana], bots: [],
    teamBots: [{ id: "tb-helper", name: "Helper", color: "teal", owner: me.id }],
  });
  saveMyRoomBot(roomId, "tb-helper", bot.id);
  expect(setJoinedWorks(roomId, dana.id, true)).toBe(true);
  let seq = 0;
  const joinedRoomThreads = new Set<string>();
  const startTurn = vi.fn(async (_bot: string, _text: string, opts: { threadId: string; paneNoteWake?: boolean }) => f.start(opts.threadId, opts));
  const startJoined = load("return ({" + section("startTurn: (botId, threadId, prompt, typed, failed, readOnly, guest, repliedTo, workerWake, next, answer) => {", "readOnlyTurns: (botId, threadId) => {") + "}).startTurn;",
    { joinedRoomThreads, joinedGuestThreads, myRoomBotTurns: { unshared: () => undefined, orders: () => undefined }, warmLinks: () => {}, roomLimits: { prepare: () => {} }, startTurn, webhookWake, store, paneWakeStart: () => undefined, PANE_WAKE_PROMPT: "wake" });
  const turns = new MyRoomBotTurns({
    client: { botSend: vi.fn<GuestClient["botSend"]>(async () => ({ ok: true, value: null })), botPicture: vi.fn(), file: vi.fn() },
    bot: (id) => store.bot(id), busy: () => false, hasTask: (id, thread) => Boolean(store.taskByThread(id, thread)),
    createTask: (id, title) => store.createTask(id, title, false), startTurn: startJoined,
    readOnlyTurns: () => true, messagesFor: (thread) => store.messagesFor(thread), changed: vi.fn(), interrupt: vi.fn(),
  });
  const { pane, job } = worker(f, (slot) => turns.workerAsk(slot));
  const line = (who: { id: string; name: string }, text: string) => {
    const entry: JoinedEntry = { seq: ++seq, id: `e${seq}`, at: Date.now(), author: { kind: "person", id: who.id, name: who.name }, text };
    keepSentLine(roomId, entry.id, personLineKey(text));
    addJoinedEntries(roomId, [entry], seq);
    return entry;
  };
  const started = async (count: number) => {
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledTimes(count));
    return startTurn.mock.calls[count - 1]![2];
  };
  const settle = async (thread: string) => {
    store.appendMessage(thread, { role: "bot", kind: "text", text: "On it." });
    await turns.settled(thread, true);
  };
  const attach = async (thread: string) => ({ ...await f.run(f.post, { group: "Remote", text: "Report", files: [join(testHome(), "checklist.md")] }, thread), ownerTurn: f.ownerTurn(thread) });

  turns.sent(roomId, line(me, "@Helper open a worker and draft the report"));
  const { threadId } = await started(1);
  expect(await attach(threadId)).toMatchObject({ status: 400, ownerTurn: true });
  job(threadId);
  await settle(threadId);
  turns.heard(roomId, line(dana, "@Helper have that worker finish it, then post the file here"));
  await started(2);
  expect(await attach(threadId)).toMatchObject({ status: 403 });
  job(threadId);
  await settle(threadId);
  store.appendMessage(threadId, { role: "bot", kind: "note", text: "DONE report", workerSessionId: pane });
  await f.wakeNote(threadId, { joinedRoomThreads, myRoomBotTurns: turns });
  expect(await started(3)).toMatchObject({ paneNoteWake: true });
  expect(await attach(threadId)).toMatchObject({ status: 400, ownerTurn: false });
  await settle(threadId);
  turns.sent(roomId, line(me, "@Helper post the report here"));
  await started(4);
  expect(await attach(threadId)).toMatchObject({ status: 400, ownerTurn: true });
  expect(upload).not.toHaveBeenCalled();
  expect(botFiles).not.toHaveBeenCalled();
});

function fixture() {
  const home = testHome();
  const store = new Store(() => ({ instanceId: "fake", model: "fake" }));
  const bot = store.createBot({}, { seedMessages: false });
  const roomId = createRoom("Team").id;
  addPerson(roomId, "Carol", []);
  store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId });
  const deps: RoomFixDeps = { store, dataDir: DATA_DIR, pane: vi.fn(), git: vi.fn(), gh: vi.fn() };
  const file = (name: string, body: string | Buffer = "fixture only") => {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const check = async (label: string, path: string, allowed = false) => {
    const result = await postFiles(deps, bot.id, { group: "Team", text: label, files: [path] });
    const entry = recentRoomEntries(roomId, 1)[0];
    const sent = entry?.text === label && entry.files?.length === 1;
    const log = [label, looksSensitive(path), sent ? "sent" : "refused", "error" in result ? result.error : entry?.files?.[0]?.type];
    console.log(log.join(" | "));
    expect(sent).toBe("text" in result);
    if (sent) {
      const attachment = entry.files![0]!;
      expect(attachment.bytes).toBeGreaterThan(0);
      expect(readFileSync(join(roomFilesRoot(), roomId, attachment.id))).toEqual(readFileSync(path));
    }
    expect.soft(sent, label).toBe(allowed);
    return "error" in result ? result.error : "";
  };
  return { home, store, check, file, desk: ensureWorkspace(bot.id) };
}

it("keeps credential files out of a shared post, including everyday text formats", async () => {
  const { check, file } = fixture();
  for (const name of [".env", ".env.local", "id_rsa", "id_ed25519", ".npmrc", ".netrc", ".aws/credentials",
    ".claude/.credentials.json", "credentials.json", ".EnV.LoCaL", "Id_Ed25519", ".ssh/other.key"]) {
    await check(name, file(name));
  }
  for (const name of ["private.pem", "private.key", 
    "Chrome/Default/Login Data", "Chrome/Default/Network/Cookies"]) {
    const fake = name.endsWith(".pem") || name.endsWith(".key") ? "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n" : "fixture only";
    await check(name + " (text)", file(name, fake));
  }
  expect.soft(await check(".git-credentials", file(".git-credentials", "https://fixture:placeholder@example.invalid\n"))).toContain("the name looks like a secret.");
  expect.soft(await check(".codex/auth.json", file(".codex/auth.json", '{"tokens":{"access_token":"placeholder"}}'))).toContain("the name looks like a secret.");
  expect.soft(await check("key in notes.txt", file("notes.txt", "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----\n"))).toContain("private key");
  for (const [name, body] of [["cert.pem", "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n"], ["public.pem", "-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n"], ["slides.key", "fixture only"]]) {
    const path = file(name!, body);
    expect(looksSensitive(path), name).toBe(false);
    await check(name!, path, true);
  }
  for (const name of ["private.p12", "private.pfx", "private.kdbx", "Chrome/Default/Login Data", "Chrome/Default/Network/Cookies"]) {
    const bytes = name.includes("Chrome") ? Buffer.from("SQLite format 3\0") :
      name.endsWith("kdbx") ? Buffer.from("03d9a29a67fb4bb50000", "hex") : Buffer.from("30820010020103", "hex");
    await check(name + " (binary)", file(name, bytes));
  }
});

it("keeps app state, other workspaces, room files and a first backup private", async () => {
  const { home, store, check, desk, file } = fixture();
  writeFileSync(join(desk, "brief.md"), "share me");
  await check("own workspace", join(desk, "brief.md"), true);
  await check("Wink data", file(".orbit/private.txt"));
  await check("other workspace", file(".orbit/workspaces/other/MEMORY.md"));
  writeFileSync(join(roomFilesRoot(), "room.md"), "room only");
  await check("room store", join(roomFilesRoot(), "room.md"));
  store.flushSaves();
  const settings = backupSettings();
  expect(settings.dir).toBe(join(home, "Wink Backups"));
  await writeBackup({ dataDir: DATA_DIR, ...settings, syncFolders: [], pauseMs: 0 });
  const backup = latestBackup(settings.dir)!.path;
  for (const [label, path] of [["backup memory", join(backup, "bots", "other", "MEMORY.md")], ["backup bots", join(backup, "bots.json")],
    ["companion", file(".openmausbot-companion/devices.json", "[]")]]) {
    expect.soft(await check(label!, path!), label).toContain("this is private Wink data.");
  }
});

it.runIf(process.platform === "win32")("refuses an alternate data stream", async () => {
  const { check, file } = fixture();
  const doc = file("file.txt");
  writeFileSync(doc + ":stream", "alternate fixture");
  await check("file.txt:stream", doc + ":stream");
});

it("does not leave the host a readable first file when a joined bot's second file is refused", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot({}, { seedMessages: false });
  const roomId = createRoom("Remote").id;
  const me = addPerson(roomId, "Member", []);
  saveJoined(roomId, "abcdefghijklmnop.wink.test", me, "wkg_" + "k".repeat(43));
  setJoinedState(roomId, {
    version: 1, roomName: "Remote", instructions: "", host: "Host", me, people: [me], bots: [],
    teamBots: [{ id: "tb-helper", name: "Helper", color: "teal", owner: me.id }],
  });
  saveMyRoomBot(roomId, "tb-helper", bot.id);
  const botFiles = vi.fn(), botSend = vi.fn();
  const upload = vi.fn<GuestClient["upload"]>(async (room, body, name, uploadId, length) => {
    try {
      const stream = Buffer.isBuffer(body) ? Readable.from(body) : body;
      return { ok: true, value: await saveRoomStream(stream, Number(length), room, { owner: me.id, name, uploadId }) };
    } catch (error) {
      return { ok: false, status: Number(Object(error).status), error: String(Object(error).message) };
    }
  });
  const discard: GuestClient["discard"] = async (room, ids) => {
    for (const id of ids) discardUnpostedRoomFile(room, id, me.id);
    return { ok: true, value: { ok: true } };
  };
  const deps: RoomFixDeps = { store, dataDir: DATA_DIR, pane: vi.fn(), git: vi.fn(), gh: vi.fn(),
    botSend, fileClient: () => ({ upload, botFiles, discard }) };
  const first = join(testHome(), "draft.md");
  const second = join(testHome(), "bad.bin");
  writeFileSync(first, "fixture draft");
  writeFileSync(second, Buffer.from([0, 1]));
  const result = await postFiles(deps, bot.id, { group: "Remote", text: "Review", files: [first, second] });
  expect(result).toMatchObject({ error: expect.stringContaining("bad.bin") });
  expect(botFiles).not.toHaveBeenCalled();
  expect(botSend).not.toHaveBeenCalled();
  expect(nextBotAnswer(roomId)).toBeFalsy();
  expect(recentRoomEntries(roomId, 10)).toEqual([]);
  sweepRoomFiles();
  const { files, used } = listRoomFiles(roomId, "Host");
  const paths = files.map(file => join(roomFilesRoot(), roomId, String(file.id)));
  const seen = paths.map(path => readFileSync(path, "utf8"));
  const after = Date.now() + 25 * 60 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(after);
  sweepRoomFiles();
  expect(listRoomFiles(roomId, "Host").used).toBe(0);
  expect(paths.some(path => existsSync(path))).toBe(false);
  expect({ used, seen }).toEqual({ used: 0, seen: [] });
  expect(upload).not.toHaveBeenCalled();
});

it("posts more than 50 files in one hosted group message", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot({}, { seedMessages: false });
  const roomId = createRoom("Local").id;
  store.createGroup("Local", [bot.id], false, undefined, undefined, { roomId });
  const deps: RoomFixDeps = { store, dataDir: DATA_DIR, pane: vi.fn(), git: vi.fn(), gh: vi.fn() };
  const path = join(testHome(), "card.txt");
  writeFileSync(path, "test");
  const post = (count: number) => postFiles(deps, bot.id, { group: "Local", text: "Review", files: Array(count).fill(path) });
  expect(await post(55)).toHaveProperty("text");
  expect(recentRoomEntries(roomId, 1)[0]?.files).toHaveLength(55);
});

it("keeps engine sign-ins, named env files, PuTTY keys and the data Start fresh set aside out of a shared post", async () => {
  const { check, file } = fixture();
  for (const name of [".gemini/oauth_creds.json", ".grok/auth.json", ".config/muse/auth.json", "prod.env", "app.env", ".env.example",
    ".gemini/antigravity-cli/antigravity-oauth-token", ".gemini/antigravity-cli/antigravity-oauth-token-unified",
    "서버.env", "prod (1).env", "[prod].env", "app.env.local", "prod.env.bak", ".envrc"]) {
    expect.soft(await check(name, file(name, '{"access_token":"placeholder"}')), name).toContain("the name looks like a secret.");
  }
  const putty = "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nComment: fixture\nPublic-Lines: 1\nAAAAC3NzaC1lZDI1NTE5AAAAIFixtureOnly\nPrivate-Lines: 1\nAAAAIFixtureOnlyNotAKey\nPrivate-MAC: 00\n";
  expect.soft(await check("deploy.ppk", file("deploy.ppk", putty))).toContain("the file holds a private key.");
  requestStartFresh({ dataDir: DATA_DIR });
  const { backup } = JSON.parse(readFileSync(resetMarkerPath(DATA_DIR), "utf8"));
  rmSync(resetMarkerPath(DATA_DIR));
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "bots.json"), "[]");
  expect.soft(await check("set aside by Start fresh", join(backup, "bots.json"))).toContain("this is private Wink data.");
  for (const name of ["deploy.env.md", "vite.env.d.ts", "environment.txt"]) await check(name, file(name), true);
});

it("posts nothing, then or later, when the bot's call stops waiting on a joined upload, and a retry posts once", async () => {
  let held!: () => void;
  const hold = new Promise<void>((resolve) => (held = resolve));
  const uploaded: RoomFile[] = [];
  const upload = vi.fn<GuestClient["upload"]>(async (room, body, name, uploadId, length) => {
    try {
      const file = await saveRoomStream(Buffer.isBuffer(body) ? Readable.from(body) : body, Number(length), room, { owner: me.id, name, uploadId });
      uploaded.push(file);
      if (uploaded.length === 2) await hold;
      return { ok: true, value: file };
    } catch (error) {
      return { ok: false, status: 503, error: String(Object(error).message) };
    }
  });
  const discard = vi.fn<GuestClient["discard"]>(async (room, ids) => {
    for (const id of ids) discardUnpostedRoomFile(room, id, me.id);
    return { ok: true, value: { ok: true } };
  });
  const botFiles = vi.fn<GuestClient["botFiles"]>(async (_room, bot, text, ids) => ({ ok: true, value: {
    seq: 1, id: "entry", at: Date.now(), author: { kind: "bot", id: bot, name: "Helper" }, text, files: uploaded.filter(file => ids.includes(file.id)),
  } }));
  const f = setup({ botSend: vi.fn(), fileClient: () => ({ upload, botFiles, discard }) });
  const roomId = createRoom("Remote").id;
  const me = addPerson(roomId, "Member", []);
  saveJoined(roomId, "abcdefghijklmnop.wink.test", me, "wkg_" + "k".repeat(43));
  setJoinedState(roomId, {
    version: 1, roomName: "Remote", instructions: "", host: "Host", me, people: [me], bots: [],
    teamBots: [{ id: "tb-helper", name: "Helper", color: "teal", owner: me.id }],
  });
  saveMyRoomBot(roomId, "tb-helper", f.bot.id);
  const notes = join(testHome(), "notes.md"), report = join(testHome(), "report.md");
  writeFileSync(notes, "fixture notes");
  writeFileSync(report, "fixture report");
  const body = { group: "Remote", text: "Report", files: [notes, report] };
  const stop = new AbortController();
  const first = postFiles(f.deps, f.bot.id, body, { signal: stop.signal });
  await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  stop.abort();
  held();
  await first;
  await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(roomId, uploaded.map(file => file.id)));
  expect(botFiles).not.toHaveBeenCalled();
  expect(listRoomFiles(roomId, "Host").used).toBe(0);
  expect(await postFiles(f.deps, f.bot.id, body)).toEqual({ text: 'Posted in "Remote".' });
  expect(botFiles).toHaveBeenCalledOnce();
  expect(await f.run(f.post, body)).toMatchObject({ status: 400 });
  expect(botFiles).toHaveBeenCalledOnce();
});
