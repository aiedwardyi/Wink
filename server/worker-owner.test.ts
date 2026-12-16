import { readFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

import { createBotChatRoutes } from "./bot-chat-routes.ts";
import { joinRunningTurn } from "./continuation-turn.ts";
import type { ProviderInstance, SendTurnInput, TurnStartResult } from "./contracts.ts";
import { workerReportText } from "./drivers/terminal-proxy.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { finalPaneDelivery, planPaneDelivery } from "./pane-delivery.ts";
import { foldPeerQueuedSends } from "./peer-user-reply.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { _resetSteerQueue, cancelSteeredMessage, isSendCancelled, markSendCancelled, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { Store } from "./store.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { createThreadSyncV2Gate } from "./thread-sync-v2-gate.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerTurns } from "./worker-turn.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function section(from: string, to: string) {
  const start = source.indexOf(from, source.indexOf("async function startClaimedTurn("));
  const end = source.indexOf(to, start);
  if (start < 0 || end <= start) throw new Error(from);
  return source.slice(start, end);
}
const ownership = section("  const latencySendId = opts?.sendId", "  await startupTiming.waitFor(");
const earlyFold = section("  const folded = ownsSend()", "  if (folded.length)");
const lateFold = section("          const queued = foldPeerQueuedSends(", "          if (!queued.length)");
const runFold = new Function("scope", "batch", `with (scope) {
  if (batch === "late") { ${lateFold} return queued; }
  ${earlyFold}
  return folded;
}`);
const dispatch = section("        const prepareInput = () => {", "\n      });\n      bindInterruptedTurn");
const run = new Function("scope", ts.transpile(`with (scope) { return (async () => {
  ${ownership}
  const activeMessages = store.activePath(threadId).slice();
  const inlineNotes = planPaneDelivery(activeMessages, skipTranscript, task, modelContextWindow);
  ${dispatch}
})(); }`, {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
}));
const auto = ["approval_policy='never'", "sandbox_mode='danger-full-access'"];
const ask = ["approvals_reviewer='user'", "sandbox_mode='read-only'"];
const text = "Run the checks";
const noop = () => {};
afterEach(_resetSteerQueue);

function provider(instanceId: string, driverKind: string) {
  const capabilities: ProviderInstance["adapter"]["capabilities"] = { queueing: true, sessionModelSwitch: "unsupported" };
  return {
    instanceId, driverKind, displayName: undefined, enabled: true, models: { default: "fixture", options: [] },
    snapshot: async () => ({ state: "available" }), dispose: async () => {},
    adapter: {
      provider: driverKind, capabilities, hasSession: () => true, interruptTurn: async () => {}, stopAll: async () => {},
      onEvent: () => noop, respondToRequest: async () => "unavailable",
      steer: vi.fn(async (_thread: string, _text: string, _taken?: (ok: boolean) => void) => true),
      sendTurn: vi.fn(async (_input: SendTurnInput) => ({ turnId: "fresh" })),
    },
  } satisfies ProviderInstance;
}

function fixture(routed = false) {
  const store = new Store(() => ({ instanceId: "codex", model: "fixture" }));
  const bot = store.createBot({ autoApprove: true }, { seedMessages: false });
  const { id, threadId } = bot;
  store.setActivity(id, "working", threadId);
  const workerTurns = createWorkerTurns();
  const environment = { CODEX_HOME: createFixtureHome("owner-worker-") };
  const prepare = createWorkerLaunch({ enabled: () => routed, resolveWorkerTurn: workerTurns.resolveWorkerTurn,
    bases: () => ({ codex: { driver: "codex", environment } }), available: () => true, usage: async () => ({}) });
  const report = workerReportText(process.platform, true);
  const command = `codex --model fixture -c model_reasoning_effort=high -c "projects={'C:/work tree'={trust_level='trusted'}}" ${report.env}${report.notify}'${text}'`;
  const launch = () => prepare({ botId: id, command, environment, unrouted: routed ? undefined : true });
  const task = store.taskByThread(id, threadId)!;
  const skipTranscript = new Set<string>();
  const scope = {
    bot, botId: id, threadId, store, task, workerTurns, joinRunningTurn, turnStartedByUser, live: provider("codex", "codex"),
    planPaneDelivery, finalPaneDelivery, guestTurnInput, skipTranscript, currentPrompt: text, turnPrompt: text, text,
    modelContextWindow: 200_000, requestedModel: "fixture", effort: undefined, leanStartup: false, astra: false,
    resumeCursor: "session", resumeFallback: text, withLate: (body: string) => body, nativeReplayPrefix: undefined,
    overhead: 0, system: "", systemUpdate: "", providerTranscript: [], replaysNatively: false, integrations: {},
    approval: "auto", readOnly: false,
    opts: { cardContinuation: true, paneNoteWake: true }, folded: Array<string>(), late: Array<string>(),
    foldedOwners: Array<() => boolean>(),
    currentTurnEpoch: () => 1, epoch: 1, lane: false, turnKey: id, isUnattended: () => false, isSendCancelled, notOwnerChats: () => new Set<string>(),
    runningTurnIdByThread: new Map<string, string>(), interruptedTurnIds: new Set(), disownedTurnIds: new Set(),
    turnRegistry: { started: noop }, limitWaits: { bind: noop }, holdNotes: false, paneNoteIds: [], trace: null, cwd: undefined,
    turnCwdByThread: new Map(), wordlessReply: { dispatched: noop },
    paneDeliveries: { dispatch: (_bot: string, _thread: string, _ids: string[], send: () => Promise<TurnStartResult>) => send() },
  };
  const fold = (batch: "folded" | "late", sendId?: string) => {
    const claimMark = queueMark();
    queueSteeredMessage(id, threadId, text, { sendId });
    scope[batch].push(...runFold({ ...scope, claimMark, foldPeerQueuedSends, ownsSend: () => true, instance: scope.live, steering: true }, batch));
  };
  const reply = async (ids?: { sendId: string; queueId: string }) => {
    type RouteDeps = Parameters<typeof createBotChatRoutes>[0];
    const deps: Partial<RouteDeps> = {
      store, cfg: {}, threadSyncGate: createThreadSyncV2Gate(environment.CODEX_HOME, "0"),
      instanceForBot: () => scope.live,
      sendSequencer: new SendSequencer(), noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
      ensureChatLatency: noop, drainQueuedSends: noop, markChatLatency: noop, clearUnattended: noop, resumePaneWakes: noop, paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(),
    };
    // SAFETY: the busy send path uses only the dependencies above.
    const routes = createBotChatRoutes(deps as RouteDeps);
    const req = new IncomingMessage(new Socket());
    req.push(JSON.stringify({ text, ...ids }));
    req.push(null);
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    await routes.send(req, res, ["", id]);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ steered: true });
  };
  return { scope, launch, fold, reply };
}

