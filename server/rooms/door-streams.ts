// The door's open streams and sockets per room and person: live frames, the
// 15 s heartbeat, and the cut that Remove, Leave and revoke make.
import type { ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import type { RoomCouncil } from "../../shared/council.ts";
import type { GroupPlan } from "../../shared/group-steps.ts";
import type { AskEnd, AskWhy } from "../../shared/ask-end.ts";
import type { RoomRule } from "../../shared/room-routing.ts";
import type { ToolStep } from "../../shared/tool-step.ts";
import type { RoomModel } from "../../shared/room-model.ts";
import { isVisitor, type RoomJoin, type VisitorMark, type VisitorsHere } from "../../shared/visitors.ts";
import type { OwnerAsk } from "../owner-search.ts";
import type { RoomNotice } from "../store.ts";
import { visitorLine, type RoomAuthor, type RoomEntry, type RoomFile } from "./db.ts";
import { RoomSteps } from "./steps.ts";
import { VISITOR_STAND_IN } from "./visitor-lines.ts";

/** The relay cuts a socket idle for 10 minutes. */
export const HEARTBEAT_MS = 15_000;
export const MAX_BACKLOG_BYTES = 1024 * 1024;
/** A reader that stops reading can hold the `ended` flush open forever. */
export const ENDED_FLUSH_MS = 5_000;
export const ROOM_LINE_BATCH = 10;

export interface DoorEntry {
  seq: number;
  id: string;
  at: number;
  author: RoomAuthor;
  seat?: string;
  text: string;
  /** A PC that keeps this in place of a line asks for the original after an update. */
  standIn?: true;
  replyToId?: string;
  turnRootId?: string;
  requestIds?: string[];
  responderIds?: string[];
  files?: RoomFile[];
  typed?: string;
  askEnd?: AskEnd;
  askWhy?: AskWhy;
}

export interface DoorState {
  version: number;
  picture?: string;
  notice?: RoomNotice;
  roomName: string;
  instructions: string;
  /** Who answers a plain line; a joined PC shows from it what a line will wake. */
  answers?: RoomRule;
  host: string;
  /** `guestLinks`: this host takes the guest link from the owner's other PCs; an older one never says so. */
  me: { id: string; name: string; host?: true; pinned?: boolean; guestLinks?: true };
  /** Only hosts that take owner actions send this list, even when empty, to the owner's PCs. */
  removed?: Array<{ id: string; name: string }>;
  hostSeats?: string[];
  joins?: RoomJoin[];
  /** While people outside the team can read along. */
  visitors?: VisitorsHere;
  botSyncIds?: Record<string, string>;
  /** What teammates taught the host's bots, waiting for the owner. */
  lessons?: OwnerAsk[];
  /** Versions of Settings photos, and of the host's bots' photos; each PC fetches a picture once per version. */
  hostPhoto?: string;
  /** `works`: some bot of the host's works for them, the one thing an older PC reads. */
  people: Array<{ id: string; name: string; works: boolean; guestLinks?: true; photo?: string }>;
  /** People the older per-person switch is on for. */
  workers: string[];
  /** `model` is each bot's engine and model name, as the PC that runs it sent them; `shared` its owner's Share with everyone, absent until used. */
  bots: Array<{ id: string; name: string; color: string; mascotStyle?: string; photo?: string; model?: RoomModel; shared?: boolean }>;
  /** Teammates' own bots; only a host that takes them sends this. */
  teamBots: Array<{ id: string; name: string; color: string; owner: string; portrait?: string; mascotStyle?: string; model?: RoomModel; shared?: boolean }>;
  myAsks: never[];
}

/** `by` is "host", "person:<id>" or "bot:<id>". */
export interface LineReactions {
  id: string;
  marks: Array<{ emoji: string; by: string }>;
}

export interface LineVisitorMarks {
  id: string;
  marks: VisitorMark[];
}

/** The room's copies of files a line links, by the href as written; an empty set takes them back. */
export interface LineLinks {
  id: string;
  links: Record<string, RoomFile>;
}

/** A bot answering now, on any PC in the room; `since` is when the host first saw it. A host bot also says whose ask ("host" or "person:<id>") and its step; older hosts send neither. */
import type { HelperStatus } from "../../shared/helper-job.ts";

export interface RoomWorking {
  id: string;
  since: number;
  asker?: string;
  askId?: string;
  step?: ToolStep;
}

/** Older guests drop an unknown kind, so this never breaks their stream. A `reset` frame starts a full set. `status` is who is on now and which bots are answering. */
export type DoorFrame =
  | { kind: "steps"; plan?: GroupPlan }
  | { kind: "status"; working: RoomWorking[]; helping?: RoomWorking[]; online: string[]; /** Who has something to stop. */ askers?: string[]; waiting?: string[]; turns?: string[]; helpers?: HelperStatus[]; offset?: number; more?: boolean }
  /** How long ago each bot's latest step was; null once its turn is over. */
  | { kind: "clock"; steps: Array<{ id: string; ago: number | null }> }
  /** `coming`: files the line links are on their way. */
  | { kind: "entry"; entry: DoorEntry; coming?: true }
  | { kind: "state"; state: DoorState }
  /** A part of the owner's waiting questions as JSON text, only on the owner's own PCs. */
  | { kind: "ownerAsks" | "questions"; part: string; offset: number; more: boolean }
  | { kind: "reactions"; reset?: true; lines: LineReactions[] }
  /** Apart from the reactions, which a teammate's bots read. */
  | { kind: "visitorMarks"; reset?: true; lines: LineVisitorMarks[] }
  /** `coming` is every line whose linked files are still on their way. */
  | { kind: "links"; reset?: true; lines: LineLinks[]; coming?: string[] }
  | { kind: "councils"; reset?: true; lines: RoomCouncil[] }
  | { kind: "deleted"; ids: string[]; count?: number }
  | { kind: "reset" }
  | { kind: "stop"; seq: number; by?: string }
  /** The room's last Stop, for a PC that may have missed it. */
  | { kind: "stopped"; seq: number; until?: number; by?: string }
  | { kind: "ended" };

export interface DoorStream {
  id: string;
  roomId: string;
  personId: string;
  res: ServerResponse;
  /** Asked with `with=bots`; anyone else reads a bot as a person by its name. */
  bots: boolean;
  largeFiles?: boolean;
  media?: boolean;
  /** Live frames held until replay is done; null once live. */
  buffer: DoorFrame[] | null;
  heldBytes?: number;
  turns: Map<string, { askId: string; more: boolean }>;
}

const streams = new Set<DoorStream>();
let streamsChanged: ((roomId: string, personId: string) => void) | null = null;

/** Called when a person's stream opens, closes or carries a turn the working list missed. */
export function onDoorStreamsChanged(listener: typeof streamsChanged): void {
  streamsChanged = listener;
}
const sockets = new Map<string, Set<Duplex>>();
const personKey = (roomId: string, personId: string) => `${roomId}\n${personId}`;

/** Lines whose linked files are on their way, brought by "host" or a person. Only in memory: a restart ends every copy. */
const coming = new Map<string, { roomId: string; by: string; landed: Promise<void>; land: () => void }>();
const posting = new Map<string, { by: string; ids: string[] }>();

/** What the bot posts in this same step goes out as waiting for its linked files, until the function this returns is called. A person's PC posts one line at a time. */
export function bringLinks(roomId: string, botId: string, by: string): () => void {
  const key = `${roomId}\n${botId}`;
  const lines = { by, ids: [] as string[] };
  posting.set(key, lines);
  queueMicrotask(() => { if (posting.get(key) === lines) posting.delete(key); });
  return () => landLinks(lines.ids);
}

/** No more files come for these lines: whoever waits for them goes on. */
export function landLinks(ids: readonly string[]): void {
  const held = ids.flatMap((id) => coming.get(id) ?? []);
  for (const id of ids) coming.delete(id);
  for (const { land } of held) land();
  for (const roomId of new Set(held.map((line) => line.roomId))) broadcastDoorLinks(roomId, []);
}

/** Ends once no file the line links is on its way any more. */
export const linksLanded = async (id: string): Promise<void> => coming.get(id)?.landed;

const comingLines = (roomId: string, by?: string) => [...coming].flatMap(([id, line]) => (line.roomId === roomId && (!by || line.by === by) ? [id] : []));

/** For a `links` frame; one without it says no file is on its way. */
export function linksComing(roomId: string): { coming?: string[] } {
  const ids = comingLines(roomId);
  return ids.length ? { coming: ids } : {};
}

function waitsForLinks(roomId: string, { id, author }: RoomEntry): boolean {
  const lines = author.kind === "bot" ? posting.get(`${roomId}\n${author.id}`) : undefined;
  if (!lines || (lines.by !== "host" && lines.ids.length)) return false;
  let land = () => {};
  coming.set(id, { roomId, by: lines.by, landed: new Promise((resolve) => (land = resolve)), land: () => land() });
  lines.ids.push(id);
  return true;
}

/** Builds before bots in rooms parse only host and person authors. */
const wireAuthor = (author: RoomAuthor, bots: boolean): RoomAuthor =>
  bots || author.kind !== "bot" ? author : { kind: "person", id: `bot-${author.id}`, name: author.name };

export const doorEntry = (entry: RoomEntry, bots = true): DoorEntry => ({
  seq: entry.seq,
  id: entry.id,
  at: entry.at,
  author: wireAuthor(entry.author, bots),
  ...(entry.seat ? { seat: entry.seat } : {}),
  text: entry.text,
  ...(entry.replyToId ? { replyToId: entry.replyToId } : {}),
  ...(bots && entry.turnRootId ? { turnRootId: entry.turnRootId } : {}),
  ...(bots && entry.requestIds ? { requestIds: entry.requestIds } : {}),
  ...(bots && entry.responderIds ? { responderIds: entry.responderIds } : {}),
  ...(entry.files ? { files: entry.files } : {}),
  ...(entry.typed === undefined ? {} : { typed: entry.typed }),
  ...(entry.askEnd ? { askEnd: entry.askEnd } : {}),
  ...(entry.askWhy ? { askWhy: entry.askWhy } : {}),
  ...(entry.unshared ? { unshared: true } : {}),
});

/** The only types builds before video and audio parse; any other fails their whole line or snapshot. */
const OLDER_FILE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "application/zip", "application/x-ole-storage", "text/plain"]);

