import { expect, it, vi } from "vitest";
import { chatLifecycle } from "./lifecycle.ts";
import { createWorkerTurns } from "../worker-turn.ts";
import { createWorkerLaunch } from "../worker-launch.ts";
import { createFixtureHome } from "../testing/test-home.ts";
import { turnRegistry } from "../turn-registry.ts";
import { rootForStart } from "../comms-root.ts";

const chat = { id: "bot", threadId: "thread" };
const model = { instanceId: "codex", model: "current" };
const start = { type: "turn.started", provider: "codex", threadId: "thread", turnId: "send",
  eventId: "start", createdAt: new Date().toISOString() } as const;
const complete = { ...start, type: "turn.completed", ok: true, usage: { input: 17, output: 6 } } as const;
const reply = { role: "bot", kind: "text", id: "answer", at: 1, text: "Done" } as const;

function services() {
  const bot = { ...chat, name: "Bot", autoApprove: true, notifications: true, activeThreadId: chat.threadId };
  const deps = {
    workerTurns: createWorkerTurns(),
    store: { bot: () => bot, taskByThread: () => ({}), setActivity: vi.fn(), patchBot: vi.fn(),
      groupByThread: () => undefined, addTaskUsage: vi.fn() },
    routines: { checkCancelled: vi.fn(() => false), handleRuntimeEvent: vi.fn(), requestWaiting: vi.fn() },
    limitWaits: { track: vi.fn(), bind: vi.fn(), cancel: vi.fn(), settled: vi.fn(), canDispatch: () => false },
    usageStats: { capturing: () => false, runtime: vi.fn() },
    usageBoard: { turnStarted: vi.fn(), turnSettled: vi.fn() },
    keepGoing: { turnStarted: vi.fn() },
    clearUnattended: vi.fn(), markUnattended: vi.fn(), resumePaneWakes: vi.fn(), accountGeneration: () => 1,
    drain: vi.fn(), notify: vi.fn(),
  };
  return { ...deps, hooks: chatLifecycle(deps as unknown as Parameters<typeof chatLifecycle>[0]) };
}

it("credits the provider that accepted the message even when the model uses an engine alias", () => {
  const { hooks, usageBoard } = services();
  hooks.started(chat, "routed", {}, { ...start, providerInstanceId: "acct_second" }, model);
  expect(usageBoard.turnStarted).toHaveBeenCalledWith({ turnId: "routed", botId: "bot", accountId: "acct_second", generation: 1 });
  hooks.settled(chat, "routed", true, {}, reply, complete);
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
  expect(() => hooks.prepare(chat, { limitWaitId: "stale", cardContinuation: true }, model, "resume")).toThrow(/cancelled/);
});