it.each(["folded", "late"] as const)("carries an owner reply in the %s batch through a report and a fresh provider", async batch => {
  const { scope, launch, fold } = fixture(batch === "late");
  fold(batch);
  scope.runningTurnIdByThread.set(scope.threadId, "retained");
  await expect(run(scope)).resolves.toEqual({ turnId: "retained" });
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  scope.workerTurns.settled(scope.threadId);
  scope.foldedOwners.length = 0;
  scope.runningTurnIdByThread.clear();
  scope.live = provider("replacement", "claudeAgent");
  scope[batch] = [];
  fold(batch);
  await expect(run(scope)).resolves.toEqual({ turnId: "fresh" });
  expect(scope.live.adapter.sendTurn).toHaveBeenCalledOnce();
  expect(scope.workerTurns.resolveWorkerTurn(scope.bot.id)?.instanceId).toBe("replacement");
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  scope.workerTurns.settled(scope.threadId);
  scope.foldedOwners.length = 0;
  scope[batch] = [];
  await run(scope);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});

for (const batch of ["folded", "late"] as const) {
  it.each([
    ["sendId", "before"], ["queueId", "before"], ["sendId", "after"], ["queueId", "after"],
  ] as const)(`checks the ${batch} reply's %s when cancelled %s capture`, async (key, when) => {
    const { scope, fold, launch } = fixture(batch === "late");
    fold(batch, crypto.randomUUID());
    const row = scope.store.activePath(scope.threadId).at(-1)!;
    const cancel = () => expect(cancelSteeredMessage(scope.bot.id, row[key]!)).toMatchObject({ cancelled: true });
    if (when === "before") {
      scope.runningTurnIdByThread.set(scope.threadId, "retained");
      scope.live.adapter.steer.mockImplementation(async () => { cancel(); return true; });
      await expect(run(scope)).resolves.toEqual({ turnId: "retained" });
      await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
    } else {
      await run(scope);
      await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
      cancel();
      await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
    }
  });
}

