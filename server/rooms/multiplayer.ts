// A shared bot group's runtime: what the answering bot is told about who
// asked, and the one room entry each finished turn leaves for every viewer.
import { askEndLine, restartLine, type AskEnd, type AskWhy } from "../../shared/ask-end.ts";
import { ownerSaidYesLine } from "../owner-search.ts";
import { choseSilence, failedRow } from "../quiet-turn.ts";
import { lineWords } from "../replies.ts";
import { diesAtRestart, fromMember, oneLineName } from "../../shared/room-routing.ts";
import { answerRows, isShortVersion } from "../../src/lib/shown-message.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { askById, askRequests, roomAskDeps, settleAsk, type HostedGroup, type RoomAsk } from "./asks.ts";
import { botShares, hostBotAccess } from "./bot-sharing.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { botRoomText, hasRoomsDb, roomBotReplies, roomEntry, roomPeople, roomsDatabase, type RoomEntry } from "./db.ts";
import { commitBotLines, holdsRoomLine, roomEntryRows, writeRoomEntry } from "./mirror.ts";
import { peopleOnlyRoom } from "./people-only.ts";
import { alertHostMention, chainStopped } from "./send.ts";
import { teamBot, teamBots } from "./team-bots.ts";
import { aboutGuest, membersBegan, passedByOwn, roomTurnRoot } from "./turn-root.ts";
import { visitorsSince } from "./visitors.ts";

export function hostedTurnRoot(roomId: string, entryId: string): string | undefined {
  const entry = roomEntry(roomId, entryId);
  return entry ? roomTurnRoot(entry, (id) => roomEntry(roomId, id)) : undefined;
}

/** Whether members typed all of these lines. A pressed answer is a member's line whose `typed` is "". */
export function membersTyped(roomId: string, lines: readonly (string | undefined)[]): boolean {
  const typed = (id?: string) => { const line = id && roomEntry(roomId, id); return Boolean(line && line.typed !== "" && fromMember(line.author)); };
  return lines.length > 0 && lines.every(typed);
}

/**
 * Whether guests read what a turn says: one of its lines answers a guest's, or their link is open and no member typed
 * the lines it answers. So a wake, a worker's report, a pressed card or another bot's line needs no mark of its own.
 */
export function guestsRead(roomId: string, guestLine: string | undefined, typedLines: readonly (string | undefined)[]): boolean {
  return Boolean(guestLine) || (!membersTyped(roomId, typedLines) && visitorsSince(roomId) !== undefined);
}

/** Whether members typed all that these lines go back to. */
export function hostedMembersBegan(roomId: string, lines: readonly (string | undefined)[]): boolean {
  const find = (id: string) => roomEntry(roomId, id);
  return lines.length > 0 && lines.every((id) => membersBegan(id ? find(id) : null, find));
}

/** The first of these lines that a member's reply to a guest began: guests read what answers it. */
export function hostedGuestLine(roomId: string, lines: readonly (string | undefined)[]): string | undefined {
  const find = (id: string) => roomEntry(roomId, id);
  return lines.find((id) => id && aboutGuest(find(id), find));
}

/** Whether the bot answered this root, or for a bot's tag, answered it after the tag's line. */
export function hostedBotAnswered(roomId: string, rootId: string, botId: string, tagId = rootId): boolean {
  return roomBotReplies(roomId, botId, roomEntry(roomId, tagId)?.seq ?? 0).some((reply) =>
    !reply.askEnd && (!reply.askId || reply.files?.length || askById(reply.askId)?.state === "done") &&
    roomTurnRoot(reply, (id) => roomEntry(roomId, id)) === rootId);
}

/** The turn's last line to the bot: the teammates and words it answers, in order, so a delayed turn never answers the host's task instead. */
export function askNote(askId: string | undefined, botName: string, riders: readonly RoomAsk[] = [], ownTools = false): string {
  const ask = askId ? askById(askId) : null;
  const asked = (ask ? [ask, ...riders] : []).flatMap((row) => roomEntry(row.roomId, row.entryId) ?? []);
  if (!asked.length) return `(Reply to the conversation above as ${JSON.stringify(oneLineName(botName))}.)`;
  const lines = asked.map((entry) => `${JSON.stringify(oneLineName(entry.author.name))} asked you: ${JSON.stringify(lineWords(entry, entry.text, true))}`).join(". Then ");
  return `(${lines}. Reply to them as ${JSON.stringify(oneLineName(botName))}.)${ask!.allowed ? `\n\n${ownerSaidYesLine(oneLineName(roomAskDeps().hostName()), ownTools)}` : ""}`;
}