export function compatibleDoorEntry(entry: DoorEntry, largeFiles: boolean, media = true): DoorEntry {
  if (!entry.files?.length || (largeFiles && media)) return entry;
  const fits = (file: RoomFile) => (media || OLDER_FILE_TYPES.has(file.type)) && (largeFiles || (!file.deleted && file.bytes <= 25 * 1024 ** 2));
  const files = entry.files.filter(fits).slice(0, largeFiles ? undefined : 10);
  const omitted = entry.files.filter((file) => !file.deleted && !files.includes(file));
  return { ...entry, files, ...(omitted.length ? { standIn: true } : {}), text: [entry.text, ...omitted.map((file) => file.name)].filter(Boolean).join("\n").slice(0, 20_000) };
}

/** The words of somebody outside the team go only to a PC that keeps them from its bots. */
function visitorEntry(res: ServerResponse, entry: DoorEntry): DoorEntry {
  const line = res.req?.headers["x-orbit-room-visitors"] === "1" ? visitorLine(entry.id) : null;
  return line ? doorEntry(line) : { ...entry, text: VISITOR_STAND_IN, standIn: true };
}

export function guestEntry(res: ServerResponse, entry: DoorEntry, largeFiles = true, media = true): DoorEntry {
  const line = compatibleDoorEntry(isVisitor(entry.author) ? visitorEntry(res, entry) : entry, largeFiles, media);
  return line.files && line.files.length > 50 && res.req?.headers["x-orbit-room-many-files"] !== "1" ? { ...line, files: line.files.slice(0, 50), standIn: true } : line;
}

