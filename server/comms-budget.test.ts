import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommsCallers } from "./comms-caller.ts";
import * as roots from "./comms-root.ts";
import { DATA_DIR } from "./config.ts";
import { _loadPending, _resetPending, drainDelegations, drainWaitingOn, finishDelegatedTurn, pendingDelegationInfo, recordDelegationReceipt } from "./delegations.ts";
import { resolvePeerComms } from "./peer-approval.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { admitPaneWake, markMailRead, mailForTurn, registerReplyWake, unreadMail } from "./mail.ts";
import { PaneWakeScheduler, paneWakeStart, type WakeAdmission } from "./pane-wake.ts";
import { Store } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { removeTestData } from "./testing/test-home.ts";

const PAUSED = /^Bot messaging (?:limit reached|paused)/;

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
  return vi.fn(async (_to: string, _message: string, _depth: number, _from?: string, _peer?: { commsRoot?: string | null }) => ({ replied: true, text: "done" }));
}

type AskBotAndWait = (...args: never[]) => Promise<{ replied: boolean; text: string; taskId?: string }>;
const bus = () => ({ store, broadcast: () => {} });

async function call(method: "askBot" | "delegateBot", askBotAndWait: AskBotAndWait = completingAsk(), extra: Record<string, unknown> = {}, callers?: CommsCallers, deps: Record<string, unknown> = {}) {
  const route = createInternalRoutes({ readOnlyTurn: () => false, store, commsBus: bus(), approvalBus: bus(), MAX_COMMS_DEPTH: 1,
    checkedMemberIds: (memberIds: string[]) => ({ ok: true, memberIds }),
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
  return JSON.parse(body) as { error?: string; text?: string; taskId?: string };
}

const ask = (askBotAndWait: ReturnType<typeof completingAsk>) => call("askBot", askBotAndWait);

const startTurn = (turnId: string, rootId: string | null) => turnRegistry.start(turnId, { botId: from.id, threadId: from.threadId, owner: "user", depth: 0, rootId });

describe("one request's messages to other bots", () => {
  it("starts 60 asks and 60 hand-offs over several turns, with no line about it", async () => {
    const rootId = roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" });
    const askBotAndWait = completingAsk();
    const run = vi.fn();
    for (let turn = 0; turn < 6; turn++) {
      startTurn(`turn-${turn}`, roots.rootForStart(from.threadId, { kind: "inherit-thread" }));
      for (let i = 0; i < 10; i++) {
        expect(await ask(askBotAndWait)).toMatchObject({ text: "done" });
        const taskId = await delegate();
        await drain(run);
        finishDelegatedTurn(bus(), settle(taskId), true, "answer");
      }
      turnRegistry.settle(`turn-${turn}`);
    }
    expect(askBotAndWait).toHaveBeenCalledTimes(60);
    expect(askBotAndWait.mock.calls.every((call) => call[4]?.commsRoot === rootId)).toBe(true);
    expect(run).toHaveBeenCalledTimes(60);
    expect(run.mock.calls.every((call) => call[8] === rootId)).toBe(true);
    expect([...lines(from.threadId), ...lines(channelThread())]).toEqual([]);
    // 120 messages, each saved to disk: this file took 17 s on a passing Windows CI run, 26 s on a slow one
  }, 60_000);

  it.each(["askBot", "delegateBot"] as const)("%s goes on in a chain older than two days or from before a restart", async (method) => {
    startTurn("turn", null);
    const answer = await call(method);
    expect(answer.error).toBeUndefined();
    expect(answer.text ?? answer.taskId).toBeDefined();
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

  it("shows no routine to a turn guests read", async () => {
    const list = async (readByGuests: boolean) => {
      const res = { writeHead: vi.fn(), getHeader() {}, setHeader() {}, end() {} };
      const route = createInternalRoutes({ store, connectorThread: (botId: string, threadId: string) => store.conversationForBot(botId, threadId), routines: { listRuns: () => [], listRoutines: () => [] }, routineTimeZone: () => "UTC", readByGuests: () => readByGuests } as unknown as Parameters<typeof createInternalRoutes>[0]);
      await route.listRoutines(res as unknown as ServerResponse, new URL(`http://x/?fromBotId=${from.id}&fromThreadId=${from.threadId}`));
      return res.writeHead.mock.calls[0]![0];
    };
    expect([await list(false), await list(true)]).toEqual([200, 403]);
  });

  it.each(["askBot", "delegateBot"] as const)("%s reaches no other bot from a turn guests read", async (method) => {
    start();
    const askBotAndWait = completingAsk();
    expect((await call(method, askBotAndWait, {}, undefined, { readByGuests: () => true })).error).toMatch(/^people outside the team read this answer/);
    expect(askBotAndWait).not.toHaveBeenCalled();
    expect(pendingDelegationInfo(from.threadId)).toBeNull();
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
    const [ownerChats, attended] = run.mock.calls[0]!.slice(9);
    expect(ownerChats).toBe(true);
    expect(attended).toBe(false);
  });
});

describe("reply wakes", () => {
  it("wakes the sender for 60 question replies under one root", async () => {
    vi.useFakeTimers();
    const rootId = roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-1" })!;
    const wake = vi.fn((_bot: string, threadId: string, admission: WakeAdmission) => {
      expect(admission).toEqual({ rootId, reply: true });
      markMailRead(store, threadId, mailForTurn(store, threadId), `wake-${wake.mock.calls.length}`);
    });
    const scheduler = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => unreadMail(store, from.threadId).length > 0,
      admit: (_botId, threadId) => admitPaneWake(store, threadId), wake });
    for (let i = 0; i < 60; i++) {
      recordDelegationReceipt({ id: `task-${i}`, sourceThreadId: from.threadId, toBotId: target.id, toBotName: target.name, status: "done", root: rootId });
      registerReplyWake(store.appendMessage(from.threadId, { role: "bot", kind: "activity", text: `@${from.name}, which file?`, comm: { groupId: "dm", withBotId: target.id, withName: target.name, withColor: "blue", peer: "reply", taskId: `task-${i}`, mailKey: `task-${i}:reply:${from.threadId}`, state: "done", wake: true } }));
      scheduler.noteArrived(from.id, from.threadId);
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect(wake).toHaveBeenCalledTimes(60);
    expect(unreadMail(store, from.threadId)).toEqual([]);
  });
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
function human(key = "send-1") {
  const rootId = roots.rootForStart(from.threadId, { kind: "human", messageKey: key })!;
  startTurn("turn", rootId);
  return rootId;
}
const lines = (threadId: string | undefined) => threadId ? store.messagesFor(threadId).filter((row) => PAUSED.test(row.tool?.name ?? "")) : [];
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
async function drain(run: Parameters<typeof drainDelegations>[3]) {
  drainDelegations(bus(), bus(), from.threadId, run);
  await flush();
}
const settle = (taskId: string, patch: Record<string, unknown> = {}) => ({ taskId, toBotId: target.id, sourceThreadId: from.threadId, sourceBotId: from.id, ...patch });

describe("whose request a message belongs to", () => {
  it("starts no turn for a user reply inside an answer", async () => {
    human();
    const run = vi.fn();
    const taskId = await delegate();
    await drain(run);
    finishDelegatedTurn(bus(), settle(taskId), true, "<user1>Got it.</user1>answer");
    drainWaitingOn(bus(), bus(), run);
    await flush();
    expect(run).toHaveBeenCalledOnce();
  });

  it("answers a denied ask, and asks again once the user lets it", async () => {
    from = store.patchBot(from.id, { approvePeerComms: true })!;
    human();
    const askBotAndWait = completingAsk();
    const pending = call("askBot", askBotAndWait);
    await flush();
    const requestId = store.messagesFor(from.threadId).find((row) => row.card?.requestId)?.card?.requestId;
    resolvePeerComms(bus(), requestId!, "deny");
    expect((await pending).error).toBe("denied by user");
    expect(askBotAndWait).not.toHaveBeenCalled();
    from = store.patchBot(from.id, { approvePeerComms: false })!;
    expect((await ask(askBotAndWait)).text).toBe("done");
  });

  it("never lets a forged body root, depth or thread pick a root", async () => {
    const email = "fake-account@example.invalid";
    const rootId = human(email);
    const other = roots.rootForStart(target.threadId, { kind: "human", messageKey: "other" })!;
    const callers = new CommsCallers();
    const askBotAndWait = completingAsk();
    for (const forged of [{ root: other }, { commsRoot: other, depth: 0 }, { fromThreadId: target.threadId }]) {
      const answer = await call("askBot", askBotAndWait, forged, callers);
      expect(answer.text).toBe("done");
      expect(JSON.stringify(answer)).not.toContain(email);
    }
    expect(askBotAndWait.mock.calls.map((call) => call[4]?.commsRoot)).toEqual([rootId, rootId, rootId]);
    for (const threadId of [from.threadId, channelThread()]) expect(JSON.stringify(threadId ? store.messagesFor(threadId) : [])).not.toContain(email);
  });
});

describe("open asks", () => {
  it("queues every busy-target ask past four", async () => {
    human();
    store.bot(target.id)!.busy = true;
    const askBotAndWait = completingAsk();
    const answers = [];
    for (let index = 0; index < 8; index++) answers.push(await ask(askBotAndWait));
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
  it("wakes once for coalesced replies, for the newest one's request", () => {
    const older = human("send-1");
    replyRow("task-a", older);
    replyRow("task-b", older);
    const newer = roots.rootForStart(from.threadId, { kind: "human", messageKey: "send-2" })!;
    replyRow("task-c", newer);
    expect(admitPaneWake(store, from.threadId)).toEqual({ rootId: newer, reply: true });
    readAll();
    expect(admitPaneWake(store, from.threadId)).toEqual({ rootId: null });
  });

  it("wakes for a legacy receipt without a root, with no request of its own", () => {
    human();
    replyRow("task-legacy");
    expect(admitPaneWake(store, from.threadId)).toEqual({ rootId: null, reply: true });
    expect(lines(from.threadId)).toEqual([]);
  });
});

describe("scheduled fires", () => {
  function fire(turnId: string, fireKey: string) {
    const rootId = roots.rootForStart(from.threadId, { kind: "scheduled", fireKey });
    startTurn(turnId, rootId);
    return rootId;
  }

  it("lets a routine fire delegate and ask under its own root", async () => {
    human();
    turnRegistry.settle("turn");
    const rootId = fire("wake", "run-routine");
    const askBotAndWait = completingAsk();
    expect((await call("delegateBot")).error).toBeUndefined();
    await ask(askBotAndWait);
    expect(askBotAndWait.mock.calls[0]![4]?.commsRoot).toBe(rootId);
  });

  it("lets a wake_me timer delegate after a restart with no human message since", async () => {
    human();
    turnRegistry.settle("turn");
    roots._resetCommsRoots();
    expect(roots.rootForStart(from.threadId, { kind: "inherit-thread" })).toBeNull();
    fire("wake", "run-wake-me");
    expect((await call("delegateBot")).error).toBeUndefined();
  });

  it("gives a pane-note wake its own root, reused when the same burst retries", async () => {
    vi.useFakeTimers();
    human();
    turnRegistry.settle("turn");
    const wakes: Array<string | null> = [];
    const scheduler = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => true,
      admit: (_botId, threadId) => admitPaneWake(store, threadId),
      wake: (_bot, threadId, admission) => {
        expect(admission).toEqual({ rootId: null });
        wakes.push(roots.rootForStart(threadId, paneWakeStart(store.activePathBack(threadId))));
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
    expect((await call("delegateBot")).error).toBeUndefined();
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
