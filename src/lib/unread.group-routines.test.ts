import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { expect, it } from "vitest";

import { showToolCallsEnabled } from "../../server/config";
import { routineRunCard, type RoutineRun } from "../../server/routines";
import { turnAddedMessage } from "../../server/turn-reply";
import type { Message } from "../state/store-types";
import { messageVisible } from "./room-transcript";
import { collapsedUnreadCount, groupUnreadCount, unreadReplyCount } from "./unread";

// Use the same lifecycle projection as Sidebar.unread-ring.test.ts, without starting a server.
it.each(["queued", "completed"] as const)("keeps a visible routine failure unread across a %s silent group wake", status => {
  const source = readFileSync(new URL("../../server/index.ts", import.meta.url), "utf8");
  const start = source.indexOf("function routineRunFallbackText(");
  const end = source.indexOf('startupTiming.mark("boot.routines")', start);
  const messages: Message[] = [{ id: "earlier", at: 1, role: "bot", kind: "text", text: "Earlier answer" }];
  const group = { id: "studio", threadId: "room", unread: true, readAt: 0, messages };
  const bot = { id: "alpha", name: "Alpha", color: "blue" };
  const store = {
    routineRunRow: (_thread: string, id: string) => messages.find(m => m.routineRun?.runId === id),
    appendMessage: (_thread: string, row: Message) => {
      const message = { ...row, id: row.routineRun!.runId, at: row.routineRun!.scheduledFor! };
      messages.push(message);
      return message;
    },
    findLast: (_thread: string, test: (message: Message) => boolean) => messages.findLast(test),
    patchRow: (_thread: string, id: string, patch: Partial<Message>) => Object.assign(messages.find(m => m.id === id)!, patch),
    patchGroup: (_id: string, patch: Partial<typeof group>) => Object.assign(group, patch),
  };
  const deliver = new Function("store", "routineSourceOwner", "routineRunCard", "profileSyncSettings", "turnAddedMessage", "showToolCallsEnabled", "cfg",
    stripTypeScriptTypes(source.slice(start, end)) + "\nreturn syncRoutineRunToSource;")(
    store, () => ({ group, bot, threadId: group.threadId }), routineRunCard, { deviceId: "local" }, turnAddedMessage, showToolCallsEnabled, {},
  ) as (run: RoutineRun) => void;
  const check: RoutineRun = {
    id: "check", routineId: "daily", routineName: "Daily check", botId: bot.id, runOn: "maus",
    sourceThreadId: group.threadId, manual: false, createdAt: 10, scheduledFor: 10, startedAt: 10, status: "running",
  };
  deliver(check);
  expect(groupUnreadCount(group)).toBe(1);
  store.patchGroup(group.id, { unread: false, readAt: 20 });
  const wake: RoutineRun = { ...check, id: "wake", routineId: "reminder", scheduledFor: 30, createdAt: 30, startedAt: undefined, wake: true, status: "queued" };
  deliver(wake);
  expect(group.unread).toBe(false);
  deliver({ ...check, status: "failed", error: "The bot did not complete this run", finishedAt: 40 });
  if (status === "completed") {
    deliver({ ...wake, status: "running", startedAt: 50 });
    deliver({ ...wake, status, startedAt: 50, finishedAt: 60 });
  }
  expect(messages.slice(1).map(m => [m.at, m.routineRun?.status, messageVisible(m, false)])).toEqual([
    [10, "failed", true], [30, status, false],
  ]);
  expect(group.unread).toBe(true);
  expect(unreadReplyCount(group.unread, group.readAt, messages)).toBe(1);
  expect.soft(groupUnreadCount(group)).toBe(1);
  expect.soft(collapsedUnreadCount([], [group], "another-chat")).toBe(1);
});