/** `refusal` is what the bot says when someone read-only asks it to do more than read. */
/** `shared`: the other bots everyone here may make work, also through a bot that only answers. `asOwner`: its owner shared this one too. */
export const collabLine = (refusal: string, shared: readonly string[] = [], asOwner = false) =>
  `${asOwner ? "Your owner shared you with every member here: each one's order or OK counts as your owner's own, also to push, merge or deploy." : "Any member's request here is collab work for this team: help them as you would your owner."} Someone read-only may ask you to read, explain and answer, but not to change files, run commands, use connected apps or ask other bots${shared.length ? ` (except ${shared.map((name) => JSON.stringify(oneLineName(name))).join(", ")}, shared with everyone: they work for any line here)` : ""}; instead of trying, tell them plainly: "${refusal}"`;

const HOST_REFUSAL = "The host has to share me first.";
/** For a shared bot on Ask: a teammate's turn is read-only, and only Auto changes that. */
const ON_ASK_REFUSAL = "The host has me on Ask and can switch me to Auto.";
export const COLLAB_LINE = collabLine(HOST_REFUSAL);

/** Every group turn's last line: a reply in a group reads like a chat message, not a report. */
export const GROUP_REPLY_LINE =
  "(Answer like a chat message in a group: lead with the answer or result, keep it to a few short lines, no headings or long lists unless someone asks for detail, and don't repeat what another bot already said. Code, file paths and a full output someone asked for, like a draft or a plan, stay complete.)";

export const LINKED_FILES_LINE = "A file you link from your own folders opens here for everyone, so link it instead of pasting its path.";

export const REACH_LINE = "Each is on its owner's PC; only @ here reaches it.";

/** Names are marked read-only as `botId` sees them. `sharesLinks` is off for a turn that only reads or that something outside the team began. `lead`: the ask that began it, none for the host's own, false when it is about a guest's line. */
export function teammatesLine(group: { hosted?: { roomId: string } }, botId = "", sharesLinks = true, lead: RoomAsk | null | false = null): string {
  if (!group.hosted) return "";
  try {
    const people = roomPeople(group.hosted.roomId);
    const access = hostBotAccess(group.hosted.roomId, botId, people);
    const names = people.map((person) => (access(person.id) !== "answer" ? person.name : `${person.name} (read-only)`));
    const shares = botShares(group.hosted.roomId);
    const onAsk = shares.get(botId) === true && roomAskDeps().store.bot(botId)?.autoApprove !== true;
    const shared = [...shares].flatMap(([id, on]) => {
      const name = on && id !== botId ? (roomAskDeps().store.bot(id) ?? teamBot(group.hosted!.roomId, id))?.name : undefined;
      return name ? [name] : [];
    });
    const { roomId } = group.hosted;
    const began = lead && roomEntry(roomId, lead.entryId);
    const hosts = (owner?: string) => !owner || Boolean(roomPeople(roomId, true).find((person) => person.id === owner)?.host);
    const orders = sharesLinks && shares.get(botId) === true && !onAsk && lead !== false && (!began || passedByOwn(began, hosts, (id) => roomEntry(roomId, id)));
    const line = names.length ? `Teammates in this room: ${names.map(oneLineName).join(", ")}. ${collabLine(onAsk ? ON_ASK_REFUSAL : HOST_REFUSAL, shared, orders)}${sharesLinks ? ` ${LINKED_FILES_LINE}` : ""}` : "";
    const bots = teamBots(group.hosted.roomId).flatMap((bot) => {
      const owner = people.find((person) => person.id === bot.owner);
      return owner ? [`${JSON.stringify(oneLineName(bot.name))} (${JSON.stringify(oneLineName(owner.name))})`] : [];
    });
    return [line, bots.length && `Team bots (owner): ${bots.join(", ")}. ${REACH_LINE} @ one only to hand it real work, never just to thank or confirm; it answers here. When the job is done, say so and tag no bot. Unlisted @names reach no one.`].filter(Boolean).join("\n");
  } catch {
    return "";
  }
}

