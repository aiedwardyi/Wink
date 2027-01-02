// Every message into a team room: the host's through the normal send route,
// a person's through the door. The host's line is only committed here: the
// normal group turn answers it. A person's wakes the bots the host's would, each with an ask.
import { createHash, randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";

import { botChain, CHAIN_LINES, handoffTargets, republishWhenLapsed, tagsAgain, tookHandoff, type ChainLapses } from "../../shared/bot-chain.ts";
import type { AskEnd, AskWhy } from "../../shared/ask-end.ts";
import { pickedList } from "../../shared/chat-options.ts";
import { isAskUserCard, plainAnswer, scanQuestion } from "../../shared/open-question.ts";
import { fromMember, LOCAL_TAG, roomMentionsHost, typedText, unwrapPastes, type BoxFile } from "../../shared/room-routing.ts";
import { isVisitor } from "../../shared/visitors.ts";
import { settledAsk } from "../ask-user.ts";
import { pickedLocalFile, sharableLocalFile } from "../attachments.ts";
import { groupResponders } from "../group-responders.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { alertAuthor, alertWhenUnread, roomLineText, type RoomAlert } from "./alerts.ts";
import { broadcastDoorEntry, broadcastDoorStop, endTeamTurns, teamBotTurns, teamBotsWorking } from "./door-streams.ts";
import { appendRoomEntry, checkRoomText, committedRoomText, ownerRequest, recentRoomEntries, recentTeamEntries, roomBotEntries, roomById, roomEntry, RoomError, roomHostSeats, roomPeople, roomsDatabase, roomStops, stopRoom, type RoomAuthor, type RoomEntry, type RoomPerson } from "./db.ts";
import { copyRoomFile, discardUnpostedRoomFile, ownRoomFiles, roomFile } from "./files.ts";
import { mirrorRoomEntry, writeRoomEntry, type LocalRow } from "./mirror.ts";
import { peopleOnlyRoom } from "./people-only.ts";
import { askById, askedOn, beginEnd, createAsk, keepClaim, roomAskDeps, roomAsks, runAsk, type HostedGroup } from "./asks.ts";
import { teamBots, type TeamBot } from "./team-bots.ts";
import { chainHalted } from "./turn-root.ts";

export type RoomSender = { kind: "host" } | { kind: "person"; id: string };

/** This run's start: a handoff line from before it is no longer pending. */
const BOOT = Date.now();
const lapses: ChainLapses = new Map();
/** Tags in lines teammates' bots posted while they work: each waits for its writer's answer, which gets first claim. */
const early = new Map<string, { roomId: string; entry: RoomEntry }>();
const alerts = new Map<string, RoomAlert>();

const groupBots = (group: HostedGroup) => group.memberIds.flatMap((id) => {
  const bot = roomAskDeps().store.bot(id);
  return bot && !bot.hidden ? [bot] : [];
});

export function hostedSend(group: HostedGroup, sender: RoomSender, text: string, replyToId?: string, sendId?: string, fileIds: readonly string[] = [], local?: LocalRow, typed?: string, picked: readonly string[] = [], questionId?: string, delivery?: { id: string; claimed: string[]; recover?: RoomEntry | null }, mentionAt?: number[]) {
  const { store, hostName } = roomAskDeps();
  const roomId = group.hosted.roomId;
  const people = roomPeople(roomId, true);
  const person = sender.kind === "person" ? people.find((candidate) => candidate.id === sender.id) : undefined;
  if (sender.kind === "person" && !person) throw new RoomError(404, "you're not in this room");
  const author: RoomAuthor = person && !person.host ? { kind: "person", id: person.id, name: person.name } : { kind: "host", id: "host", name: hostName() };
  const quoted = replyToId === undefined ? null : roomEntry(roomId, replyToId);
  if (replyToId !== undefined && !quoted) throw new RoomError(404, "no such message in this room");
  const files = fileIds.length ? ownRoomFiles(roomId, person?.id ?? "host", fileIds) : [];
  const members = peopleOnlyRoom(roomId) ? [] : group.memberIds.flatMap((id) => store.bot(id) ?? []);
  // the owner's words for one question, named by the PC they typed them on
  const rows = person?.host && questionId !== undefined ? store.messagesFor(group.threadId) : undefined;
  const asked = rows?.find((row) => row.id === questionId && isAskUserCard(row));
  if (rows && (!asked || settledAsk(rows, asked.id))) throw new RoomError(409, "question already settled");
  const answerer = asked && members.find((bot) => bot.id === asked.from?.botId && !bot.hidden);
  if (asked && !answerer) throw new RoomError(409, "the member who asked this question is unavailable");
  // one of the choices a bot offered goes to that bot alone, also when its words hold a tag
  const line = (entry: RoomEntry) => ({ ...entry, role: entry.author.kind === "bot" ? "bot" : "user" });
  const list = person && !asked ? pickedList(recentTeamEntries(roomId, CHAIN_LINES).map(line), text, picked.length > 0, quoted && line(quoted)) : undefined;
  const offerer = list && (list.author.owner || members.some((bot) => bot.id === list.author.id && !bot.hidden)) ? list.author : undefined;
  if (offerer || asked) typed = "";
  // a teammate's bot is found by the quote
  const quote = quoted ?? (offerer?.owner ? list! : null);
  // the owner's typed line answers the open question, as it does on the host
  const asker = person?.host ? scanQuestion(store.messagesFor(group.threadId))?.from?.botId : undefined;
  const openAsker = members.some((bot) => bot.id === asker && !bot.hidden) ? asker : undefined;
  let saved = delivery?.recover?.responderIds ?? local?.responderIds;
  if (person && saved && !delivery?.recover) {
    const active = new Set([...members.filter((bot) => !bot.hidden), ...teamBots(roomId)].map((bot) => bot.id));
    saved = [...new Set(saved)].filter((id) => active.has(id));
  }
  const responderIds = saved ?? [];
  if (!saved) {
    if (answerer || offerer) responderIds.push((answerer ?? offerer)!.id);
    else groupResponders(group, person ? committedRoomText("person", text) : typed ?? text, members,
      openAsker ? { kind: "member", botId: openAsker } : group.defaultResponder, quote ?? undefined, local?.mentionIds ?? picked, hostName(), responderIds, mentionAt);
  }
  const bots = person ? responderIds.filter((id) => members.some((bot) => bot.id === id && !bot.hidden)) : [];
  if (person && picked.length && !asked && !offerer) local = { ...local, mentionIds: [...picked] };
  const ended = author.kind === "host" && liveBotChain(group) > 0;
  if (person && !bots.length && isVisitor(quoted?.author)) local = { ...local, toVisitor: true };
  const prior = delivery?.recover && store.findLast(group.threadId, (row) => row.roomEntryId === delivery.id);
  const botIds = bots.filter((id) => !delivery || !delivery.claimed.includes(id) && (!prior || !askedOn(roomId, id, delivery.id)));
  const { entry, message } = delivery?.recover
    ? { entry: delivery.recover, message: prior ?? mirrorRoomEntry(store, roomId, group.threadId, delivery.recover, sendId) }
    : writeRoomEntry(store, group, { id: delivery?.id, author, text, responderIds, ...(person?.host ? { seat: person.id } : {}), ...(quote ? { replyToId: quote.id } : {}), ...(files.length ? { files } : {}), ...(typed === undefined ? {} : { typed }) }, sendId, asked ? { ...local, answersCard: asked.id } : local, person ? botIds : undefined);
  // the host's line ends a handoff; republish the group so its strip clears
  if (ended) store.patchGroup(group.id, {});
  if (person && !person.host) markPersonLine(group, entry);
  if (!person) return { entry, message, ask: null, asks: [] };
  const asks = askForPost(group, person.id, entry, quote, botIds);
  roomsDatabase().prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entry.id);
  const live = asks.flatMap((ask) => askById(ask.id) ?? []);
  return { entry, message, ask: live[0] ?? null, asks: live };
}

