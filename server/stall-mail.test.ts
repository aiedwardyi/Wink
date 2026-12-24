import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { handFoldedMail, handMail, mailForTurn, settleMail } from "./mail.ts";
import { PANE_WAKE_DEBOUNCE_MS, PaneWakeScheduler } from "./pane-wake.ts";
import { stallErrorActivity } from "./room-error-attribution.ts";
import { Store } from "./store.ts";
import { TurnRegistry } from "./turn-registry.ts";
import { removeTestData } from "./testing/test-home.ts";
import { VoiceRequests } from "./voice-outcome.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);

function find(node: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node | undefined {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}

const onStall = find(parsed, (node) => ts.isPropertyAssignment(node) && node.name.getText(parsed) === "onStall") as ts.PropertyAssignment;
const javascript = ts.transpileModule(`const onStall = ${onStall.initializer.getText(parsed)};`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;

beforeEach(() => {
  removeTestData(DATA_DIR);
  vi.useFakeTimers();
});

afterEach(() => vi.useRealTimers());

it.each(["next message", "account recovery"])("keeps a stalled reply unread until the %s", async resume => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const bot = store.createBot();
  const turnRegistry = new TurnRegistry();
  turnRegistry.start("stalled", { botId: bot.id, threadId: bot.threadId, owner: "user", depth: 0 });
  const row = store.appendMessage(bot.threadId, { role: "bot", kind: "activity", text: "@Bot, which branch?", comm: { groupId: "dm", withBotId: "peer", withName: "Peer", withColor: "blue", peer: "reply", taskId: "task", mailKey: `task:reply:${bot.threadId}`, wake: true, state: "done" } });
  handMail(store, bot.threadId, "task", "stalled", "request");
  const wake = vi.fn();
  const paneWake = new PaneWakeScheduler({ enabled: () => true, busy: () => false, hasNotes: () => mailForTurn(store, bot.threadId).length > 0, account: () => "main", wake });
  const noteArrived = vi.spyOn(paneWake, "noteArrived");
  const deps = {
    roomReplies: { get: () => undefined }, repeats: { settle() {} }, voiceRequests: new VoiceRequests(() => {}), settlePendingToolMessages() {}, store, routineTurnThreads: new Set(), taskPacketForWrite: () => null,
    persistTaskPacket() {}, recordTaskCompletion() {}, registry: { get: () => null }, botAccounts: { instance: () => null }, TURN_STALL_MS: 600_000, stallErrorActivity,
    finalizeDelegationWatch() {}, turnRegistry, importGate: { stop() {} }, turnUsage: new Map(), roomStallCompletions: { stall() {} }, providerReload: { settled() {} },
    settleMail, paneWake, groupSpeakers: new Map(), stopScreenPoller() {}, activeVpsThreads: new Map(),
    drainQueuedSends() {}, drainConnectorResumes() {}, drainSecretResumes() {},
    turnDispatchedAt: new Map([[bot.threadId, 1]]), watchdog: { watching: () => false },
    summaryBuild: { onSettled() {} }, workerTurns: { capture() {}, settled() {} },
    usageBoard: { turnSettled() {} }, roomLanes: { settle() {} }, crossChatPause: { endTurn() {} }, onRoomLane: () => false, paneOwners: { settled() {} },
  };
  new Function(...Object.keys(deps), `${javascript}\nreturn onStall;`)(...Object.values(deps))({ botId: bot.id, threadId: bot.threadId });
  await vi.advanceTimersByTimeAsync(6_000);
  expect(mailForTurn(store, bot.threadId).map((part) => part.id)).toEqual([row.id]);
  expect(noteArrived).not.toHaveBeenCalled();
  expect(turnRegistry.get("stalled")).toBeUndefined();
  if (resume === "account recovery") {
    paneWake.noteArrived(bot.id, bot.threadId);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    paneWake.dispatchFailed(bot.id, bot.threadId, "auth_required");
    expect(wake).toHaveBeenCalledOnce();
    paneWake.accountReady("main");
    expect(wake).toHaveBeenCalledTimes(2);
  } else {
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Continue" });
    expect(wake).not.toHaveBeenCalled();
  }
  handFoldedMail(store, bot.threadId, mailForTurn(store, bot.threadId), [], "next")(true);
  expect(store.row(bot.threadId, row.id)?.comm?.read).toMatchObject({ state: "read", turnId: "next" });
  expect(mailForTurn(store, bot.threadId)).toEqual([]);
});
