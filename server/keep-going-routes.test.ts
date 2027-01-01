import { mkdtempSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { hasUnfinishedTaskWork } from "../shared/task-resume.ts";
import * as atomic from "./atomic.ts";
import { autoVerdict } from "./auto-approve.ts";
import { createBotRoutes } from "./bot-routes.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { fitRoom } from "./fit-room.ts";
import { EventBus } from "./harness/bus.ts";
import { ProviderReload } from "./harness/provider-reload.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { KeepGoing, type KeepGoingDeps } from "./keep-going.ts";
import { handFoldedMail } from "./mail.ts";
import { finalPaneDelivery, PaneDeliveries, planPaneDelivery } from "./pane-delivery.ts";
import { chatPanes } from "./pane-owners.ts";
import { requestError } from "./request-error.ts";
import type { Message } from "./store.ts";
import { isRecoveringPacket, PendingTurnInterrupts, packetAfterInterruption, shutdownStampsForClose } from "./task-recovery-flush.ts";
import { recordTaskCompletion, seedTaskResumePacket } from "./task-state-fold.ts";
import { assignTaskNextAction, readTaskResumePacket, writeTaskResumePacket, type TaskResumePacket } from "./task-state.ts";
import { terminalPaneCountsResponse } from "./terminal-snapshot.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { deferred } from "./testing/fragile.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { testHome } from "./testing/test-home.ts";
import { turnStartedByUser, turnStartsByItself } from "./turn-context.ts";
import { turnRegistry as turns } from "./turn-registry.ts";
import { voiceTurn } from "./voice-answer.ts";
import type { CommsSource } from "./webhook-sessions.ts";
import { liveWorkerRuns } from "./worker-panes.ts";

const { keepGoingMarkState } = await vi.importActual<{
  keepGoingMarkState(bot: { keepGoing: ReturnType<KeepGoing["view"]> }): "on" | "paused" | null;
}>("../src/components/KeepGoingMark.tsx");

const botId = "a";
const threadId = "private";
const start = Date.parse("2026-10-12T03:00:00Z");
const minute = 60_000;

afterEach(() => {
  turns.settle("run");
  vi.restoreAllMocks();
});

async function post(body: object, send: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
  let status = 0;
  let data = "";
  try {
    await send(req, { writeHead: (code: number) => { status = code; }, end: (payload: string) => { data = payload; } } as unknown as ServerResponse);
  } catch (cause) {
    return requestError(cause);
  }
  return { status, body: JSON.parse(data) };
}

function chat(status: "active" | "pending" = "pending") {
  const dir = mkdtempSync(join(testHome(), "keep-going-"));
  const bot = { id: botId, threadId, autoApprove: true, paneWakePaused: false };
  const source: CommsSource = { botId, threadId, scope: { role: "owner" } };
  const guestTurn = vi.fn(() => false);
  const rows: Message[] = [];
  const starts: number[] = [];
  const notices: string[] = [];
  const logs: string[] = [];
  let now = start;
  const packet = seedTaskResumePacket({ botId, threadId, text: "Review", messageId: "m", turnsAtWrite: 0, now });
  delete packet.instructionStep;
  packet.plan = [{ step: "Review results", status }];
  assignTaskNextAction(packet, "Review results");
  let record: TaskResumePacket = writeTaskResumePacket(packet, { dir });
  const deps: KeepGoingDeps = {
    now: () => now, file: join(dir, "switch.json"),
    deviceId: () => "this-pc", botThreadId: () => threadId,
    busy: () => Boolean(turns.current(threadId)), queuedSends: () => false, wakesPaused: () => false,
    recent: () => [...rows].reverse(), packet: () => record,
    usage: async () => ({ observedAt: new Date(now).toISOString(), windows: [{ id: "five_hour", usedPercent: 30, resetsAt: null }] }),
    livePanes: async () => 0,
    dispatch: async () => { starts.push(now - start); },
    waiting: (_bot, _thread, need) => { notices.push(need); },
    paused: () => { notices.push("paused"); },
    changed: vi.fn(), log: line => { logs.push(line); },
  };
  let mode = new KeepGoing(deps);
  const wireBot = () => ({ ...bot, keepGoing: mode.view(botId) });
  const broadcast = vi.fn();
  const routes = () => ({
    store: { bot: () => bot }, resumePaneWakes: vi.fn(), keepGoing: mode, wireBot, taskPacketForWrite: () => record, broadcast,
    guestTurn, resolveCommsCaller: () => source,
  });
  return {
    deps, rows, starts, source, guestTurn, bot, logs, notices, broadcast,
    get mode() { return mode; },
    get record() { return record; },
    mark: () => keepGoingMarkState(wireBot()),
    enter(opts: { automationSource?: string; cardContinuation?: boolean; unattended?: boolean; commsDepth?: number; asOwner?: boolean; keepGoingWake?: boolean } = {}) {
      const typed = !opts.unattended && turnStartedByUser(opts);
      turns.start("run", {
        botId, threadId: source.threadId, typed, attended: opts.automationSource !== "schedule" && !opts.unattended,
        owner: opts.commsDepth ? "peer" : "user", depth: opts.commsDepth ?? 0, asOwner: opts.asOwner, keepGoingWake: opts.keepGoingWake,
      });
      mode.turnStarted(botId, source.threadId, typed);
    },
    end(reply = "I read the input.") {
      turns.settle("run");
      record = writeTaskResumePacket(recordTaskCompletion(record, { ok: true, reply, now }), { dir });
    },
    restart() {
      const stamps = shutdownStampsForClose({ bots: [bot], groups: [], packetFor: () => record });
      for (const stamp of stamps) {
        const saved = packetAfterInterruption(record, stamp.reason, { now, turnsAtWrite: record.turnsAtWrite });
        if (saved) writeTaskResumePacket(saved, { dir });
      }
      record = readTaskResumePacket(threadId, { dir })!;
      mode = new KeepGoing(deps);
    },
    toggle(on: boolean) {
      const route = createBotRoutes(routes() as unknown as Parameters<typeof createBotRoutes>[0]);
      return post({ on }, (req, res) => route.setKeepGoing(req, res, ["", botId]));
    },
    tool(on: boolean, start_after?: string) {
      const route = createInternalRoutes(routes() as unknown as Parameters<typeof createInternalRoutes>[0]);
      return post({ fromBotId: botId, fromThreadId: source.threadId, on, start_after }, route.setKeepGoing);
    },
    localStart() {
      const route = createInternalRoutes({ ...routes(), resolveCommsCaller: undefined } as unknown as Parameters<typeof createInternalRoutes>[0]);
      return post({ fromBotId: botId, fromThreadId: threadId, on: true }, route.setKeepGoing);
    },
    async until(elapsed: number) {
      const checks = vi.spyOn(mode, "check");
      for (; now < start + elapsed;) {
        now += 10_000;
        const seen = checks.mock.calls.length;
        mode.tick();
        if (checks.mock.calls.length > seen) await checks.mock.results.at(-1)!.value;
      }
      checks.mockRestore();
      return starts.length;
    },
  };
}

async function enabled(status: "active" | "pending" = "pending") {
  const h = chat(status);
  expect((await h.toggle(true)).status).toBe(200);
  h.enter();
  h.end();
  expect(h.record.plan[0]!.status).toBe(status);
  expect(hasUnfinishedTaskWork(h.record)).toBe(true);
  expect(h.mark()).toBe("on");
  return h;
}

it("honors a three-hour delay from a follow-up turn", async () => {
  const h = chat();
  expect((await h.toggle(true)).status).toBe(200);
  h.enter({ cardContinuation: true });
  expect((await h.tool(true, new Date(start + 180 * minute).toISOString())).status).toBe(200);
  h.end();
  await expect(h.until(179 * minute)).resolves.toBe(0);
  expect(h.mode.rules(botId, threadId)).toBe("");
  await h.until(181 * minute);
  expect(h.starts).toEqual([180 * minute]);
});

it("lets Auto start on a clean private wake", async () => {
  const h = chat();
  expect(h.mode.view(botId)).toBeNull();
  h.mode.turnStarted(botId, threadId, turnStartedByUser({ automationSource: "schedule" }));
  const reply = await h.localStart();
  expect({ reply, on: !!h.mode.view(botId) }).toEqual({ reply: { status: 200, body: { ok: true } }, on: true });
});

it("holds a manual stop during a private Auto wake", async () => {
  const h = chat();
  await h.toggle(true);
  h.mode.turnStarted(botId, threadId, turnStartedByUser({ automationSource: "schedule" }));
  await h.toggle(false);
  await h.localStart();
  expect(h.mode.view(botId)).toBeNull();
});

it.each([
  ["alarm", { automationSource: "schedule", unattended: true, asOwner: true }],
  ["routine", { automationSource: "schedule", asOwner: true }],
  ["helper report", { cardContinuation: true, asOwner: true }],
  ["wake", { cardContinuation: true, unattended: true, keepGoingWake: true }],
] as const)("lets Auto start in its own chat from its own %s", async (_, opts) => {
  const h = chat();
  h.enter(opts);
  expect(autoVerdict(h.bot, "set_keep_going", JSON.stringify({ on: true }), { unattended: !turns.current(threadId)?.attended }).source).toBe("auto-mode");
  expect((await h.tool(true)).status).toBe(200);
  expect(h.mark()).toBe("on");
});

it("refuses Auto when another person's helper or routine woke the bot", async () => {
  const h = chat();
  h.enter({ cardContinuation: true, unattended: true, asOwner: false });
  expect((await h.tool(true)).status).toBe(403);
  expect(h.mode.view(botId)).toBeNull();
});

it.each([true, false])("lets Auto start in a new chat after an earlier task, bot turned off = %s", async off => {
  const h = chat();
  h.mode.enable(botId, "earlier-task", null);
  if (off) h.mode.disable(botId, false);
  h.enter({ automationSource: "schedule", asOwner: true });
  expect(await h.tool(true)).toEqual({ status: 200, body: { ok: true } });
});

it("honors the person's Off in the next chat too", async () => {
  const h = chat();
  h.mode.enable(botId, "earlier-task", null);
  h.mode.disable(botId, true);
  h.enter({ automationSource: "schedule", asOwner: true });
  expect((await h.tool(true)).status).toBe(403);
  expect(h.mode.view(botId)).toBeNull();
});

it.each([{ automationSource: "schedule" }, { cardContinuation: true }])("Ask waits for a fresh typed turn after %o", async opts => {
  const h = chat();
  h.bot.autoApprove = false;
  h.enter(opts);
  const background = await h.tool(true);
  turns.joins(threadId, { text: "Please turn it on" });
  turns.attend(botId, threadId);
  expect(turns.current(threadId)?.attended).toBe(true);
  const steered = await h.tool(true);
  h.end();
  h.enter();
  expect([background.status, steered.status, (await h.tool(true)).status]).toEqual([403, 403, 200]);
});

it.each(["guest", "webhook", "member", "shared", "peer", "group", "other task", "paused", "ended"] as const)("refuses an Auto start from %s", async who => {
  const h = chat();
  if (who === "guest") h.guestTurn.mockReturnValue(true);
  if (who === "webhook") h.source.webhook = true;
  if (who === "member" || who === "shared") h.source.scope = { role: who, room: "group" };
  if (who === "group" || who === "other task") h.source.threadId = who;
  if (who === "paused") h.bot.paneWakePaused = true;
  h.enter(who === "peer" ? { commsDepth: 1 } : who === "webhook" ? {} : { cardContinuation: true });
  if (who === "ended") h.end();
  expect((await h.tool(true)).status).toBe(403);
  expect(h.mark()).toBeNull();
});

it("starts a pending step at the next check after an ordinary turn", async () => {
  const h = await enabled();
  await expect(h.until(minute)).resolves.toBe(0);
  await expect(h.until(31 * minute)).resolves.toBe(1);
  expect(h.starts).toEqual([30 * minute]);
});

it("keeps step content out of wake diagnostics", async () => {
  const h = chat();
  await h.toggle(true);
  expect(await h.mode.check(botId)).toEqual({ dispatched: "Review results" });
  expect(h.logs.join(" ")).not.toContain("Review results");
});

it("continues an unfinished step after a restart", async () => {
  const h = await enabled("active");
  h.restart();
  expect(h.record.flushReason).toBe("shutdown");
  expect(h.record.nextAction).toBe("Review results");
  expect(isRecoveringPacket(h.record)).toBe(true);
  expect(hasUnfinishedTaskWork(h.record)).toBe(true);
  expect(h.record.plan).toEqual([{ step: "Review results", status: "active" }]);
  h.record.blockers = [{ kind: "input", note: "Which folder?" }];
  await expect(h.mode.check(botId)).resolves.toEqual({ skipped: "blockers" });
  h.record.blockers = [];
  h.deps.livePanes = async () => 1;
  await expect(h.mode.check(botId)).resolves.toEqual({ skipped: "workers-running" });
  h.deps.livePanes = async () => 0;
  await expect(h.until(31 * minute)).resolves.toBe(1);
  await expect(h.until(61 * minute)).resolves.toBe(2);
  expect(h.logs).toContainEqual(expect.stringContaining("started"));
  expect(h.mark()).toBe("on");
});

function paneChecks(answer: typeof fetch) {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const host = sliceBetween(source, "async function botLivePanes(", "const workerEngineSignedIn", "pane counts");
  const wiring = sliceBetween(source.slice(source.indexOf("const keepGoing = new KeepGoing(")), "  livePanes:", "  dispatch:", "Agentic Mode");
  const deps = {
    store: { bot: () => ({ threadId }) }, chatPanes, botInRoom: () => false, terminalBridgeAccess: bridge,
    terminalPaneCountsResponse: () => terminalPaneCountsResponse(bridge, answer),
  };
  return evalSlice<{ livePanes: KeepGoingDeps["livePanes"]; open: KeepGoingDeps["livePanes"] }>(deps,
    stripTypeScriptTypes(host) + "\nreturn {" + wiring + "open: botLivePanes};", "pane counts");
}

const bridge = { url: "https://fixture.invalid", token: "test" };

it.each(["script", "idle", "busy", "limit", "finished", "unknown"])("checks a pending step with one %s pane", async state => {
  const h = await enabled();
  const paneId = "98760213-e195-4841-81b6-93500d204f41";
  const label = state === "script" ? "demo" : "review";
  const runs = ["script", "finished", "unknown"].includes(state) ? [] : [{ botId, paneId, label, state, engine: "codex", accountId: "fixture", accountGeneration: 1 }];
  const working = state === "unknown" || state === "script" ? undefined : { [paneId]: state === "busy" };
  const counts = { working, panes: { [botId]: [label] }, sessions: { [botId]: [paneId] }, scripts: { [paneId]: state === "script" } };
  const answer: typeof fetch = async url => Response.json(String(url).includes("account-runs") ? { runs } : counts);
  if (state === "idle") {
    h.rows.push({ id: "note", at: start, kind: "note", role: "bot", text: "[pane review] DONE Check complete", workerSessionId: paneId, queuedReport: { sentAt: start, turnEnded: true } });
    h.enter({ cardContinuation: true });
    h.end("Read the report.");
  }
  expect(await liveWorkerRuns(bridge, { botId }, undefined, answer)).toEqual({ known: true, runs });
  const panes = paneChecks(answer);
  await expect(panes.open(botId)).resolves.toBe(1);
  h.deps.livePanes = panes.livePanes;
  const atThirtyOne = await h.until(31 * minute);
  expect({ atThirtyOne, checks: h.logs }).toEqual(state === "busy" || state === "unknown"
    ? { atThirtyOne: 0, checks: [expect.stringContaining("workers-running")] }
    : { atThirtyOne: 1, checks: [expect.stringContaining("started")] });
});

it.each([{ counts: { a: 1 } }, { counts: { a: 1 }, sessions: {} }, { panes: { a: ["helper"] }, sessions: {} }])("counts an unidentified pane as working with %o", async counts => {
  const h = await enabled();
  h.deps.livePanes = paneChecks(async () => Response.json(counts)).livePanes;
  await expect(h.mode.check(botId)).resolves.toEqual({ skipped: "workers-running" });
  expect(h.starts).toEqual([]);
});

it("honors Off between two tool calls until the next typed turn", async () => {
  const h = chat();
  h.enter();
  expect((await h.tool(true)).status).toBe(200);
  expect((await h.toggle(false)).body.bot.keepGoing).toBeNull();
  const again = await h.tool(true);
  const same = h.mode.view(botId);
  h.end();
  h.enter();
  expect((await h.tool(true)).status).toBe(200);
  expect(same, JSON.stringify(again)).toBeNull();
});

it("keeps the person's Off decision through the rest of that turn", async () => {
  const h = chat();
  h.enter();
  await h.toggle(true);
  expect((await h.toggle(false)).body.bot.keepGoing).toBeNull();
  const tool = await h.tool(true);
  h.end();
  await h.until(31 * minute);
  expect({ accepted: tool.status === 200, mark: h.mark(), count: h.starts.length }).toEqual({ accepted: false, mark: null, count: 0 });
});

it.each([true, false])("remembers who asked the bot to turn off, typed = %s", async typed => {
  const h = chat();
  const wake = { cardContinuation: true, unattended: true, asOwner: true };
  await h.toggle(true);
  h.enter(typed ? {} : wake);
  expect((await h.tool(false)).status).toBe(200);
  h.end();
  h.enter(wake);
  expect((await h.tool(true)).status).toBe(typed ? 403 : 200);
  expect(h.mark()).toBe(typed ? null : "on");
  h.end();
  h.enter();
  expect((await h.tool(true)).status).toBe(200);
});

it("does not let the bot undo a person's Off by turning itself off first", async () => {
  const h = chat();
  h.enter();
  await h.toggle(true);
  await h.toggle(false);
  expect((await h.tool(false)).status).toBe(200);
  expect((await h.tool(true)).status).toBe(403);
  h.end();
  h.restart();
  h.enter({ cardContinuation: true, asOwner: true });
  expect((await h.tool(true)).status).toBe(403);
  h.end();
  h.enter();
  expect((await h.tool(true)).status).toBe(200);
});

it.each([false, true])("reports whether Off was saved, write failed = %s", async failed => {
  const h = chat();
  expect((await h.toggle(true)).status).toBe(200);
  expect(new KeepGoing(h.deps).view(botId)).toEqual({ paused: null });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  if (failed) vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
  const reply = await h.toggle(false);
  const reopened = new KeepGoing(h.deps).view(botId);
  expect(!!reopened).toBe(failed);
  expect(reply.status >= 400 || !!reply.body.error, JSON.stringify({ reply, reopened, log: log.mock.calls[0]?.[0] })).toBe(failed);
});

it.each(["On", "delay", "delayed restart"])("reports a failed save of %s without changing the switch", async action => {
  const h = chat();
  if (action !== "On") await h.toggle(true);
  if (action === "delayed restart") h.mode.pause(botId, "no-progress");
  const before = h.mode.view(botId);
  h.enter();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("disk full"); });
  const reply = action === "On" ? await h.toggle(true) : await h.tool(true, new Date(start + 60 * minute).toISOString());
  expect(reply.status).toBe(409);
  expect(reply.body.error).toBeTruthy();
  expect(h.mode.view(botId)).toEqual(before);
  expect(new KeepGoing(h.deps).view(botId)).toEqual(before);
});