function askForPost(group: HostedGroup, personId: string, entry: RoomEntry, quote: RoomEntry | null, botIds: string[], dispatch = true) {
  const { roomId } = group.hosted;
  const asks = botIds.map((botId) => createAsk({
    roomId,
    threadId: group.threadId,
    botId,
    asker: { kind: "person", id: personId },
    entryId: entry.id,
    ...(quote ? { quoteId: quote.id } : {}),
    grant: "work",
    clean: cleanQuote(quote),
  }));
  if (dispatch) for (const ask of asks) runAsk(ask);
  return asks;
}

// The boot sweep dispatches every queued ask, including ones already saved before the cut.
export function restorePostAsks(group: GroupRecord, entry: RoomEntry, bots: string[]) {
  if (!group.hosted) return [];
  const { roomId } = group.hosted;
  const personId = entry.seat ?? entry.author.owner ?? entry.author.id;
  const present = roomPeople(roomId, true).some((p) => p.id === personId);
  const waiting = entry.author.kind === "bot" && entry.author.owner && !entry.replyToId;
  if ((!present && !waiting) || peopleOnlyRoom(roomId) || chainStopped(roomId, entry)) return [];
  let missing = bots.filter((id) => (waiting || group.memberIds.includes(id)) && !askedOn(roomId, id, entry.id));
  const quote = entry.replyToId ? roomEntry(roomId, entry.replyToId) : null;
  if (entry.author.kind === "bot" && quote) {
    const lines = roomBotEntries(roomId, entry.author.id, quote.seq);
    const roster = [...groupBots({ ...group, hosted: group.hosted }), ...teamBots(roomId)];
    const people = [roomAskDeps().hostName(), ...roomPeople(roomId).map(p => p.name)];
    missing = missing.filter(id => !tookHandoff(entry, lines, id, roster, people, line => askedOn(roomId, id, line.id)));
  }
  const asks = askForPost({ ...group, hosted: group.hosted }, personId, entry, quote, missing, false);
  return asks.filter((ask) => {
    if (present && group.memberIds.includes(ask.botId)) return true;
    beginEnd(ask.id, "cancelled");
    return false;
  });
}

