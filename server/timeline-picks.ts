import { join } from "node:path";

import { coldPickRows } from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { attachedImages, eligibleRow, quotes, userTyping } from "./memory-pass.ts";
import { pickOutcome, type PickOutcome } from "./pick-results.ts";
import { holdSources, replyTurns, sharedSources, validatePickBinding } from "./pick-sources.ts";
import { entryTime, type PickEntry } from "./picks.ts";
import { usesRoomOrder, type BotRecord, type Message, type Store } from "./store.ts";

type Match = { thread: string; message: Message };

const hasPictures = (entry: PickEntry) => Boolean(entry.picture || entry.overPictures.length);
const takesSource = (entry: PickEntry) => Boolean(entry.messageId || hasPictures(entry) || entry.files.length);
const exactTime = (entry: PickEntry) => entry.at ?? (/:\d{2}\.\d{3}(?: \(\d+\))?$/.test(entry.id) ? entryTime(entry) : undefined);
const sourceKey = (thread: string | undefined, id: string) => JSON.stringify([thread, id]);
const minuteOf = (entry: PickEntry) => !entry.binding && !entry.messageId && exactTime(entry) === undefined && /^\d{4}-\d\d-\d\d \d\d:\d\d(?: \(\d+\))?$/.test(entry.id) ? entryTime(entry) : undefined;
const pictureClaim = ({ path, caption }: { path: string; caption?: string }) => caption ? `${path} (${caption})` : path;

type TimelineEntry = PickEntry & PickOutcome & { project?: string };

function sought(entries: PickEntry[], bot: BotRecord, groups: Store["groups"]) {
  const pending = entries.filter((entry) => entry.binding === "unbound" || (!entry.binding && (takesSource(entry) || entry.at !== undefined)));
  const precise = pending.filter((entry) => entry.binding !== "unbound" && exactTime(entry) !== undefined);
  const loose = pending.filter((entry) => minuteOf(entry) !== undefined);
  const times = new Set(precise.map(exactTime));
  const minutes = new Set(loose.map(minuteOf));
  const threads = new Set([...precise, ...loose].flatMap(({ thread }) => thread ? [thread] : []));
  if ([...precise, ...loose].some(({ thread }) => !thread)) {
    threads.add(bot.threadId);
    for (const task of bot.tasks ?? []) threads.add(task.threadId);
    for (const room of groups) {
      if (!room.memberIds.includes(bot.id)) continue;
      threads.add(room.threadId);
      for (const task of room.tasks ?? []) threads.add(task.threadId);
    }
  }
  return { pending, times, minutes, threads };
}

/** The Timeline's picks, their lines read off the server thread in chats nobody has loaded. `newest` brings the last 16, with what they replaced, and `more` unless that is all. */
export async function readTimelinePicks(entries: PickEntry[], bot: BotRecord, store: Pick<Store, "groups" | "groupByThread" | "messagesFor" | "loaded">, newest: boolean) {
  const all = new Set(entries.map(({ id }) => id));
  const heads = entries.filter(({ replacedBy }) => !replacedBy || !all.has(replacedBy)).reverse().sort((a, b) => entryTime(b) - entryTime(a)).slice(0, 16);
  const ids = new Set(heads.map(({ id }) => id));
  for (const { id, replacedBy } of [...entries].reverse()) if (replacedBy && ids.has(replacedBy)) ids.add(id);
  const asked = newest ? entries.filter(({ id, binding }) => ids.has(id) || binding === "verified") : entries; // a saved pick can hold the message another one names
  const { pending, threads } = sought(asked, bot, store.groups);
  const sent = (list: PickEntry[]) => list.map((entry) => exactTime(entry) ?? minuteOf(entry) ?? NaN);
  const read = { times: sent(pending), turns: sent(pending.filter((entry) => entry.questionId || hasPictures(entry))), from: newest && heads.length ? entryTime(heads.at(-1)!) : 0, attachments: join(DATA_DIR, "attachments") };
  const cold = new Map(await Promise.all([...threads].map(async (thread) => [thread, await coldPickRows(store, thread, { ...read, room: usesRoomOrder(store.groupByThread(thread), thread) })] as const)));
  // a write during the read loaded the chat, and its newest rows may not be saved yet
  const held = (thread: string) => store.loaded(thread) ? null : cold.get(thread);
  const picks = timelinePicks(asked, bot, { groups: store.groups, messagesFor: (thread) => held(thread)?.rows ?? store.messagesFor(thread) }, (thread) => held(thread)?.turns);
  return newest ? { entries: picks.filter(({ id }) => ids.has(id)), more: ids.size < all.size || [...cold.values()].some(Boolean), lanes: entries.some((each) => Object.keys(pickOutcome(each)).length > 0) } : { entries: picks };
}