it("never acknowledges Off then restarts from the prior On state after a failed write", async () => {
  const h = await enabled();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const write = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); });
  const response = await h.toggle(false);
  expect(write).toHaveBeenCalledOnce();
  write.mockRestore();
  const savedOff = response.status === 200 && response.body.bot.keepGoing === null;
  h.restart();
  await h.until(31 * minute);
  const result = { status: response.status, savedOff, writeErrors: error.mock.calls.length, afterRestart: h.mark(), starts: h.starts };
  expect(response).toEqual({ status: 409, body: { error: "Agentic Mode is off, but Wink could not save that. Try again before you restart." } });
  expect(!savedOff || (h.mark() === null && h.starts.length === 0), JSON.stringify(result)).toBe(true);
});

it.each(["before", "preparing", "reapproved", "unchanged"])("checks approval before dispatch, %s", async change => {
  const h = chat();
  await h.toggle(true);
  const started = deferred<void>();
  const ready = deferred<void>();
  const defer = () => { started.resolve(); return ready.promise; };
  const events: string[] = [];
  const task = {};
  if (change === "before") h.deps.livePanes = async () => { await defer(); return 0; };
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const begin = sliceBetween(source, "async function startClaimedTurn(", "  const commsDepth = opts?.commsDepth", "dispatch");
  h.deps.dispatch = evalSlice<KeepGoingDeps["dispatch"]>({
    currentTurnTrace: () => null, roomLanes: { free: () => true }, currentTurnEpoch: () => 1, queueMark: () => 0,
    store: { bot: () => h.bot, taskByThread: () => task, activeLeaf: () => undefined },
    hostShutdownStarted: false, isSendCancelled: () => false, engineReady: defer, turnStartedByUser, turnStartsByItself,
    limitWaits: { held: () => false }, botHasLiveTurn: () => false, privateChat: h.deps, threadSyncV2: undefined,
    wokenTurns: new Set(), routineTriggerIsUnattended: () => false, markUnattended() {}, keepGoing: h.mode,
    markChatLatency() {}, dispatchKeys: new Map(), workStarts: new Map(), broadcast: (e: { kind: string }) => events.push(e.kind),
  }, stripTypeScriptTypes(begin + "}") + "\nreturn (id, text, opts, onWake) => startClaimedTurn(id, text, { ...opts, onWake });", "dispatch");
  const done = h.mode.check(botId);
  await Promise.race([started.promise, done]);
  if (change !== "unchanged") await h.toggle(false);
  if (change === "reapproved") await h.toggle(true);
  ready.resolve();
  const result = await done;
  expect(result, h.logs.join(" ")).not.toEqual({ skipped: "dispatch-failed" });
  expect(events, JSON.stringify({ result, switch: h.mode.view(botId) })).toEqual(change === "unchanged" ? ["turn.dispatch"] : []);
});