export function unfinishedPost(group: HostedGroup, person: RoomPerson, sendId: string) {
  const { roomId } = group.hosted;
  const db = roomsDatabase();
  const row = db.prepare("SELECT entry_id, body FROM unfinished_posts WHERE room_id = ? AND person_id = ? AND send_id = ?").get(roomId, person.id, sendId);
  const entry = row && roomEntry(roomId, String(row.entry_id));
  if (!row || !entry) return;
  return { entry, finish(mirrored: boolean) {
    const { bots, local } = JSON.parse(String(row.body)) as { bots: string[]; local?: LocalRow };
    if (!mirrored) {
      mirrorRoomEntry(roomAskDeps().store, roomId, group.threadId, entry, sendId, local);
      if (!person.host) markPersonLine(group, entry);
    }
    const quote = entry.replyToId ? roomEntry(roomId, entry.replyToId) : null;
    if (!peopleOnlyRoom(roomId) && !chainStopped(roomId, entry)) {
      askForPost(group, person.id, entry, quote, bots.filter((id) => group.memberIds.includes(id) && !askedOn(roomId, id, entry.id)));
    }
    db.prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entry.id);
  } };
}

export function markPersonLine(group: HostedGroup, entry: RoomEntry, ping = true): void {
  const { store, alert } = roomAskDeps();
  store.patchGroup(group.id, { unread: true });
  const line = { chat: group.id, threadId: group.threadId, room: group.name, ...alertAuthor(entry.author), text: roomLineText(entry.text, entry.files) };
  if (ping) alertWhenUnread(line, () => store.group(group.id)?.unread === true, alert, undefined, alerts);
}

function hostMentioned(group: HostedGroup, entry: RoomEntry): boolean {
  const roomId = group.hosted.roomId;
  return roomHostSeats(roomId).length > 0 && roomMentionsHost(entry.text, roomAskDeps().hostName(),
    [...roomPeople(roomId), ...groupBots(group), ...teamBots(roomId)].map((member) => member.name));
}

export function alertHostMention(group: HostedGroup, entry: RoomEntry): void {
  if (hostMentioned(group, entry)) markPersonLine(group, entry);
}

function waitingBots(entryId: string): string[] {
  const row = roomsDatabase().prepare("SELECT body FROM unfinished_posts WHERE entry_id = ?").get(entryId);
  return row ? JSON.parse(String(row.body)).bots : [];
}