/** Remembers which sockets a person used, so Remove can cut keep-alive ones too. */
export function trackDoorSocket(roomId: string, personId: string, socket: Duplex): void {
  const key = personKey(roomId, personId);
  let open = sockets.get(key);
  if (!open) sockets.set(key, (open = new Set()));
  if (open.has(socket)) return;
  const set = open;
  set.add(socket);
  socket.once("close", () => {
    set.delete(socket);
    if (!set.size && sockets.get(key) === set) sockets.delete(key);
  });
}

export function writeLive(res: ServerResponse, chunk: string): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(chunk);
  // A reader this far behind gets cut; it reconnects with `after` and catches up.
  if (res.writableLength > MAX_BACKLOG_BYTES) res.destroy();
}

/** The last frame, then the socket goes, also when its reader stopped reading. */
export function endLive(res: ServerResponse, last: string): Duplex | null {
  const { socket } = res;
  res.end(last, () => socket?.destroy());
  setTimeout(() => socket?.destroy(), ENDED_FLUSH_MS).unref();
  return socket;
}

function frameText(stream: DoorStream, frame: DoorFrame): string {
  const sent = frame.kind === "entry"
    ? { kind: "entry", entry: guestEntry(stream.res, { ...frame.entry, author: wireAuthor(frame.entry.author, stream.bots), turnRootId: stream.bots ? frame.entry.turnRootId : undefined, requestIds: stream.bots ? frame.entry.requestIds : undefined }, stream.largeFiles !== false, stream.media !== false), coming: frame.coming }
    : frame.kind === "status" && frame.helping?.length && stream.res.req?.headers["x-orbit-room-helping"] !== "1"
      ? { ...frame, working: [...frame.working, ...frame.helping] }
      : frame;
  return `data: ${JSON.stringify(sent)}\n\n`;
}

