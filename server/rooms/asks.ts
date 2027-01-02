// Team room asks: one row per request to a room's bot, moved only by
// compare-and-set. They live in rooms.db beside the log, in a table of their own.
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { askEndLine, cantWorkLine, restartLine, type AskEnd, type AskWhy } from "../../shared/ask-end.ts";
import { lineWakes, type HandoffRun } from "../../shared/bot-chain.ts";
import { shownAnswer } from "../../shared/open-question.ts";
import { steadyNow } from "../../shared/steady-time.ts";
import { DATA_DIR } from "../config.ts";
import { newId, type ProviderInstance } from "../contracts.ts";
import type { OwnerAsk } from "../owner-search.ts";
import { cancelQueuedAsk } from "../steer-queue.ts";
import type { GroupRecord, Store } from "../store.ts";
import type { RoomAlert } from "./alerts.ts";
import { appendRoomEntry, openLine, readAnswersWith, recentRoomEntries, roomEntriesById, roomEntry, roomPeople, RoomError, roomStops, runningRequests, type RoomEntry, type RoomGrant, type RoomPerson } from "./db.ts";
import { questionText } from "./alerts.ts";
import { botShared, hostBotAccess } from "./bot-sharing.ts";
import { chainWorks } from "./member-access.ts";
import { chainHalted } from "./turn-root.ts";
import { teamBots } from "./team-bots.ts";
import { writeRoomEntry } from "./mirror.ts";
import { PEOPLE_ONLY_LINE, peopleOnlyRoom } from "./people-only.ts";

export type AskState = "held" | "queued" | "running" | "stopping" | "done" | "failed" | "cancelled";
export type { AskEnd };
export { cantWorkLine };

export interface RoomAsker {
  kind: "host" | "person";
  id: string;
}

export interface RoomAsk {
  id: string;
  roomId: string;
  threadId: string;
  botId: string;
  asker: RoomAsker;
  entryId: string;
  quoteId?: string;
  /** Unset while held; Allow or Answer only picks it. */
  grant?: RoomGrant;
  /** The grant came from the host's tap. */
  allowed: boolean;
  clean: boolean;
  state: AskState;
  reason?: string;
  at: number;
}

export type HostedGroup = GroupRecord & { hosted: { roomId: string } };

export interface RoomAskDeps {
  store: Pick<Store, "groups" | "group" | "groupByThread" | "bot" | "appendMessage" | "messagesFor" | "findLast" | "row" | "patchGroup">;
  hostName(): string;
  /** Where the message box's uploads land. */
  uploadsDir?(): string;
  /** Bots answering beside the main speaker. */
  replying?(threadId: string): readonly { id: string }[];
  instance(botId: string, threadId: string): ProviderInstance | null;
  /** Queue a work ask on the room's turn queue, carrying its askId. */
  dispatch(ask: RoomAsk): void;
  /** The per-bot stop: epoch bump, interrupt, close approvals, `ended`, then release. */
  stopTurn(ask: RoomAsk, ended: () => Promise<unknown>): Promise<void>;
  endSession(ask: RoomAsk): Promise<void>;
  alert?(alert: RoomAlert): void;
}

/** Words answers plug in here; with none, a words ask fails without a call. */
export const roomAskHooks: { words?: (ask: RoomAsk, instance: ProviderInstance | null) => void } = {};