function finishPost(entryId: string): void {
  roomsDatabase().prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(entryId);
  early.delete(entryId);
}

/** Room Stop ends a bot chain here and on every joined PC. */
export function stopBotChain(roomId: string, by?: string): void {
  const seq = recentRoomEntries(roomId, 1)[0]?.seq ?? 0;
  try {
    stopRoom(roomId, seq, by);
    for (const tag of early.values()) {
      if (tag.roomId === roomId && chainHalted(tag.entry, { seq, by }, id => roomEntry(roomId, id))) finishPost(tag.entry.id);
    }
  } finally {
    broadcastDoorStop(roomId, seq, by);
    endTeamTurns(roomId, (_, askId) => {
      const ask = askId && roomEntry(roomId, askId);
      return Boolean(ask && chainHalted(ask, { seq, by }, id => roomEntry(roomId, id)));
    });
  }
}

export const chainStopped = (roomId: string, line: RoomEntry) => roomStops(roomId).some(stop => chainHalted(line, stop, (id) => roomEntry(roomId, id)));

/** Bot lines in the room's live handoff, for the strip; 0 when none is live or Stop ended it. */
export function liveBotChain(group: HostedGroup): number {
  const roomId = group.hosted.roomId;
  try {
    const { store, hostName, replying } = roomAskDeps();
    const beside = replying?.(group.threadId) ?? [];
    const lines = recentTeamEntries(roomId, CHAIN_LINES);
    const last = lines.at(-1);
    if (last && chainStopped(roomId, last)) return 0;
    const hostBots = groupBots(group);
    const working = (botId: string) => {
      // a teammate's bot works on its owner's PC
      if (!hostBots.some((bot) => bot.id === botId)) return null;
      if (group.busyBotId === botId || beside.some((run) => run.id === botId) || roomAsks(roomId, ["queued", "running"]).some((ask) => ask.botId === botId)) return true;
      // a host bot's @ starts its hop a moment after the line; a teammate's bot's ask is made with it
      return hostBots.some((bot) => bot.id === last?.author.id) ? null : false;
    };
    const turn = botChain(lines, [...hostBots, ...teamBots(roomId)], [hostName(), ...roomPeople(roomId).map((person) => person.name)], { working, since: BOOT });
    if (turn && last) republishWhenLapsed(lapses, roomId, last.at, () => store.patchGroup(group.id, {}));
    return turn;
  } catch {
    // group state goes out before room asks are configured, and for a missing room
    return 0;
  }
}

/** Runs the early tags of bots that work no more, or of the one that answered now. */
export function runEarlyTags(roomId: string, answered?: string): void {
  if (!early.size) return;
  const working = teamBotsWorking(roomId);
  const turns = teamBotTurns(roomId);
  for (const tag of early.values()) {
    const { entry } = tag;
    const from = entry.author.id;
    if (tag.roomId !== roomId || (from !== answered && (turns.has(from) || working.some((bot) => bot.id === from)))) continue;
    const group = roomAskDeps().store.groups.find(candidate => candidate.hosted?.roomId === roomId);
    const bots = waitingBots(entry.id);
    const asks = group && bots.length ? restorePostAsks(group, entry, bots) : [];
    finishPost(entry.id);
    for (const ask of asks) {
      if (from !== answered && entry.turnRootId) keepClaim(ask.id);
      runAsk(ask);
    }
  }
}