export function writeFrame(stream: DoorStream, frame: DoorFrame): void {
  writeLive(stream.res, frameText(stream, frame));
}

/** The catch-up waits on drain, so a long one never trips the cut live frames get. */
export async function writeCatchUp(stream: DoorStream, frames: Iterable<DoorFrame>): Promise<void> {
  const { res } = stream;
  for (const frame of frames) {
    if (res.writableEnded || res.destroyed) return;
    if (res.write(frameText(stream, frame))) continue;
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        resolve();
      };
      res.on("drain", done);
      res.on("close", done);
    });
  }
}

/** Registered and buffering: live frames wait until goLive. */
export function openDoorStream(roomId: string, personId: string, res: ServerResponse, bots = false, largeFiles = true, media = true, id: string = globalThis.crypto.randomUUID()): DoorStream {
  const stream: DoorStream = { id, roomId, personId, res, bots, buffer: [], largeFiles, media, turns: new Map() };
  streams.add(stream);
  streamsChanged?.(roomId, personId);
  const heartbeat = setInterval(() => writeLive(res, ": ping\n\n"), HEARTBEAT_MS);
  res.once("close", () => {
    clearInterval(heartbeat);
    if (streams.delete(stream)) streamsChanged?.(roomId, personId);
    // a PC that went away brings nothing more
    landLinks(comingLines(roomId, personId));
  });
  return stream;
}

/** Flushes what arrived during replay, minus entries replay already sent. */
export function goLive(stream: DoorStream, sentThrough: number): void {
  const held = stream.buffer ?? [];
  stream.buffer = null;
  for (const frame of held) {
    if (frame.kind !== "entry" || frame.entry.seq > sentThrough) writeFrame(stream, frame);
  }
}

function deliver(stream: DoorStream, frame: DoorFrame): void {
  if (!stream.buffer) return writeFrame(stream, frame);
  stream.buffer.push(frame);
  stream.heldBytes = (stream.heldBytes ?? 0) + JSON.stringify(frame).length;
  // A catch-up the reader stopped draining holds live frames; cut it like a live backlog.
  if (stream.heldBytes > MAX_BACKLOG_BYTES) stream.res.destroy();
}

