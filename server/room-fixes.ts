// A room report tied to the worker pane fixing it: "Fix started" when linked, "Fixed in <version>" once an offered update carries the merged work.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { sameName } from "../shared/folders-pane.ts";
import { parsePaneNote } from "../shared/pane-note.ts";
import { writeFileAtomic } from "./atomic.ts";
import { postTargets } from "./group-mentions.ts";
import { committedRoomText, ownerRequest, ROOM_TEXT_MAX, roomPeople } from "./rooms/db.ts";
import type { GuestClient, GuestResult, PostedLines } from "./rooms/guest-client.ts";
import { joinedBotGroups, joinedRoom, type JoinedBotGroup, type JoinedEntry } from "./rooms/joined.ts";
import type { HostedGroup } from "./rooms/asks.ts";
import { linkRoomEntry } from "./rooms/mirror.ts";
import { createPostLooks } from "./rooms/post-look.ts";
import { visitorsSince } from "./rooms/visitors.ts";
import type { BotRecord, GroupRecord, Message, Store } from "./store.ts";
import { APP_REPO } from "./unlanded.ts";

const FILE = "room-fixes.json";
const KEEP = 200;
const TITLE_CHARS = 80;
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BRANCH = /^(?!-)[\w./-]{1,200}$/;
const OID = /^[0-9a-f]{40,64}$/;
const APP_REMOTE = new RegExp(String.raw`github\.com[/:]${APP_REPO}(?:\.git)?\s`, "i");

const fixSchema = z.object({
  botId: z.string(),
  groupId: z.string(),
  sessionId: z.string(),
  title: z.string(),
  lang: z.enum(["en", "ko"]),
  at: z.number(),
  // only a checkout of Wink's repo: the one whose releases the updater offers
  repo: z.string().optional(),
  fixedIn: z.string().optional(),
});
type RoomFix = z.infer<typeof fixSchema>;

export const groupPostSchema = z.object({ group: z.string().trim().min(1), text: z.string().trim().min(1).max(ROOM_TEXT_MAX) }).strict();
const WEBHOOK_GROUP_POST_DENY_NOTE = "Wink: this run was started from outside Wink, so posting to groups with other people is off.";
type GroupPost = z.infer<typeof groupPostSchema>;
export type GroupPostContext = {
  threadId?: string;
  webhook?: boolean;
  /** The posting turn traces back to a webhook. */
  unshared?: boolean;
  /** Only this PC's owner is behind the posting turn. */
  asOwner?: boolean;
  turnRootId?: string;
  onPosted?: (group: GroupRecord, text: string, messageId: string) => string | void;
  signal?: AbortSignal;
};
const mergedSchema = z.array(z.object({ mergedAt: z.string().nullish(), mergeCommit: z.object({ oid: z.string() }).nullish() }));

type RoomFixStore = Pick<Store, "bot" | "bots" | "group" | "groupByThread" | "appendMessage" | "patchMessage" | "patchGroup" | "messagesFor" | "row" | "activePath" | "activePathBack" | "tasks"> & { groups: readonly GroupRecord[] };

export type RoomFixDeps = {
  dataDir: string;
  store: RoomFixStore;
  /** The bot's own pane, read back from the terminal bridge; null for an unknown pane or the main terminal. */
  pane: (botId: string, sessionId: string) => Promise<{ sessionId: string; cwd: string } | null>;
  git: (cwd: string, args: string[]) => Promise<string>;
  gh: (cwd: string, args: string[]) => Promise<string>;
  /** Posts as this PC's bot into a joined room through the guest client; omitted in hosted-only tests. */
  botSend?: (roomId: string, id: string, text: string, syncId?: string, unshared?: boolean, share?: (posted: PostedLines) => void, asOwner?: boolean, threadId?: string) => Promise<GuestResult<JoinedEntry | null>>;
  localBotId?(syncId: string): string | undefined;
  /** The routine this chat is a run of, or is running now. */
  routineOf?: (botId: string, threadId: string) => string | undefined;
  fileClient?: () => Pick<GuestClient, "upload" | "botFiles" | "discard">;
  /** Copies the files a post links as they are now; what each returns puts them behind the links of the line it became. */
  shareHostLinks?(group: HostedGroup, botId: string, threadId: string, text: string): (entryId: string) => void;
  shareMemberLinks?(roomId: string, botId: string, threadId: string, text: string): ((posted: PostedLines) => void) | undefined;
  now?: () => number;
};