it.each(["folded", "late"] as const)("keeps the remaining %s reply until both are cancelled", async remaining => {
  const { scope, fold, launch } = fixture();
  fold("folded", crypto.randomUUID());
  fold("late");
  const [early, late] = scope.store.activePath(scope.threadId);
  const ids = [early!.sendId!, late!.queueId!];
  if (remaining === "folded") ids.reverse();
  expect(cancelSteeredMessage(scope.bot.id, ids[0]!)).toMatchObject({ cancelled: true });
  await run(scope);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  expect(cancelSteeredMessage(scope.bot.id, ids[1]!)).toMatchObject({ cancelled: true });
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});

it("keeps the initiating owner edit when a folded reply is cancelled", async () => {
  const { scope, fold, launch } = fixture();
  const userMessage = scope.store.appendMessage(scope.threadId, { role: "user", kind: "text", text });
  Object.assign(scope.opts, { cardContinuation: false, paneNoteWake: false, userMessage });
  const sendId = crypto.randomUUID();
  fold("late", sendId);
  await run(scope);
  expect(cancelSteeredMessage(scope.bot.id, sendId)).toMatchObject({ cancelled: true });
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});

it("allows a new live reply after every folded reply was cancelled before capture", async () => {
  const { scope, fold, launch, reply } = fixture();
  const sendId = crypto.randomUUID();
  fold("folded", sendId);
  expect(cancelSteeredMessage(scope.bot.id, sendId)).toMatchObject({ cancelled: true });
  await run(scope);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  await reply();
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});

it("keeps a report on Auto with or without a typed reply and rechecks revocation", async () => {
  const { scope, launch, reply } = fixture();
  await run(scope);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  await reply();
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  scope.store.patchBot(scope.bot.id, { autoApprove: false });
  await expect(launch()).rejects.toThrow(/permissions changed/);
});

it.each(["taken", "dropped", "replaced", "stopped", "revoked"])("binds a delayed owner reply to the consuming turn (%s)", async mode => {
  const { scope, launch, reply } = fixture(true);
  const { adapter } = scope.live;
  adapter.capabilities.steerConsumed = true;
  let consume: ((taken: boolean) => void) | undefined;
  adapter.steer.mockImplementation(async (_thread, _text, taken) => { consume = taken; return true; });
  await run(scope);
  await reply();
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  if (mode === "replaced") {
    scope.workerTurns.settled(scope.threadId);
    await run(scope);
  }
  if (mode === "stopped") scope.currentTurnEpoch = () => 2;
  if (mode === "revoked") scope.store.patchBot(scope.bot.id, { autoApprove: false });
  consume!(mode !== "dropped");
  if (mode === "stopped" || mode === "revoked") await expect(launch()).rejects.toThrow(/permissions changed/);
  else await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});

it.each([
  ["sendId", "before"], ["queueId", "before"], ["sendId", "after"], ["queueId", "after"],
] as const)("checks the live reply's %s when cancelled %s consumption", async (key, when) => {
  const { scope, launch, reply } = fixture(true);
  const { adapter } = scope.live;
  adapter.capabilities.steerConsumed = true;
  let consume: ((taken: boolean) => void) | undefined;
  adapter.steer.mockImplementation(async (_thread, _text, taken) => { consume = taken; return true; });
  await run(scope);
  const sendId = "live-owner-reply-01";
  const queueId = queueSteeredMessage(scope.bot.id, scope.threadId, text, { sendId, after: true }).id;
  await reply({ sendId, queueId });
  const cancel = () => expect(cancelSteeredMessage(scope.bot.id, { sendId, queueId }[key])).toMatchObject({ cancelled: true });
  if (when === "before") cancel();
  consume!(true);
  if (when === "after") {
    await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
    cancel();
    await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  } else {
    await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  }
});

it("rejects launch after Stop even before the provider settles", async () => {
  const { scope, launch, fold } = fixture();
  fold("folded");
  await run(scope);
  scope.currentTurnEpoch = () => 2;
  await expect(launch()).rejects.toThrow(/permissions changed/);
});