type LineTold = { line(roomId: string, entry: RoomEntry): void; links(roomId: string, lines: LineLinks[]): void; deleted(roomId: string, ids: string[]): void };
let guests: LineTold | null = null;
/** The guests' own door hears of each new line, the copies that land behind its links and each deleted file. */
export function onRoomLine(listener: LineTold | null): void {
  guests = listener;
}

const roomStreams = (roomId: string) => [...streams].filter((stream) => stream.roomId === roomId);

export function broadcastDoorDeleted(roomId: string, ids: string[], count: number): void {
  guests?.deleted(roomId, ids);
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "deleted", ids, count });
}

export function broadcastDoorEntry(roomId: string, entry: RoomEntry): void {
  const waits = waitsForLinks(roomId, entry);
  guests?.line(roomId, entry);
  if (!streams.size) return;
  noteTeamTurn(roomId, entry);
  const frame: DoorFrame = { kind: "entry", entry: doorEntry(entry), ...(waits ? { coming: true } : {}) };
  for (const stream of roomStreams(roomId)) deliver(stream, frame);
}

export function broadcastDoorStop(roomId: string, seq: number, by?: string): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "stop", seq, by });
}

export function broadcastDoorReactions(roomId: string, lines: LineReactions[]): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "reactions", lines });
}

export function broadcastDoorVisitorMarks(roomId: string, lines: LineVisitorMarks[]): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "visitorMarks", lines });
}

export function broadcastDoorCouncils(roomId: string, lines: RoomCouncil[]): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "councils", lines });
}

export function broadcastDoorLinks(roomId: string, lines: LineLinks[]): void {
  guests?.links(roomId, lines);
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "links", lines, ...linksComing(roomId) });
}

export function sendDoorState(roomId: string, stateFor: (personId: string) => DoorState | null): void {
  for (const stream of roomStreams(roomId)) {
    const state = stateFor(stream.personId);
    if (state) deliver(stream, { kind: "state", state });
  }
}

/** A guest drops a stream whose frame passes 256 KB, and each quote in a part doubles. */
const OWNER_ASKS_PART = 96 * 1024;

/** `asks` is the whole list as JSON text; its questions can be any length. */
export function ownerAskFrames(asks: string, kind: "ownerAsks" | "questions" = "ownerAsks"): DoorFrame[] {
  const frames: DoorFrame[] = [];
  for (let offset = 0; offset < asks.length; offset += OWNER_ASKS_PART) {
    frames.push({ kind, part: asks.slice(offset, offset + OWNER_ASKS_PART), offset, more: offset + OWNER_ASKS_PART < asks.length });
  }
  return frames;
}

export function sendOwnerAsks(roomId: string, isOwner: (personId: string) => boolean, asks: string, kind?: "questions"): void {
  const frames = ownerAskFrames(asks, kind);
  for (const stream of roomStreams(roomId)) if (isOwner(stream.personId)) for (const frame of frames) deliver(stream, frame);
}

export function broadcastDoorPlan(roomId: string, plan: GroupPlan): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "steps", plan });
}

type RoomStatus = { working: RoomWorking[]; helping?: RoomWorking[]; online: string[]; askers?: string[]; waiting?: string[]; turns?: string[]; helpers?: HelperStatus[] };
export function statusFrames(status: RoomStatus): DoorFrame[] {
  const { helpers, ...base } = status;
  if (!helpers || helpers.length <= 200) return [{ kind: "status", ...status }];
  const frames: DoorFrame[] = [];
  for (let offset = 0; offset < helpers.length; offset += 200) {
    frames.push({ kind: "status", ...base, helpers: helpers.slice(offset, offset + 200), offset, more: offset + 200 < helpers.length });
  }
  return frames;
}

export function broadcastDoorStatus(roomId: string, status: RoomStatus): void {
  const frames = statusFrames(status);
  for (const stream of roomStreams(roomId)) for (const frame of frames) deliver(stream, frame);
}

let stepTold: ((roomId: string, id: string, at: number | null) => void) | null = null;

/** Called when a bot in a hosted room moves to a new step, for the host's own windows. */
export function onHostStep(listener: typeof stepTold): void {
  stepTold = listener;
}

