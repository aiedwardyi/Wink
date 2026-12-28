import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

import { joinRunningTurn } from "./continuation-turn.ts";
import type { ProviderInstance, SendTurnInput, TurnStartResult } from "./contracts.ts";
import { workerReportText } from "./drivers/terminal-proxy.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { finalPaneDelivery, planPaneDelivery } from "./pane-delivery.ts";
import { foldPeerQueuedSends } from "./peer-user-reply.ts";
import { _resetSteerQueue, isSendCancelled, markSendCancelled, queueMark, queueSteeredMessage } from "./steer-queue.ts";
import { Store } from "./store.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { wholeChat } from "./testing/whole-chat.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { createWorkerLaunch } from "./worker-launch.ts";
import { createWorkerTurns } from "./worker-turn.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import { voiceTurn } from "./voice-answer.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function section(from: string, to: string) {
  const start = source.indexOf(from, source.indexOf("async function startClaimedTurn("));
  const end = source.indexOf(to, start);
  if (start < 0 || end <= start) throw new Error(from);
  return source.slice(start, end);
}
const ownership = section("  const latencySendId = opts?.sendId", "  await engineReady(");
const earlyFold = section("  const folded = !taskOnly && ownsSend()", "  if (folded.length)");
const lateFold = section("          const queued = foldPeerQueuedSends(", "          if (!queued.length)");
const runFold = new Function("scope", "batch", `with (scope) {
  const taken = [];
  if (batch === "late") { ${lateFold} return queued; }
  ${earlyFold}
  return folded;
}`);
const dispatch = section("        const prepareInput = () => {", "\n      });\n      bindInterruptedTurn");
const run = new Function("scope", ts.transpile(`with (scope) { return (async () => {
  ${ownership}
  userMessage ??= { role: "user", kind: "text", text };
  const activeMessages = store.activePath(threadId).slice();
  const inlineNotes = planPaneDelivery(activeMessages, skipTranscript, task, modelContextWindow);
  ${section("        const freshSystem = () => {", "\n        let resumeCursor =")}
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
    bot, botId: id, threadId, store, chat: wholeChat(store, threadId), task, workerTurns, joinRunningTurn, turnStartedByUser, live: provider("codex", "codex"),
    planPaneDelivery, finalPaneDelivery, startText: (start: object) => start, fitRoom: (start: object) => start, guestTurnInput, skipTranscript, currentPrompt: text, turnPrompt: text, text, order: "",
    modelContextWindow: 200_000, requestedModel: "fixture", effort: undefined, leanStartup: false, astra: false,
    turnMemory: "", systemSeed: undefined,
    resumeCursor: "session", resumeFallback: text, withLate: (body: string) => body, nativeReplayPrefix: undefined,
    ownChat: false, ownWords: false, restNote: undefined, overhead: 0, system: "", allNotes: "", systemUpdate: "", providerTranscript: [], replaysNatively: false, integrations: {},
    approval: "auto", readOnly: false, hostShutdownStarted: false,
    opts: { cardContinuation: true, paneNoteWake: true }, folded: Array<string>(), late: Array<string>(),
    currentTurnEpoch: () => 1, epoch: 1, lane: false, turnKey: id, registration: undefined, isUnattended: () => false, appMaker: false, ownTools: false, webhook: false, taskOnly: false, privateHelper: false, reportTurn: false, session: undefined, isSendCancelled, notOwnerChats: () => new Set<string>(),
    pauseTarget: null, turnMessageOrder: undefined, deliveredPauseSeq: 0,
    crossChatPause: { orderOf: () => undefined, pauseFor: () => null, noteFor: () => null, noteTurnDispatched: () => {} },
    runningTurnIdByThread: new Map<string, string>(), interruptedTurnIds: new Set(), disownedTurnIds: new Set(),
    turnRegistry: { started: noop }, limitWaits: { bind: noop }, waitClaim: undefined, markDelivered: noop, holdNotes: false, mailParts: [], paneNoteIds: [], trace: null, cwd: undefined,
    turnCwdByThread: new Map(), wordlessReply: { dispatched: noop }, voiceRequests: new VoiceRequests(() => {}), voiceTurn,
    paneDeliveries: { dispatch: (_bot: string, _thread: string, _ids: string[], send: () => Promise<TurnStartResult>) => send() },
  };
  const fold = (batch: "folded" | "late", sendId?: string) => {
    const claimMark = queueMark();
    queueSteeredMessage(id, threadId, text, { sendId });
    scope[batch].push(...runFold({ ...scope, claimMark, foldPeerQueuedSends, ownsSend: () => true, instance: scope.live, steering: true }, batch));
  };
  return { scope, launch, fold };
}

it.each(["typed", "routine", "wake", "report", "teammate", "ask"])("uses the bot setting on a %s turn", async mode => {
  const { scope, launch } = fixture();
  if (mode === "typed") Object.assign(scope.opts, { cardContinuation: false, paneNoteWake: false, userMessage: { sendId: "sent" } });
  if (mode === "ask") scope.approval = "ask";
  if (mode === "routine" || mode === "wake") {
    scope.isUnattended = () => true;
    scope.notOwnerChats = () => new Set([scope.threadId]);
    Object.assign(scope.opts, { automationSource: mode === "routine" ? "schedule" : "wake" });
  }
  if (mode === "teammate") Object.assign(scope.opts, { commsDepth: 1 });
  await run(scope);
  const worker = await launch();
  if (worker?.kind !== "unrouted") throw new Error("Expected a worker");
  expect(worker.args).toEqual(expect.arrayContaining(mode === "ask" ? ask : auto));
  expect(worker.args.join(" ")).not.toContain("auto_review");
  if (mode !== "ask") {
    expect(worker.args.join(" ")).not.toContain("approvals_reviewer");
    scope.store.patchBot(scope.bot.id, { autoApprove: false });
    await expect(launch()).rejects.toThrow(/permissions changed/);
  }
});

it("rejects launch after Stop even before the provider settles", async () => {
  const { scope, launch, fold } = fixture();
  fold("folded");
  await run(scope);
  scope.currentTurnEpoch = () => 2;
  await expect(launch()).rejects.toThrow(/permissions changed/);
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
  expect(input.resumeFallback?.freshSystem?.()).toBe(scope.system);
  await expect(launch()).resolves.toMatchObject({ args: expect.arrayContaining(auto) });
});
