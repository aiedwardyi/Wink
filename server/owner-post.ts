// post_to_owner: a bot in a group leaves one message in its own 1:1. One that comes while the bot is
// writing there waits in the message database until that reply ends.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { json, readBody } from "./http-helpers.ts";
import { hasTable, makeTable } from "./lazy-table.ts";
import { messageDatabase } from "./message-db.ts";
import { ownerHome, writeOwnerPost } from "./one-mind.ts";
import { ROOM_TEXT_MAX } from "./rooms/db.ts";
import { joinedBotGroups, joinedRoom, joinedRooms, myRoomBots } from "./rooms/joined.ts";
import type { BotRecord, Store } from "./store.ts";

const bodySchema = z.object({ text: z.string().trim().min(1).max(ROOM_TEXT_MAX) }).strict();
const postSchema = z.object({ botId: z.string(), group: z.object({ id: z.string(), name: z.string() }), text: z.string() });
export type OwnerPost = z.infer<typeof postSchema>;

/** In the system text of a bot that is in a group: the tools alone never say that both chats are one bot's. */
export const ONE_BOT_RULE =
  " You are one bot in your owner's 1:1 and in your groups. In a group, use these when you have them: search_my_chats finds earlier 1:1 talk the task needs, post_to_owner leaves your owner a message in the 1:1, like when someone says to tell them. In the 1:1, search_my_chats also finds what was said in your groups, and post_to_group writes in a group when your owner asks or the task needs it.";

/** Changes only as the bot joins its first group or leaves its last: the text a session starts with stays the same between. */
export function inAGroup(store: Pick<Store, "groups">, botId: string, localBotId?: (syncId: string) => string | undefined): boolean {
  return store.groups.some((group) => !group.dm && group.memberIds.includes(botId)) || joinedBotGroups(botId, localBotId).some((room) => room.status === "joined");
}

const ready = new WeakSet<DatabaseSync>();

export function createOwnerPosts(deps: { store: Pick<Store, "bot" | "appendTogether" | "createTask" | "patchBot" | "onChange">; sideThreads: () => ReadonlySet<string>; writing: (bot: BotRecord, threadId: string) => boolean; notify?: (bot: BotRecord, threadId: string, text: string) => void }) {
  const { store } = deps;
  const table = () => {
    const database = messageDatabase();
    if (!ready.has(database)) ready.add(makeTable(database, "owner_posts", "id INTEGER PRIMARY KEY, bot TEXT NOT NULL, post TEXT NOT NULL"));
    return database;
  };
  store.onChange((change) => {
    if (change.type === "bot.deleted" && hasTable(messageDatabase(), "owner_posts")) messageDatabase().prepare("DELETE FROM owner_posts WHERE bot = ?").run(change.botId);
  });
  const show = (id: number, saved: string) => {
    const post = postSchema.parse(JSON.parse(saved));
    const bot = store.bot(post.botId);
    if (!bot) return;
    const home = ownerHome(bot, deps.sideThreads());
    if (home && deps.writing(bot, home)) return;
    const threadId = home ?? store.createTask(bot.id, undefined, false)!.threadId;
    writeOwnerPost(store, threadId, post.group, post.text, () => {
      messageDatabase().prepare("DELETE FROM owner_posts WHERE id = ?").run(id);
    });
    deps.notify?.(bot, threadId, `${post.group.name}: ${post.text}`);
    store.patchBot(bot.id, { unread: true });
  };
  /** One that fails stays saved, and never stops the rest or the caller. */
  const deliver = () => {
    try {
      const database = messageDatabase();
      if (!ready.has(database) && !hasTable(database, "owner_posts")) return;
      // one row at a time: a store write can call back into this
      const next = database.prepare("SELECT id, post FROM owner_posts WHERE id > ? ORDER BY id LIMIT 1");
      for (let last = 0; ;) {
        // SAFETY: This projection selects the row id and the NOT NULL post TEXT.
        const row = next.get(last) as { id: number; post: string } | undefined;
        if (!row) return;
        last = row.id;
        try {
          show(row.id, row.post);
        } catch (error) {
          console.warn("[owner-post] a held message failed", error);
        }
      }
    } catch (error) {
      console.warn("[owner-post] held messages could not be read", error);
    }
  };
  return {
    deliver,
    /** False while it waits for the reply being written there. */
    post(post: OwnerPost): boolean {
      const { lastInsertRowid } = table().prepare("INSERT INTO owner_posts (bot, post) VALUES (?, ?)").run(post.botId, JSON.stringify(post));
      deliver();
      try {
        return !messageDatabase().prepare("SELECT 1 FROM owner_posts WHERE id = ?").get(lastInsertRowid);
      } catch {
        return false; // it is kept or shown by now: an error here would make the bot send it again
      }
    },
  };
}

/** The group a bot's turn runs in, here or on another PC; undefined in its 1:1. */
export function turnGroup(store: Pick<Store, "groupByThread">, botId: string, threadId: string): OwnerPost["group"] | undefined {
  const group = store.groupByThread(threadId);
  if (group) return group.memberIds.includes(botId) ? { id: group.id, name: group.name } : undefined;
  const seat = joinedRooms().find(({ roomId }) => myRoomBots(roomId).some((bot) => bot.botId === botId && bot.threadId === threadId));
  const room = seat && joinedRoom(seat.roomId);
  return room?.status === "joined" && room.state ? { id: seat!.roomId, name: room.state.roomName } : undefined;
}

export async function postToOwnerRoute(req: IncomingMessage, res: ServerResponse, deps: {
  caller(header: string | string[] | undefined): { botId: string; threadId: string; webhook?: boolean } | undefined;
  group(botId: string, threadId: string): OwnerPost["group"] | undefined;
  readOnly(botId: string, threadId: string): boolean;
  post(post: OwnerPost): boolean;
}): Promise<void> {
  const source = deps.caller(req.headers.authorization);
  if (!source) return json(res, 403, { error: "unknown sender" });
  const body = bodySchema.safeParse(await readBody(req));
  if (source.webhook) return json(res, 403, { error: "Wink: this run was started from outside Wink, so leaving the owner a message is off." });
  const group = deps.group(source.botId, source.threadId);
  if (!group) return json(res, 403, { error: "post_to_owner is for groups. This chat is not one, so just say it here." });
  if (deps.readOnly(source.botId, source.threadId)) return json(res, 403, { error: "This is a read-only turn, so it can't leave the owner a message." });
  if (!body.success) return json(res, 400, { error: `post_to_owner needs text up to ${ROOM_TEXT_MAX} characters.` });
  const shown = deps.post({ botId: source.botId, group, text: body.data.text });
  return json(res, 200, { text: shown ? "Left in your 1:1." : "Saved. It shows in your 1:1 as soon as your reply there ends." });
}
