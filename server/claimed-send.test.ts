import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isEffortOffered } from "../shared/model-effort.ts";
import { modelRequirements, sameModelSelection } from "../shared/model-selection.ts";
import { takenBack } from "../shared/open-question.ts";
import { CODEX_ASTRA, currentModel, replacedModelLine, savedModel } from "../shared/replaced-models.ts";
import type { AccountService } from "./accounts.ts";
import { hasExplicitProvider, resolveAutomaticSelection, supportsAutomaticBot } from "./automatic-selection.ts";
import { BotAccounts, SIGN_IN_UNCONFIRMED } from "./bot-accounts.ts";
import { coldLoad } from "./cold-thread.ts";
import { memoryNotesEnabled } from "./config.ts";
import { createCrossChatPause } from "./cross-chat-pause.ts";
import * as compaction from "./context-compaction.ts";
import type { ModelSelection } from "./contracts.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { recoverAccount } from "./limit-handoff.ts";
import { modelWindows } from "./limit-rotation.ts";
import * as messageDb from "./message-db.ts";
import { closeMessageDb, threadVersion } from "./message-db.ts";
import { holdOtherNotes, webhookWork } from "./webhook-work.ts";
import { PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { applyPendingModel, automaticContinuity } from "./pending-model.ts";
import { composeUserTurnPrompt } from "./replies.ts";
import { skipOutside } from "./prompt-chat.ts";
import { createRoomLanes } from "./room-lane.ts";
import { RoomReplies } from "./rooms/question-replies.ts";
import { startedTurn, type StartedTurn } from "./send-receipt.ts";
import { _resetSteerQueue, continueQueuedDrainIfIdle, isSendCancelled, markSendCancelled, queueMark } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { createSummaryBuild, inlineDeadlineMs, inlineSummarizer } from "./summary-build.ts";
import { summaryInstance } from "./summary-instance.ts";
import { asksNudge, isStatusTurn } from "./task-asks.ts";
import * as recovery from "./task-recovery-flush.ts";
import * as packets from "./task-state-fold.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { deferred } from "./testing/fragile.ts";
import { runTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { loadsWhole } from "./testing/whole-chat.ts";
import { turnAudience } from "./turn-audience.ts";
import * as turnContext from "./turn-context.ts";
import { currentTurnTrace, traceClaimedTurn } from "./turn-timing.ts";
import { VoiceRequests } from "./voice-outcome.ts";

// Run the claim through context publication without booting the server.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function section(first: string, last: string) {
  const start = source.indexOf(first);
  const end = source.indexOf(last, start);
  if (start < 0 || end < 0) throw new Error(first);
  return source.slice(start, end);
}
const code = [
  section("const automaticCandidate =", "const automaticAvailability ="),
  section("function rememberAutomaticAvailability(", "// New bots prefer"),
  section("function describeInstances(", "async function defaultSelection("),
  section("function seedFromLastUser(", "function releaseInterruptedBot("),
  section("function takeStartingHold(", "/** A driver still owns"),
  section("const notesOff =", "function notesChanged("),
  section("store.holdThreads(", "\n\n"),
  section("function tryClaimTurnStart(", "/** A startTurn 409"),
  section("async function startTurn(botId:", "// The spawn shape"),
  section("async function startClaimedTurn(", "  ensureChatLatency({ sendId: latencySendId, threadId, userMessageId: userMessage.id });"),
  "  preparedTurn(threadId, prepared); return startedTurn(userMessage); }",
].join("\n");
const setup = new Function("scope", `with (scope) {
  ${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText}
  return { startTurn, flushInterruptedTask, rememberAutomaticAvailability };
}`) as (scope: object) => {
  startTurn(id: string, text: string, options: { sendId?: string; onStored?: (message: Message) => void; userMessage?: Message; threadId?: string; cardContinuation?: boolean; rootStart?: { kind: "inherit-thread" } }): Promise<StartedTurn>;
  flushInterruptedTask(thread: string, bot: string, reason: "stop"): void;
  rememberAutomaticAvailability(entries: Awaited<ReturnType<ProviderRegistry["describeCached"]>>): void;
};

const original: ModelSelection = { mode: "automatic", instanceId: "codex", model: "gpt-6.3-astra" };
const alternate: ModelSelection = { mode: "automatic", instanceId: "claude", model: "claude-opus-5-6", effort: "medium" };
const noop = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(noop);
});

