import { existsSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { codexShell } from "./drivers/shell-exit.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";
import { createCommandTries } from "./tries-commands.ts";
import { commandTryChat } from "./tries-room.ts";
import { triesPath, VERIFY_TRIES_DIR } from "./tries.ts";

const SLOT = "room-reply-1";
const store: Pick<Store, "botByThread" | "groupByThread"> = {
  // SAFETY: commandTryChat reads only a bot's id.
  botByThread: (threadId) => (threadId === "own-chat" ? { id: "bot-1" } as BotRecord : null),
  // SAFETY: the hosted-group guard reads only a group's hosted field.
  groupByThread: (threadId) => (threadId === "group-chat" ? {} as GroupRecord : threadId === "hosted-chat" ? { hosted: { roomId: "r1" } } as GroupRecord : undefined),
};
const reply = (threadId: string) => ({ bot: { id: "bot-2" }, threadId });

let n = 0;
const base = (threadId: string) => ({ eventId: `e${++n}`, itemId: `item-${n}`, provider: "codex" as const, threadId, createdAt: new Date(0).toISOString(), turnId: "turn-1", type: "item.completed", itemType: "tool" });
// SAFETY: the tries read only a finished tool item's thread, ids, ok, shell and writes.
const run = (threadId: string, exitCode: number) => ({ ...base(threadId), ok: exitCode === 0, ...codexShell({ type: "commandExecution", command: "pnpm test", exitCode, status: "completed" }) }) as RuntimeEvent;
// SAFETY: as above, for a file edit.
const edit = (threadId: string) => ({ ...base(threadId), ok: true, writes: ["src/a.ts"] }) as RuntimeEvent;
const rows = (bot: string) => existsSync(triesPath(bot)) ? readFileSync(triesPath(bot), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];

async function feed(room: ReturnType<typeof reply> | undefined, threadId: string) {
  const tries = createCommandTries({ context: (id) => {
    const at = commandTryChat(store, id === SLOT ? room : undefined, id);
    return at && { ...at, project: "", model: "m" };
  } });
  for (const each of [run(threadId, 1), edit(threadId), run(threadId, 0)]) tries.event(each);
  await tries.settled();
}

beforeEach(() => removeTestData(VERIFY_TRIES_DIR));

it("saves a group reply's command try under the group's chat for the bot that ran it", async () => {
  expect(commandTryChat(store, reply("group-chat"), SLOT)).toEqual({ bot: "bot-2", chat: "group-chat" });
  await feed(reply("group-chat"), SLOT);
  expect(rows("bot-2").map((row) => [row.bot, row.chat, row.check, row.result])).toEqual([["bot-2", "group-chat", "pnpm test", "HIT"]]);
});

it("keeps a bot's own chat as it was", async () => {
  expect(commandTryChat(store, undefined, "own-chat")).toEqual({ bot: "bot-1", chat: "own-chat" });
  await feed(undefined, "own-chat");
  expect(rows("bot-1").map((row) => [row.chat, row.result])).toEqual([["own-chat", "HIT"]]);
});

it("never saves a try from a hosted group, read by the group's own chat", async () => {
  expect(commandTryChat(store, reply("hosted-chat"), SLOT)).toBeUndefined();
  expect(commandTryChat(store, undefined, "hosted-chat")).toBeUndefined();
  await feed(reply("hosted-chat"), SLOT);
  expect(rows("bot-2")).toEqual([]);
});

it("reads a command try's bot and chat in index.ts from the group reply that ran it", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  expect(source).toContain("commandTryChat(store, roomReplies.get(threadId), threadId)");
});