const DAY = 24 * 60 * 60 * 1000;
const LIVE: readonly AskState[] = ["queued", "running"];
const NEXT: Record<AskState, readonly AskState[]> = {
  held: ["queued", "failed", "cancelled"],
  queued: ["running", "done", "failed", "cancelled"],
  running: ["stopping", "done", "failed"],
  stopping: ["done", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

let deps: RoomAskDeps | null = null;
/** A running ask's riders: queued asks to the same only bot that its one turn answers too. */
const riding = new Map<string, string[]>();
const leadOf = (id: string) => [...riding].find(([, riders]) => riders.includes(id));

export function configureRoomAsks(next: RoomAskDeps | null): void {
  deps = next;
  readAnswersWith(next && ((roomId, entryId, text) => {
    const group = next.store.groups.find((each) => each.hosted?.roomId === roomId);
    const row = group && next.store.messagesFor(group.threadId).find((message) => message.roomEntryId === entryId);
    return row ? shownAnswer({ ...row, text }) : text;
  }));
}

function need(): RoomAskDeps {
  if (!deps) throw new Error("team room asks are not configured");
  return deps;
}

export const roomAskDeps = need;

/** The host's and the bots' names, which no guest may take. */
export const takenNames = ({ store, hostName }: { store: Pick<Store, "bot">; hostName(): string }, group: HostedGroup) =>
  [hostName(), ...group.memberIds.flatMap((id) => store.bot(id)?.name ?? []), ...teamBots(group.hosted.roomId).map((bot) => bot.name)];

const DB_FILE = () => join(DATA_DIR, "rooms.db");

let handle: DatabaseSync | null = null;
let handlePath: string | null = null;

function open(): DatabaseSync {
  const file = DB_FILE();
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS asks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      asker_kind TEXT NOT NULL,
      asker_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      quote_id TEXT,
      grant_kind TEXT,
      allowed INTEGER NOT NULL,
      clean INTEGER NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS asks_by_room ON asks (room_id, state);
  `);
  return db;
}

function db(): DatabaseSync {
  if (handle && handlePath === DB_FILE() && existsSync(DB_FILE())) return handle;
  try {
    handle?.close();
  } catch {}
  handle = open();
  handlePath = DB_FILE();
  return handle;
}

export function closeAsksDb(): void {
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
}

type AskRow = {
  id: string; room_id: string; thread_id: string; bot_id: string; asker_kind: RoomAsker["kind"]; asker_id: string;
  entry_id: string; quote_id: string | null; grant_kind: RoomGrant | null; allowed: number; clean: number;
  state: AskState; reason: string | null; at: number;
};

const ASK_COLUMNS = "id, room_id, thread_id, bot_id, asker_kind, asker_id, entry_id, quote_id, grant_kind, allowed, clean, state, reason, at";

const rowToAsk = (row: AskRow): RoomAsk => ({
  id: row.id,
  roomId: row.room_id,
  threadId: row.thread_id,
  botId: row.bot_id,
  asker: { kind: row.asker_kind, id: row.asker_id },
  entryId: row.entry_id,
  ...(row.quote_id ? { quoteId: row.quote_id } : {}),
  ...(row.grant_kind ? { grant: row.grant_kind } : {}),
  allowed: row.allowed === 1,
  clean: row.clean === 1,
  state: row.state,
  ...(row.reason ? { reason: row.reason } : {}),
  at: row.at,
});

export function askById(id: string): RoomAsk | null {
  const row = db().prepare(`SELECT ${ASK_COLUMNS} FROM asks WHERE id = ?`).get(id) as AskRow | undefined;
  return row ? rowToAsk(row) : null;
}

export function askedOn(roomId: string, botId: string, entryId: string): HandoffRun | undefined {
  const row = db().prepare("SELECT id, state, reason FROM asks WHERE room_id = ? AND bot_id = ? AND entry_id = ?").get(roomId, botId, entryId);
  if (!row) return;
  if (row.state === "failed" && row.reason === "restart") return "interrupted";
  const id = String(row.id);
  const run = row.state === "running" && runningRequests.get(runningRequests.has(id) ? id : leadOf(id)?.[0] ?? id);
  const active = run ? { head: run.head } : row.state === "queued" ? "queued" : undefined;
  return row.reason === "resumed" ? { resumed: active } : active ?? "done";
}

export function roomAsks(roomId: string, states: readonly AskState[]): RoomAsk[] {
  const rows = db().prepare(`SELECT ${ASK_COLUMNS} FROM asks WHERE room_id = ? AND state IN (${states.map(() => "?").join(", ")}) ORDER BY at, rowid`)
    .all(roomId, ...states) as AskRow[];
  return rows.map(rowToAsk);
}

/** A receipt or the writer's first answer can arrive more than a day later. */
function prune(now: number): void {
  db().prepare(`DELETE FROM asks WHERE state IN ('done', 'failed', 'cancelled') AND updated_at < ?
    AND NOT EXISTS (SELECT 1 FROM unfinished_posts WHERE entry_id = asks.entry_id)
    AND (reason IS NOT 'resumed' OR EXISTS (
      SELECT 1 FROM log draft JOIN log answer ON answer.room_id = draft.room_id AND answer.seq > draft.seq
      WHERE draft.id = asks.entry_id AND answer.author_id = draft.author_id AND answer.reply_to_id = draft.reply_to_id
        AND answer.clean IS NOT 0 AND answer.files IS NULL AND answer.typed IS NOT ''
        AND NOT EXISTS (SELECT 1 FROM unfinished_posts WHERE entry_id = answer.id)
    ))`).run(now - DAY);
}

export function createAsk(draft: Omit<RoomAsk, "id" | "at" | "state" | "reason" | "allowed">): RoomAsk {
  if (peopleOnlyRoom(draft.roomId)) throw new RoomError(409, PEOPLE_ONLY_LINE);
  const now = steadyNow();
  prune(now);
  const ask: RoomAsk = { ...draft, id: newId(), allowed: false, state: draft.grant ? "queued" : "held", at: now };
  db().prepare(`INSERT INTO asks (${ASK_COLUMNS}, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    ask.id, ask.roomId, ask.threadId, ask.botId, ask.asker.kind, ask.asker.id, ask.entryId, ask.quoteId ?? null,
    ask.grant ?? null, 0, Number(ask.clean), ask.state, null, now, now,
  );
  return ask;
}

/** One compare-and-set: true only for the caller whose move landed. */
export function moveAsk(id: string, from: AskState, to: AskState, reason?: string): boolean {
  if (!NEXT[from].includes(to)) throw new Error(`an ask can't move from ${from} to ${to}`);
  return db().prepare(`UPDATE asks SET state = $to,
    reason = CASE WHEN reason = 'resumed' AND $to IN ('running', 'done') THEN reason ELSE $reason END,
    updated_at = $now WHERE id = $id AND state = $from`)
    .run({ $to: to, $reason: reason ?? null, $now: steadyNow(), $id: id, $from: from }).changes === 1;
}

const botName = (ask: RoomAsk) => need().store.bot(ask.botId)?.name ?? "The bot";

/** Why a live ask may no longer run: the room, the bot or the asker is gone. */
function askInvalid(ask: RoomAsk, peopleOnly = peopleOnlyRoom(ask.roomId), people?: readonly RoomPerson[]): { end: AskEnd; line?: string } | null {
  if (peopleOnly) return { end: "failed" };
  const group = need().store.groupByThread(ask.threadId);
  if (group?.hosted?.roomId !== ask.roomId || !group.memberIds.includes(ask.botId)) return { end: "cancelled" };
  if (ask.asker.kind === "person" && !(people ?? roomPeople(ask.roomId, true)).some((person) => person.id === ask.asker.id)) return { end: "cancelled" };
  return null;
}

/** The one gate every room turn on a hosted thread passes: the shared thread
 * only, and a teammate's request only while its ask for this room, thread and
 * bot is live. A failed check ends the ask, so nothing runs for it. */
export function hostedTurnRefused(group: GroupRecord | null | undefined, threadId: string, botId: string, authority?: string): boolean {
  if (!group?.hosted) return false;
  if (group.threadId !== threadId) return true;
  if (!authority) return false;
  const ask = askById(authority);
  if (!ask || !LIVE.includes(ask.state) || ask.roomId !== group.hosted.roomId || ask.threadId !== threadId || ask.botId !== botId) return true;
  const invalid = askInvalid(ask);
  if (invalid) void endAsk(ask.id, invalid.end, invalid.line);
  return Boolean(invalid);
}

/** The queued asks that wait behind `id` for a group's only bot, oldest first; while running, the riders that started with it. */
export function askRiders(id: string): RoomAsk[] {
  const { store } = need();
  const ask = askById(id);
  if (!ask) return [];
  if (ask.state === "running") {
    return (riding.get(id) ?? []).flatMap((riderId) => {
      const row = askById(riderId);
      return row?.state === "running" ? [row] : [];
    });
  }
  const bots = store.groupByThread(ask.threadId)?.memberIds.filter((botId) => {
    const bot = store.bot(botId);
    return bot && !bot.hidden;
  });
  if (bots?.length !== 1) return [];
  // what the owner opened for one person's question is not for anyone else's
  return roomAsks(ask.roomId, ["queued"]).filter((row) => row.id !== id && row.threadId === ask.threadId && row.botId === ask.botId && row.grant === "work"
    && row.allowed === ask.allowed && (!ask.allowed || row.asker.id === ask.asker.id));
}

/** Queued > running, right before the engine is called. `riders` from askRiders start with it, off the queue. */
export function startAsk(id: string, riders: readonly RoomAsk[] = [], readOnly = false): boolean {
  const ask = askById(id);
  if (ask?.state !== "queued") return false;
  const invalid = askInvalid(ask);
  if (invalid) {
    void endAsk(id, invalid.end, invalid.line);
    return false;
  }
  if (!moveAsk(id, "queued", "running")) return false;
  const started = riders.filter((rider) => {
    const live = askById(rider.id);
    if (live?.state !== "queued") return false;
    const gone = askInvalid(live);
    if (gone) void endAsk(rider.id, gone.end, gone.line);
    if (gone || !moveAsk(rider.id, "queued", "running")) return false;
    cancelQueuedAsk(rider.id);
    return true;
  });
  if (started.length) riding.set(id, started.map((rider) => rider.id));
  const ids = readOnly ? [] : [ask.entryId, ...started.map((rider) => rider.entryId)];
  runningRequests.set(id, { ids, head: recentRoomEntries(ask.roomId, 1)[0]?.seq ?? 0 });
  return true;
}

/** The riders' own moves once their lead ask is over. */
function endRiders(id: string, answered: boolean, why?: AskWhy, line?: string): void {
  const riders = riding.get(id);
  riding.delete(id);
  runningRequests.delete(id);
  for (const rider of riders ?? []) settleAsk(rider, answered, why, line);
}

/** A read-only answer cannot pass work on, even if the people involved are trusted elsewhere. */
export const askRequests = (ask: RoomAsk) => runningRequests.get(ask.id)?.ids ?? [];

/** A native step may run only inside a running ask; stopping denies. */
export function askAllowsRequest(id: string): boolean {
  const ask = askById(id);
  return ask?.state === "running" && !askInvalid(ask);
}

/** The deny for a card on a teammate's request: only the host could answer it. */
export const ASK_DENY_NOTE =
  "Wink: only the host could answer this step, and a teammate's request can't wait for them. Skip it and say so in your reply.";

export const teammateAsks = (roomId: string, threadId: string, botId: string) =>
  roomAsks(roomId, ["running", "stopping"]).filter((ask) => ask.asker.kind === "person" && ask.threadId === threadId && ask.botId === botId);

/** A teammate's request is this bot's live turn on the thread. */
export function teammateAskTurn(roomId: string, threadId: string, botId: string): boolean {
  return teammateAsks(roomId, threadId, botId).some((ask) => !askFromHost(ask));
}

/** A chained hop asks as every request its chain's ask took along, as the answer it follows names them; with no answer it can't tell. */
export function hopWorks(ask: RoomAsk | null, follows: string | undefined, botId: string): boolean {
  if (!ask || (ask.state !== "done" && ask.state !== "failed") || askInvalid(ask)) return false;
  const answer = follows ? roomEntry(ask.roomId, follows) : null;
  return Boolean(answer) && lineWorksHere(ask.roomId, answer!, roomPeople(ask.roomId, true), botId);
}

/** Whether `may` holds for every person whose line started the lines a turn answers, by seat: "host" for any of the host's PCs. Anyone's lines will do for a `shared` bot. `ownBots`: only the host's bots may have passed them on. */
export function startersMay(roomId: string, lines: readonly (string | undefined)[], may: (seat: string) => boolean, shared?: boolean, ownBots = false): boolean {
  const people = roomPeople(roomId, true);
  return lines.length > 0 && lines.every((id) => {
    const entry = id ? roomEntry(roomId, id) : null;
    return Boolean(entry) && lineMayHere(roomId, entry!, people, may, shared, ownBots);
  });
}

/** Whether the line may make this bot of the host's work. */
function lineWorksHere(roomId: string, entry: RoomEntry, people: readonly RoomPerson[], botId: string, shared = botShared(roomId, botId)): boolean {
  const access = hostBotAccess(roomId, botId, people);
  return lineMayHere(roomId, entry, people, (seat) => access(seat) !== "answer", shared);
}

function lineMayHere(roomId: string, entry: RoomEntry, people: readonly RoomPerson[], may: (seat: string) => boolean, shared?: boolean, ownBots = false): boolean {
  const { store, hostName } = need();
  const roster = teamBots(roomId);
  const hostBots = (store.groups.find((group) => group.hosted?.roomId === roomId)?.memberIds ?? []).flatMap((id) => {
    const bot = store.bot(id);
    return bot && !bot.hidden ? [bot] : [];
  });
  const names = [hostName(), ...people.filter((person) => !person.host).map((person) => person.name)];
  const as = (id: string) => {
    const person = people.find((candidate) => candidate.id === id);
    return person?.host ? "host" : person ? id : null;
  };
  const person = ({ author }: RoomEntry) => (author.kind === "host" ? "host" : as(author.id));
  const owner = ({ author }: RoomEntry) => {
    const team = roster.find((bot) => bot.id === author.id);
    return !author.owner ? (team ? null : "host") : team?.owner === author.owner ? as(team.owner) : null;
  };
  return chainWorks(entry, {
    shared,
    wrote: (line) => (line.author.kind === "bot" ? owner(line) : person(line)) !== null,
    line: (id) => roomEntry(roomId, id),
    person,
    owner,
    may,
    ...(ownBots ? { through: (id: string) => id === "host" } : {}),
    hosted: ({ author }) => !author.owner,
    woke: (line, botId) => lineWakes(line, line.replyToId ? roomEntry(roomId, line.replyToId) : null, [...hostBots, ...teamBots(roomId, line.at)], names).some((bot) => bot.id === botId),
    hostOff: () => false,
    between: (after, before) => recentRoomEntries(roomId, before.seq - after.seq - 1, before.seq).filter((line) => line.seq > after.seq),
  });
}

function askPermission(ask: RoomAsk) {
  if (ask.asker.kind === "host") return "host";
  const people = roomPeople(ask.roomId, true);
  const person = people.find(({ id }) => id === ask.asker.id);
  const level = person?.host ? "host" : person && hostBotAccess(ask.roomId, ask.botId, people)(person.id) !== "answer" ? "work" : "read-only";
  const entry = roomEntry(ask.roomId, ask.entryId);
  if (!entry) return "read-only";
  if (entry.author.kind !== "bot" || !entry.author.owner) return level;
  if (entry.author.owner !== person?.id || !lineWorksHere(ask.roomId, entry, people, ask.botId)) return "read-only";
  // a shared bot also works for lines nobody can trace: those are never the host's own
  return person?.host && lineWorksHere(ask.roomId, entry, people, ask.botId, false) ? "host" : "work";
}

export const askFromHost = (ask: RoomAsk | null) => Boolean(ask && askPermission(ask) === "host");

const askerWorks = (ask: RoomAsk) => askPermission(ask) !== "read-only";

/** Every ask one turn answers may make the bot work; one read-only asker makes the whole turn read-only. */
export function asksWork(asks: readonly RoomAsk[]): boolean {
  return asks.every(askerWorks);
}

/** Whether a chained hop may work. A shared bot also works when the bot before it could only answer. */
export const hopStarts = (ask: RoomAsk, follows: string | undefined, botId: string) => (botShared(ask.roomId, botId) || askerWorks(ask)) && hopWorks(ask, follows, botId);

/** A teammate this bot only answers is its live turn on the thread: nothing it asks for is approved. */
export function readOnlyAskTurn(roomId: string, threadId: string, botId: string): boolean {
  return teammateAsks(roomId, threadId, botId).some((ask) => !askerWorks(ask));
}

/** A deny that never reached the engine leaves a step open with no card; the request ends so the room moves on. */
export function failTeammateAskTurn(roomId: string, threadId: string, botId: string): void {
  for (const ask of teammateAsks(roomId, threadId, botId)) void endAsk(ask.id, "failed");
}

function writeEnd(ask: RoomAsk, end: AskEnd, text: string, why?: AskWhy, requestIds?: string[]): void {
  if (peopleOnlyRoom(ask.roomId)) return;
  const { store } = need();
  const group = store.groupByThread(ask.threadId);
  const draft = {
    author: { kind: "bot" as const, id: ask.botId, name: botName(ask) },
    text,
    replyToId: ask.entryId,
    askId: ask.id,
    askEnd: end,
    ...(why ? { askWhy: why } : {}),
    ...(requestIds ? { requestIds } : {}),
    ...(ask.grant ? { grant: ask.grant } : {}),
    clean: ask.clean,
  };
  try {
    if (group?.hosted?.roomId === ask.roomId) writeRoomEntry(store, group as HostedGroup, draft);
    else appendRoomEntry(ask.roomId, draft);
  } catch {
    // The room or its asked entry is gone with a deleted room: no one is left to read the line.
  }
}

const endLine = (ask: RoomAsk, end: AskEnd) => askEndLine(end, botName(ask));

/** A running ask whose turn settled on its own: done with an answer, else failed with its line. Null once stopping took it. */
export function settleAsk(id: string, answered: boolean, why?: AskWhy, line?: string): RoomAsk | null {
  const ask = askById(id);
  if (!ask || !moveAsk(id, "running", answered ? "done" : "failed")) return null;
  // a silent turn's hand-off follows this line, so it names every request the turn took along, as an answer does
  if (!answered) writeEnd(ask, "failed", line ?? endLine(ask, "failed"), why, askRequests(ask));
  endRiders(id, answered, why, line);
  return ask;
}

/** The synchronous half of ending: held and queued end now, running takes stopping. */
export function beginEnd(id: string, end: AskEnd, line?: string, why?: AskWhy): "ended" | "stopping" | null {
  const ask = askById(id);
  if (!ask) return null;
  if (ask.state === "held" || ask.state === "queued") {
    if (!moveAsk(id, ask.state, end, line)) return null;
    if (ask.state === "queued") cancelQueuedAsk(id);
    writeEnd(ask, end, line ?? endLine(ask, end), why);
    return "ended";
  }
  // a why holds ":" ("person:<id>"), so a stopping ask with one keeps its end as JSON
  const reason = why ? JSON.stringify({ end, why, ...(line ? { line } : {}) }) : line ? `${end}:${line}` : end;
  if (ask.state !== "running" || !moveAsk(id, "running", "stopping", reason)) return null;
  // A rider ends alone; the turn goes on for its lead ask.
  const lead = leadOf(id);
  if (!lead) return "stopping";
  riding.set(lead[0], lead[1].filter((rider) => rider !== id));
  if (moveAsk(id, "stopping", end)) writeEnd(ask, end, line ?? endLine(ask, end), why);
  return "ended";
}

/** Waits for the native session to end, then makes the terminal move and writes its entry. */
export async function finishEnd(id: string): Promise<boolean> {
  const ask = askById(id);
  if (ask?.state !== "stopping") return false;
  await need().endSession(ask).catch(() => {});
  const { end, line, why } = stoppingReason(ask.reason);
  if (!moveAsk(id, "stopping", end)) return false;
  writeEnd(ask, end, line ?? endLine(ask, end), why);
  endRiders(id, false);
  return true;
}

function stoppingReason(reason = "failed"): { end: AskEnd; line?: string; why?: AskWhy } {
  if (reason.startsWith("{")) return JSON.parse(reason) as { end: AskEnd; line?: string; why?: AskWhy };
  const [end, ...line] = reason.split(":") as [AskEnd, ...string[]];
  return { end, ...(line.length ? { line: line.join(":") } : {}) };
}

/** Every ending of a live ask: Cancel, Leave, Remove, the deadline, room Stop. */
export async function endAsk(id: string, end: AskEnd, line?: string, why?: AskWhy): Promise<boolean> {
  const first = beginEnd(id, end, line, why);
  if (first !== "stopping") return first === "ended";
  let ended: Promise<boolean> | undefined;
  await need().stopTurn(askById(id)!, () => (ended = finishEnd(id))).catch(() => {});
  return ended ?? finishEnd(id);
}

export function askedBy(ask: RoomAsk, by?: string): boolean {
  const entry = roomEntry(ask.roomId, ask.entryId);
  return entry ? chainHalted(entry, { seq: entry.seq, by }, id => roomEntry(ask.roomId, id)) : ask.asker.id === (by ?? "host");
}

/** Whether a bot's live turn belongs to `by` (host when omitted), by the room line it answers. */
export function turnAskedBy(roomId: string, turn: { from: { botId: string }; turnLineId?: string } | undefined, botId: string, read: (id: string) => { roomEntryId?: string } | undefined, by?: string): boolean | undefined {
  const entryId = turn?.from.botId === botId && turn.turnLineId ? read(turn.turnLineId)?.roomEntryId : undefined;
  const entry = entryId ? roomEntry(roomId, entryId) : null;
  return entry ? chainHalted(entry, { seq: entry.seq, by }, (above) => roomEntry(roomId, above)) : undefined;
}

/** Room Stop: queued asks end now; running ones take stopping before the interrupt. `by` pressed it. */
export function stopRoomAsks(roomId: string, by: AskWhy = "host"): string[] {
  return roomAsks(roomId, ["queued", "running"]).filter((ask) => askedBy(ask, by.startsWith("person:") ? by.slice(7) : undefined) && beginEnd(ask.id, "cancelled", undefined, by) === "stopping").map((ask) => ask.id);
}

/** Remove or Leave: end the person's asks once they are out of the room. */
export function revalidatePersonAsks(roomId: string, personId: string): Promise<boolean[]> {
  const asks = roomAsks(roomId, ["queued", "running"]).filter((ask) => ask.asker.kind === "person" && ask.asker.id === personId);
  return Promise.all(asks.map((ask) => {
    const invalid = askInvalid(ask);
    return invalid ? endAsk(ask.id, invalid.end, invalid.line) : false;
  }));
}

/** Runs before its writer answered, who may never return: their first answer still shares this draft's tag. */
export function keepClaim(id: string): void {
  db().prepare("UPDATE asks SET reason = 'resumed' WHERE id = ? AND state = 'queued'").run(id);
}

/** A joined send can survive a reboot before its bot starts. A running turn must never start twice. */
export function failInterruptedAsks(): number {
  if (!existsSync(DB_FILE())) return 0;
  const rows = db().prepare(`SELECT ${ASK_COLUMNS} FROM asks WHERE state IN ('queued', 'running', 'stopping')`).all() as AskRow[];
  let failed = 0;
  for (const ask of rows.map(rowToAsk)) {
    if (ask.state === "queued" && ask.asker.kind === "person" && ask.grant === "work") {
      const invalid = askInvalid(ask);
      const sent = need().store.findLast(ask.threadId, (row) => row.roomEntryId === ask.entryId);
      const handoff = sent?.author?.kind === "bot" && sent.author.owner === ask.asker.id;
      const entry = roomEntry(ask.roomId, ask.entryId);
      if (handoff && entry && !entry.replyToId && invalid?.end === "cancelled") {
        beginEnd(ask.id, "cancelled");
        continue;
      }
      const stop = entry && roomStops(ask.roomId).find(stop => chainHalted(entry, stop, id => roomEntry(ask.roomId, id)));
      if (stop) {
        beginEnd(ask.id, "cancelled", undefined, stop.by ? `person:${stop.by}` : "host");
        continue;
      }
      if (!invalid && (handoff || sent?.role === "user" && (sent.sendId || sent.responderIds?.includes(ask.botId)))) {
        if (handoff && entry?.turnRootId) keepClaim(ask.id);
        runAsk(ask);
        continue;
      }
    }
    const moved = db().prepare("UPDATE asks SET state = 'failed', reason = 'restart', updated_at = ? WHERE id = ? AND state = ?")
      .run(steadyNow(), ask.id, ask.state).changes === 1;
    if (!moved) continue;
    failed += 1;
    writeEnd(ask, "failed", restartLine(need().hostName()));
  }
  return failed;
}

/** A queued ask starts: work on the room's queue, words through its hook. */
export function runAsk(ask: RoomAsk): void {
  const { dispatch, instance } = need();
  if (peopleOnlyRoom(ask.roomId)) return void endAsk(ask.id, "failed");
  if (ask.grant === "work") return dispatch(ask);
  if (roomAskHooks.words) return roomAskHooks.words(ask, instance(ask.botId, ask.threadId));
  void endAsk(ask.id, "failed");
}

const heldWith = (ask: RoomAsk) => roomAsks(ask.roomId, ["held"]).filter((row) => row.botId === ask.botId && row.asker.id === ask.asker.id);

/** The turn's lines wait for the bot's owner to open their 1:1 for them. A person's newer question takes the place of their older one. */
export function holdForOwner(asks: readonly RoomAsk[]): void {
  for (const ask of asks) for (const old of heldWith(ask)) moveAsk(old.id, "held", "cancelled");
  for (const { roomId, threadId, botId, asker, entryId, quoteId, clean } of asks) {
    createAsk({ roomId, threadId, botId, asker, entryId, ...(quoteId ? { quoteId } : {}), clean });
  }
}

/** The questions open for the owner here. One that makes no sense any more goes for good. */
export function ownerAsks(roomId: string): OwnerAsk[] {
  if (!deps) return [];
  const held = roomAsks(roomId, ["held"]);
  if (!held.length) return [];
  const peopleOnly = peopleOnlyRoom(roomId);
  const people = roomPeople(roomId, true);
  const entries = roomEntriesById(roomId, held.flatMap((ask) => ask.quoteId ? [ask.entryId, ask.quoteId] : [ask.entryId]));
  const open = new Map<string, OwnerAsk>();
  for (const ask of held) {
    const entry = entries.get(ask.entryId);
    if (!entry || askInvalid(ask, peopleOnly, people)) {
      moveAsk(ask.id, "held", "cancelled");
      continue;
    }
    const key = `${ask.botId} ${ask.asker.id}`;
    const quote = ask.quoteId ? entries.get(ask.quoteId) : undefined;
    const text = questionText(entry, quote && openLine(quote));
    const first = open.get(key);
    if (first) first.text += `\n${text}`;
    else open.set(key, { id: ask.id, botId: ask.botId, person: { id: ask.asker.id, name: entry.author.name }, text });
  }
  return [...open.values()];
}

/** The owner's answer; false when another screen gave it first. */
export function answerHeld(id: string, allow: boolean): boolean {
  const ask = askById(id);
  // a bot list that did not load: the question waits for a start that reads it
  if (ask?.state !== "held" || (allow && !need().store.bot(ask.botId))) return false;
  return heldWith(ask).map((row) => (allow ? Boolean(admitAsk(row.id, "work")) : askInvalid(row) ? moveAsk(row.id, "held", "cancelled") : beginEnd(row.id, "cancelled") === "ended")).some(Boolean);
}

/** Sharing the bot is the yes to every question held for it, oldest first. */
export function startHeld(roomId: string, botId: string): void {
  // a bot list that did not load: the questions wait on, as in answerHeld
  if (!deps?.store.bot(botId)) return;
  for (const ask of roomAsks(roomId, ["held"])) if (ask.botId === botId) admitAsk(ask.id, "work");
}

/** Allow or Answer only: one held > queued move, then it runs. */
export function admitAsk(id: string, grant: RoomGrant): RoomAsk | null {
  const ask = askById(id);
  if (ask?.state !== "held") return null;
  const moved = db().prepare("UPDATE asks SET state = 'queued', grant_kind = ?, allowed = 1, updated_at = ? WHERE id = ? AND state = 'held'")
    .run(grant, steadyNow(), id).changes === 1;
  if (!moved) return null;
  const admitted = { ...ask, grant, allowed: true, state: "queued" as const };
  runAsk(admitted);
  return admitted;
}
