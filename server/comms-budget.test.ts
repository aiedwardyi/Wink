import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommsCallers } from "./comms-caller.ts";
import * as roots from "./comms-root.ts";
import { DATA_DIR } from "./config.ts";
import { _loadPending, _resetPending, discardDelegations, drainDelegations, drainWaitingOn, finishDelegatedTurn, pendingDelegationInfo, recordDelegationReceipt } from "./delegations.ts";
import { resolvePeerComms } from "./peer-approval.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { admitPaneWake, markMailRead, mailForTurn, registerReplyWake, unreadMail } from "./mail.ts";
import { PaneWakeScheduler, paneWakeStart } from "./pane-wake.ts";
import { Store } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { removeTestData } from "./testing/test-home.ts";

const EXHAUSTED = "This request reached its 24 bot turn limit. Finish with what you have; the user can send a message to continue.";
const PAUSED = "Bot messaging limit reached. Send a message to reset it.";

let store: Store;
let from: ReturnType<Store["createBot"]>;
let target: ReturnType<Store["createBot"]>;

beforeEach(() => {
  removeTestData(DATA_DIR);
  _resetPending();
  roots._resetCommsRoots();
  store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  from = store.createBot();
  target = store.createBot();
});
afterEach(() => {
  for (const id of ["turn", "wake", "keep-going", ...Array.from({ length: 6 }, (_, i) => `turn-${i}`)]) turnRegistry.settle(id);
  vi.useRealTimers();
});

function completingAsk() {
  return vi.fn(async (_to: string, _message: string, _depth: number, _from?: string, peer?: { reservation?: roots.Reservation }) => {
    if (peer?.reservation) roots.commit(peer.reservation);
    return { replied: true, text: "done" };
  });
}

type AskBotAndWait = (...args: never[]) => Promise<{ replied: boolean; text: string; taskId?: string }>;
const bus = () => ({ store, broadcast: () => {} });