export function teamBotSend(group: HostedGroup, owner: RoomPerson, bot: TeamBot | BotRecord, text: string, replyToId?: string, sendId?: string, fileIds: readonly string[] = [], starterLimited?: boolean, unshared = false, end?: { askEnd: AskEnd; askWhy?: AskWhy }, asOwner = false, typed?: string, sourceId?: string): RoomEntry {
  const roomId = group.hosted.roomId;
  const quote = replyToId === undefined ? null : roomEntry(roomId, replyToId);
  if (replyToId !== undefined && !quote) throw new RoomError(404, "no such message in this room");
  if (!end && quote && chainStopped(roomId, quote)) throw new RoomError(409, "the room turn was cancelled");
  const files = fileIds.length ? ownRoomFiles(roomId, owner.id, fileIds) : [];
  const author: RoomAuthor = { kind: "bot", id: bot.id, name: bot.name };
  if ("owner" in bot) author.owner = owner.id;
  const working = !quote ? teamBotsWorking(roomId).find(each => each.id === bot.id) : undefined;
  const turnRootId = quote ? undefined : sourceId ?? (working?.askId && roomEntry(roomId, working.askId)?.id);
  // A mid-turn post names its origin for Stop without granting that line's access.
  const own = asOwner && !quote ? ownerRequest(roomId, author.owner) : undefined;
  const requestIds = end ? [] : own ?? (starterLimited === undefined && !turnRootId ? undefined : starterLimited || !quote ? [] : [quote.id]);
  const draft = { author, text, typed, turnRootId, requestIds, unshared: unshared || quote?.unshared, ...(quote ? { replyToId: quote.id } : {}), ...(files.length ? { files } : {}), ...end };
  const people = [roomAskDeps().hostName(), ...roomPeople(roomId).map((person) => person.name)];
  const bots = groupBots(group);
  const roster = [...bots, ...teamBots(roomId)];
  const tagged = handoffTargets({ ...draft, text: committedRoomText("bot", text) }, roster, people);
  const hosted = tagged.filter((hit) => bots.some((bot) => bot.id === hit.id));
  // Move repeated tags in the same transaction as the new line, before either reaches the chat.
  const { entry } = writeRoomEntry(roomAskDeps().store, group, draft, sendId, undefined, hosted.map(hit => hit.id), (next) => {
    if (!hosted.length) return;
    for (const tag of early.values()) {
      if (tag.roomId !== roomId || tag.entry.author.id !== bot.id) continue;
      const waiting = waitingBots(tag.entry.id);
      const keep = waiting.filter(id => !tagsAgain(tag.entry, [next], id, roster, people, key => roomEntry(roomId, key), true));
      if (keep.length === waiting.length) continue;
      if (keep.length) roomsDatabase().prepare("UPDATE unfinished_posts SET body = json_set(body, '$.bots', json(?)) WHERE entry_id = ?").run(JSON.stringify(keep), tag.entry.id);
      else roomsDatabase().prepare("DELETE FROM unfinished_posts WHERE entry_id = ?").run(tag.entry.id);
    }
  });
  const finish = () => {
    if (hosted.length) finishPost(entry.id);
    return entry;
  };
  // a handoff pings no one; the line that closes it does
  markPersonLine(group, entry, !tagged.length || hostMentioned(group, entry));
  // a picture quotes too, but comes in the middle of the turn
  if (quote && !files.length && typed !== "") runEarlyTags(roomId, bot.id);
  if (!tagged.length || chainStopped(roomId, entry) || peopleOnlyRoom(roomId)) return finish();
  const ask = (botId: string) => createAsk({
    roomId,
    threadId: group.threadId,
    botId,
    asker: { kind: "person", id: owner.id },
    entryId: entry.id,
    ...(quote ? { quoteId: quote.id } : {}),
    grant: "work",
    clean: cleanQuote(quote),
  });
  if (working || (!quote && teamBotTurns(roomId).has(bot.id))) {
    if (hosted.length) early.set(entry.id, { roomId, entry });
    return entry;
  }
  const lines = quote && hosted.length ? roomBotEntries(roomId, bot.id, quote.seq) : [];
  const fresh = hosted.filter((hit) => !quote || !tookHandoff(entry, lines, hit.id, roster, people, (line) => askedOn(roomId, hit.id, line.id)));
  for (const made of fresh.filter(hit => !askedOn(roomId, hit.id, entry.id)).map(hit => ask(hit.id))) runAsk(made);
  return finish();
}

/** The host's local file tags as words teammates can read. */
const roomCopy = (text: string) => text
  .replace(/<attached-image\s[^>]*>/g, "[image]")
  .replace(/<attached-file\s[^>]*>/g, (tag) => `[file: ${/\sname="([^"]*)"/.exec(tag)?.[1] ?? "file"}]`);

