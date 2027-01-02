import { workerRuns } from "../src/lib/worker-runs.ts";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, it } from "vitest";

import { mailboxGrant } from "./mailbox.ts";
import { receiveMailboxPost } from "./mailbox-delivery.ts";
import { createMailboxReceipts } from "./mailbox-receipts.ts";
import { chatPanes, createPaneOwners, paneOrigin, paneRoom } from "./pane-owners.ts";
import { closeMessageDb } from "./message-db.ts";
import { roomWorkerDelivery } from "./room-worker.ts";
import { Store } from "./store.ts";
import { bootRowsNow } from "./testing/boot-rows.ts";
import { createWorkerTurns } from "./worker-turn.ts";

it("keeps both launch permissions until their own turn ends", () => {
  const turns = createWorkerTurns();
  const model = { instanceId: "local", driverKind: "codex" };
  turns.capture("b", "private", model, { approval: "auto" });
  turns.capture("b", "room", model, { approval: "ask" });
  expect(turns.resolveWorkerTurn("b", "private")?.approval).toBe("auto");
  expect(turns.resolveWorkerTurn("b", "room")?.approval).toBe("ask");
  expect(turns.resolveWorkerTurn("b")).toBeUndefined();
  turns.settled("room");
  expect(turns.resolveWorkerTurn("b", "room")).toBeUndefined();
  expect(turns.resolveWorkerTurn("b", "private")?.approval).toBe("auto");
});

it("sends a helper's news to the group only while its bot is in it, else to the chat that is open now", () => {
  const turns = createWorkerTurns();
  const model = { instanceId: "local", driverKind: "codex" };
  for (const chat of ["first chat", "group"]) turns.capture("b", chat, model, { approval: "auto" });
  const panes = createPaneOwners({ caller: token => ({ botId: "b", threadId: token }), resolve: turns.resolveWorkerTurn, room: chat => chat });
  panes.claim({ mode: "pane", botId: "b", paneId: "from-first", caller: "first chat", opening: true });
  panes.claim({ mode: "pane", botId: "b", paneId: "from-group", caller: "group", opening: true });
  const groups = new Set(["group"]);
  const inRoom = (bot: string, chat: string) => bot === "b" && groups.has(chat);
  const counts = { counts: { b: 2 }, panes: { b: ["first", "second"] }, sessions: { b: ["from-first", "from-group"] } };

  expect(paneRoom("b", "from-group", inRoom)).toBe("group");
  // a new private chat was opened since
  expect(paneRoom("b", "from-first", inRoom)).toBeUndefined();
  expect(chatPanes(counts, () => "second chat", inRoom)).toEqual({
    counts: { b: 1 }, panes: { b: ["first"] },
    threads: { b: [{ sessionId: "from-first", label: "first" }], "second chat": [{ sessionId: "from-first", label: "first" }], group: [{ sessionId: "from-group", label: "second", botId: "b" }] },
  });
  const activity = { ...counts, working: { "from-first": false, "from-group": true } };
  expect(chatPanes(activity, () => "second chat", inRoom)).toEqual(chatPanes(counts, () => "second chat", inRoom));
  // the group was deleted, or its bot left
  groups.clear();
  expect(paneRoom("b", "from-group", inRoom)).toBeUndefined();
  expect(chatPanes(counts, () => "second chat", inRoom)).toMatchObject({ counts: { b: 2 }, panes: { b: ["first", "second"] } });
  closeMessageDb();
});

it("keeps the launch chat after release while the other turn can take over writing", () => {
  const turns = createWorkerTurns();
  const panes = createPaneOwners({
    caller: threadId => ({ botId: "b", threadId }),
    resolve: turns.resolveWorkerTurn,
    room: id => id === "slot" ? "room" : id,
  });
  const claim = (paneId: string, caller: string) => panes.claim({ mode: "pane", paneId, caller, botId: "b" });
  for (const threadId of ["private", "slot"]) {
    turns.capture("b", threadId, { instanceId: "local", driverKind: "codex" });
    claim(threadId, threadId);
  }
  expect(() => claim("private", "slot")).toThrow("only read");
  expect(() => claim("slot", "private")).toThrow("only read");
  panes.settled("slot");
  claim("slot", "private");
  expect(paneOrigin("b", "slot")).toBe("room");
  expect(paneOrigin("b", "private")).toBe("private");
  expect(paneOrigin("other", "slot")).toBeUndefined();
  panes.claim({ mode: "pane", paneId: "restarted", botId: "b", recoveredFrom: "slot" });
  expect(paneOrigin("b", "restarted")).toBe("room");
  const live = { counts: { b: 2 }, panes: { b: ["same", "same"] }, sessions: { b: ["restarted", "private"] } };
  expect(chatPanes(live, () => "private", (_bot, chat) => chat === "room")).toEqual({
    counts: { b: 1 }, panes: { b: ["same"] },
    threads: { room: [{ sessionId: "restarted", label: "same", botId: "b" }], b: [{ sessionId: "private", label: "same" }], private: [{ sessionId: "private", label: "same" }] },
  });
});