export type RoomFixLink = { botId: string; threadId: string; sessionId: string; title: string; room?: string | undefined };

function readFixes(dataDir: string): RoomFix[] {
  try {
    const rows: unknown = JSON.parse(readFileSync(join(dataDir, FILE), "utf8"));
    return Array.isArray(rows) ? rows.flatMap((row) => { const parsed = fixSchema.safeParse(row); return parsed.success ? [parsed.data] : []; }) : [];
  } catch {
    return [];
  }
}

function cleanTitle(value: string): string {
  // oxlint-disable-next-line no-control-regex -- titles come from a model's tool call
  const title = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1).replace(/[\ud800-\udbff]$/, "")}…` : title;
}

function roomFor(store: RoomFixStore, bot: BotRecord, name: string | undefined, threadId?: string): { group: GroupRecord } | { error: string } {
  const mine = store.groups.filter((group) => !group.dm && group.memberIds.includes(bot.id));
  const wanted = name && sameName(name.trim());
  if (wanted) {
    const named = mine.filter((group) => sameName(group.name.trim()) === wanted);
    if (named.length === 1) return { group: named[0]! };
    return { error: named.length ? `Several of your rooms are named "${name}".` : `You have no room named "${name}". Your rooms: ${mine.map((group) => group.name).join(", ") || "none"}.` };
  }
  const here = threadId ? store.groupByThread(threadId) : undefined;
  return here && !here.dm && here.memberIds.includes(bot.id) ? { group: here } : { error: "This turn is not in a room. Pass room: the name of the room the report came from." };
}

export type PostTarget =
  | { kind: "hosted"; group: GroupRecord }
  | { kind: "joined"; room: JoinedBotGroup };

function hasOtherPeople(target: PostTarget): boolean {
  if (target.kind === "hosted") {
    return Boolean(target.group.hosted && (roomPeople(target.group.hosted.roomId).length > 0 || visitorsSince(target.group.hosted.roomId) !== undefined));
  }
  const room = joinedRoom(target.room.roomId);
  return !room?.me.host || (room.state?.people.length ?? 0) > 0 || room.state?.visitors !== undefined;
}

function groupForPost({ store, botSend, localBotId }: RoomFixDeps, bot: BotRecord, name: string): PostTarget | { error: string } {
  const wanted = sameName(name.trim());
  const hosted = store.groups.filter((group) => !group.dm && group.memberIds.includes(bot.id));
  const remote = botSend ? joinedBotGroups(bot.id, localBotId) : [];
  const active: PostTarget[] = [
    ...hosted.map((group): PostTarget => ({ kind: "hosted", group })),
    ...remote.filter((room) => room.status === "joined").map((room): PostTarget => ({ kind: "joined", room })),
  ];
  const label = (target: PostTarget) => (target.kind === "hosted" ? target.group.name : target.room.name);
  const named = active.filter((target) => sameName(label(target).trim()) === wanted);
  if (named.length === 1) return named[0]!;
  if (named.length > 1) return { error: `Several of your groups are named "${name}".` };
  const ended = remote.filter((room) => room.status !== "joined" && sameName(room.name.trim()) === wanted);
  if (ended.length) {
    const why = ended.every((room) => room.status === "removed") ? "this PC was removed from the group" : "this PC left the group";
    return { error: `Can't post in "${ended[0]!.name}": ${why}, so it is read-only.` };
  }
  return { error: `You have no group named "${name}". Your groups: ${active.map(label).join(", ") || "none"}.` };
}

function joinedPostError(name: string, result: Extract<GuestResult<unknown>, { ok: false }>): string {
  if (result.status === 401) return `Can't post in "${name}": this PC was removed from the group, so it is read-only.`;
  if (result.status === 403) return `Can't post in "${name}": the host refused this bot as a member.`;
  if (result.status === 404) return `Can't post in "${name}": the group was removed on its host PC.`;
  if (result.status === 409 && result.error === "this room is read-only") return `Can't post in "${name}": this group is read-only.`;
  return `Couldn't post in "${name}": ${result.error}.`;
}

function postRoomText(store: RoomFixStore, group: GroupRecord, bot: BotRecord, text: string, webhook = false, turnRootId?: string, unshared?: boolean, fromThreadId?: string, requestIds?: string[]) {
  const row = store.appendMessage(group.threadId, { role: "bot", kind: "text", text, ...(webhook && { webhook: true }), ...(fromThreadId !== group.threadId && { posted: true }), from: { botId: bot.id, name: bot.name, color: bot.color } });
  linkRoomEntry(store, group, row, turnRootId, unshared, requestIds);
  store.patchGroup(group.id, { unread: true });
  return row.id;
}