export function timelinePicks(entries: PickEntry[], bot: BotRecord, store: Pick<Store, "groups" | "messagesFor">, turnsOf?: (thread: string) => ReturnType<typeof replyTurns> | undefined): TimelineEntry[] {
  const { pending, times, minutes, threads } = sought(entries, bot, store.groups);
  const byTime = new Map<string, Match | null>();
  const byId = new Map<string, Match | null>();
  const byMinute = new Map<string, Match | null>();
  const add = (map: Map<string, Match | null>, key: string, match: Match) => map.set(key, map.has(key) ? null : match);
  const rows = new Map<string, Message[]>();
  for (const thread of threads) {
    const messages = store.messagesFor(thread);
    rows.set(thread, messages);
    for (const message of messages) {
      const at = message.actedAt ?? message.at;
      const minute = at - (at % 60_000);
      if ((!times.has(at) && !minutes.has(minute)) || !eligibleRow(message)) continue;
      const match = { thread, message };
      if (times.has(at)) {
        add(byTime, sourceKey(thread, String(at)), match);
        add(byTime, sourceKey(undefined, String(at)), match);
        add(byId, sourceKey(thread, message.id), match);
      }
      if (minutes.has(minute)) {
        add(byMinute, sourceKey(thread, String(minute)), match);
        add(byMinute, sourceKey(undefined, String(minute)), match);
      }
    }
  }
  const replies = new Map<string, string[]>();
  const claimed = new Set(entries.flatMap((entry) => entry.binding === "verified" && entry.messageId ? [sourceKey(entry.thread, entry.messageId)] : []));
  const duplicate = new Set<string>();
  const matches = pending.map((entry) => {
    const time = exactTime(entry);
    const minute = minuteOf(entry);
    if (entry.binding === "unbound" || (time === undefined && minute === undefined)) return undefined;
    const match = entry.messageId ? byId.get(sourceKey(entry.thread, entry.messageId))
      : time === undefined ? byMinute.get(sourceKey(entry.thread, String(minute))) : byTime.get(sourceKey(entry.thread, String(time)));
    if (!match || (entry.said !== undefined && !quotes(userTyping(match.message.text ?? ""), entry.said))) return undefined;
    const key = sourceKey(match.thread, match.message.id);
    if (takesSource(entry)) {
      if (claimed.has(key)) duplicate.add(key);
      claimed.add(key);
    }
    if (entry.questionId || hasPictures(entry)) {
      const ids = replies.get(match.thread) ?? [];
      ids.push(match.message.id);
      replies.set(match.thread, ids);
    }
    return match;
  });
  const turns = new Map([...replies].map(([thread, ids]) => [thread, turnsOf?.(thread) ?? replyTurns(rows.get(thread)!, ids, join(DATA_DIR, "attachments"))]));
  for (const [i, entry] of pending.entries()) {
    const match = matches[i];
    const unique = match && (!takesSource(entry) || !duplicate.has(sourceKey(match.thread, match.message.id)));
    const binding = validatePickBinding({
      ...entry, at: exactTime(entry), picture: entry.picture && pictureClaim(entry.picture), overPictures: entry.overPictures.map(pictureClaim),
    }, unique && match ? {
      ...turns.get(match.thread)?.get(match.message.id), id: match.message.id, thread: match.thread,
      at: match.message.actedAt ?? match.message.at, files: entry.files.length ? attachedImages(match.message.text ?? "") : [],
    } : undefined);
    entry.picture = binding?.picture;
    entry.overPictures = binding?.overPictures ?? [];
    entry.files = binding?.files ?? [];
    if (binding) entry.thread = binding.thread;
    else {
      delete entry.at;
      entry.binding = "unbound";
    }
  }
  return soleSources(entries, bot, store.groups);
}

function soleSources(entries: PickEntry[], bot: BotRecord, groups: Store["groups"]): TimelineEntry[] {
  for (const entry of sharedSources(entries)) holdSources(entry);
  for (const entry of entries) {
    if (!entry.extra.length) continue;
    const outcome = pickOutcome(entry);
    if (!outcome.expect && !outcome.actual) continue;
    const task = bot.tasks?.find((each) => each.threadId === entry.thread);
    const room = !task && entry.thread !== bot.threadId ? groups.find((group) => group.threadId === entry.thread || group.tasks?.some((task) => task.threadId === entry.thread)) : undefined;
    const pinned = room?.tasks?.find((task) => task.threadId === entry.thread)?.pinnedCwd;
    const folder = pinned === undefined ? room?.pinnedCwd : pinned;
    const project = room ? (folder === undefined ? room.cwd : folder) ?? bot.cwd : task?.cwd === undefined ? bot.cwd : task.cwd;
    Object.assign(entry, outcome, { project: project ?? "" });
  }
  return entries;
}