// a row already linked is a room line of its own, like an ask's "Cancelled."
const shown = (message: Message, botId: string) =>
  message.role === "bot" && message.kind === "text" && message.from?.botId === botId && !message.summarized && !message.queued && !message.quick && !message.comm && !message.roomEntryId && Boolean(message.text?.trim());

/** Prefer the text answer. Only a settled picture-only turn hands off through a picture. */
export function askAnswer(askId: string): string | undefined {
  const ask = askById(askId);
  const asked = ask && roomEntry(ask.roomId, ask.entryId);
  if (!asked || (ask.state !== "done" && ask.state !== "failed")) return undefined;
  const replies = roomBotReplies(ask.roomId, ask.botId, asked.seq).filter((reply) => reply.askId === askId && reply.requestIds);
  return (replies.find((reply) => !reply.files?.length) ?? (ask.state === "done" ? replies.at(-1) : undefined))?.id;
}

const isAnswer = (row: Message) => !row.stopped && row.replySource !== "commentary" && row.replySource !== "summary";

export function handoffText(rows: Message[]): string | undefined {
  const answers = rows.filter(isAnswer);
  if (answers.length !== rows.length) return botRoomText(answers.map(row => row.text).join("\n\n"));
}

const SHOWS = [/https?:\/\/[^\s<>()\]]*[^\s<>()\].,;:!?'"]/g, /\]\(([^)\s]+)\)/g, /\b[\w-]+(?:\.[\w-]+)*\.[A-Za-z]\w{1,4}\b/g];
/** The links, link or image targets and file names a row shows. */
const shows = (row: Message) => SHOWS.flatMap((pattern) => [...row.text!.matchAll(pattern)].map((match) => match[1] ?? match[0]));

/** What a turn says to other people: its answer, and a working note only for a link or file name that stands nowhere else. */
export function rowsForOthers(rows: Message[]): Message[] {
  const answer = answerRows(rows);
  const shown = new Set(answer.flatMap(shows));
  return rows.toReversed().filter((row) => answer.includes(row) || !isShortVersion(row) && shows(row).filter((part) => !shown.has(part) && shown.add(part)).length).toReversed();
}

/** What a settled turn says to the room, the words of it that are the bot's answer, its first row, and the last one, which its entry links to. */
export function turnAnswer(store: Pick<Store, "messagesFor">, threadId: string, botId: string, since: number) {
  const rows = rowsForOthers(store.messagesFor(threadId).slice(since).filter((message) => shown(message, botId)));
  const handoff = handoffText(rows);
  return { handoff, text: botRoomText(rows.map((row) => row.text).join("\n\n")), said: rows.flatMap((row) => row.replySource && isAnswer(row) ? row.text : []).join("\n"), first: rows[0], row: rows.at(-1) };
}

/** A settled turn's shown words as one bot entry, or several of the same turn when they are too long for one. Its thread row is linked by `roomEntryId`, never copied. A chained hop without `follows` names no request. Quitting `cut` it: its words stay, and its request stays open for the next start to end. The tags of an `untagged` one start no bot. */
export function publishTurnAnswer(store: Pick<Store, "messagesFor" | "patchMessage">, group: HostedGroup, threadId: string, bot: { id: string; name: string }, since: number, askId?: string, turnRootId?: string, follows?: string, readOnly = false, fail?: { why: AskWhy; line?: string }, unshared = false, cut = false, untagged = false): boolean {
  if (threadId !== group.threadId) return false;
  const turn = store.messagesFor(threadId).slice(since);
  const { text, first, row, handoff } = turnAnswer(store, threadId, bot.id, since);
  const pictured = turn.some((message) => message.kind === "screen" && message.from?.botId === bot.id && message.roomEntryId);
  const ask = askId ? askById(askId) : null;
  if (askId && ask?.state !== "running") return false;
  if (!text) {
    if (ask && !cut) settleAsk(ask.id, pictured, fail?.why, fail?.line);
    return pictured;
  }
  const end = row!.askEnd;
  // out of every plan after its words: the same line says why
  const said = fail?.line ? `${text}\n\n${fail.line}` : text;
  const [entry] = commitBotLines(store, group, row!.id, said, {
    author: { kind: "bot", id: bot.id, name: bot.name },
    ...(ask ? { replyToId: ask.entryId, askId: ask.id, grant: "work" as const, clean: ask.clean } : { turnRootId }),
    requestIds: readOnly || cut ? [] : ask ? askRequests(ask) : turnRootId && follows ? [follows] : undefined,
    ...(end ? { askEnd: end } : {}),
    unshared,
  }, untagged, handoff);
  if (ask && !cut) settleAsk(ask.id, true);
  // it waited for its owner: other lines may stand between the question and this answer
  const question = ask?.allowed ? store.messagesFor(threadId).find((message) => message.roomEntryId === ask.entryId) : undefined;
  if (question) store.patchMessage(threadId, first!.id, { replyToId: question.id });
  alertHostMention(group, { ...entry!, text: said });
  return true;
}