afterEach(() => {
  _resetSteerQueue();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture(selection: ModelSelection, waits = {}, letIn = vi.fn(async (_threadId: string) => {}), threadCacheChars?: number) {
  const store = new Store(() => original, { threadCacheChars });
  const bot = store.createBot({ modelSelection: { ...selection } });
  const { id, threadId } = bot;
  const drivers = [original, alternate].map(({ instanceId, model }) => {
    const { driver } = makeFakeDriver({ kind: instanceId === "codex" ? "codex" : "claudeAgent", effortLevels: ["medium"] });
    driver.models.default = model;
    driver.models.options = [{ id: model, label: model, contextWindow: 200_000 }];
    return driver;
  });
  const registry = new ProviderRegistry(drivers);
  const accounts = { get: noop, defaultFor: noop, drains: {}, snapshot: [] } as unknown as AccountService;
  const botAccounts = new BotAccounts(accounts, registry, store, { captured: () => null });
  const turnStartClaims = new Map<string, string>();
  const roomLanes = createRoomLanes();
  const roomReplies = new RoomReplies(store, noop);
  const preparedTurn = vi.fn();
  const observe = vi.fn();
  const reload = vi.fn(async () => {});
  const startup = vi.fn(async (..._args: unknown[]) => {});
  const starting = vi.fn(() => false);
  const broadcast = vi.fn();
  const preparingSends = new Map<string, string>();
  const appendDispatchError = vi.fn();
  const load = vi.fn(coldLoad);
  const recall = vi.fn<() => Promise<void> | undefined>(() => undefined);
  const summaryBuild = createSummaryBuild({ store, sendInputs: async () => null, busy: () => false, userName: () => "User" });
  let epoch = 0;
  let queued = false;
  const queue = () => { queued = true; };
  const turn = setup({
    ...compaction, ...turnContext, ...recovery, ...packets, alongside: () => [], routines: undefined, store, botAccounts, accounts, registry, cfg: {}, preparedTurn,
    automaticRequirements: modelRequirements, sameModelSelection, applyPendingModel, isEffortOffered, currentModel, savedModel, replacedModelLine, resolveAutomaticSelection, automaticContinuity,
    hasExplicitProvider, supportsAutomaticBot, SIGN_IN_UNCONFIRMED, memoryNotesEnabled,
    automaticAvailability: new Map(), providerSnapshots: new Map(), rateLimitsByInstance: new Map(), modelWindows, signInWarm: { observe },
    turnStartClaims, startingHolds: new Map(), workStarts: new Map(), hostShutdownStarted: false, accountRuntime: { holdStarting: noop }, providerReload: { wait: reload },
    currentTurnEpoch: () => epoch, currentTurnTrace, traceClaimedTurn, startupTiming: { waitFor: startup, starting }, queueMark, preparingSends, appendDispatchError, wireBot: () => ({ busy: preparingSends.has(id) }),
    botHasLiveTurn: () => false, roomLanes, roomReplies, dispatchedThreads: new Map(), continueQueuedDrainIfIdle, drainQueuedSends: noop, paneWake: { settled: noop, accountReady: noop },
    recoverAccount, limitWaits: { deps: {}, held: () => false, cancel: noop, continuation: () => undefined, ...waits }, isPrivateWait: noop, routineTriggerIsUnattended: () => false, unattendedThreads: new Map(), wokenTurns: new Set(), clearUnattended: noop, resumePaneWakes: noop,
    crossChatPause: createCrossChatPause(), noteOwnerPrivateMessage: noop,
    keepGoing: { turnStarted: noop, wakeGuard: () => noop }, ensureChatLatency: noop, markChatLatency: noop, broadcast, dispatchKeys: new Map(),
    decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, CODEX_ASTRA, isSendCancelled, takenBack, startedTurn, rootForStart: noop, peerReplyComm: new Map(),
    taskPacketForWrite: store.taskPacket.bind(store), persistTaskPacket: store.writeTaskPacket.bind(store), coldLoad: load, promptChat: loadsWhole(load), skipOutside, threadVersion,
    roomTaskThreads: () => new Set(), joinedRoomThreads: new Set(), turnAudience, roomBotIds: () => new Set(), hasPeerWatch: () => false, instanceConfigs: () => ({ claude: { environment: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" } } }), heldQuestions: new Map(),
    closeMergedAsks: () => ({ shown: (value: unknown) => value }), paneDeliveries: new PaneDeliveries(store), planPaneDelivery,
    holdOtherNotes, webhookWork, myRoomBotTurns: { workerAsk: () => undefined }, randomUUID, profileSyncSettings: { deviceId: "home" }, threadSyncV2: { letIn }, privateChat: { queuedSends: () => queued }, voiceRequests: new VoiceRequests(() => {}), isBusyRejection: () => false,
    engineReady: (...args: unknown[]) => startup(...args), isStatusTurn, asksNudge, composeUserTurnPrompt, decodeInjectId: noop, summaryBuild, inlineSummarizer, inlineDeadlineMs,
    summaryInstance, goalsOf: () => [], logSummaryCall: noop, memoryLookup: { ready: recall },
  });
  await registry.load({ codex: { driver: "codex" } });
  registry.get("codex")!.snapshot = async () => ({ state: "unavailable" });
  turn.rememberAutomaticAvailability(await registry.describeCached());
  observe.mockClear();
  await registry.load({ claude: { driver: "claudeAgent" } });
  const engine = registry.get("claude")!;
  // A first automatic send needs a confirmed sign-in.
  engine.snapshot = async () => ({ state: "available", version: "0.0.0-fake", authenticated: true });
  Object.assign(engine.adapter.capabilities, { resumeCursor: true, sessionModelSwitch: "in-session" });
  const send = (sendId = "request", onStored?: (message: Message) => void) => turn.startTurn(id, "Continue", { sendId, onStored });
  const shownBusy = () => broadcast.mock.calls.flatMap(([frame]) => frame.kind === "bot" ? [frame.bot.busy] : []);
  const wake = (options = {}) => turn.startTurn(id, "A pane note arrived.", { threadId, cardContinuation: true, rootStart: { kind: "inherit-thread" }, ...options });
  const drain = (userMessage: Message) => turn.startTurn(id, "Continue", { userMessage });
  const stop = () => {
    epoch++;
    turn.flushInterruptedTask(threadId, id, "stop");
  };
  const reopen = () => {
    closeMessageDb();
    return new Store(() => original);
  };
  return {
    wake, queue, letIn, store, bot, threadId, engine, send, drain, stop, reopen, turnStartClaims, roomLanes, roomReplies, preparedTurn, observe, reload, startup, starting, shownBusy, appendDispatchError, load, recall, summaryBuild,
    async dispose() { summaryBuild.dispose(); await registry.disposeAll(); },
  };
}

describe("chats in use before dispatch", () => {
  async function busyChat() {
    const f = await fixture(alternate, {}, undefined, 20_000);
    const { store, threadId } = f;
    const others = ["Ben", "Cleo", "Dan"].map((name) => store.createBot({ name }, { seedMessages: false }).threadId);
    for (const chat of [threadId, ...others]) {
      for (let n = 0; n < 50; n++) store.appendMessage(chat, { role: "user", kind: "text", text: `line ${n}` });
    }
    const crowd = () => {
      for (const chat of others) store.messagesFor(chat);
      store.trimThreadCache();
    };
    crowd();
    expect(store.loaded(threadId)).toBe(false);
    return { ...f, others, crowd };
  }

  it.each([false, true])("keeps a claimed chat and the same bot's room until each lets go (parallel reply: %s)", async (parallel) => {
    const { store, threadId, bot, roomLanes, roomReplies, turnStartClaims, others, crowd, dispose } = await busyChat();
    try {
      const main = store.botByThread(others[0]!)!;
      const group = store.createGroup("Room", [bot.id, main.id]);
      const room = group.threadId;
      for (let n = 0; n < 50; n++) store.appendMessage(room, { role: "user", kind: "text", text: `line ${n}` });
      const slot = parallel ? roomReplies.open(group, room, bot).slot : room;
      turnStartClaims.set(bot.id, threadId);
      roomLanes.claim(bot.id, slot);
      store.messagesFor(room);
      store.messagesFor(threadId);
      crowd();
      const reads = vi.spyOn(messageDb, "readThread");
      expect(store.messagesFor(threadId)).toHaveLength(50);
      expect(store.messagesFor(room)).toHaveLength(50);
      expect(reads).not.toHaveBeenCalled();
      turnStartClaims.delete(bot.id);
      crowd();
      expect(store.loaded(threadId)).toBe(false);
      expect(store.loaded(room)).toBe(true);
      roomLanes.release(bot.id, slot);
      store.trimThreadCache();
      expect(store.loaded(room)).toBe(false);
    } finally {
      await dispose();
    }
  });

  it.each(["accounts", "summary"])("reads the chat once through the %s wait, even as other chats fill the cache", async (wait) => {
    const f = await busyChat();
    const { store, threadId } = f;
    try {
      const reads = vi.spyOn(messageDb, "readThread");
      store.messagesFor(threadId);
      let held = false;
      const reports = () => {
        f.crowd();
        held = store.loaded(threadId);
      };
      if (wait === "accounts") {
        f.starting.mockReturnValue(true);
        f.startup.mockImplementationOnce(async () => reports());
        f.reload.mockRejectedValueOnce(new Error("no engine"));
        expect(await f.send("request", noop)).toMatchObject({ dispatchFailed: true, error: "no engine" });
      } else {
        vi.spyOn(f.summaryBuild, "settle").mockImplementationOnce(async () => { reports(); return 0; });
        await f.send();
        expect(f.preparedTurn).toHaveBeenCalledOnce();
      }
      expect(reads.mock.calls.filter(([id]) => id === threadId)).toHaveLength(1);
      expect(held).toBe(true);
      expect(f.turnStartClaims.size).toBe(0);
      f.crowd();
      expect(store.loaded(threadId)).toBe(false);
      expect(f.others.filter(id => store.loaded(id))).toHaveLength(2);
    } finally {
      await f.dispose();
    }
  });
});

it("keeps an Automatic chat on Claude when another chat's Codex signs out", async () => {
  const recover = vi.fn(async () => true);
  const f = await fixture(original, { deps: { rotation: { signedOut: (id: string) => id === "codex" } }, recover });
  const { store, bot, threadId } = f;
  try {
    const other = store.createTask(bot.id, "Other", false)!;
    store.markTaskDispatched(bot.id, threadId, alternate.instanceId, alternate.model);
    store.markTaskDispatched(bot.id, other.threadId, original.instanceId, original.model);
    await f.send();
    expect(recover).not.toHaveBeenCalled();
    expect(f.reload).toHaveBeenCalledExactlyOnceWith("claude");
  } finally {
    await f.dispose();
  }
});

describe("other PCs' lines that wait for a chat", () => {
  it.each([{ paneNoteWake: true }, { keepGoingWake: true }, { commsDepth: 1 }])("go in before a turn nobody waits for: %o", async (options) => {
    const gap = deferred<void>();
    const f = await fixture(alternate, {}, vi.fn(() => gap.promise));
    try {
      f.store.appendMessage(f.threadId, { role: "user", kind: "text", text: "Shown until now" });
      const started = f.wake(options);
      await vi.waitFor(() => expect(f.letIn).toHaveBeenCalledExactlyOnceWith(f.threadId));
      expect([f.preparedTurn.mock.calls.length, f.turnStartClaims.get(f.bot.id)]).toEqual([0, f.threadId]);
      // the end shown before leaves the screen
      f.store.applySyncChanges(f.bot.id, f.threadId, [
        { cursor: 1, kind: "row", rowId: "other", value: { id: "other", parentId: null, at: 1, role: "user", kind: "text", text: "From the other PC" }, conflict: false },
        { cursor: 2, kind: "head", rowId: "", value: "other", conflict: false },
      ]);
      gap.resolve();
      expect((await started).cancelled).toBeFalsy();
      expect(JSON.stringify(f.preparedTurn.mock.calls)).toContain("From the other PC");
    } finally {
      await f.dispose();
    }
  });

  it("do not start a turn that was stopped meanwhile", async () => {
    const gap = deferred<void>();
    const f = await fixture(alternate, {}, vi.fn(() => gap.promise));
    try {
      const started = f.wake({ paneNoteWake: true });
      await vi.waitFor(() => expect(f.letIn).toHaveBeenCalled());
      f.stop();
      gap.resolve();
      expect((await started).cancelled).toBe(true);
      expect(f.preparedTurn).not.toHaveBeenCalled();
      expect(f.turnStartClaims.size).toBe(0);
    } finally {
      await f.dispose();
    }
  });

  it.each(["send", "Run now", "card", "send behind a note"])("never hold up a person: %s", async (kind) => {
    const f = await fixture(alternate);
    try {
      if (kind === "send") await f.send();
      else if (kind === "Run now") await f.wake({ automationSource: "manual" });
      else if (kind === "card") await f.wake();
      else {
        f.queue();
        await f.wake({ paneNoteWake: true });
      }
      expect(f.letIn).not.toHaveBeenCalled();
      expect(f.preparedTurn).toHaveBeenCalledOnce();
    } finally {
      await f.dispose();
    }
  });
});

describe("a send's receipt", () => {
  async function held(wait: "chat" | "models") {
    const f = await fixture(alternate);
    const gate = deferred<void>();
    if (wait === "chat") {
      vi.spyOn(f.store, "loaded").mockReturnValue(false);
      f.load.mockImplementation(() => gate.promise);
    } else {
      f.starting.mockReturnValue(true);
      f.startup.mockImplementation(() => gate.promise);
    }
    const stored = vi.fn();
    const started = f.send("request", stored);
    await vi.waitFor(() => expect(stored).toHaveBeenCalledOnce());
    return { ...f, gate, stored, started };
  }

  it.each(["chat", "models"] as const)("comes with the saved line while the %s are still read, and the turn follows", async (wait) => {
    const f = await held(wait);
    try {
      expect(f.preparedTurn).not.toHaveBeenCalled();
      expect(f.shownBusy()).toEqual([true]);
      const saved = f.reopen().messagesFor(f.threadId);
      expect(saved).toMatchObject([{ id: f.stored.mock.calls[0]![0].id, text: "Continue", sendId: "request" }]);
      f.gate.resolve();
      expect(await f.started).toMatchObject({ message: { id: saved[0]!.id, turnModel: { instanceId: "claude" } } });
      expect(f.preparedTurn).toHaveBeenCalledOnce();
      expect(f.stored).toHaveBeenCalledOnce();
      expect(f.reopen().messagesFor(f.threadId)).toHaveLength(1);
    } finally {
      await f.dispose();
    }
  });

  it.each(["chat", "models"] as const)("is followed by the reason when the start fails after the %s were waited for", async (wait) => {
    const f = await held(wait);
    try {
      if (wait === "chat") f.gate.reject(new Error("the disk is gone"));
      else {
        f.reload.mockRejectedValue(new Error("the disk is gone"));
        f.gate.resolve();
      }
      expect(await f.started).toMatchObject({ dispatchFailed: true, error: "the disk is gone" });
      expect(f.appendDispatchError).toHaveBeenCalledExactlyOnceWith(f.bot.id, f.threadId, false, "the disk is gone");
      expect(f.shownBusy()).toEqual([true, false]);
      expect(f.turnStartClaims.size).toBe(0);
    } finally {
      await f.dispose();
    }
  });

  it.each(["chat", "models"] as const)("ends the working mark when Stop comes before the %s are read", async (wait) => {
    const f = await held(wait);
    try {
      f.stop();
      f.gate.resolve();
      expect((await f.started).cancelled).toBe(true);
      expect(f.shownBusy()).toEqual([true, false]);
      expect(f.preparedTurn).not.toHaveBeenCalled();
    } finally {
      await f.dispose();
    }
  });

  it("is an error, with no line saved, when the start fails first", async () => {
    const f = await fixture(alternate);
    try {
      f.reload.mockRejectedValue(new Error("no engine"));
      const stored = vi.fn();
      await expect(f.send("request", stored)).rejects.toThrow("no engine");
      expect(stored).not.toHaveBeenCalled();
      expect(f.store.messagesFor(f.threadId)).toEqual([]);
      expect(f.shownBusy()).toEqual([]);
    } finally {
      await f.dispose();
    }
  });
});

describe("a press on Resume", () => {
  async function pressed(options = {}) {
    const f = await fixture(alternate);
    const gate = deferred<void>();
    f.starting.mockReturnValue(true);
    f.startup.mockImplementation(() => gate.promise);
    const started = f.wake({ resumed: true, ...options });
    await vi.waitFor(() => expect(f.startup).toHaveBeenCalled());
    return { ...f, gate, started };
  }

  it("shows the bot at work before its turn is prepared", async () => {
    const f = await pressed();
    try {
      expect(f.preparedTurn).not.toHaveBeenCalled();
      expect(f.shownBusy()).toEqual([true]);
      f.gate.resolve();
      expect((await f.started).cancelled).toBeFalsy();
      expect(f.preparedTurn).toHaveBeenCalledOnce();
    } finally {
      await f.dispose();
    }
  });

  it.each([[true, true], [undefined, false]])("waits for its own bot's engine only when pressed: %s", async (resumed, own) => {
    const f = await pressed({ resumed });
    try {
      expect(f.startup.mock.calls.at(-1)).toEqual([expect.objectContaining({ id: f.bot.id }), f.threadId, own]);
      f.gate.resolve();
      await f.started;
    } finally {
      await f.dispose();
    }
  });

  it("gives the card back with the reason when the start fails", async () => {
    const f = await pressed();
    try {
      f.gate.reject(new Error("no engine"));
      await expect(f.started).rejects.toThrow("no engine");
      expect(f.shownBusy()).toEqual([true, false]);
      expect(f.turnStartClaims.size).toBe(0);
    } finally {
      await f.dispose();
    }
  });

  it("ends the working mark when Stop comes first", async () => {
    const f = await pressed();
    try {
      f.stop();
      f.gate.resolve();
      expect((await f.started).cancelled).toBe(true);
      expect(f.shownBusy()).toEqual([true, false]);
    } finally {
      await f.dispose();
    }
  });

  it("is the only wake that shows before its turn", async () => {
    const f = await pressed({ resumed: undefined });
    try {
      expect(f.shownBusy()).toEqual([]);
      f.gate.resolve();
      await f.started;
    } finally {
      await f.dispose();
    }
  });
});

async function checkReplacement(order: string, phase: "folder" | "completion") {
  const home = createFixtureHome("replacement-");
  const script = fileURLToPath(new URL("./testing/replacement-send.ts", import.meta.url));
  const result = await runTestNode([script, order, phase], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    timeout: 15_000,
  });
  expect(result.status, result.stderr || result.stdout).toBe(0);
}

it.each(["pending", "running"])("Stop during folder lookup keeps the %s replacement", async (order) => {
  await checkReplacement(order, "folder");
});

it.each(["pending", "running"])("a late completion after Stop keeps the %s replacement", async (order) => {
  await checkReplacement(order, "completion");
});

it.each(["stop", "send ID", "epoch", "delete", "normal", "switch"])("first Auto send during a delayed registry probe: %s", async (action) => {
  const f = await fixture(original);
  const { store, bot, threadId } = f;
  const entered = deferred<void>();
  const probe = deferred<void>();
  const sibling = store.createTask(bot.id, "Other", false);
  const patch = vi.spyOn(store, "patchBot");
  f.engine.snapshot = async () => {
    entered.resolve();
    await probe.promise;
    return { state: "available", authenticated: true };
  };
  try {
    if (!sibling) throw new Error("expected a sibling task");
    const sent = f.send();
    await Promise.race([entered.promise, sent.then(() => { throw new Error("expected a registry probe"); })]);
    expect(f.turnStartClaims.get(bot.id)).toBe(threadId);
    expect(bot.busy).toBeFalsy();
    if (action === "stop" || action === "send ID") markSendCancelled("request");
    if (action === "stop" || action === "epoch") f.stop();
    if (action === "delete") store.deleteTask(bot.id, threadId);
    if (action === "switch") store.switchTask(bot.id, sibling.threadId);
    probe.resolve();
    const result = await sent;
    expect(f.turnStartClaims.size).toBe(0);
    const normal = action === "normal" || action === "switch";
    const reopened = f.reopen();
    expect({
      cancelled: !!result.cancelled,
      observations: f.observe.mock.calls.length,
      saves: patch.mock.calls.filter(([, change]) => change.modelSelection).length,
      model: reopened.bot(bot.id)?.modelSelection,
      reloads: f.reload.mock.calls.length,
      requests: reopened.messagesFor(threadId).length,
      prepared: f.preparedTurn.mock.calls.length,
    }).toEqual({
      cancelled: !normal, observations: normal ? 1 : 0, saves: normal ? 1 : 0, model: normal ? alternate : original,
      reloads: normal ? 1 : 0, requests: normal ? 1 : 0, prepared: normal ? 1 : 0,
    });
    expect(reopened.messagesFor(sibling.threadId)).toEqual([]);
    if (!normal) expect(reopened.taskPacket(threadId)).toBeNull();
  } finally {
    probe.resolve();
    await f.dispose();
  }
});

it.each(["stop", "epoch", "send ID", "recall", "branch", "normal"])("inline summary on a claimed send: %s", async (action) => {
  const f = await fixture(alternate);
  const { store, threadId } = f;
  store.activePath(threadId);
  const root = store.appendMessage(threadId, { role: "user", kind: "text", text: "Keep this" });
  const text = "the harbor lights came on early and the tide was calm.\n".repeat(1_255);
  for (let i = 0; i < 12; i++) {
    store.appendMessage(threadId, { role: "user", kind: "text", text: `go ${i}` });
    store.appendMessage(threadId, { role: "bot", kind: "text", text });
  }
  const generating = deferred<void>();
  const generate = vi.fn(() => new Promise<string>((resolve) => {
    generating.resolve();
    setTimeout(() => resolve("SUMMARY\nKeep the earlier decisions."), 8_000);
  }));
  f.engine.generateText = generate;
  const writes = vi.spyOn(store, "appendCompaction");
  const recall = deferred<void>();
  if (action === "recall") f.recall.mockReturnValueOnce(recall.promise);
  try {
    const sent = f.send();
    await Promise.race([generating.promise, sent.then(() => { throw new Error("expected an inline summary"); })]);
    await vi.advanceTimersByTimeAsync(8_001);
    expect(generate).toHaveBeenCalledTimes(2);
    if (action === "recall") {
      await vi.advanceTimersByTimeAsync(72_000);
      expect(f.recall).toHaveBeenCalledOnce();
    }
    const before = generate.mock.calls.length;
    if (action === "branch") store.appendMessage(threadId, { role: "user", kind: "text", text: "Other branch", parentId: root.id });
    if (action === "stop" || action === "send ID") markSendCancelled("request");
    if (action === "stop" || action === "epoch" || action === "recall") f.stop();
    recall.resolve();
    await vi.advanceTimersByTimeAsync(90_000);
    const result = await sent;
    const normal = action === "normal";
    const reopened = f.reopen();
    const rows = reopened.messagesFor(threadId);
    expect({ calls: generate.mock.calls.length, writes: writes.mock.calls.length, cancelled: !!result.cancelled,
      persisted: rows.filter((row) => row.kind === "compaction").length, prepared: f.preparedTurn.mock.calls.length,
    }).toEqual({ calls: normal ? 10 : before, writes: normal ? 1 : 0, cancelled: !normal, persisted: normal ? 1 : 0, prepared: normal ? 1 : 0 });
    expect(rows.filter((row) => row.sendId === "request")).toHaveLength(1);
    if (action === "stop" || action === "epoch" || action === "recall") expect(reopened.taskPacket(threadId)?.flushReason).toBe("stop");
    expect(f.turnStartClaims.size).toBe(0);
  } finally {
    recall.resolve();
    await f.dispose();
  }
});

it.each([["sendId", false], ["queueId", false], ["sendId", true], ["queueId", true]] as const)(
  "uses a drained message's %s while resolving Auto (both IDs present = %s)", async (key, both) => {
  const f = await fixture(original);
  const message = f.store.appendMessage(f.threadId, {
    role: "user", kind: "text", text: "Continue", ...(both ? { sendId: "send", queueId: "queue" } : {}), [key]: "drained",
  });
  const probe = deferred<void>();
  const entered = deferred<void>();
  f.engine.snapshot = async () => {
    entered.resolve();
    await probe.promise;
    return { state: "available", authenticated: true };
  };
  try {
    const sent = f.drain(message);
    await Promise.race([entered.promise, sent.then(() => { throw new Error("expected a registry probe"); })]);
    markSendCancelled("drained");
    probe.resolve();
    expect(await sent).toEqual({ message, cancelled: true });
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.preparedTurn).not.toHaveBeenCalled();
    expect(f.bot.modelSelection).toEqual(original);
    expect(f.store.messagesFor(f.threadId)).toEqual([message]);
  } finally {
    probe.resolve();
    await f.dispose();
  }
});

it("answers an earlier message late on the model the bot is on now", async () => {
  const f = await fixture(alternate);
  const message = f.store.appendMessage(f.threadId, {
    role: "user", kind: "text", text: "Continue", turnModel: { instanceId: "codex", model: "gpt-6.3-astra", effort: "high" },
  });
  const patch = vi.spyOn(f.store, "patchBot");
  try {
    expect((await f.drain(message)).cancelled).toBeUndefined();
    expect(patch.mock.calls.filter(([, change]) => change.modelSelection)).toEqual([]);
    expect(f.store.messagesFor(f.threadId)[0]?.turnModel).toEqual({ instanceId: "claude", model: "claude-opus-5-6", effort: "medium" });
  } finally {
    await f.dispose();
  }
});

it.each(["startup", "reload", "load", "build"] as const)("Stop during %s leaves the next send free to start", async (phase) => {
  const f = await fixture(alternate);
  const wait = deferred<void>();
  const entered = deferred<void>();
  const pause = async () => { entered.resolve(); await wait.promise; };
  if (phase === "build") vi.spyOn(f.summaryBuild, "settle").mockImplementationOnce(async () => { await pause(); return 0; });
  else if (phase === "load") {
    vi.spyOn(f.store, "loaded").mockReturnValueOnce(false);
    f.load.mockImplementationOnce(pause);
  } else f[phase].mockImplementationOnce(pause);
  try {
    const sent = f.send();
    await Promise.race([entered.promise, sent.then(() => { throw new Error("expected a paused send"); })]);
    f.stop();
    wait.resolve();
    expect((await sent).cancelled).toBe(true);
    expect(f.preparedTurn).not.toHaveBeenCalled();
    expect(f.store.messagesFor(f.threadId)).toHaveLength(phase === "build" || phase === "load" ? 1 : 0);
    expect(f.turnStartClaims.size).toBe(0);
    expect((await f.send("next")).cancelled).toBeUndefined();
    expect(f.preparedTurn).toHaveBeenCalledOnce();
    expect(f.store.messagesFor(f.threadId).at(-1)?.sendId).toBe("next");
  } finally {
    wait.resolve();
    await f.dispose();
  }
});