it("returns both helpers to their chats once across a restart", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot();
  const other = store.createBot();
  const room = store.createGroup("Launch", [bot.id, other.id]);
  const turns = createWorkerTurns();
  const panes = createPaneOwners({
    caller: threadId => ({ botId: bot.id, threadId }),
    resolve: turns.resolveWorkerTurn, room: id => id,
  });
  const secret = "a".repeat(48);
  const arrived: string[] = [];
  const receipts = createMailboxReceipts(Promise.resolve([]));
  const reportFrom = async (threadId: string, text: string) => {
    const pane = randomUUID();
    turns.capture(bot.id, threadId, { instanceId: "local", driverKind: "codex" });
    panes.claim({ mode: "pane", opening: true, paneId: pane, botId: bot.id, caller: threadId });
    const body = JSON.stringify({ text, messageId: randomUUID(), kind: "report" });
    for (let copy = 0; copy < 2; copy++) {
      const req = Readable.from([Buffer.from(body)]) as IncomingMessage;
      req.headers = { authorization: `Bearer ${mailboxGrant(secret, pane, bot.id, bot.id)}`, "x-orbit-pane": pane, "x-orbit-bot": bot.id, "x-orbit-teacher": bot.id };
      const response = await receiveMailboxPost(req, {
        secret, store, receipts, origin: "here", thread: scope => paneOrigin(scope.bot, scope.pane),
        roomWorker: (scope, id) => store.groupByThread(id) ? { botId: scope.bot } : undefined,
        label: async () => null, auto: async () => false, attention: async () => {}, reported() {}, refresh() {}, notify() {},
        arrived: (_, source) => arrived.push(source.threadId),
      });
      expect(response.status).toBe(200);
    }
  };
  await Promise.all([reportFrom(room.threadId, "room report"), reportFrom(bot.threadId, "private report")]);
  expect(arrived.sort()).toEqual([room.threadId, bot.threadId].sort());
  closeMessageDb();
  const next = new Store(() => ({ instanceId: "fake", model: "m" }));
  const notes = (threadId: string) => next.activePath(threadId).filter(row => row.kind === "note").map(row => row.text);
  expect(notes(bot.threadId)).toEqual([expect.stringContaining("private report")]);
  expect(notes(room.threadId)).toEqual([expect.stringContaining("room report")]);
  expect.soft(workerRuns(next.activePath(room.threadId)).map(run => run.botId)).toEqual([bot.id]);
  const waiting = () => bootRowsNow([], undefined, undefined, [], undefined, [room.threadId]).roomWakes;
  expect(waiting()).toEqual([{ botId: bot.id, threadId: room.threadId }]);
  const delivery = (id: string) => roomWorkerDelivery(next, room.threadId, next.activePath(room.threadId), id);
  expect(delivery(other.id).text).toEqual([]);
  const report = delivery(bot.id);
  expect(report.text).toHaveLength(1);
  expect(report.text[0]).toContain("room report");
  next.appendMessage(room.threadId, { kind: "note", role: "bot", text: "other ask", roomWorker: { botId: bot.id, ask: "next" } });
  expect(report.delivered()).toBe(true);
  const later = roomWorkerDelivery(next, room.threadId, next.activePath(room.threadId), bot.id, "next");
  expect(later.text).toEqual([expect.stringContaining("other ask")]);
  expect(later.delivered()).toBe(false);
  expect(delivery(bot.id).text).toEqual([]);
  expect(waiting()).toEqual([]);
});