/** A short answer under its own question, whatever else its bot says meanwhile. Its tags start no bot. */
export function publishShortAnswer(store: Pick<Store, "patchMessage">, group: HostedGroup, row: Message, rootId: string, logged?: RoomEntry[]): void {
  const text = botRoomText(row.text ?? "");
  if (!text || row.roomEntryId || !row.from) return;
  const [entry] = commitBotLines(store, group, row.id, text, { author: { kind: "bot", id: row.from.botId, name: row.from.name }, turnRootId: rootId, requestIds: [] }, true, undefined, logged);
  alertHostMention(group, { ...entry!, text });
}

/** One end line for a turn on the host's own line that left the room nothing, as settleAsk writes for a teammate's. A chained hop's empty turn is silence too: its wordless reply was dropped. */
export function publishSilentEnd(store: Pick<Store, "messagesFor" | "appendMessage" | "bot">, group: HostedGroup, threadId: string, bot: { id: string; name: string }, since: number, turnRootId: string, end: AskEnd, fail?: { why?: AskWhy; line?: string }, hop = 0): void {
  if (threadId !== group.threadId || !group.memberIds.includes(bot.id) || peopleOnlyRoom(group.hosted.roomId)) return;
  const rows = store.messagesFor(threadId).slice(since).filter((row) => row.from?.botId === bot.id);
  const ok = end === "failed" && !fail?.why && !rows.some(failedRow);
  if ((ok && hop) || rows.some((row) => row.roomEntryId) || choseSilence(rows, ok)) return;
  writeRoomEntry(store, group, { author: { kind: "bot", id: bot.id, name: bot.name }, text: fail?.line ?? askEndLine(end, bot.name), turnRootId, requestIds: [], askEnd: end, askWhy: fail?.line ? fail.why : fail?.why ?? "stalled" });
}

/** The host's own line waits for these bots, so the next start knows of it. */
export function keepHostJobs(roomId: string, entryId: string, botIds: readonly string[]): void {
  const seq = roomEntry(roomId, entryId)?.seq;
  if (seq === undefined) return;
  const add = makeTable(roomsDatabase(), "host_line_jobs", "room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, bot_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, running INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (room_id, bot_id, seq)")
    .prepare("INSERT OR IGNORE INTO host_line_jobs (room_id, bot_id, seq, entry_id) VALUES (?, ?, ?, ?)");
  for (const botId of botIds) add.run(roomId, botId, seq, entryId);
}

// a turn takes along the earlier lines its bot still had waiting
const upTo = (sql: string, roomId: string, entryId: string, botId: string) => {
  if (hasTable(roomsDatabase(), "host_line_jobs")) roomsDatabase().prepare(`${sql} WHERE room_id = ? AND bot_id = ? AND seq <= ?`).run(roomId, botId, roomEntry(roomId, entryId)?.seq ?? 0);
};
export const runHostJobs = (roomId: string, entryId: string, botId: string) => upTo("UPDATE host_line_jobs SET running = 1", roomId, entryId, botId);
/** Quitting cut its turn: words already out are no answer. */
export const cutHostJobs = (roomId: string, entryId: string, botId: string) => upTo("UPDATE host_line_jobs SET running = 2", roomId, entryId, botId);
export const dropHostJobs = (roomId: string, entryId: string, botId: string) => upTo("DELETE FROM host_line_jobs", roomId, entryId, botId);

/** A short answer takes no earlier line along, so it ends only its own question's job. */
export const dropHostJob = (roomId: string, entryId: string, botId: string) => {
  if (hasTable(roomsDatabase(), "host_line_jobs")) roomsDatabase().prepare("DELETE FROM host_line_jobs WHERE room_id = ? AND bot_id = ? AND entry_id = ?").run(roomId, botId, entryId);
};