const ENTITY: Record<string, string> = { quot: "\"", lt: "<", gt: ">", amp: "&" };
const attribute = (value = "") => value.replace(/&(?:#(\d+)|(\w+));/g, (entity, code?: string, name?: string) => (code ? String.fromCharCode(Number(code)) : ENTITY[name!] ?? entity));

const projects = (group: HostedGroup) => [group.cwd, ...groupBots(group).map((bot) => bot.cwd)].filter((root): root is string => Boolean(root));

/** For a line that came without the box's own list: a tag's file when the composer could have attached it; a typed or pasted tag for any other path is only words. */
function sharable(group: HostedGroup, path: string, copy = ""): string | null {
  const roots = projects(group);
  try {
    return sharableLocalFile(path, roots).path;
  } catch {
    // a desktop file outside the projects goes as the composer's upload of it, unless the file itself is private
    if (!copy) return null;
  }
  try {
    sharableLocalFile(path, [homedir(), ...roots]);
    return sharableLocalFile(copy, []).path;
  } catch {
    return null;
  }
}

const localTags = (text: string) => [...text.matchAll(LOCAL_TAG)].map(([, kind, path, rest]) => ({
  file: kind === "file",
  path: attribute(path),
  name: attribute(/\sname="([^"]*)"/.exec(rest!)?.[1]),
  preview: attribute(/\spreview="([^"]*)"/.exec(rest!)?.[1]),
  copy: attribute(/\scopy="([^"]*)"/.exec(rest!)?.[1]),
}));

/** The host's attached pictures and files in order; a big picture's smaller copy is not one of them. */
function localFiles(text: string): Array<{ path: string; name: string; copy: string }> {
  const tags = localTags(text);
  const previews = new Set(tags.map((tag) => tag.preview));
  return tags
    .filter((tag) => tag.path && (tag.file || !previews.has(tag.path)))
    .map(({ path, name, copy }) => ({ path, name: name || path.split(/[\\/]/).pop()!, copy }));
}

