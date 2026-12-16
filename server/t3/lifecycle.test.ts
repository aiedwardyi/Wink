import { expect, it, vi } from "vitest";
import { chatLifecycle } from "./lifecycle.ts";
import { createWorkerTurns } from "../worker-turn.ts";
import { createWorkerLaunch } from "../worker-launch.ts";
import { createFixtureHome } from "../testing/test-home.ts";
import { turnRegistry } from "../turn-registry.ts";
import { rootForStart } from "../comms-root.ts";
import type { Message } from "../store.ts";

const chat = { id: "bot", threadId: "thread" };
const model = { instanceId: "codex", model: "current" };
const start = { type: "turn.started", provider: "codex", threadId: "thread", turnId: "send",
  eventId: "start", createdAt: new Date().toISOString() } as const;
const complete = { ...start, type: "turn.completed", ok: true, usage: { input: 17, output: 6 } } as const;
const reply = { role: "bot", kind: "text", id: "answer", at: 1, text: "Done" } as const;

it("grants search on typed messages, owner Auto turns and asks from a bot that had it, never to guests or read-only turns", () => {
  const excluded = new Set<string>();
  const grantSearch = vi.fn();
  const bot = { ...chat, autoApprove: false };
  const deps = {
    store: { bot: () => bot, taskByThread: () => ({}), otherChatAsks: () => [] },
    taskPacketForWrite: () => null, persistTaskPacket: () => null, notOwnerChats: () => excluded,
    closeMergedAsks: () => ({ ids: [], shown: () => null, notes: () => [] }),
    stampShownAsks: vi.fn(), closing: vi.fn(), grantSearch,
  };
  const { tasks } = chatLifecycle(deps as unknown as Parameters<typeof chatLifecycle>[0]);
  const message = { id: "latest", text: "What did we decide?", at: 1 };
  const check = (source: Parameters<typeof tasks.input>[1], open: boolean) => {
    const block = tasks.input(chat, source, message, false);
    expect(grantSearch).toHaveBeenLastCalledWith("bot", "thread", open, "latest");
    return block;
  };
  expect(check({}, true)).toBe("");
  expect(check({ commsDepth: 1 }, false)).toBeUndefined();
  check({ cardContinuation: true }, false);
  check({ unattended: true }, false);
  bot.autoApprove = true;
  check({ unattended: true }, true);
  check({ cardContinuation: true, paneNoteWake: true }, true);
  check({ commsDepth: 1 }, false);
  expect(check({ guest: true }, false)).toBeUndefined();
  expect(check({ groupReply: true }, false)).toBeUndefined();
  check({ commsDepth: 1, ownerChats: true }, true);
  check({ readOnly: true }, false);
  check({ webReader: true }, false);
  check({ commsDepth: 1, ownerChats: true, webReader: true }, false);
  check({ commsDepth: 1, ownerChats: true, readOnly: true }, false);
  excluded.add(chat.threadId);
  expect(check({}, false)).toBeUndefined();
});

it.each([["claudeAgent", "claude"], ["grokAgent", "grok"], ["gemini", "antigravity"], ["codex", "codex"], ["acct_extra", "acct_extra"]])(
  "budgets pane notes and mail using the registry entry for %s", (engine, registered) => {
    const window = vi.fn((_bot, _thread, instanceId) => instanceId === registered ? 32_768 : undefined);
    const deps = { notes: { window }, store: { bot: () => chat, botByThread: () => chat, taskByThread: () => ({}), activePath: () => [], messagesFor: () => [] },
      limitWaits: { held: () => false } };
    const hooks = chatLifecycle(deps as unknown as Parameters<typeof chatLifecycle>[0]);
    expect(hooks.tasks.notes!.window("bot", "thread", engine, "one")).toBe(32_768);
    hooks.prepare(chat, { paneNoteWake: true }, { instanceId: engine, model: "one" }, "report");
    expect(window).toHaveBeenCalledTimes(2);
    expect(window).toHaveBeenLastCalledWith("bot", "thread", registered, "one");
  },
);