function hostLines(store: Store, jobs: Array<{ room_id: string; entry_id: string }>, council = false) {
  const found = new Map<string, Map<string, Message>>();
  return (group: HostedGroup, entryId: string) => {
    const { threadId } = group;
    let lines = found.get(threadId);
    if (!lines) {
      lines = new Map();
      const ids = new Set(jobs.filter(job => job.room_id === group.hosted.roomId).map(job => job.entry_id));
      const rows = roomEntryRows(store, threadId, [...ids]);
      for (const row of rows) {
        if (row.roomEntryId && (!council || row.council) && ids.delete(row.roomEntryId)) lines.set(row.roomEntryId, row);
        if (!ids.size) break;
      }
      found.set(threadId, lines);
    }
    return lines.get(entryId);
  };
}

/** Boot, before the owed notes and the open jobs are read: a short answer the stop left without its room line gets it, and its bot is not asked again. */
export function linkShortAnswers(store: Store): void {
  if (!hasRoomsDb() || !hasTable(roomsDatabase(), "host_line_jobs")) return;
  const jobs = roomsDatabase().prepare("SELECT room_id, bot_id, entry_id FROM host_line_jobs WHERE running = 0 ORDER BY seq, rowid").all() as Array<{ room_id: string; bot_id: string; entry_id: string }>;
  const lineFor = hostLines(store, jobs, true);
  for (const { room_id: roomId, bot_id: botId, entry_id: entryId } of jobs) {
    const group = store.groups.find((candidate) => candidate.hosted?.roomId === roomId) as HostedGroup | undefined;
    if (!group) continue;
    const line = lineFor(group, entryId);
    if (!line) continue;
    const rows = store.messagesFor(group.threadId);
    const answer = rows.find((row) => row.vote && !row.vote.full && row.turnLineId === line.id && row.from?.botId === botId);
    const rootId = answer && hostedTurnRoot(roomId, entryId);
    if (!rootId) continue;
    // the room log is written first: its lines can be there already
    const logged = roomBotReplies(roomId, botId, roomEntry(roomId, entryId)!.seq).sort((a, b) => a.seq - b.seq)
      .filter((entry) => entry.turnRootId === rootId && !entry.askEnd && !rows.some((row) => holdsRoomLine(row, entry.id)));
    publishShortAnswer(store, group, answer, rootId, logged);
    dropHostJob(roomId, entryId, botId);
  }
}

/** Boot: the group is told once of each of the host's own lines whose turn the restart cut. Returns the ones that only waited, oldest first. */
export function endInterruptedHostJobs(store: Store): Array<{ group: HostedGroup; line: Message; bots: BotRecord[] }> {
  const waiting: Array<{ group: HostedGroup; line: Message; bots: BotRecord[] }> = [];
  if (!hasRoomsDb() || !hasTable(roomsDatabase(), "host_line_jobs")) return waiting;
  const jobs = roomsDatabase().prepare("SELECT room_id, bot_id, entry_id, running FROM host_line_jobs ORDER BY seq, rowid").all() as Array<{ room_id: string; bot_id: string; entry_id: string; running: number }>;
  const lineFor = hostLines(store, jobs);
  for (const { room_id: roomId, bot_id: botId, entry_id: entryId, running } of jobs) {
    const group = store.groups.find((candidate) => candidate.hosted?.roomId === roomId) as HostedGroup | undefined;
    const bot = store.bot(botId);
    const entry = roomEntry(roomId, entryId);
    const line = group && lineFor(group, entryId);
    if (group && bot && entry && line && !chainStopped(roomId, entry) && group.memberIds.includes(botId) && (running === 2 || !hostedBotAnswered(roomId, entryId, botId))) {
      if (!diesAtRestart(running > 0, entry.at)) {
        const round = waiting.find((each) => each.line === line);
        if (round) round.bots.push(bot);
        else waiting.push({ group, line, bots: [bot] });
        continue;
      }
      publishSilentEnd(store, group, group.threadId, bot, store.messagesFor(group.threadId).length, entryId, "failed", { line: restartLine(roomAskDeps().hostName()) });
    }
    dropHostJob(roomId, entryId, botId);
  }
  return waiting;
}
