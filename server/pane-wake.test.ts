import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holdOtherNotes, webhookWake, webhookWork } from "./webhook-work.ts";
import { planPaneDelivery } from "./pane-delivery.ts";
import * as paneWakes from "./pane-wake.ts";
import { paneNotesForTurn, paneNotesSinceLastUserTurn } from "./context-compaction.ts";
import { endsNoteWindow, hasLocalUndeliveredPaneNote, owedNotes, PANE_WAKE_DEBOUNCE_MS, paneNoteWaiting, paneWakeChats, PaneWakeScheduler, paneWakeEnabled, wakeNoteWaiting, type WakeAdmission } from "./pane-wake.ts";
import { Store, type Message } from "./store.ts";
import { createPaneOwners, paneStopped } from "./pane-owners.ts";
import { roomWorkerDelivery, roomWorkerWake, stopRoomWorkers } from "./room-worker.ts";
import { _resetSteerQueue, initializeSteerQueue } from "./steer-queue.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";

const PANE_ONLY: WakeAdmission = { rootId: null };

function harness(overrides: { enabled?: boolean; busy?: boolean; hasNotes?: boolean; paused?: boolean } = {}, admit?: (botId: string, threadId: string) => WakeAdmission) {
  const state = { enabled: true, busy: false, hasNotes: true, paused: false, held: false, ...overrides };
  const closed = new Set<string>();
  const wake = vi.fn();
  const skipped = vi.fn();
  const closedByBot = vi.fn(async (_botId: string, paneIds: string[]) => paneIds.every((id) => closed.has(id)));
  const scheduler = new PaneWakeScheduler({
    enabled: () => state.enabled,
    busy: () => state.busy,
    paused: () => state.paused,
    hasNotes: () => state.hasNotes,
    held: () => state.held,
    account: () => "main",
    closedByBot,
    skipped,
    wake,
    admit,
  });
  return { state, closed, closedByBot, skipped, wake, scheduler };
}