function services(account = { id: "acct_second", of: "codex", generation: 1, home: "second" }) {
  const bot = { ...chat, name: "Bot", autoApprove: true, notifications: true, activeThreadId: chat.threadId };
  const deps = {
    replyStarted: vi.fn(), replySettled: vi.fn(), tool: vi.fn(),
    workerTurns: createWorkerTurns(),
    instance: (id: string) => id === account.id ? { instanceId: id, driverKind: account.of === "claude" ? "claudeAgent" : "codex", account } : null,
    store: { bot: () => bot, botByThread: () => undefined, messagesFor: vi.fn(() => []), taskByThread: () => ({}), setActivity: vi.fn(), patchBot: vi.fn(),
      rowMark: () => ({ after: 100_000 }), rowsSince: vi.fn((): Message[] => []),
      activePath: vi.fn(() => []), markPaneNotesDelivered: vi.fn(), groupByThread: () => undefined, addTaskUsage: vi.fn() },
    routines: { checkCancelled: vi.fn(() => false), handleRuntimeEvent: vi.fn(), requestWaiting: vi.fn() },
    limitWaits: { held: () => false, track: vi.fn(), bind: vi.fn(), cancel: vi.fn(), settled: vi.fn(), canDispatch: () => false },
    usageStats: { capturing: () => false, runtime: vi.fn() },
    usageBoard: { turnStarted: vi.fn(), turnSettled: vi.fn() },
    keepGoing: { turnStarted: vi.fn() },
    clearUnattended: vi.fn(), markUnattended: vi.fn(), resumePaneWakes: vi.fn(),
    drain: vi.fn(), notify: vi.fn(),
  };
  return { ...deps, hooks: chatLifecycle(deps as unknown as Parameters<typeof chatLifecycle>[0]) };
}

it.each(["preparation", "pickup"])("checks a withdrawn wake before %s", stage => {
  const { hooks } = services();
  const verifyWake = () => { throw new Error("withdrawn"); };
  const source = { keepGoingWake: true, verifyWake };
  const message = { id: "wake", text: "continue", at: 1 };
  expect(() => stage === "preparation" ? hooks.prepare(chat, source, model, message.text)
    : hooks.tasks.input(chat, source, message, false)).toThrow("withdrawn");
});

it("marks a failed reply unread without sending a completion notification", () => {
  const { hooks, store, notify } = services();
  const error = { role: "bot", kind: "activity", id: "failure", at: 2, tool: { ok: false, name: "error: The run failed." } } as const;
  hooks.started(chat, "failed", {}, start, model);
  hooks.settled(chat, "failed", false, {}, undefined, { ...complete, ok: false }, error);
  expect(store.patchBot).toHaveBeenLastCalledWith(chat.id, { unread: true }, { soon: true });
  expect(notify).not.toHaveBeenCalled();
});