const roomPostId = (store: RoomFixStore, group: GroupRecord, id: string) => store.row(group.threadId, id)?.roomEntryId ?? id;

/** The branch a pane's newest DONE report names, from its `branch=` header field. */
function reportedBranch(messages: readonly Message[], sessionId: string): string | null {
  const pane8 = sessionId.slice(0, 8).toLowerCase();
  for (let index = messages.length - 1; index >= 0; index--) {
    const text = messages[index]!.kind === "note" ? messages[index]!.text : undefined;
    if (!text) continue;
    const note = parsePaneNote(text);
    if (note.pane8 !== pane8 || note.status !== "done") continue;
    const branch = / branch=(\S+)/.exec(text.split("\n", 1)[0]!)?.[1];
    if (branch && branch !== "HEAD" && BRANCH.test(branch)) return branch;
  }
  return null;
}

export function createRoomFixes(deps: RoomFixDeps) {
  const now = deps.now ?? Date.now;
  const fixes = readFixes(deps.dataDir);
  const looks = createPostLooks(deps.dataDir, deps.store, now, deps.routineOf);
  let queue: Promise<void> = Promise.resolve();
  const save = () => {
    // links with nothing left to post go first, so a full file keeps the ones waiting for a release
    while (fixes.length > KEEP) fixes.splice(Math.max(0, fixes.findIndex((fix) => fix.fixedIn || !fix.repo)), 1);
    mkdirSync(deps.dataDir, { recursive: true });
    writeFileAtomic(join(deps.dataDir, FILE), JSON.stringify(fixes, null, 2));
  };
  const post = async (fix: RoomFix, key: "room.fixStarted" | "room.fixedIn", vars: Record<string, string>) => {
    const bot = deps.store.bot(fix.botId);
    const group = deps.store.group(fix.groupId);
    if (!bot || !group || !group.memberIds.includes(bot.id)) return;
    const { catalogs } = await import("../src/lib/i18n-catalog.ts");
    let text: string = catalogs[fix.lang][key];
    for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, () => value);
    return postRoomText(deps.store, group, bot, text);
  };
  const shipped = async (fix: RoomFix, version: string): Promise<boolean> => {
    const bot = deps.store.bot(fix.botId);
    if (!bot || fix.repo !== APP_REPO) return false;
    // a report lands in the task open when it came, which may not be the open one now
    let branch: string | null = null;
    for (const threadId of new Set([bot.threadId, ...deps.store.tasks(bot.id).map((task) => task.threadId)])) {
      branch = reportedBranch(deps.store.activePath(threadId), fix.sessionId);
      if (branch) break;
    }
    if (!branch) return false;
    try {
      const merged = mergedSchema.parse(JSON.parse(await deps.gh(process.cwd(), ["pr", "list", `--repo=${APP_REPO}`, `--head=${branch}`, "--state=merged", "--json=mergedAt,mergeCommit", "--limit=10"])))
        .filter((pr) => Date.parse(pr.mergedAt ?? "") >= fix.at && OID.test(pr.mergeCommit?.oid ?? ""));
      for (const pr of merged) {
        // ahead or identical: the release tag holds the merge commit
        const status = (await deps.gh(process.cwd(), ["api", `repos/${APP_REPO}/compare/${pr.mergeCommit!.oid}...v${version}`, "--jq=.status"]).catch(() => "")).trim();
        if (status === "ahead" || status === "identical") return true;
      }
    } catch {}
    return false;
  };
  const check = async (version: string) => {
    for (const fix of fixes.filter((row) => !row.fixedIn)) {
      if (!(await shipped(fix, version)) || fix.fixedIn) continue;
      fix.fixedIn = version;
      save();
      await post(fix, "room.fixedIn", { version, title: fix.title });
    }
  };
  return {
    async postToGroup(botId: string, input: GroupPost, context?: GroupPostContext): Promise<{ text: string } | { error: string; skipped?: true }> {
      const bot = deps.store.bot(botId);
      if (!bot) return { error: "unknown sender" };
      const text = committedRoomText("bot", input.text);
      if (!text) return { error: "post_to_group needs nonblank text." };
      const target = groupForPost(deps, bot, input.group);
      if ("error" in target) return target;
      if (context?.webhook && (hasOtherPeople(target) || (target.kind === "joined" && target.room.syncId))) {
        const name = target.kind === "hosted" ? target.group.name : target.room.name;
        const threadId = context.threadId ?? bot.threadId;
        const activity: Omit<Message, "id" | "at"> = {
          role: "bot",
          kind: "activity",
          tool: { name: `Skipped while you were away: post_to_group ${name.slice(0, 100)}`, ok: false },
        };
        if (deps.store.groupByThread(threadId)) activity.from = { botId: bot.id, name: bot.name, color: bot.color };
        deps.store.appendMessage(threadId, activity);
        return { error: WEBHOOK_GROUP_POST_DENY_NOTE, skipped: true };
      }
      const look = looks.of(bot.id, context?.threadId ?? bot.threadId, target);
      const unseen = look?.unseen();
      if (unseen) return { text: unseen };
      const shares = !context?.webhook && !context?.unshared;
      const from = context?.threadId ?? bot.threadId;
      if (target.kind === "hosted") {
        const root = context?.threadId === target.group.threadId ? context.turnRootId : undefined;
        const share = shares && target.group.hosted ? deps.shareHostLinks?.(target.group as HostedGroup, bot.id, from, text) : undefined;
        const id = postRoomText(deps.store, target.group, bot, text, context?.webhook, root, context?.unshared, context?.threadId, context?.asOwner && target.group.hosted ? ownerRequest(target.group.hosted.roomId) : undefined);
        const entryId = roomPostId(deps.store, target.group, id);
        share?.(entryId);
        look?.sent(entryId);
        if (context?.threadId && !context.onPosted) postTargets(deps.store, target.group, bot.id, text, true);
        const notice = context?.onPosted?.(target.group, text, id);
        return { text: notice || `Posted in "${target.group.name}".` };
      }
      const { roomId, roomBotId, syncId } = target.room;
      look?.sending(text);
      const share = shares ? deps.shareMemberLinks?.(roomId, bot.id, from, text) : undefined;
      const sent = await deps.botSend!(roomId, roomBotId, text, syncId, context?.unshared, share, context?.asOwner, context?.threadId);
      if (!sent.ok || sent.value) look?.sent(sent.ok ? sent.value?.id : undefined, text);
      if (!sent.ok) return { error: joinedPostError(target.room.name, sent) };
      if (!sent.value) return { text: `Queued for "${target.room.name}": the host is offline right now, so your post waits and goes out automatically when it is back.` };
      return { text: `Posted in "${target.room.name}".` };
    },
    async link(input: RoomFixLink): Promise<{ text: string } | { error: string }> {
      const bot = deps.store.bot(input.botId);
      if (!bot) return { error: "unknown sender" };
      const title = cleanTitle(input.title);
      if (!title) return { error: "link_room_fix needs a title." };
      const found = roomFor(deps.store, bot, input.room, input.threadId);
      if ("error" in found) return found;
      const { group } = found;
      const pane = input.sessionId.trim() ? await deps.pane(bot.id, input.sessionId.trim()) : null;
      if (!pane) return { error: "Unknown pane. Pass the sessionId terminal_spawn returned." };
      const remotes = pane.cwd ? await deps.git(pane.cwd, ["remote", "-v"]).catch(() => "") : "";
      // after the last await, so two calls for one pane cannot both post
      if (fixes.some((fix) => fix.groupId === group.id && fix.sessionId === pane.sessionId)) return { text: `Already linked to "${group.name}".` };
      const fix: RoomFix = { botId: bot.id, groupId: group.id, sessionId: pane.sessionId, title, lang: HANGUL.test(title) ? "ko" : "en", at: now() };
      if (APP_REMOTE.test(remotes)) fix.repo = APP_REPO;
      fixes.push(fix);
      save();
      const posted = await post(fix, "room.fixStarted", { title });
      if (posted) looks.of(bot.id, input.threadId, { kind: "hosted", group })?.sent(roomPostId(deps.store, group, posted));
      if (!fix.repo) return { text: `Posted the fix start in "${group.name}". This pane is not in a checkout of Wink's repo, so no release line will follow.` };
      return { text: `Posted the fix start in "${group.name}". Wink posts the release there once an update offered to the user contains the merged work; never post either line yourself.` };
    },
    /** Updater offers and the running version; a merge alone never counts. */
    released(version: string): Promise<void> {
      if (!VERSION.test(version)) return queue;
      queue = queue.then(() => check(version)).catch(() => {});
      return queue;
    },
    looksSaved: looks.saved,
  };
}

export type RoomFixes = ReturnType<typeof createRoomFixes>;