describe("PaneWakeScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(["rejected start", "failure before acceptance", "dispatch error"])("keeps the report after a %s", async failure => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const handler = index.slice(index.indexOf("wake: (botId, threadId, admission)"), index.indexOf("  admit:", index.indexOf("wake: (botId, threadId, admission)")));
    const startTurn = vi.fn().mockResolvedValue({});
    if (failure === "rejected start") startTurn.mockRejectedValueOnce(new Error("offline"));
    const { scheduler, wake } = harness();
    const scope = { startTurn, webhookWake, reportWake: () => false, paneWake: scheduler, store: { groupByThread: () => null, activePathBack: () => [], taskByThread: () => undefined },
      joinedRoomThreads: new Set(), paneWakeStart: () => ({}), PANE_WAKE_PROMPT: "wake", isBusyRejection: () => false,
      console: { warn: vi.fn() }, teamSnags: undefined };
    wake.mockImplementation(new Function("scope", `with (scope) { return ({ ${handler} }).wake; }`)(scope));
    scheduler.noteArrived("bot", "chat");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(startTurn).toHaveBeenCalledOnce();
    if (failure === "failure before acceptance") scheduler.completed("bot", "chat", { ok: false, promptAccepted: false });
    if (failure === "dispatch error") startTurn.mock.calls[0]![2].onDispatchError("offline");
    scheduler.settled();
    expect(vi.getTimerCount()).toBe(0);
    expect(startTurn).toHaveBeenCalledOnce();
    scheduler.accountReady("main");
    expect(startTurn).toHaveBeenCalledTimes(2);
  });

  it("keeps a rejected mail wake parked while its read mark is being restored", async () => {
    const { scheduler, state, wake } = harness();
    scheduler.noteArrived("bot", "chat");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    state.hasNotes = false;
    scheduler.completed("bot", "chat", { ok: false });
    state.hasNotes = true;
    scheduler.settled();
    expect(vi.getTimerCount()).toBe(0);
    scheduler.accountReady("main");
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("parks unchanged failures and keeps one error row until a fresh report", async () => {
    const { scheduler, wake } = harness();
    const append = vi.fn(() => ({ id: "first" }));
    scheduler.noteArrived("bot", "chat");
    for (let index = 0; index < 3; index++) {
      await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
      expect(wake).toHaveBeenCalledTimes(index + 1);
      scheduler.errorRow("bot", "chat", previous => previous ? { id: previous } : append());
      scheduler.completed("bot", "chat", { ok: false });
      scheduler.settled();
      expect(scheduler.beforePeer("bot", "chat", vi.fn())).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      scheduler.noteArrived("bot", "chat", "pane");
    }
    expect(append).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.noteArrived("bot", "chat", "late");
    scheduler.completed("bot", "chat", { ok: false });
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledTimes(5);
  });

  it("keeps a waiting report when an older message arrives from another PC", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const line = source.match(/if \(.*endsNoteWindow\(change\.message\).*\) paneWake\.forgetThread\(change\.threadId\);/)![0];
    const run = new Function("change", "endsNoteWindow", "store", "paneWake", line);
    const forgetThread = vi.fn();
    const message = { id: "u", role: "user", kind: "text", text: "hi", at: 1 } as Message;
    const store = { botByThread: () => ({ id: "bot" }) };
    run({ threadId: "chat", message, imported: true }, endsNoteWindow, store, { forgetThread });
    expect(forgetThread).not.toHaveBeenCalled();
    run({ threadId: "chat", message }, endsNoteWindow, store, { forgetThread });
    expect(forgetThread).toHaveBeenCalledExactlyOnceWith("chat");
  });

  it.each([
    ["still wakes the bot after a line said on a call", {}, 1],
    ["is left to the turn an order from a call starts", { order: true as const }, 0],
  ])("a helper's report %s", async (_name, kind, wakes) => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const { scheduler, state, wake } = harness();
    store.appendMessage(threadId, { role: "bot", kind: "note", text: "Review complete" });
    scheduler.noteArrived(id, threadId);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Which colour?", call: { id: "c-0123456789ab", ...kind } });
    state.hasNotes = wakeNoteWaiting(store, id, threadId);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledTimes(wakes);
  });

  it("marks group reports as read after a turn whose wake was already forgotten", () => {
    const { scheduler } = harness();
    const delivered = vi.fn(() => false);
    scheduler.completed("bot", "group", { ok: true }, false, delivered);
    expect(delivered).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries only the recovered account immediately, including a rejected start", async () => {
    const { scheduler, wake } = harness();
    wake.mockRejectedValueOnce(new Error("offline"));
    scheduler.noteArrived("a", "private");
    scheduler.noteArrived("b", "joined");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.completed("b", "joined", { ok: false, providerInstanceId: "other" });
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const login = source.match(/if \(id && .*\) paneWake.accountReady\(id\);/)![0];
    const changed = new Function("id", "paneWake", "accounts", "registry", login);
    const accounts = { get: () => undefined };
    changed("main", scheduler, accounts, { logins: { state: () => "failed" } });
    expect(wake).toHaveBeenCalledTimes(2);
    changed("main", scheduler, accounts, { logins: { state: () => "complete" } });
    scheduler.accountReady("main");
    expect(wake).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenLastCalledWith("a", "private", PANE_ONLY);
    const success = source.match(/const account = event.providerInstanceId;\s+if \(event.ok[\s\S]+?\n      \}/)![0];
    const settled = new Function("paneWake", "event", "verifyDisposition", success);
    settled(scheduler, { ok: false, providerInstanceId: "other" }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(3);
    settled(scheduler, { ok: true, providerInstanceId: "other" }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenLastCalledWith("b", "joined", PANE_ONLY);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves a wake its model refused to the chat's next turn, whatever another chat's turn does", async () => {
    const { scheduler, skipped, wake } = harness();
    scheduler.noteArrived("bot", "chat");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.completed("bot", "chat", { ok: false, tooLong: true });
    scheduler.accountReady("main");
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();
    // so a restart does not ask again either
    expect(skipped).toHaveBeenCalledExactlyOnceWith("bot", "chat", true);
    scheduler.noteArrived("bot", "chat");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["sends a refused note once when the start puts its chat in line too", false, 1],
    ["still wakes for a note that came while the refused turn ran", true, 2],
  ])("%s", async (_name, later, wakes) => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const handler = index.slice(index.indexOf("  skipped: (botId, threadId"), index.indexOf("  wake: (botId, threadId, admission)"));
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const { scheduler, state, skipped, wake } = harness();
    Object.defineProperty(state, "hasNotes", { get: () => wakeNoteWaiting(store, id, threadId) });
    skipped.mockImplementation(new Function("scope", `with (scope) { return ({ ${handler} }).skipped; }`)({ store, isWakeNote: paneWakes.isWakeNote }));
    const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: "Review complete" })!;
    wake.mockImplementation(() => store.holdPaneNotes(id, threadId, [note.id]));
    scheduler.noteArrived(id, threadId);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    if (later) store.appendMessage(threadId, { role: "bot", kind: "note", text: "Tests pass" });
    scheduler.noteArrived(id, threadId);
    scheduler.completed(id, threadId, { ok: false, tooLong: true });
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledTimes(wakes);
  });

  it("owes a held report again once a turn took in the refused note beside it", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
    const { id, threadId } = store.createBot({}, { seedMessages: false });
    const report = store.appendMessage(threadId, { role: "bot", kind: "note", text: "The build is slow", reportIds: ["r1"] })!;
    const note = store.appendMessage(threadId, { role: "bot", kind: "note", text: "Review complete" })!;
    store.holdPaneNotes(id, threadId, [report.id, note.id]);
    store.markPaneNotesSkipped(id, threadId, note.id);
    expect(wakeNoteWaiting(store, id, threadId)).toBe(false);
    store.markPaneNotesDelivered(id, threadId, note.id, [note.id]);
    expect(wakeNoteWaiting(store, id, threadId)).toBe(true);
  });

  it("defers a busy start until the bot is free", async () => {
    const { scheduler, wake } = harness();
    scheduler.noteArrived("bot", "chat");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.defer("bot", "chat");
    expect(vi.getTimerCount()).toBe(0);
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it.each(["none", "handoff", "worker"])("retires helper reports and peer handoffs on the executing room PC (failed save: %s)", async failure => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const first = source.indexOf("onStopThread: (threadId", source.indexOf("new MyRoomBotTurns("));
    const handler = source.slice(first, source.indexOf("  interrupt:", first));
    const stopHandoffs = vi.fn();
    const stopHelpers = vi.fn();
    const store = { bot: () => undefined };
    const stop = new Function("scope", `with (scope) { return ({ ${handler} }).onStopThread; }`)({
      store, stopHandoffs, stopHelpers, closeOpenApprovals: vi.fn(),
    });
    const full = () => { throw new Error("disk full"); };
    if (failure === "handoff") stopHandoffs.mockImplementationOnce(full);
    if (failure === "worker") stopHelpers.mockImplementationOnce(full);
    if (failure === "none") stop("joined");
    else expect(() => stop("joined")).toThrow("disk full");
    expect(stopHandoffs).toHaveBeenCalledExactlyOnceWith("joined");
    expect(stopHelpers).toHaveBeenCalledExactlyOnceWith("joined");
  });

  it("retries a rejected joined group wake on its room task", async () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const first = source.indexOf("startTurn: (botId, threadId, prompt, typed, failed");
    const handler = source.slice(first, source.indexOf("  readOnlyTurns:", first));
    const { scheduler, wake } = harness();
    const startTurn = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    const scope = { startTurn, warmLinks: () => {}, webhookWake, paneWake: scheduler, joinedRoomThreads: new Set(), joinedGuestThreads: new Set(),
      myRoomBotTurns: { orders: () => true }, store: { activePathBack: () => [], taskByThread: () => undefined }, paneWakeStart: () => ({}), PANE_WAKE_PROMPT: "wake", isBusyRejection: () => false };
    const joined = new Function("scope", `with (scope) { return ({ ${handler} }).startTurn; }`)(scope);
    // The joined room catches rejected starts itself and the scheduler only sees the enqueue.
    wake.mockImplementation((bot, thread) => {
      void joined(bot, thread, "", "", vi.fn(), false, true, undefined, true).catch(() => {});
    });
    scheduler.noteArrived("bot", "joined");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(startTurn).toHaveBeenCalledOnce();
    scheduler.accountReady("main");
    expect(startTurn).toHaveBeenCalledTimes(2);
    expect(startTurn).toHaveBeenLastCalledWith("bot", "wake", expect.objectContaining({ threadId: "joined", groupReply: true, guest: true, orders: true, paneNoteWake: true }));
  });

  it("coalesces the boot pass and a fresh notification after a failed wake", async () => {
    const selection = () => ({ instanceId: "fixture", model: "m" });
    const store = new Store(selection);
    const bot = store.createBot();
    store.markPaneNotesDelivered(bot.id, bot.threadId, undefined);
    store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "DONE", origin: "here" });
    const before = harness();
    before.wake.mockRejectedValueOnce(new Error("offline"));
    before.scheduler.noteArrived(bot.id, bot.threadId);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(vi.getTimerCount()).toBe(0);
    vi.clearAllTimers();
    const after = harness();
    const chats = paneWakeChats(new Store(selection));
    const { paneWakes } = bootRowsNow([], undefined, undefined, [], { chats, deviceId: "here" });
    for (const { botId, threadId } of paneWakes) after.scheduler.noteArrived(botId, threadId);
    expect(paneWakes).toContainEqual({ botId: bot.id, threadId: bot.threadId });
    after.scheduler.noteArrived(bot.id, bot.threadId);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(after.wake).toHaveBeenCalledExactlyOnceWith(bot.id, bot.threadId, PANE_ONLY);
  });

  it.each(["Stop", "accepted", "usage wait", "paused", "off", "read", "deleted", "user send"])("ends retries on %s", async reason => {
    const { scheduler, wake, state } = harness();
    scheduler.noteArrived("bot", "chat");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    state.held = reason === "usage wait";
    scheduler.completed("bot", "chat", { ok: false, promptAccepted: reason === "accepted" }, reason === "Stop");
    if (state.held) expect(vi.getTimerCount()).toBe(0);
    state.paused = reason === "paused";
    state.enabled = reason !== "off";
    state.hasNotes = reason !== "read";
    if (reason === "deleted") scheduler.forgetBot("bot");
    if (reason === "user send") scheduler.forgetThread("chat");
    scheduler.reconcile("bot");
    expect(vi.getTimerCount()).toBe(0);
    scheduler.accountReady("main");
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(wake).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("wakes once per report in a mixed burst (webhook first: %s)", async webhookFirst => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const line = source.match(/if \(paneNoteTurnThreads\.has\(event\.threadId\)\) paneWake\.completed\(.*\);/)![0];
    const complete = new Function("scope", `with (scope) { ${line} }`);
    const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
    const bot = store.createBot();
    const { id, threadId } = bot;
    const task = store.taskByThread(id, threadId)!;
    const { scheduler, wake } = harness();
    const turns: string[][] = [];
    wake.mockImplementation(() => {
      const rows = store.activePath(threadId);
      const webhook = webhookWake(rows.toReversed(), task);
      const skip = new Set<string>();
      store.holdPaneNotes(id, threadId, holdOtherNotes(rows, task, skip, webhook));
      const plan = planPaneDelivery(rows, skip, task, 8192);
      store.holdPaneNotes(id, threadId, plan.pendingIds);
      turns.push(plan.ids);
      store.markPaneNotesDelivered(id, threadId, plan.ids.at(-1), plan.ids);
      complete({ ...paneWakes, store, bot, paneWake: scheduler, paneNoteTurnThreads: new Set([threadId]),
        event: { threadId, ok: true }, stopped: false, origin: webhook ? {} : undefined, webhookWork });
      scheduler.settled();
    });
    const reports = [webhookFirst, !webhookFirst].map(webhook => {
      const text = webhook ? "Webhook done" : "Owner done";
      const row = store.appendMessage(threadId, { role: "bot", kind: "note", text, ...(webhook && { webhook: true }) });
      scheduler.noteArrived(id, threadId);
      return row.id;
    });
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(turns).toEqual([[reports[1]]]);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(turns).toEqual([[reports[1]], [reports[0]]]);
    expect(task.paneNotesPendingIds).toBeUndefined();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("stops every helper report when marking the first one fails", () => {
    const selection = () => ({ instanceId: "fixture", model: "m" });
    const store = new Store(selection);
    const { id } = store.createBot();
    const { threadId } = store.createGroup("Group", [id, store.createBot().id]);
    for (const text of ["one", "two"]) store.appendMessage(threadId, { role: "bot", kind: "note", text, roomWorker: { botId: id } });
    const patch = vi.spyOn(store, "patchRow").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect(() => stopRoomWorkers(store, threadId)).toThrow("disk full");
    expect.soft(patch).toHaveBeenCalledTimes(2);
    expect.soft(roomWorkerWake(store, id, threadId)).toBeUndefined();
    const reopened = new Store(selection);
    _resetSteerQueue();
    initializeSteerQueue(reopened);
    expect(roomWorkerWake(reopened, id, threadId)).toBeUndefined();
  });

  it("keeps stopped helper reports visible without waking the group on restart", async () => {
    const selection = () => ({ instanceId: "fixture", model: "m" });
    const store = new Store(selection);
    const { id } = store.createBot();
    const { threadId } = store.createGroup("Group", [id, store.createBot().id]);
    const report = (text: string) => store.appendMessage(threadId, { role: "bot", kind: "note", text, roomWorker: { botId: id } });
    const panes = createPaneOwners({ caller: () => ({ botId: id, threadId }), resolve: () => ({ instanceId: "fixture", driverKind: "claude" }), room: slot => slot });
    panes.claim({ mode: "pane", botId: id, paneId: "original", caller: "owner", opening: true });
    const row = report("DONE");
    const wake = roomWorkerWake(store, id, threadId)!;
    stopRoomWorkers(store, threadId);
    expect(await wake.ready()).toBe(false);
    const next = new Store(selection);
    panes.claim({ mode: "pane", botId: id, paneId: "restored", recoveredFrom: "original" });
    expect(paneStopped(id, "restored")).toBe(true);
    expect(paneStopped(id, "other")).toBe(false);
    expect(next.row(threadId, row.id)?.text).toBe("DONE");
    expect(roomWorkerWake(next, id, threadId)).toBeUndefined();
  });

  it("keeps a group report unread until the prompt lands", async () => {
    const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
    const { id } = store.createBot();
    const { threadId } = store.createGroup("Group", [id, store.createBot().id]);
    store.appendMessage(threadId, { role: "bot", kind: "note", text: "DONE", roomWorker: { botId: id } });
    const { scheduler, wake } = harness();
    const workers = () => roomWorkerDelivery(store, threadId, store.activePath(threadId), id);
    scheduler.noteArrived(id, threadId);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.completed(id, threadId, { ok: false }, false, workers().delivered);
    expect(roomWorkerWake(store, id, threadId)).toBeDefined();
    scheduler.accountReady("main");
    expect(wake).toHaveBeenCalledTimes(2);
    scheduler.completed(id, threadId, { ok: false, promptAccepted: true }, false, workers().delivered);
    expect(roomWorkerWake(store, id, threadId)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wakes a group for every report but a refused one, which goes along with the next", () => {
    const store = new Store(() => ({ instanceId: "fixture", model: "m" }));
    const [one, two] = [store.createBot().id, store.createBot().id];
    const { threadId } = store.createGroup("Group", [one!, two!]);
    const report = (botId: string, text: string) => store.appendMessage(threadId, { role: "bot", kind: "note", text, roomWorker: { botId } });
    const workers = (botId: string) => roomWorkerDelivery(store, threadId, store.activePath(threadId), botId);
    const wakes = () => [one!, two!].map((id) => Boolean(roomWorkerWake(store, id, threadId)));
    report(one!, "DONE one");
    report(two!, "DONE two");
    workers(one!).skipped();
    expect(wakes()).toEqual([false, true]);
    const refused = workers(one!);
    report(one!, "DONE late");
    refused.skipped();
    expect(wakes()).toEqual([true, true]);
    expect(workers(one!).text.map((text) => text.slice(-8))).toEqual(["DONE one", "ONE late"]);
    workers(one!).delivered();
    expect(wakes()).toEqual([false, true]);
    expect(workers(one!).text).toEqual([]);
  });

  it("delivers stored DONE before five queued peer turns for each bot", async () => {
    const store = new Store(() => ({ instanceId: "codex", model: "fixture" }));
    for (const bot of [store.createBot(), store.createBot()]) {
      const thread = bot.threadId;
      const row = store.appendMessage(thread, { role: "bot", kind: "note", text: "[pane abc00001] DONE Checks branch=x sha=y dirty=no" });
      const order: string[] = [];
      let busy = true;
      const scheduler = new PaneWakeScheduler({
        enabled: () => true, busy: () => busy, hasNotes: () => paneNoteWaiting(store, bot.id, thread),
        async wake() {
          await Promise.resolve();
          order.push("DONE");
          store.markPaneNotesDelivered(bot.id, thread, row.id);
        },
      });
      scheduler.noteArrived(bot.id, thread);
      busy = false;
      scheduler.settled();
      const drain = () => {
        if (scheduler.beforePeer?.(bot.id, thread, drain)) return;
        for (let i = 0; i < 5; i++) order.push("peer");
      };
      drain();
      await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS * 2);
      expect(order).toEqual(["DONE", "peer", "peer", "peer", "peer", "peer"]);
    }
  });

  it.each(["paused", "disabled", "delivered", "held", "closed"])("releases a queued peer when a wake is %s", async reason => {
    const { state, scheduler, closed, wake } = harness({}, () => PANE_ONLY);
    scheduler.noteArrived("bot", "thread", "pane");
    state.enabled = reason !== "disabled";
    state.hasNotes = reason !== "delivered";
    state.paused = reason === "paused";
    state.busy = reason === "held";
    if (reason === "closed") closed.add("pane");
    const peer = vi.fn();
    const drain = () => { if (!scheduler.beforePeer("bot", "thread", drain)) peer(); };
    drain();
    await vi.advanceTimersByTimeAsync(0);
    expect(peer).toHaveBeenCalledTimes(1);
    expect(wake).not.toHaveBeenCalled();
    if (reason === "held") {
      state.busy = false;
      scheduler.settled();
      await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
      expect(wake).toHaveBeenCalledOnce();
    }
  });

  it("holds pending and later notes after an explicit pause without delivering them", async () => {
    const { state, wake, scheduler } = harness({ busy: true });
    scheduler.noteArrived("teacher", "t1");
    state.paused = true;
    state.busy = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
    expect(state.hasNotes).toBe(true);

    state.paused = false;
    state.hasNotes = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
    state.hasNotes = true;
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
  });

  it("preserves a pause and its reports across restart for the next user turn", async () => {
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    let store = new Store(selection);
    const bot = store.createBot();
    store.patchBot(bot.id, { paneWakePaused: true });
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane worker01] DONE: verified" });
    store = new Store(selection);
    expect(store.bot(bot.id)?.paneWakePaused).toBe(true);
    const wake = vi.fn();
    const scheduler = new PaneWakeScheduler({
      enabled: () => true,
      busy: () => false,
      paused: (id) => store.bot(id)?.paneWakePaused === true,
      hasNotes: () => true,
      wake,
    });
    scheduler.noteArrived(bot.id, bot.threadId);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
    store.patchBot(bot.id, { paneWakePaused: false });
    const user = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Continue" });
    const pending = paneNotesForTurn(store.activePath(bot.threadId), new Set([user.id]), undefined, false);
    expect(pending.newestId).toBe(note.id);
    expect(pending.notes.join("\n")).toContain("DONE: verified");
    store.markPaneNotesDelivered(bot.id, bot.threadId, pending.newestId);
    expect(new Store(selection).bot(bot.id)?.paneWakePaused).toBe(false);
  });

  it("wakes an idle bot after the debounce", async () => {
    const { wake, scheduler } = harness();
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS - 1);
    expect(wake).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
  });

  it("coalesces a burst into one wake", async () => {
    const { wake, scheduler } = harness();
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.noteArrived("teacher", "t1");
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS * 3);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("defers a busy bot to one wake after it settles", async () => {
    const { state, wake, scheduler } = harness({ busy: true });
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS * 3);
    expect(wake).not.toHaveBeenCalled();

    state.busy = false;
    scheduler.settled();
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("wakes a busy-deferred note once a failed dispatch leaves the bot idle", async () => {
    const { state, wake, scheduler } = harness({ busy: true });
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS * 3);
    expect(wake).not.toHaveBeenCalled();

    state.busy = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
  });

  it("skips the wake when a user turn already delivered the notes", async () => {
    const { state, wake, scheduler } = harness({ busy: true });
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    state.busy = false;
    state.hasNotes = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
  });

  it("still wakes when a mid-turn steer follows the note", async () => {
    const messages: Message[] = [
      { id: "u0", role: "user", kind: "text", text: "Run worker", at: 1 },
      { id: "note", role: "bot", kind: "note", text: "[pane worker01] DONE: result 42", at: 2 },
    ];
    let busy = true;
    const wake = vi.fn();
    const scheduler = new PaneWakeScheduler({
      enabled: () => true,
      busy: () => busy,
      hasNotes: () => paneNotesSinceLastUserTurn(messages, new Set()).length > 0,
      wake,
    });
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    messages.push({ id: "steer", role: "user", kind: "text", text: "Also check the build", steered: true, at: 3 });
    busy = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
  });

  it("never wakes with the share-terminal gate off", async () => {
    const { wake, scheduler } = harness({ enabled: false });
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
  });

  it("wakes for every burst, however many land in an hour", async () => {
    const { wake, scheduler } = harness();
    for (let i = 0; i < 21; i++) {
      scheduler.noteArrived("teacher", "t1");
      await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    }
    expect(wake).toHaveBeenCalledTimes(21);
  });

  it("skips the wake when the bot closed every pane in the burst", async () => {
    const { closed, closedByBot, skipped, wake, scheduler } = harness();
    closed.add("p1").add("p2");
    scheduler.noteArrived("teacher", "t1", "p1");
    scheduler.noteArrived("teacher", "t1", "p2");
    scheduler.noteArrived("teacher", "t1", "p1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(closedByBot).toHaveBeenCalledExactlyOnceWith("teacher", ["p1", "p2"]);
    expect(wake).not.toHaveBeenCalled();
    expect(skipped).toHaveBeenCalledExactlyOnceWith("teacher", "t1");
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
  });

  it("wakes when any pane in the burst is still open", async () => {
    const { closed, skipped, wake, scheduler } = harness();
    closed.add("p1");
    scheduler.noteArrived("teacher", "t1", "p1");
    scheduler.noteArrived("teacher", "t1", "p2");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
    expect(skipped).not.toHaveBeenCalled();
  });

  it("wakes when the user closed the pane", async () => {
    const { closedByBot, skipped, wake, scheduler } = harness();
    scheduler.noteArrived("teacher", "t1", "p1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(closedByBot).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
    expect(skipped).not.toHaveBeenCalled();
  });

  it("wakes for a note with no pane id", async () => {
    const { closed, closedByBot, wake, scheduler } = harness();
    closed.add("p1");
    scheduler.noteArrived("teacher", "t1", "p1");
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(closedByBot).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
  });

  it("wakes when the bridge check throws", async () => {
    const { closed, closedByBot, skipped, wake, scheduler } = harness();
    closed.add("p1");
    closedByBot.mockRejectedValueOnce(new Error("terminal bridge unreachable"));
    scheduler.noteArrived("teacher", "t1", "p1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
    expect(skipped).not.toHaveBeenCalled();
  });

  it("wakes for a note that arrives during the bridge check", async () => {
    const { closed, closedByBot, skipped, wake, scheduler } = harness();
    closed.add("p1");
    let answer!: (closed: boolean) => void;
    closedByBot.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    scheduler.noteArrived("teacher", "t1", "p1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    scheduler.noteArrived("teacher", "t1", "p2");
    answer(true);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(closedByBot).toHaveBeenLastCalledWith("teacher", ["p1", "p2"]);
    expect(skipped).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", PANE_ONLY);
  });

  it("holds the burst when the bot turns busy or paused during the check", async () => {
    const { state, closedByBot, wake, scheduler } = harness();
    let answer!: (closed: boolean) => void;
    closedByBot.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    scheduler.noteArrived("teacher", "t1", "p1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    state.busy = true;
    answer(false);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();
    state.busy = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();

    closedByBot.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    scheduler.noteArrived("teacher", "t1", "p1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    state.paused = true;
    answer(false);
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("holds a bot-closed burst while paused without asking the bridge", async () => {
    const { state, closed, closedByBot, skipped, wake, scheduler } = harness({ busy: true });
    closed.add("p1");
    scheduler.noteArrived("teacher", "t1", "p1");
    state.paused = true;
    state.busy = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(closedByBot).not.toHaveBeenCalled();
    expect(skipped).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it("wakes with the admission admit selected", async () => {
    const admission: WakeAdmission = { rootId: "root-a", reply: true };
    const { wake, scheduler } = harness({}, () => admission);
    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith("teacher", "t1", admission);
    expect(wake.mock.calls[0]![2]).toBe(admission);
  });

  it("forgetBot drops a pending wake", async () => {
    const { wake, scheduler } = harness();
    scheduler.noteArrived("teacher", "t1");
    scheduler.forgetBot("teacher");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).not.toHaveBeenCalled();

    scheduler.noteArrived("teacher", "t1");
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("keeps another ask's waiting helper report when forgetThread drops one person's work", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot();
    let ask = "ask-ada";
    const panes = createPaneOwners({ store, caller: () => ({ botId: bot.id, threadId: bot.threadId }), resolve: () => ({ instanceId: "claude", driverKind: "claudeAgent" }), ask: () => ask, room: (slot) => slot });
    const hAda = "11111111-1111-4111-8111-111111111111";
    const hCora = "22222222-2222-4222-8222-222222222222";
    panes.claim({ mode: "pane", botId: bot.id, paneId: hAda, caller: "tok", opening: true });
    ask = "ask-cora";
    panes.claim({ mode: "pane", botId: bot.id, paneId: hCora, caller: "tok", opening: true });

    const { state, wake, scheduler } = harness({ busy: true });
    scheduler.noteArrived(bot.id, bot.threadId, hAda);
    scheduler.noteArrived(bot.id, bot.threadId, hCora);
    scheduler.forgetThread(bot.threadId, (id) => id === "ask-cora");

    const asks = new Set<string | undefined>();
    expect(scheduler.waitingSince(bot.id, bot.threadId, asks)).toBeDefined();
    expect([...asks]).toEqual(["ask-ada"]);
    state.busy = false;
    scheduler.settled();
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledExactlyOnceWith(bot.id, bot.threadId, PANE_ONLY);
  });
});

describe("hasLocalUndeliveredPaneNote", () => {
  const messages: Message[] = [
    { id: "user", role: "user", kind: "text", text: "Run worker", at: 1 },
    { id: "local", role: "bot", kind: "note", text: "local result", origin: "home", at: 2 },
  ];

  it("wakes for a local undelivered note", () => {
    expect(hasLocalUndeliveredPaneNote(messages, undefined, "home")).toBe(true);
  });

  it("does not wake for a synced or legacy note", () => {
    const synced: Message[] = [{ ...messages[1]!, origin: "work" }];
    const legacy: Message[] = [{ ...messages[1]!, origin: undefined }];

    expect(paneNotesSinceLastUserTurn(synced, new Set()).length).toBeGreaterThan(0);
    expect(hasLocalUndeliveredPaneNote(synced, undefined, "home")).toBe(false);
    expect(hasLocalUndeliveredPaneNote(legacy, undefined, "home")).toBe(false);
  });

  it("does not wake when the local note was already delivered", () => {
    expect(hasLocalUndeliveredPaneNote(messages, "local", "home")).toBe(false);
  });

  it("does not wake for a note a skipped wake settled, but does for a newer one", () => {
    expect(hasLocalUndeliveredPaneNote(messages, undefined, "home", "local")).toBe(false);
    const newer: Message[] = [...messages, { id: "newer", role: "bot", kind: "note", text: "newer result", origin: "home", at: 3 }];
    expect(hasLocalUndeliveredPaneNote(newer, undefined, "home", "local")).toBe(true);
  });

  it("finds boot wakes in bot order without loading the chat", () => {
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    const store = new Store(selection);
    const waiting = store.createBot();
    const done = store.createBot();
    const later = store.createBot();
    for (const bot of [waiting, done, later]) {
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Run worker" });
      store.markPaneNotesDelivered(bot.id, bot.threadId, undefined);
      const note = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane worker01] DONE: verified", origin: "home" });
      if (bot === done) store.markPaneNotesDelivered(bot.id, bot.threadId, note.id);
    }

    const reopened = new Store(selection);
    const path = vi.spyOn(reopened, "activePath");
    const messages = vi.spyOn(reopened, "messagesFor");
    const chats = paneWakeChats(reopened);
    const wakes = bootRowsNow([], undefined, undefined, [], { chats, deviceId: "home" }).paneWakes;
    const ours = new Set([waiting.id, done.id, later.id]);
    expect(wakes.filter((wake) => ours.has(wake.botId))).toEqual(chats.flatMap(({ botId, threadId }) => (botId === waiting.id || botId === later.id ? [{ botId, threadId }] : [])));
    expect(wakes.map((wake) => wake.botId)).not.toContain(done.id);
    for (const bot of [waiting, done, later]) {
      expect(path).not.toHaveBeenCalledWith(bot.threadId);
      expect(messages).not.toHaveBeenCalledWith(bot.threadId);
    }
  });

  it("keeps a skipped wake's marker across restart and still delivers the note on the next turn", () => {
    const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
    const store = new Store(selection);
    const bot = store.createBot();
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Run worker" });
    store.markPaneNotesDelivered(bot.id, bot.threadId, undefined);
    const note = store.appendMessage(bot.threadId, { role: "bot", kind: "note", text: "[pane worker01] DONE: verified", origin: "home" });
    store.markPaneNotesSkipped(bot.id, bot.threadId, note.id);

    const reopened = new Store(selection);
    const task = reopened.taskByThread(bot.id, bot.threadId);
    expect(task?.paneNotesSkippedId).toBe(note.id);
    expect(hasLocalUndeliveredPaneNote(reopened.activePath(bot.threadId), task?.paneNotesDeliveredId ?? undefined, "home", task?.paneNotesSkippedId ?? undefined)).toBe(false);
    const user = reopened.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Continue" });
    const pending = paneNotesForTurn(reopened.activePath(bot.threadId), new Set([user.id]), task?.paneNotesDeliveredId ?? undefined, false);
    expect(pending.newestId).toBe(note.id);
    expect(pending.notes.some((text) => text.includes("DONE: verified"))).toBe(true);
  });
});

describe("owedNotes", () => {
  it("reads no further than the last delivery, also when a held note has left the chat", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot();
    const note = (text: string, origin: string) => store.appendMessage(bot.threadId, { role: "bot", kind: "note", text, origin }).id;
    for (let i = 0; i < 50; i++) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: `Step ${i}` });
    store.markPaneNotesDelivered(bot.id, bot.threadId, note("[pane worker01] DONE: first", "home"));
    store.holdPaneNotes(bot.id, bot.threadId, ["deleted"]);
    const owed = note("[pane worker01] DONE: second", "home");
    note("[pane worker02] DONE: theirs", "work");
    const back = store.activePathBack.bind(store);
    let read = 0;
    vi.spyOn(store, "activePathBack").mockImplementation(function* (threadId) {
      for (const row of back(threadId)) {
        read++;
        yield row;
      }
    });

    expect(owedNotes(store, bot.id, bot.threadId, "home")).toEqual([owed]);
    expect(read).toBe(3);
  });

  it("finds a note above a long stretch of the bot's own work once, and reads no whole chat when there is none", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.createBot();
    const chain = Array.from({ length: 10_000 }, (_, i): Message => ({ id: `r${i}`, parentId: i ? `r${i - 1}` : null, at: i, role: "bot", kind: "text", text: `Step ${i}` }));
    chain[100] = { ...chain[100]!, kind: "note", text: "[pane worker01] DONE: long ago", origin: "home" };
    store.adoptSyncedTask(bot.id, { threadId: "long", title: "Chat", createdAt: 1 }, chain, "r9999", true);
    const back = store.activePathBack.bind(store);
    let read = 0;
    vi.spyOn(store, "activePathBack").mockImplementation(function* (threadId) {
      for (const row of back(threadId)) {
        read++;
        yield row;
      }
    });

    expect(owedNotes(store, bot.id, "long", "home")).toEqual(["r100"]);
    expect(read).toBe(9_900);
    read = 0;
    expect(owedNotes(store, bot.id, "long", "work")).toEqual([]);
    expect(read).toBeLessThan(5_000);
    store.holdPaneNotes(bot.id, "long", ["r100"]);
    read = 0;
    expect(owedNotes(store, bot.id, "long", "home")).toEqual([]);
    expect(read).toBeLessThan(5_000);
  });
});

describe("pending-note window around a teammate's turn", () => {
  const pokkey = { botId: "pokkey", name: "Pokkey", color: "#38bdf8" };
  function thread(row: Partial<Message>) {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const bot = store.patchBot(store.createBot().id, { shareTerminalWithChat: false })!;
    const add = (message: Partial<Message>) => store.appendMessage(bot.threadId, { role: "bot", kind: "text", ...message } as Omit<Message, "id" | "at">);
    add({ role: "user", text: "Watch the worker" });
    add({ kind: "note", text: "[pane worker01] DONE: ram gate fixed", origin: "home", reportIds: ["r1"] });
    add({ role: "user", text: "Is the ko check in the release gate?", ...row });
    add({ text: "Yes, the ko check runs in the release gate." });
    const walks = () => {
      const rows = store.activePath(bot.threadId);
      const delivered = store.taskByThread(bot.id, bot.threadId)?.paneNotesDeliveredId ?? undefined;
      return [
        paneNotesSinceLastUserTurn(rows, new Set(), delivered).length > 0,
        paneNoteWaiting(store, bot.id, bot.threadId),
        paneWakeEnabled(store, bot.id, bot.threadId),
        hasLocalUndeliveredPaneNote(rows, delivered, "home"),
      ];
    };
    return { store, bot, walks };
  }

  it("keeps a note pending behind a teammate's row in all four walks", () => {
    expect(thread({ from: pokkey }).walks()).toEqual([true, true, true, true]);
  });

  it("ends the window at the user's own row, but not at a steered one", () => {
    expect(thread({}).walks()).toEqual([false, false, false, false]);
    expect(thread({ steered: true }).walks()).toEqual([true, true, true, true]);
  });

  it("ends the window at the delivered note", () => {
    const { store, bot, walks } = thread({ from: pokkey });
    store.markPaneNotesDelivered(bot.id, bot.threadId, store.activePath(bot.threadId).find((message) => message.kind === "note")!.id);
    expect(walks()).toEqual([false, false, false, false]);
  });
});

describe("pane wake wiring", () => {
  it("starts an attended card turn so auto mode can act on worker reports", () => {
    const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
    const call = index.slice(index.indexOf("startTurn(botId, report ?"), index.indexOf(".then(", index.indexOf("startTurn(botId, report ?")));
    expect(call).toContain("cardContinuation: true");
    expect(call).not.toContain("unattended");
  });
});