it("marks a card alone unread using only rows added during this turn", () => {
  const { hooks, store, notify } = services();
  hooks.started(chat, "card", {}, start, model);
  store.rowsSince.mockReturnValue([{ role: "bot", kind: "options", id: "card", at: 2,
    card: { title: "Which?", subtitle: "", options: ["First", "Second"] } }]);
  hooks.settled(chat, "card", true, {}, undefined, complete);
  expect(store.patchBot).toHaveBeenLastCalledWith(chat.id, { unread: true }, { soon: true });
  expect(store.rowsSince).toHaveBeenCalledExactlyOnceWith(chat.threadId, { after: 100_000 });
  expect(store.messagesFor).not.toHaveBeenCalled();
  expect(store.activePath).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.each(["stopped", "interrupted", "cancelled", "quiet wake"])("leaves no unread dot when the turn ends (%s)", reason => {
  const { hooks, store, notify } = services();
  const quiet = reason === "quiet wake";
  const source = quiet ? { keepGoingWake: true, cardContinuation: true } : {};
  hooks.started(chat, "quiet", source, start, model);
  store.rowsSince.mockReturnValue(quiet ? [{ ...reply, kind: "activity", tool: { name: "Reading", ok: true } }] : [reply]);
  const answer: Message | undefined = quiet ? undefined : reason === "stopped" ? { ...reply, stopped: true } : reply;
  const stopReason = reason === "interrupted" || reason === "cancelled" ? reason : undefined;
  hooks.settled(chat, "quiet", quiet, source, answer, { ...complete, ok: quiet, stopReason });
  expect(store.patchBot).not.toHaveBeenCalledWith(chat.id, { unread: true }, { soon: true });
  expect(notify).not.toHaveBeenCalled();
});

it("retires the Resume card only when the continuation actually answered", () => {
  const { hooks } = services();
  const source = { cardContinuation: true, onTaskResumed: vi.fn() };
  hooks.settled(chat, "failed", false, source, reply, complete);
  hooks.settled(chat, "stopped", true, source, { ...reply, stopped: true }, complete);
  hooks.settled(chat, "empty", true, source, undefined, complete);
  expect(source.onTaskResumed).not.toHaveBeenCalled();
  hooks.settled(chat, "resumed", true, source, reply, complete);
  expect(source.onTaskResumed).toHaveBeenCalledExactlyOnceWith(reply);
});

it("credits the provider that accepted the message even when the model uses an engine alias", () => {
  const { hooks, usageBoard } = services();
  hooks.started(chat, "routed", {}, { ...start, providerInstanceId: "acct_second" }, model);
  expect(usageBoard.turnStarted).toHaveBeenCalledWith({ turnId: "routed", botId: "bot", accountId: "acct_second", generation: 1 });
  hooks.settled(chat, "routed", true, {}, reply, complete);
});

type Starts = { emit(frame: unknown): void; send(...args: unknown[]): Promise<unknown> };
const { threadStarts } = await vi.importActual<{ threadStarts: (...args: unknown[]) => Starts }>("./starts.mjs");
const { nativeFrame } = await vi.importActual<{ nativeFrame: (...args: unknown[]) => unknown }>("./screen-turns.mjs");

it.each([
  ["codex", "page", {}],
  ["claude", "page", {}],
  ["claude", "base", {}],
  ["codex", "wake", { keepGoingWake: true, cardContinuation: true }],
  ["claude", "report", { paneNoteWake: true, cardContinuation: true }],
  ["codex", "alarm", { automationSource: "schedule" }],
  ["claude", "peer", { commsDepth: 1 }],
  ["codex", "phone", undefined],
] as const)("keeps the %s login that took the %s reply when Main changes", async (of, origin, source) => {
  const driver = of === "claude" ? "claudeAgent" : "codex";
  const key = of === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const base = createFixtureHome("first-");
  const second = { id: "acct_second", of, home: createFixtureHome("second-"), generation: 3 };
  const { hooks, workerTurns, usageBoard } = services(second);
  const starts = threadStarts(chat, hooks, { emit() {} });
  const choice = { ...model, instanceId: driver };
  const providerInstanceId = origin === "base" ? driver : second.id;
  const run = { id: start.turnId, modelSelection: choice, providerInstanceId };
  const page = origin === "page" || origin === "base";
  const emit = (event: typeof start | typeof complete) => starts.emit(page
    ? nativeFrame(chat.threadId, run, event, driver)
    : { kind: "runtime", event: { ...event, provider: driver, providerInstanceId } });
  const mainAccount = vi.fn(() => origin === "base" ? undefined : second);
  const confirmedModel = vi.fn(() => true);
  const available = vi.fn((_id: string) => true);
  const launch = createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: workerTurns.resolveWorkerTurn,
    bases: () => ({ [of]: { driver, environment: { [key]: base } } }), mainAccount, confirmedModel,
    available, usage: async (_, account) => ({ line: account?.id }) });
  if (page) emit(start);
  else {
    const session = { snapshot: () => ({ bots: [{ modelSelection: choice }] }), send() {
      starts.emit({ kind: "bot", bot: { modelSelection: choice } });
      emit(start);
      return {};
    } };
    await starts.send(session, { sendId: start.turnId, text: "work" }, "phone", source);
  }
  try {
    mainAccount.mockReturnValue(origin === "base" ? second : undefined);
    const { id, generation, home } = origin === "base" ? { id: of, generation: 0, home: base } : second;
    const plan = await launch({ botId: chat.id, command: of + " --model current task", environment: {} });
    expect(plan).toMatchObject({ kind: "managed", account: { id, generation }, environment: { [key]: home }, line: id });
    expect(confirmedModel).toHaveBeenCalledWith(id, "current");
    expect(mainAccount).not.toHaveBeenCalled();
    expect(usageBoard.turnStarted).toHaveBeenCalledWith(expect.objectContaining({ accountId: id, generation }));
    available.mockImplementation(candidate => candidate !== id);
    await expect(launch({ botId: chat.id, command: of + " task", environment: {} })).rejects.toThrow("Worker account is unavailable");
  } finally { emit(complete); }
});