it.each(["on", "off", "off and on", "superseded"])("checks engine delivery across an update hold with the wake %s", async action => {
  const h = await enabled();
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const part = (from: string, to: string) => sliceBetween(source, from, to, "server/index.ts");
  const config = { engine: { driver: "fake" } };
  const registry = new ProviderRegistry([makeFakeDriver().driver]);
  await registry.load(config);
  const instance = registry.get("engine")!;
  const sends = vi.spyOn(instance.adapter, "sendTurn");
  const held = deferred<void>();
  const release = deferred<void>();
  const task = { resumeCursors: {} };
  const interruptedTurnIds = new Set<string>();
  const turnEpochByBot = new Map<string, number>();
  const empty = () => "";
  const noop = () => {};
  const deps = {
    bot: h.bot, threadId, task, keepGoing: h.mode, turnKey: botId, turnEpochByBot, epoch: 0, hostShutdownStarted: false,
    leaf: "m", queueId: undefined, latencySendId: undefined, isSendCancelled: () => false,
    store: { bot: () => h.bot, taskByThread: () => task, activeLeaf: () => "m" },
    instance, instanceId: "engine", providerReload: new ProviderReload(registry, new EventBus(), config),
    providerUpdates: { pending: () => { held.resolve(); return release.promise; } },
    turnStartedByUser, seed: {}, watchdog: { watch: noop }, interruptedTurnIds, pendingInterruptThreads: new PendingTurnInterrupts(interruptedTurnIds),
    taskOnly: false, privateHelper: false, privateWorkspace: false, reportTurn: false, readOnly: false, webhook: false, lane: false, beside: false,
    foldPeerQueuedSends: () => [], claimMark: 0, taken: [], folded: [], opensHostFiles: () => false,
    resume: false, integrations: {}, chat: { recheck: noop }, commsDepth: 0, notOwnerChats: () => new Set(),
    memoryShareOf: noop, ownTools: false, persona: "", cwd: undefined, projectFolderPrompt: empty, projectNotesPrompt: empty,
    computerKind: undefined, coordinationPrompt: "", credentialPrompt: "", routinePrompt: "", taskStatePrompt: "", reactPrompt: "", showImagePrompt: "",
    fullTools: false, detailedRepliesEnabled: () => false, cfg: {}, ALWAYS_REPLY_INSTRUCTIONS: "", inAGroup: () => false,
    roomLocalBotId: empty, SOLO_RULES: "", accessRules: empty, leanStartup: false, tracePart: (_: string, text: string) => text, mayUseTool: () => false,
    role: "owner", skillInstructions: "", packagePlaybooks: "", harnessPlaybookPrompt: empty, pcGit: { hint: () => false }, tagged: [], joinedLessons: empty,
    finishedNotice: "", model: "fake-1", requestedModel: "fake-1", effort: undefined, graceInputs: {}, summaryGrace: {}, summarySkipped: false,
    codexHistory: false, ownerHandoff: false, handoffFallback: false, logSummaryWait: noop, routineTurnThreads: new Set(), keyModelMoves: new Map(),
    activeMessages: [{ id: "m" }], userMessage: { id: "m" }, holdNotes: undefined, transcript: [], turnTranscript: [], replaysNatively: false,
    memoryText: "", recordText: "", contextInput: {}, durableTaskRecordText: "", modelContextWindow: 100_000, fitRoom, finalPaneDelivery,
    inlineNotes: planPaneDelivery([], new Set(), {}, 100_000), paneNoteIds: [], guestTurnInput, trace: undefined, astra: false,
    nativeReplayPrefix: undefined, ownChat: true, chatForShortening: noop, nativeAt: undefined, untrimmed: [], orderEligible: true, ownWords: false,
    isUnattended: () => true, appMaker: false, runningTurnIdByThread: new Map(), turnCwdByThread: new Map(), wordlessReply: { dispatched: noop },
    mailParts: [], waitClaim: undefined, paneDeliveries: new PaneDeliveries({ markPaneNotesDelivered: vi.fn() }), voiceTurn,
    voiceRequests: { dispatched: noop }, workerTurns: { capture: noop }, session: undefined, handFoldedMail,
  };
  const script = stripTypeScriptTypes([
    part("const adapterTurnByThread =", "function tickTurnClock("),
    part("function currentTurnEpoch(", "function bumpTurnEpoch("),
    part("async function startTurn(botId:", "  if (notesOff.has(botId))").replace("text: string", "turnText: string"),
    "let turnPrompt = turnText;",
    part("const ownsSend = () =>", "await engineReady("),
    part("const startText = (start:", "const systemRecycleText ="),
    part("let systemSeed: ReturnType<typeof systemSeeds.set>", "    try {"),
    part("const started = await dispatchAdapterTurn(threadId, async () =>", "bindInterruptedTurn(threadId, started.turnId, turnKey, epoch);"),
    "return started; }",
    "const wake = {" + part("dispatch: (botId, prompt, options,", "  paused: (") + "};",
  ].join("\n"));
  h.deps.dispatch = evalSlice<KeepGoingDeps["dispatch"]>(deps, script + "\nreturn wake.dispatch;", "wake deps");
  const checking = h.mode.check(botId);
  expect(await Promise.race([held.promise.then(() => "held"), checking.then(() => h.logs)])).toBe("held");
  expect(sends).not.toHaveBeenCalled();
  if (action.startsWith("off")) expect((await h.toggle(false)).body.bot.keepGoing).toBeNull();
  if (action === "off and on") expect((await h.toggle(true)).status).toBe(200);
  if (action === "superseded") turnEpochByBot.set(botId, 1);
  release.resolve();
  const result = await checking;
  const input = sends.mock.calls[0]?.[0];
  const delivered = { mark: h.mark(), sends: sends.mock.calls.length, prompt: input?.text.includes("Review results"), result, logs: h.logs };
  if (action === "on") expect(delivered).toMatchObject({ sends: 1, prompt: true });
  else expect(sends.mock.calls.length, JSON.stringify(delivered)).toBe(0);
});
