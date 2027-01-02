// A bot's own newer posts in a group, shown to its other chats before they post there. PC-local, never synced.
import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import type { PostTarget } from "../room-fixes.ts";
import type { Store } from "../store.ts";
import { noticeText, recentRoomEntries, roomBotEntries, roomSeqBefore } from "./db.ts";
import { joinedBotReplies, joinedCursor, joinedDbFile, joinedSeqBefore, myRoomBots, myRoomBotThreads } from "./joined.ts";

const FILE = "room-post-looks.json";
const KEEP = 500;
const LOOK_MS = 24 * 60 * 60_000;
const LOOK_POSTS = 5;

const lookSchema = z.object({
  chat: z.string(),
  room: z.string(),
  /** Every post up to here was held at the last look; unset before the first. */
  after: z.number().optional(),
  /** Posts past `after` this chat was shown or made. */
  known: z.array(z.string()),
  /** This chat's posts with no id yet: on their way, or waiting for the host. */
  sending: z.array(z.string()),
});
type Look = z.infer<typeof lookSchema>;
type LookStore = Pick<Store, "groupByThread" | "activePathBack" | "tasks">;

function readLooks(dataDir: string): Look[] {
  try {
    return z.array(lookSchema).parse(JSON.parse(readFileSync(join(dataDir, FILE), "utf8")));
  } catch {
    return [];
  }
}

const postText = (text: string, files: ReadonlyArray<{ name: string }> = []) => text || files.map((file) => `[file: ${file.name}]`).join("\n");

/** The bot's posts past both `after` and `since`. `head`: the point up to which no older line can still arrive. */
function ownPosts(store: LookStore, target: PostTarget, botId: string, after: number, since: number) {
  if (target.kind === "joined") {
    // a send's reply can be held ahead of older lines the stream has yet to bring
    const { roomId, roomBotId } = target.room;
    return { posts: joinedBotReplies(roomId, roomBotId, joinedSeqBefore(roomId, after, since)).map((entry) => ({ ...entry, text: postText(entry.text, entry.files) })), head: joinedCursor(roomId) };
  }
  const roomId = target.group.hosted?.roomId;
  if (roomId) return { posts: roomBotEntries(roomId, botId, roomSeqBefore(roomId, after, since)).map((entry) => ({ ...entry, text: postText(entry.text, entry.files) })), head: recentRoomEntries(roomId, 1)[0]?.seq ?? 0 };
  const posts: Array<{ id: string; seq: number; at: number; text: string }> = [];
  let newest: number | undefined;
  for (const row of store.activePathBack(target.group.threadId)) {
    newest ??= row.at;
    if (row.at <= after || row.at < since) break;
    if (row.kind === "text" && row.from?.botId === botId && row.text?.trim()) posts.push({ id: row.id, seq: row.at, at: row.at, text: row.text });
  }
  // one ms back: another line can land in the same millisecond
  return { posts: posts.reverse(), head: (newest ?? 1) - 1 };
}

export function createPostLooks(dataDir: string, store: LookStore, now: () => number, routineOf?: (botId: string, threadId: string) => string | undefined) {
  const looks = readLooks(dataDir);
  let unsaved = false;
  let writing: Promise<void> | undefined;
  const write = async () => {
    const file = join(dataDir, FILE);
    while (unsaved) {
      unsaved = false;
      try {
        await writeFile(`${file}.tmp`, JSON.stringify(looks.slice(-KEEP)));
        await rename(`${file}.tmp`, file);
      } catch {
        // a held file is left for the next save or the close, unless a save came meanwhile
        if (unsaved) continue;
        unsaved = true;
        break;
      }
    }
    writing = undefined;
  };
  /** Resolves once the newest state is on disk, or its write failed. */
  const saved = async () => {
    if (unsaved) writing ??= write();
    await writing;
  };
  const save = () => {
    unsaved = true;
    void saved();
  };
  const routineChat = (botId: string, threadId: string) =>
    Boolean(store.tasks(botId).find((task) => task.threadId === threadId)?.detached) && !(existsSync(joinedDbFile()) && myRoomBotThreads().has(threadId));
  const of = (botId: string, threadId: string, target: PostTarget) => {
    const own = target.kind === "hosted"
      ? store.groupByThread(threadId)?.id === target.group.id
      : myRoomBots(target.room.roomId).some((bot) => bot.botId === botId && bot.threadId === threadId);
    if (own) return null;
    const room = target.kind === "joined" ? target.room.roomId : target.group.hosted?.roomId ?? target.group.id;
    const name = target.kind === "joined" ? target.room.name : target.group.name;
    const routine = routineOf?.(botId, threadId);
    // what either this chat or an earlier run of its routine saw is seen
    const mine = [threadId, ...(routine ? [routine] : [])].map((writer) => {
      const chat = `${botId} ${writer}`;
      const at = looks.findIndex((look) => look.chat === chat && look.room === room);
      const look: Look = at < 0 ? { chat, room, known: [], sending: [] } : looks.splice(at, 1)[0]!;
      looks.push(look);
      return look;
    });
    const arrived = (text: string) => mine.filter((look) => {
      const index = look.sending.indexOf(text);
      if (index >= 0) look.sending.splice(index, 1);
      return index >= 0;
    }).length > 0;
    return {
      unseen(): string | null {
        const since = now() - LOOK_MS;
        // a queued post can have arrived long before this look
        const { posts, head } = ownPosts(store, target, botId, Math.max(...mine.map((look) => look.after ?? 0)), mine.some((look) => look.sending.length) ? 0 : since);
        let unseen = posts.filter((post) => !mine.some((look) => look.known.includes(post.id)) && !arrived(post.text) && post.at >= since);
        // a routine's first run has no earlier run to count from
        if (mine.every((look) => look.after === undefined) && routineChat(botId, threadId)) unseen = [];
        for (const look of mine) {
          look.after = head;
          look.known = posts.filter((post) => post.seq > head).map((post) => post.id);
        }
        save();
        if (!unseen.length) return null;
        const shown = unseen.slice(-LOOK_POSTS).map((post) => ({ ...post, short: noticeText(post.text) }));
        const older = unseen.length - shown.length;
        const cut = shown.filter((post) => post.short !== post.text).length;
        return [
          `Nothing was posted in "${noticeText(name)}" yet. You already posted there, and this chat had not seen it:`,
          ...shown.map((post) => `[${new Date(post.at).toISOString().slice(0, 19).replace("T", " ")} UTC]\n${post.short}`),
          ...(older || cut ? [`Older posts left out: ${older}. Posts cut short: ${cut}. search_my_chats finds more of what was said there.`] : []),
          "To post your text, as it is or changed, call post_to_group again. If it is no longer needed, drop it.",
        ].join("\n\n");
      },
      sending(text: string): void {
        for (const look of mine) look.sending.push(text);
        save();
      },
      /** No id: the post failed. */
      sent(id?: string, text?: string): void {
        if (text !== undefined) arrived(text);
        if (id) for (const look of mine) look.known.push(id);
        save();
      },
    };
  };
  return { of, saved };
}