/** The room's copy of the host's line: a shared file's tag goes, any other reads as its name, and a paste reads as its words. */
const hostRoomText = (text: string, shared?: (path: string, copy: string) => boolean) =>
  unwrapPastes(shared ? text.replace(LOCAL_TAG, (tag, _kind, path: string, rest: string) => (shared(attribute(path), attribute(/\scopy="([^"]*)"/.exec(rest)?.[1])) ? "" : roomCopy(tag))).trim() : roomCopy(text));

/** What a room gets of the host's line: its text, and the room files in place of the tags. */
export interface HostFiles { text: string; ids: string[] }

/** A failed turn's Retry repeats its line without the box: the room files that line went with. */
function repeated(group: HostedGroup, text: string): HostFiles | undefined {
  const roomId = group.hosted.roomId;
  const row = text.match(LOCAL_TAG) && roomAskDeps().store.messagesFor(group.threadId).findLast((message) => message.role === "user" && message.roomEntryId && message.text === text);
  const entry = row ? roomEntry(roomId, row.roomEntryId!) : null;
  const ids = entry?.files?.map((file) => file.id);
  return ids?.length && ids.every((id) => roomFile(roomId, id)) ? { text: entry!.text, ids } : undefined;
}

/** Copies the host's attached files into a room with people and bots, as a teammate's upload; a retry of `sendId` reuses them. `box` is what the message box took: those go, a private one by its name only, or the send is refused. A line too long for the room is refused first. */
export async function hostRoomFiles(group: HostedGroup, text: string, sendId?: string, own = true, box?: readonly BoxFile[]): Promise<HostFiles | undefined> {
  if (peopleOnlyRoom(group.hosted.roomId)) return undefined;
  const again = own && !box ? repeated(group, text) : undefined;
  if (again) return again;
  const files = !own ? [] : box ?? localFiles(text).flatMap((file) => {
    const path = sharable(group, file.path, file.copy);
    return path ? [{ ...file, path }] : [];
  });
  const taken = new Set(box?.map((file) => file.path));
  // a big picture's smaller copy goes with it
  for (const tag of localTags(text)) if (taken.has(tag.path) && tag.preview) taken.add(tag.preview);
  const room = () => hostRoomText(text, !files.length ? undefined : box ? (path) => taken.has(path) : (path, copy) => sharable(group, path, copy) !== null);
  checkRoomText(room());
  const ids: string[] = [];
  for (const [at, file] of files.entries()) {
    const uploadId = sendId ? createHash("sha256").update(`${sendId}\n${at}\n${file.path}`).digest("base64url") : randomBytes(18).toString("base64url");
    try {
      const path = box ? await pickedLocalFile(file.path, [homedir(), tmpdir(), ...projects(group)], roomAskDeps().uploadsDir?.()) : file.path;
      ids.push((await copyRoomFile(path, group.hosted.roomId, { owner: "host", name: file.name, uploadId, any: true })).id);
    } catch (error) {
      if (box && (error as { status?: number }).status === 403) {
        taken.delete(file.path);
        continue;
      }
      throw Object.assign(error as Error, { code: "ROOM_FILE", file: file.name });
    }
  }
  return { text: room(), ids };
}

export function captureHostBotPicture(store: Pick<Store, "groupByThread" | "messagesFor">, bot: BotRecord, threadId: string, interrupted: () => boolean, turnRootId?: string, follows?: string, unshared = false) {
  const group = store.groupByThread(threadId);
  if (!group?.hosted || group.threadId !== threadId || !roomById(group.hosted.roomId) || peopleOnlyRoom(group.hosted.roomId)) return null;
  const roomId = group.hosted.roomId;
  const ask = roomAsks(roomId, ["running", "stopping"]).find((candidate) => candidate.threadId === threadId && candidate.botId === bot.id);
  const check = () => {
    if (interrupted() || (ask && askById(ask.id)?.state !== "running")) throw new RoomError(409, "the turn was stopped");
    return true;
  };
  return async (path: string, name: string, caption: string) => {
    check();
    const file = await copyRoomFile(path, roomId, { owner: "host", name, uploadId: randomBytes(18).toString("base64url"), still: check });
    try {
      check();
      const entry = appendRoomEntry(roomId, {
        author: { kind: "bot", id: bot.id, name: bot.name }, text: caption, files: [file], unshared,
        ...(ask ? { replyToId: ask.entryId, askId: ask.id, grant: ask.grant, clean: ask.clean } : { turnRootId, requestIds: follows ? [follows] : turnRootId ? [turnRootId] : undefined }),
      });
      broadcastDoorEntry(roomId, entry);
      const replyToId = ask ? store.messagesFor(threadId).find((message) => message.roomEntryId === ask.entryId)?.id : undefined;
      return { roomEntryId: entry.id, roomFiles: [file], replyToId, url: `/api/rooms/${roomId}/files/${file.id}/preview` };
    } catch (error) {
      discardUnpostedRoomFile(roomId, file.id);
      throw error;
    }
  };
}

/** The host's line from the group box. In a bot group the thread row keeps the full text for the bots; the room gets a tag-free copy, with `files` from hostRoomFiles in place of the tags. */
export function hostSend(group: HostedGroup, text: string, replyTo?: Pick<Message, "id" | "roomEntryId">, sendId?: string, files?: HostFiles, marks: Omit<LocalRow, "text" | "replyToId"> = {}, mentionAt?: number[]) {
  const full = !peopleOnlyRoom(group.hosted.roomId);
  const said = marks.answersCard ? plainAnswer(text, roomAskDeps().store.row(group.threadId, marks.answersCard)) : text;
  const room = full ? (said === text ? files?.text : undefined) ?? hostRoomText(said) : unwrapPastes(text);
  // A choice goes to the host's asker. Other PCs route on typed words, excluding the choice and file labels.
  const typed = marks.answersCard ? "" : room === text ? undefined : typedText(text);
  return hostedSend(group, { kind: "host" }, room, replyTo?.roomEntryId, sendId, files?.ids, { ...marks, ...(full || room !== text ? { text } : {}), ...(replyTo ? { replyToId: replyTo.id } : {}) }, typed, [], undefined, undefined, mentionAt);
}

/** Every member's line counts like the host's, a guest's never; a bot's quote is clean when its answer was. */
const cleanQuote = (quote: RoomEntry | null) => !quote || fromMember(quote.author) || quote.clean === true;