/** The latest step of every bot answering in a hosted room, on this PC or a teammate's. */
export const hostSteps = new RoomSteps((roomId, id, at) => {
  const ago = at === null ? null : Math.max(0, Date.now() - at);
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "clock", steps: [{ id, ago }] });
  stepTold?.(roomId, id, at);
});

const teamWorking = new Map<string, Map<string, { owner: string; since: number; askId?: string }>>();

/** Bots whose turn is over while their helper works on. Apart, for what waits on a turn reads the list above. */
const teamHelping = new Map<string, Array<{ id: string; owner: string; since: number }>>();

/** The lines each owner's bots and their helpers work for; an older PC does not say. */
const teamHeld = new Map<string, readonly string[]>();

/** The lines teammates' bots and helpers are known to work for. */
export function teamHeldAsks(roomId: string): string[] {
  const prefix = `${roomId}\n`;
  const out: string[] = [];
  for (const [key, held] of teamHeld) if (key.startsWith(prefix)) out.push(...held);
  return out;
}

/** Undefined when nobody can tell whom a teammate's helper works for. */
export function teamAsks(roomId: string): string[] | undefined {
  const helping = teamHelping.get(roomId) ?? [];
  if (helping.some((bot) => !teamHeld.has(personKey(roomId, bot.owner)))) return undefined;
  return teamHeldAsks(roomId);
}

function noteTeamTurn(roomId: string, { author, turnRootId, replyToId, typed, files, askEnd }: RoomEntry): void {
  const askId = turnRootId ?? replyToId;
  if (!author.owner || !askId || files?.length) return;
  const sending = roomStreams(roomId).filter((stream) => stream.personId === author.owner);
  for (const { turns } of sending) {
    if (turnRootId || (typed === "" && !askEnd)) turns.set(author.id, { askId, more: typed === "" });
    else if (turns.get(author.id)?.askId === askId) turns.delete(author.id);
  }
  // Older PCs need the turn before the post, even when the working update was lost.
  if (sending.length && turnRootId && !teamWorking.get(roomId)?.has(author.id)) streamsChanged?.(roomId, author.owner);
}

export function endTeamTurns(roomId: string, ends: (id: string, askId?: string) => boolean): void {
  const owners = new Set<string>();
  for (const stream of roomStreams(roomId)) {
    for (const [id, turn] of stream.turns) {
      if (ends(id, turn.askId) && stream.turns.delete(id)) owners.add(stream.personId);
    }
  }
  const working = teamWorking.get(roomId);
  for (const [id, bot] of working ?? []) {
    if (!ends(id, bot.askId)) continue;
    working!.delete(id);
    hostSteps.clear(roomId, id);
    owners.add(bot.owner);
  }
  if (!working?.size) teamWorking.delete(roomId);
  const prefix = `${roomId}\n`;
  const clearedOwners = new Set<string>();
  for (const [key, held] of [...teamHeld]) {
    if (!key.startsWith(prefix)) continue;
    const keep = held.filter((askId) => !ends("", askId));
    if (keep.length === held.length) continue;
    const owner = key.slice(prefix.length);
    owners.add(owner);
    if (keep.length) teamHeld.set(key, keep);
    else { teamHeld.delete(key); clearedOwners.add(owner); }
  }
  const helping = teamHelping.get(roomId) ?? [];
  const left = helping.filter((bot) => !ends(bot.id) && !clearedOwners.has(bot.owner));
  teamHelping.set(roomId, left);
  for (const bot of helping) if (!left.includes(bot)) owners.add(bot.owner);
  for (const owner of owners) streamsChanged?.(roomId, owner);
}

/** When each team bot's present work was first seen; it outlives a lost stream. */
const teamStarts = new Map<string, { askId?: string; since: number }>();

function teamStart(roomId: string, id: string, askId: string | undefined): number {
  const key = `${roomId}\n${id}`;
  const held = teamStarts.get(key);
  // no ask: its bot waits for an answer in the middle of the same work
  const start = held && (!askId || !held.askId || held.askId === askId) ? { since: held.since, askId: askId ?? held.askId } : { since: Date.now(), askId };
  teamStarts.set(key, start);
  return start.since;
}