async function call(method: "askBot" | "delegateBot", askBotAndWait: AskBotAndWait = completingAsk(), extra: Record<string, unknown> = {}, callers?: CommsCallers, deps: Record<string, unknown> = {}) {
  const route = createInternalRoutes({ readOnlyTurn: () => false, store, commsBus: bus(), approvalBus: bus(), MAX_COMMS_DEPTH: 1,
    MAX_WORKSPACE_BOTS: 100, checkedMemberIds: (memberIds: string[]) => ({ ok: true, memberIds }),
    connectorThread: (botId: string, threadId: string) => store.conversationForBot(botId, threadId),
    delegationWatch: new Map(), askBotAndWait, resolveCommsCaller: callers && ((header: string | string[] | undefined) => callers.resolve(header)), ...deps,
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  let body = "";
  const res = { writeHead() {}, getHeader() {}, setHeader() {}, end(value: string) { body = value; } } as unknown as ServerResponse;
  const req = new EventEmitter() as IncomingMessage;
  if (callers) req.headers = { authorization: `Bearer ${callers.token(from.id, from.threadId)}` };
  const pending = route[method](req, res);
  req.emit("data", JSON.stringify({ fromBotId: from.id, fromThreadId: from.threadId, toBotId: target.id, message: "check this", ...extra }));
  req.emit("end");
  await pending;
  return JSON.parse(body) as { limit?: string; error?: string; text?: string; taskId?: string };
}

const ask = (askBotAndWait: ReturnType<typeof completingAsk>) => call("askBot", askBotAndWait);

const startTurn = (turnId: string, rootId: string | null) => turnRegistry.start(turnId, { botId: from.id, threadId: from.threadId, owner: "user", depth: 0, rootId });

describe("root budget through the ask route", () => {
  it("lets one turn's six sequential completed asks all reach askBotAndWait", async () => {
    startTurn("turn", roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" }));
    const askBotAndWait = completingAsk();
    const admitted: boolean[] = [];
    for (let i = 0; i < 6; i++) admitted.push((await ask(askBotAndWait)).limit === undefined);
    expect(admitted).toEqual([true, true, true, true, true, true]);
    expect(askBotAndWait).toHaveBeenCalledTimes(6);
  });

  it("refuses later automatic turns' asks once the root committed 24 starts", async () => {
    roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" });
    const askBotAndWait = completingAsk();
    for (let turn = 0; turn < 6; turn++) {
      startTurn(`turn-${turn}`, roots.rootForStart(from.threadId, { kind: "inherit-thread" }));
      for (let i = 0; i < 4; i++) expect((await ask(askBotAndWait)).limit).toBeUndefined();
      turnRegistry.settle(`turn-${turn}`);
    }
    expect(askBotAndWait).toHaveBeenCalledTimes(24);
    for (const turnId of ["wake", "keep-going"]) {
      startTurn(turnId, roots.rootForStart(from.threadId, { kind: "inherit-thread" }));
      expect((await ask(askBotAndWait)).limit).toBe(EXHAUSTED);
      expect(turnRegistry.get(turnId)).toBeDefined();
      turnRegistry.settle(turnId);
    }
    expect(askBotAndWait).toHaveBeenCalledTimes(24);
    expect(store.messagesFor(from.threadId).filter((row) => row.tool?.name === PAUSED)).toHaveLength(1);
  });
});

describe("the owner's chats across bots", () => {
  const start = () => startTurn("turn", roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" }));

  it.each([[true, true], [false, undefined]])("an ask carries what its asker could search (%s)", async (could, carried) => {
    start();
    const askBotAndWait = completingAsk();
    const ownerSearch = vi.fn(() => could);
    await call("askBot", askBotAndWait, {}, undefined, { ownerSearch });
    expect(ownerSearch).toHaveBeenCalledWith(from.id, from.threadId);
    expect((askBotAndWait.mock.calls[0]![4] as { ownerChats?: boolean }).ownerChats).toBe(carried);
  });

  it.each(["askBot", "delegateBot"] as const)("a queued %s keeps it until it runs, across a restart", async (method) => {
    start();
    if (method === "askBot") store.setActivity(target.id, "working", target.threadId);
    let could = true;
    const queued = await call(method, completingAsk(), {}, undefined, { ownerSearch: () => could });
    expect(queued.taskId).toBeDefined();
    // the source chat's next turn may be someone else's: what counts is the turn that asked
    could = false;
    _loadPending();
    store.setActivity(target.id, "idle", target.threadId);
    const run = vi.fn();
    drainDelegations(bus(), bus() as never, from.threadId, run);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const [ownerChats, attended] = run.mock.calls[0]!.slice(10);
    expect(ownerChats).toBe(true);
    expect(attended).toBe(false);
  });
});

describe("root budget through reply wakes", () => {
  it("wakes the sender for six question replies under one root", async () => {
    vi.useFakeTimers();
    const rootId = roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" })!;
    const wake = vi.fn((_bot: string, threadId: string, admission?: { reservation: roots.Reservation | null }) => {
      if (admission?.reservation) roots.commit(admission.reservation);
      markMailRead(store, threadId, mailForTurn(store, threadId), `wake-${wake.mock.calls.length}`);
    });
    const scheduler = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => unreadMail(store, from.threadId).length > 0,
      admit: (botId, threadId) => admitPaneWake(store, botId, threadId), wake });
    for (let i = 0; i < 6; i++) {
      recordDelegationReceipt({ id: `task-${i}`, sourceThreadId: from.threadId, toBotId: target.id, toBotName: target.name, status: "done", root: rootId });
      registerReplyWake(store.appendMessage(from.threadId, { role: "bot", kind: "activity", text: `@${from.name}, which file?`, comm: { groupId: "dm", withBotId: target.id, withName: target.name, withColor: "blue", peer: "reply", taskId: `task-${i}`, mailKey: `task-${i}:reply:${from.threadId}`, state: "done", wake: true } }));
      scheduler.noteArrived(from.id, from.threadId);
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(wake).toHaveBeenCalledTimes(6);
    expect(unreadMail(store, from.threadId)).toEqual([]);
  });
});

const committingRun = () => vi.fn((..._args: unknown[]) => {
  const reservation = _args[9] as roots.Reservation | undefined;
  if (reservation) roots.commit(reservation);
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
/** Credits still free, without spending any. */
function left(rootId: string) {
  const held: roots.Reservation[] = [];
  for (let credit = roots.reserve(rootId, "ask"); credit.ok; credit = roots.reserve(rootId, "ask")) held.push(credit.reservation);
  held.forEach(roots.release);
  return held.length;
}
function spend(rootId: string, count: number) {
  for (let index = 0; index < count; index++) roots.commit((roots.reserve(rootId, "ask") as { reservation: roots.Reservation }).reservation);
}
function human(key = "send-1") {
  const rootId = roots.rootForStart(from.threadId, { kind: "human", messageKey: key })!;
  startTurn("turn", rootId);
  return rootId;
}
const UNAVAILABLE = "Bot messaging paused. Send a message to reset it.";
const RESERVED = "This request's remaining bot turns are reserved. Collect pending replies before asking again.";
const lines = (threadId: string | undefined, name = PAUSED) => threadId ? store.messagesFor(threadId).filter((row) => row.tool?.name === name) : [];
const channelThread = () => store.dmGroup(from.id, target.id)?.threadId;
function replyRow(taskId: string, rootId?: string) {
  recordDelegationReceipt({ id: taskId, sourceThreadId: from.threadId, toBotId: target.id, toBotName: target.name, status: "done", root: rootId });
  const row = store.appendMessage(from.threadId, { role: "bot", kind: "activity", text: `@${from.name}, which file?`, comm: { groupId: "dm", withBotId: target.id, withName: target.name, withColor: "blue", peer: "reply", taskId, mailKey: `${taskId}:reply:${from.threadId}`, state: "done", wake: true } });
  registerReplyWake(row);
  return row;
}
const readAll = () => markMailRead(store, from.threadId, mailForTurn(store, from.threadId), "turn");
async function delegate() {
  const queued = await call("delegateBot");
  expect(queued.error).toBeUndefined();
  return queued.taskId!;
}
async function drain(run: ReturnType<typeof committingRun>) {
  drainDelegations(bus(), bus(), from.threadId, run);
  await flush();
}
const settle = (taskId: string, patch: Record<string, unknown> = {}) => ({ taskId, toBotId: target.id, sourceThreadId: from.threadId, sourceBotId: from.id, ...patch });

describe("accounting", () => {
  it("refuses the 25th mixed start of one root and posts the paused line once per thread", async () => {
    const rootId = human();
    for (let index = 0; index < 6; index++) expect((await ask(completingAsk())).limit).toBeUndefined();
    const run = committingRun();
    const tasks: string[] = [];
    for (let index = 0; index < 4; index++) tasks.push(await delegate());
    await drain(run);
    expect(run).toHaveBeenCalledTimes(4);
    finishDelegatedTurn(bus(), settle(tasks[0]!), true, "<user1>Got it.</user1>answer");
    drainWaitingOn(bus(), bus(), run);
    await flush();
    expect(run).toHaveBeenCalledTimes(4);
    expect(left(rootId)).toBe(14);
    for (let index = 0; index < 14; index++) {
      replyRow(`wake-${index}`, rootId);
      const admission = admitPaneWake(store, from.id, from.threadId)!;
      expect(admission.rootId).toBe(rootId);
      roots.commit(admission.reservation!);
      readAll();
    }
    const askBotAndWait = completingAsk();
    expect((await ask(askBotAndWait)).limit).toBe(EXHAUSTED);
    expect((await call("delegateBot")).error).toBe(EXHAUSTED);
    replyRow("wake-late", rootId);
    expect(admitPaneWake(store, from.id, from.threadId)).toBeNull();
    expect(askBotAndWait).not.toHaveBeenCalled();
    expect(lines(from.threadId)).toHaveLength(1);
    expect(lines(channelThread())).toHaveLength(1);
  });

  it("a user reply needs no extra peer credit", async () => {
    const rootId = human();
    spend(rootId, 23);
    const run = committingRun();
    const taskId = await delegate();
    await drain(run);
    expect(left(rootId)).toBe(0);
    finishDelegatedTurn(bus(), settle(taskId), true, "<user1>Got it.</user1>answer");
    drainWaitingOn(bus(), bus(), run);
    await flush();
    expect(run).toHaveBeenCalledOnce();
    expect(lines(from.threadId)).toHaveLength(0);
  });

  it("stale completion cannot release a replacement turn's credit", async () => {
    const rootId = human();
    const run = committingRun();
    const taskId = await delegate();
    await drain(run);
    finishDelegatedTurn(bus(), settle(taskId), true, "<user1>Got it.</user1>answer");
    expect(left(rootId)).toBe(23);
    const credit = roots.reserve(rootId, "delegation");
    if (!credit.ok) throw new Error(credit.reason);
    const replacement = credit.reservation;
    finishDelegatedTurn(bus(), settle(taskId), false, "", "Delegated turn did not finish");
    finishDelegatedTurn(bus(), settle(taskId), true, "late answer");
    discardDelegations(bus(), from.threadId);
    expect(left(rootId)).toBe(22);
    roots.commit(replacement);
    roots.release(replacement);
    expect(left(rootId)).toBe(22);
  });

  it("timeout adoption does not reserve twice", async () => {
    const rootId = human();
    const adopt = vi.fn(async (..._args: unknown[]) => {
      const peer = _args[4] as { reservation?: roots.Reservation; taskId?: string };
      if (peer.reservation) roots.commit(peer.reservation);
      return { replied: false, text: "", taskId: peer.taskId };
    });
    const adopted = await call("askBot", adopt);
    expect(adopted.taskId).toBeDefined();
    expect(left(rootId)).toBe(23);
    finishDelegatedTurn(bus(), settle(adopted.taskId!, { ask: true }), true, "answer");
    expect(left(rootId)).toBe(23);
  });

  it("duplicate failure cannot refund twice", async () => {
    const rootId = human();
    const run = committingRun();
    const taskId = await delegate();
    await drain(run);
    for (let index = 0; index < 2; index++) finishDelegatedTurn(bus(), settle(taskId), false, "", "Delegated turn did not finish");
    discardDelegations(bus(), from.threadId);
    expect(left(rootId)).toBe(23);
  });

  it("releases a denied ask and a delegation dropped by a failed source turn", async () => {
    from = store.patchBot(from.id, { approvePeerComms: true })!;
    const rootId = human();
    spend(rootId, 23);
    const askBotAndWait = completingAsk();
    const pending = call("askBot", askBotAndWait);
    await flush();
    expect(left(rootId)).toBe(0);
    const requestId = store.messagesFor(from.threadId).find((row) => row.card?.requestId)?.card?.requestId;
    resolvePeerComms(bus(), requestId!, "deny");
    expect((await pending).error).toBe("denied by user");
    expect(left(rootId)).toBe(1);
    from = store.patchBot(from.id, { approvePeerComms: false })!;
    await delegate();
    expect(left(rootId)).toBe(0);
    discardDelegations(bus(), from.threadId, from.id, "turn");
    expect(left(rootId)).toBe(1);
    expect((await ask(askBotAndWait)).limit).toBeUndefined();
    expect(left(rootId)).toBe(0);
  });

  it("running turn publishes after root exhaustion", async () => {
    const rootId = human();
    const run = committingRun();
    const taskId = await delegate();
    await drain(run);
    spend(rootId, left(rootId));
    expect(finishDelegatedTurn(bus(), settle(taskId), true, "all done")).toBe(true);
    expect(store.messagesFor(from.threadId).some((row) => row.comm?.peer === "reply" && row.text === "all done")).toBe(true);
  });

  it("answers reserved, not spent, without a line, until a release frees a credit", async () => {
    const rootId = human();
    spend(rootId, 23);
    const held = (roots.reserve(rootId, "delegation") as { reservation: roots.Reservation }).reservation;
    const askBotAndWait = completingAsk();
    expect((await ask(askBotAndWait)).limit).toBe(RESERVED);
    expect(askBotAndWait).not.toHaveBeenCalled();
    expect(store.messagesFor(from.threadId).some((row) => row.tool?.name?.startsWith("Bot messaging"))).toBe(false);
    roots.release(held);
    expect((await ask(askBotAndWait)).limit).toBeUndefined();
  });

  it("never lets a forged body root, depth or thread pick or refill a root", async () => {
    const email = "fake-account@example.invalid";
    const rootId = human(email);
    spend(rootId, 24);
    const other = roots.rootForStart(target.threadId, { kind: "human", messageKey: "other" })!;
    const callers = new CommsCallers();
    const askBotAndWait = completingAsk();
    for (const forged of [{ root: other }, { commsRoot: other, depth: 0 }, { fromThreadId: target.threadId }]) {
      const answer = await call("askBot", askBotAndWait, forged, callers);
      expect(answer.limit).toBe(EXHAUSTED);
      expect(JSON.stringify(answer)).not.toContain(email);
    }
    expect(askBotAndWait).not.toHaveBeenCalled();
    expect(left(other)).toBe(24);
    for (const threadId of [from.threadId, channelThread()]) expect(JSON.stringify(threadId ? store.messagesFor(threadId) : [])).not.toContain(email);
  });
});

describe("open asks", () => {
  it("queues every busy-target ask past four, up to the root budget", async () => {
    human();
    store.bot(target.id)!.busy = true;
    const askBotAndWait = completingAsk();
    const answers = [];
    for (let index = 0; index < 8; index++) answers.push(await ask(askBotAndWait));
    expect(answers.map((answer) => answer.limit)).toEqual(Array(8).fill(undefined));
    expect(answers.every((answer) => answer.taskId)).toBe(true);
    expect(askBotAndWait).not.toHaveBeenCalled();
  });

  it("queues a fifth and sixth delegation from one turn", async () => {
    human();
    const ids = [];
    for (let index = 0; index < 6; index++) ids.push(await delegate());
    expect(new Set(ids).size).toBe(6);
  });
});

describe("wake admission", () => {
  it("coalesced replies reserve one wake", () => {
    const rootId = human();
    for (let index = 0; index < 3; index++) replyRow(`task-${index}`, rootId);
    expect(admitPaneWake(store, from.id, from.threadId)!.rootId).toBe(rootId);
    expect(left(rootId)).toBe(23);
  });

  it("wakes a pane note beside a spent reply on the note's own root, not the reply's", () => {
    const rootId = human();
    spend(rootId, 24);
    replyRow("task-spent", rootId);
    store.appendMessage(from.threadId, { role: "bot", kind: "note", text: "Worker finished", origin: "local-device" });
    expect(admitPaneWake(store, from.id, from.threadId)).toEqual({ rootId: null, reservation: null });
    const fired = roots.rootForStart(from.threadId, paneWakeStart(store.activePath(from.threadId)))!;
    expect(fired).not.toBe(rootId);
    expect(left(fired)).toBe(24);
    expect(left(rootId)).toBe(0);
  });

  it("old reply cannot consume a newer pending admission", () => {
    const rootId = human();
    spend(rootId, 23);
    replyRow("task-new", rootId);
    const newer = admitPaneWake(store, from.id, from.threadId)!;
    expect(newer.reservation).not.toBeNull();
    replyRow("task-old", rootId);
    expect(admitPaneWake(store, from.id, from.threadId)).toBeNull();
    expect(store.messagesFor(from.threadId).some((row) => row.tool?.name?.startsWith("Bot messaging"))).toBe(false);
    roots.commit(newer.reservation!);
    expect(left(rootId)).toBe(0);
  });

  it("picks the newest unread reply whose root still has credit", () => {
    const older = human("send-1");
    replyRow("task-a", older);
    const newer = roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-2" })!;
    spend(newer, 24);
    replyRow("task-b", newer);
    expect(admitPaneWake(store, from.id, from.threadId)?.rootId).toBe(older);
    expect(lines(from.threadId)).toHaveLength(0);
  });

  it("never wakes for a legacy receipt without a root and posts one unavailable line", () => {
    human();
    const unwoken = vi.fn();
    replyRow("task-legacy");
    expect(admitPaneWake(store, from.id, from.threadId, unwoken)).toBeNull();
    expect(admitPaneWake(store, from.id, from.threadId, unwoken)).toBeNull();
    expect(unwoken).toHaveBeenCalledWith(from.id, "wake budget spent");
    expect(lines(from.threadId, UNAVAILABLE)).toHaveLength(1);
    expect(unreadMail(store, from.threadId)).toHaveLength(1);
  });
});

describe("scheduled fires", () => {
  function fire(turnId: string, fireKey: string) {
    const rootId = roots.rootForStart(from.threadId, { kind: "scheduled", fireKey });
    startTurn(turnId, rootId);
    return rootId;
  }

  it("lets a routine fire delegate and ask after the thread's human root is spent", async () => {
    spend(human(), 24);
    turnRegistry.settle("turn");
    const rootId = fire("wake", "run-routine");
    const askBotAndWait = completingAsk();
    expect((await call("delegateBot")).error).toBeUndefined();
    expect((await ask(askBotAndWait)).limit).toBeUndefined();
    expect(askBotAndWait.mock.calls[0]![4]?.reservation?.rootId).toBe(rootId);
  });

  it("lets a wake_me timer delegate after a restart with no human message since", async () => {
    human();
    turnRegistry.settle("turn");
    roots._resetCommsRoots();
    expect(roots.rootForStart(from.threadId, { kind: "inherit-thread" })).toBeNull();
    fire("wake", "run-wake-me");
    expect((await call("delegateBot")).error).toBeUndefined();
  });

  it("gives a pane-note wake its own budget, reused when the same burst retries", async () => {
    vi.useFakeTimers();
    spend(human(), 24);
    turnRegistry.settle("turn");
    const wakes: Array<string | null> = [];
    const scheduler = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => true,
      admit: (botId, threadId) => admitPaneWake(store, botId, threadId),
      wake: (_bot, threadId, admission) => {
        expect(admission.reservation).toBeNull();
        wakes.push(roots.rootForStart(threadId, paneWakeStart(store.activePath(threadId))));
      } });
    const note = async (text?: string) => {
      if (text) store.appendMessage(from.threadId, { role: "bot", kind: "note", text });
      scheduler.noteArrived(from.id, from.threadId);
      await vi.advanceTimersByTimeAsync(3000);
    };
    await note("[pane worker01] DONE: built");
    await note();
    await note("[pane worker01] DONE: tested");
    vi.useRealTimers();
    expect(wakes).toHaveLength(3);
    expect(wakes[1]).toBe(wakes[0]);
    expect(wakes[2]).not.toBe(wakes[0]);
    startTurn("wake", wakes[2]!);
    expect(left(wakes[2]!)).toBe(24);
    expect((await call("delegateBot")).error).toBeUndefined();
  });

  it("still refuses the 25th bot turn inside one scheduled fire", async () => {
    const rootId = fire("wake", "run-cap")!;
    spend(rootId, 23);
    const askBotAndWait = completingAsk();
    expect((await ask(askBotAndWait)).limit).toBeUndefined();
    expect((await ask(askBotAndWait)).limit).toBe(EXHAUSTED);
    expect((await call("delegateBot")).error).toBe(EXHAUSTED);
    expect(roots.rootForStart(from.threadId, { kind: "scheduled", fireKey: "run-cap" })).toBe(rootId);
    expect(left(rootId)).toBe(0);
  });

  it("caps a thread at six fresh fire roots an hour, so pane notes cannot refill without end", async () => {
    const askBotAndWait = completingAsk();
    const spendTurn = async (rootId: string) => {
      spend(rootId, left(rootId));
      expect((await ask(askBotAndWait)).limit).toBeDefined();
      turnRegistry.settle(turnRegistry.current(from.threadId)!.turnId);
    };
    const asked = human();
    expect(left(asked)).toBe(24);
    await spendTurn(asked);
    const fired: string[] = [];
    const fresh: number[] = [];
    for (let index = 0; index < 10; index++) {
      replyRow(`task-${index}`, asked);
      store.appendMessage(from.threadId, { role: "bot", kind: "note", text: `[pane worker01] DONE: ${index}` });
      expect(admitPaneWake(store, from.id, from.threadId)).toEqual({ rootId: null, reservation: null });
      fired.push(roots.rootForStart(from.threadId, paneWakeStart(store.activePath(from.threadId)))!);
      startTurn(`note-${index}`, fired[index]!);
      fresh.push(left(fired[index]!));
      await spendTurn(fired[index]!);
    }
    expect(new Set(fired.slice(0, 6)).size).toBe(6);
    expect(fired.slice(6)).toEqual(Array(4).fill(fired[5]));
    expect(fresh).toEqual([...Array(6).fill(24), ...Array(4).fill(0)]);
    expect(askBotAndWait).not.toHaveBeenCalled();
    expect(lines(from.threadId)).toHaveLength(1);
  });

  it("gives a fire a fresh root again once the hour has passed", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fireAt = (fireKey: string, threadId = from.threadId) => roots.rootForStart(threadId, { kind: "scheduled", fireKey })!;
    const first = Array.from({ length: 6 }, (_, index) => fireAt(`run-${index}`));
    spend(first[5]!, 24);
    expect(fireAt("run-capped")).toBe(first[5]);
    expect(fireAt("run-0")).toBe(first[0]);
    expect(first).not.toContain(fireAt("run-elsewhere", target.threadId));
    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    expect(first).toContain(fireAt("run-early"));
    vi.advanceTimersByTime(1);
    const next = fireAt("run-next");
    expect(first).not.toContain(next);
    expect(left(next)).toBe(24);
  });

  it("gives the next human message a fresh 24 after a spent scheduled fire", () => {
    const fired = fire("wake", "run-before")!;
    spend(fired, 24);
    turnRegistry.settle("wake");
    const rootId = human("send-after");
    expect(rootId).not.toBe(fired);
    expect(left(rootId)).toBe(24);
  });
});

describe("bot ids through the ask routes", () => {
  const routes = ["askBot", "delegateBot"] as const;
  const UNKNOWN = "unknown bot id; use the full id from list_bots";

  it.each(routes)("%s reaches a bot by a unique 8 character id prefix", async (method) => {
    human();
    target.id = "abcd1234-1111";
    const askBotAndWait = completingAsk();
    const result = await call(method, askBotAndWait, { toBotId: "abcd1234" });
    expect(result.error).toBeUndefined();
    if (method === "askBot") expect(askBotAndWait.mock.calls[0]?.[0]).toBe(target.id);
    else expect(pendingDelegationInfo(result.taskId!)?.toBotId).toBe(target.id);
  });

  it.each(routes)("%s names the matches of an ambiguous prefix", async (method) => {
    human();
    target.id = "abcd1234-1111";
    store.patchBot(target.id, { name: "Scout" });
    const other = store.createBot();
    other.id = "abcd1234-2222";
    store.patchBot(other.id, { name: "Writer" });
    const hidden = store.createBot();
    hidden.id = "abcd1234-3333";
    store.patchBot(hidden.id, { name: "Ghost", hidden: true });
    const askBotAndWait = completingAsk();
    const { error } = await call(method, askBotAndWait, { toBotId: "abcd1234" });
    expect(error).toContain("@Scout");
    expect(error).toContain("@Writer");
    expect(error).not.toContain("Ghost");
    expect(error).toContain("use the full id from list_bots");
    expect(askBotAndWait).not.toHaveBeenCalled();
  });

  it.each(routes)("%s points a short, unmatched or hidden prefix at list_bots", async (method) => {
    human();
    target.id = "abcd1234-1111";
    for (const toBotId of ["035e37b", "ffffffff"]) expect((await call(method, completingAsk(), { toBotId })).error).toBe(UNKNOWN);
    store.patchBot(target.id, { hidden: true });
    expect((await call(method, completingAsk(), { toBotId: "abcd1234" })).error).toBe(UNKNOWN);
  });

  it.each(routes)("%s does not reach the sender by its own id prefix", async (method) => {
    from.id = "feedc0de-1111";
    human();
    expect((await call(method, completingAsk(), { toBotId: "feedc0de" })).error).toBe(UNKNOWN);
  });
});