it.each(["ask", "unattended", "peer", "room", "scheduled", "guest", "groupReply"])("inherits the bot turn on %s with a typed follow-up", async mode => {
  const { scope, launch, fold, reply } = fixture();
  if (mode === "ask") scope.approval = "ask";
  if (mode === "unattended") scope.isUnattended = () => true;
  if (mode === "guest" || mode === "groupReply") Object.assign(scope.opts, { [mode]: true });
  if (mode === "peer") Object.assign(scope.opts, { commsDepth: 1 });
  if (mode === "room") scope.notOwnerChats = () => new Set([scope.threadId]);
  if (mode === "scheduled") Object.assign(scope.opts, { automationSource: "schedule" });
  fold("late");
  await run(scope);
  await reply();
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(mode === "ask" ? ask : auto) });
});

it.each(["sendId", "queueId", "epoch", "stale"])("rejects a joined owner send invalidated during steering by %s", async mode => {
  const { scope, fold } = fixture();
  const userMessage = { sendId: "sent", queueId: "queued" };
  Object.assign(scope.opts, { userMessage });
  fold("late");
  scope.runningTurnIdByThread.set(scope.threadId, "retained");
  scope.live.adapter.steer.mockImplementation(async () => {
    if (mode === "epoch") scope.currentTurnEpoch = () => 2;
    else if (mode === "stale") scope.runningTurnIdByThread.set(scope.threadId, "other");
    else markSendCancelled(mode === "sendId" ? userMessage.sendId : userMessage.queueId);
    return true;
  });
  const delivered = vi.spyOn(scope.store, "markPaneNotesDelivered");
  await expect(run(scope)).rejects.toMatchObject({ cancelled: true });
  expect(scope.workerTurns.resolveWorkerTurn(scope.bot.id)).toBeUndefined();
  expect(delivered).not.toHaveBeenCalled();
  expect(scope.live.adapter.sendTurn).not.toHaveBeenCalled();
});

it.each(["sendId", "queueId"] as const)("rechecks a cancelled %s before delayed owner launch", async key => {
  const { scope, launch, fold } = fixture();
  const userMessage = { sendId: "sent", queueId: "queued" };
  Object.assign(scope.opts, { userMessage });
  fold("folded");
  await run(scope);
  markSendCancelled(userMessage[key]);
  await expect(launch()).rejects.toThrow(/permissions changed/);
});

it.each([true, false])("resamples delivery and owner access when a steer falls through (attended = %s)", async attended => {
  const { scope, launch, fold } = fixture();
  // An Auto bot's own turn always counts as attended.
  if (!attended) {
    scope.store.patchBot(scope.bot.id, { autoApprove: false });
    scope.approval = "ask";
  }
  fold("late");
  scope.runningTurnIdByThread.set(scope.threadId, "retained");
  scope.live.adapter.steer.mockImplementation(async () => {
    scope.store.appendMessage(scope.threadId, {
      role: "bot", kind: "note", workerPermission: "open",
      text: "[pane abc00001] PERMISSION: Review the request in the worker.",
    });
    scope.isUnattended = () => !attended;
    return false;
  });
  await expect(run(scope)).resolves.toEqual({ turnId: "fresh" });
  expect(scope.live.adapter.steer).toHaveBeenCalledOnce();
  expect(scope.live.adapter.sendTurn).toHaveBeenCalledOnce();
  const input = scope.live.adapter.sendTurn.mock.calls[0]![0];
  expect(input.attended).toBe(attended);
  expect(input.text.split("PERMISSION: Review")).toHaveLength(2);
  expect(input.resumeFallback?.text.split("PERMISSION: Review")).toHaveLength(2);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(attended ? auto : ask) });
});

it.each([0, 1])("keeps the remaining accepted reply when live reply %i is cancelled", async cancelled => {
  const { scope, launch, reply } = fixture(true);
  await run(scope);
  const ids = ["live-first-owner", "live-second-owner"].map(sendId => ({
    sendId, queueId: queueSteeredMessage(scope.bot.id, scope.threadId, text, { sendId, after: true }).id,
  }));
  for (const entry of ids) await reply(entry);
  const cancel = (index: number) => expect(cancelSteeredMessage(scope.bot.id, ids[index]!.queueId)).toMatchObject({ cancelled: true });
  cancel(cancelled);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  cancel(1 - cancelled);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});

it("keeps a later accepted steer after cancelling a folded reply", async () => {
  const { scope, launch, reply, fold } = fixture(true);
  const folded = crypto.randomUUID();
  fold("folded", folded);
  await run(scope);
  const sendId = "live-after-folded";
  const queueId = queueSteeredMessage(scope.bot.id, scope.threadId, text, { sendId, after: true }).id;
  await reply({ sendId, queueId });
  markSendCancelled(folded);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
  markSendCancelled(sendId);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});