/** An owner's PC lost its stream: its bots leave the line, and the work goes on. */
export const teamBotsAway = (roomId: string, owner: string): void => setTeamBotsWorking(roomId, owner, [], undefined, [], undefined, true);

/** An owner's PC says which of its bots answer now, and which line. */
export function setTeamBotsWorking(roomId: string, owner: string, ids: readonly string[], askOf: (id: string) => string | undefined = () => undefined, helping: readonly string[] = [], held?: readonly string[], away = false): void {
  if (held) teamHeld.set(personKey(roomId, owner), held);
  else teamHeld.delete(personKey(roomId, owner));
  const helped = teamHelping.get(roomId) ?? [];
  teamHelping.set(roomId, [...helped.filter((bot) => bot.owner !== owner), ...helping.map((id) => ({ id, owner, since: helped.find((bot) => bot.id === id)?.since ?? Date.now() }))]);
  for (const stream of roomStreams(roomId)) {
    if (stream.personId !== owner) continue;
    for (const [id, turn] of stream.turns) {
      const ask = askOf(id);
      if (ids.includes(id) ? ask && ask !== turn.askId : !turn.more) stream.turns.delete(id);
    }
  }
  const room = teamWorking.get(roomId) ?? new Map<string, { owner: string; since: number; askId?: string }>();
  for (const [id, bot] of room) {
    if (bot.owner !== owner || ids.includes(id)) continue;
    room.delete(id);
    if (!away) teamStarts.delete(`${roomId}\n${id}`);
    hostSteps.clear(roomId, id);
  }
  for (const id of ids) room.set(id, { owner, since: teamStart(roomId, id, askOf(id)), askId: askOf(id) });
  if (room.size) teamWorking.set(roomId, room);
  else teamWorking.delete(roomId);
}

export const teamBotsWorking = (roomId: string): RoomWorking[] => [...(teamWorking.get(roomId) ?? [])].map(([id, { since, askId }]) => ({ id, since, askId }));

export const teamBotsHelping = (roomId: string): RoomWorking[] => (teamHelping.get(roomId) ?? []).map(({ id, since }) => ({ id, since }));

export const teamBotTurns = (roomId: string) => new Set(roomStreams(roomId).flatMap((stream) => [...stream.turns.keys()]));

/** People with a live stream: their PC is on and in the room now. */
export const onlinePeople = (roomId: string) => [...new Set(roomStreams(roomId).map((stream) => stream.personId))];

export const doorStreamIds = (roomId: string, personId: string) =>
  roomStreams(roomId).filter((stream) => stream.personId === personId).map((stream) => stream.id);

export const doorStreamCount = (roomId: string, personId: string) => doorStreamIds(roomId, personId).length;

export const anyDoorStreams = () => streams.size > 0;

/** Sends `ended`, closes the person's streams and cuts every other socket of theirs but `keep`. */
export function endDoorPerson(roomId: string, personId: string, keep?: Duplex): void {
  const ending = new Set<Duplex>();
  for (const stream of roomStreams(roomId)) {
    if (stream.personId !== personId) continue;
    streams.delete(stream);
    const socket = endLive(stream.res, `data: ${JSON.stringify({ kind: "ended" } satisfies DoorFrame)}\n\n`);
    if (socket) ending.add(socket);
  }
  const key = personKey(roomId, personId);
  for (const socket of sockets.get(key) ?? []) {
    if (socket !== keep && !ending.has(socket)) socket.destroy();
  }
  sockets.delete(key);
  streamsChanged?.(roomId, personId);
}

export function endDoorRoom(roomId: string): void {
  const people = new Set([...roomStreams(roomId).map((stream) => stream.personId)]);
  for (const key of sockets.keys()) if (key.startsWith(`${roomId}\n`)) people.add(key.slice(roomId.length + 1));
  for (const personId of people) endDoorPerson(roomId, personId);
}