it.each(["full-access", "approval-required"])("carries the native %s mode to a helper until settlement", async mode => {
  const { hooks, workerTurns, store } = services();
  const home = createFixtureHome("t3-worker-");
  const launch = createWorkerLaunch({ enabled: () => true, resolveWorkerTurn: workerTurns.resolveWorkerTurn,
    bases: () => ({ codex: { driver: "codex", environment: { CODEX_HOME: home } } }),
    available: () => true, usage: async () => ({}) });
  const source = { commsDepth: 1, unattended: true };
  const input = { botId: chat.id, command: "codex task", environment: { CODEX_HOME: home } };
  hooks.started(chat, "registry", source, start, model, mode);
  try {
    const args = mode === "full-access" ? ["approval_policy='never'", "sandbox_mode='danger-full-access'"]
      : ["approval_policy='on-request'", "sandbox_mode='read-only'"];
    await expect(launch(input)).resolves.toMatchObject({ args: expect.arrayContaining(args) });
    store.bot().autoApprove = false;
    if (mode === "full-access") await expect(launch(input)).rejects.toThrow(/permissions changed/);
  } finally { hooks.settled(chat, "registry", true, source, reply, complete); }
  expect(workerTurns.resolveWorkerTurn(chat.id)).toBeUndefined();
});

it("settles one unattended wake, its hidden prompt, notification, unread and actual usage", () => {
  const { hooks, routines, markUnattended, clearUnattended, store, notify, drain } = services();
  const source = { cardContinuation: true, automationSource: "schedule", rootStart: { kind: "scheduled", fireKey: "run" } } as const;
  hooks.prepare(chat, source, model, "wake");
  hooks.started(chat, "registry", source, start, model);
  expect(markUnattended).toHaveBeenCalledWith("bot");
  expect(clearUnattended).not.toHaveBeenCalled();
  expect(store.setActivity).toHaveBeenCalledWith("bot", "working", "thread");
  hooks.settled(chat, "registry", true, source, reply, complete);
  expect(routines.handleRuntimeEvent.mock.calls.map(([event]) => event.type)).toEqual(["turn.started", "item.completed", "turn.completed"]);
  expect(routines.handleRuntimeEvent).toHaveBeenLastCalledWith(complete, "bot", "answer");
  expect(store.setActivity).toHaveBeenLastCalledWith("bot", "idle");
  expect(store.patchBot).toHaveBeenCalledWith("bot", { unread: true }, { soon: true });
  expect(store.addTaskUsage).toHaveBeenCalledExactlyOnceWith("bot", "thread", { ...complete.usage, costUsd: null });
  expect(notify.mock.calls[0][0]).toMatchObject({ kind: "done", threadId: "thread" });
  expect(drain).toHaveBeenCalledOnce();
});

it("counts a turn Wink started as the person's once they write into it", () => {
  const { hooks, notify, clearUnattended, resumePaneWakes, keepGoing } = services();
  const source = { cardContinuation: true, paneNoteWake: true };
  hooks.started(chat, "quiet", source, start, model);
  hooks.settled(chat, "quiet", true, source, reply, complete);
  expect(notify).toHaveBeenLastCalledWith(null, expect.any(Number), null);
  hooks.started(chat, "joined", source, start, model);
  expect(keepGoing.turnStarted).toHaveBeenLastCalledWith("bot", "thread", false);
  hooks.screenJoined(chat);
  expect(clearUnattended).toHaveBeenCalledExactlyOnceWith("bot");
  expect(resumePaneWakes).toHaveBeenCalledExactlyOnceWith("bot");
  expect(keepGoing.turnStarted).toHaveBeenLastCalledWith("bot", "thread", true);
  hooks.settled(chat, "joined", true, source, reply, complete);
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "done", threadId: "thread" }), expect.any(Number), null);
});

it("preserves the original bot depth, root and unattended state through a peer turn", () => {
  const { hooks, markUnattended, clearUnattended, limitWaits } = services();
  const root = rootForStart("sender", { kind: "human", messageKey: "user" });
  const source = { commsDepth: 2, commsRoot: root, unattended: true };
  hooks.started(chat, "peer", source, start, model);
  expect(turnRegistry.current("thread")).toMatchObject({ depth: 2, rootId: root, owner: "peer" });
  expect(markUnattended).toHaveBeenCalledOnce();
  expect(clearUnattended).not.toHaveBeenCalled();
  expect(limitWaits.cancel).not.toHaveBeenCalled();
  hooks.settled(chat, "peer", true, source, reply, complete);
  expect(turnRegistry.current("thread")).toBeUndefined();
});

it("refuses cancelled routine and stale usage resumes before sending", () => {
  const { hooks, routines } = services();
  routines.checkCancelled.mockReturnValue(true);
  expect(() => hooks.prepare(chat, { automationSource: "manual", rootStart: { kind: "scheduled", fireKey: "cancelled" } }, model, "run")).toThrow(/cancelled/);
  expect(() => hooks.tasks.checkResume(chat.id, "stale", model, "acct_second")).toThrow(/cancelled/);
});
