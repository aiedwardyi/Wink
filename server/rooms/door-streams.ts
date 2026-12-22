// The door's open streams and sockets per room and person: live frames, the
// 15 s heartbeat, and the cut that Remove, Leave and revoke make.
import type { ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import type { GroupPlan } from "../../shared/group-steps.ts";
import type { AskEnd, AskWhy } from "../../shared/ask-end.ts";
import type { RoomRule } from "../../shared/room-routing.ts";
import type { ToolStep } from "../../shared/tool-step.ts";
import type { RoomModel } from "../../shared/room-model.ts";
import type { RoomNotice } from "../store.ts";
import type { RoomAuthor, RoomEntry, RoomFile } from "./db.ts";
import { RoomSteps } from "./steps.ts";

/** The relay cuts a socket idle for 10 minutes. */
export const HEARTBEAT_MS = 15_000;
export const MAX_BACKLOG_BYTES = 1024 * 1024;
/** A reader that stops reading can hold the `ended` flush open forever. */
export const ENDED_FLUSH_MS = 5_000;

export interface DoorEntry {
  seq: number;
  id: string;
  at: number;
  author: RoomAuthor;
  seat?: string;
  text: string;
  replyToId?: string;
  turnRootId?: string;
  requestIds?: string[];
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
  me: { id: string; name: string; host?: true; pinned?: boolean };
  hostSeats?: string[];
  botSyncIds?: Record<string, string>;
  /** Versions of Settings photos; each PC fetches a picture once per version. */
  hostPhoto?: string;
  people: Array<{ id: string; name: string; works: boolean; photo?: string }>;
  /** `model` is each bot's engine and model name, as the PC that runs it sent them. */
  bots: Array<{ id: string; name: string; color: string; mascotStyle?: string; model?: RoomModel }>;
  /** Teammates' own bots; only a host that takes them sends this. */
  teamBots: Array<{ id: string; name: string; color: string; owner: string; portrait?: string; mascotStyle?: string; model?: RoomModel }>;
  myAsks: never[];
}

/** `by` is "host", "person:<id>" or "bot:<id>". */
export interface LineReactions {
  id: string;
  marks: Array<{ emoji: string; by: string }>;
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
  | { kind: "status"; working: RoomWorking[]; online: string[]; waiting?: string[]; helpers?: HelperStatus[]; offset?: number; more?: boolean }
  /** How long ago each bot's latest step was; null once its turn is over. */
  | { kind: "clock"; steps: Array<{ id: string; ago: number | null }> }
  | { kind: "entry"; entry: DoorEntry }
  | { kind: "state"; state: DoorState }
  | { kind: "reactions"; reset?: true; lines: LineReactions[] }
  | { kind: "deleted"; ids: string[]; count?: number }
  | { kind: "reset" }
  | { kind: "stop" }
  | { kind: "ended" };

export interface DoorStream {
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
}

const streams = new Set<DoorStream>();
let streamsChanged: ((roomId: string, personId: string) => void) | null = null;

/** Called when a person's stream opens or closes, for the online list. */
export function onDoorStreamsChanged(listener: typeof streamsChanged): void {
  streamsChanged = listener;
}
const sockets = new Map<string, Set<Duplex>>();
const personKey = (roomId: string, personId: string) => `${roomId}\n${personId}`;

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
  ...(entry.files ? { files: entry.files } : {}),
  ...(entry.typed === undefined ? {} : { typed: entry.typed }),
  ...(entry.askEnd ? { askEnd: entry.askEnd } : {}),
  ...(entry.askWhy ? { askWhy: entry.askWhy } : {}),
});

/** The only types builds before video and audio parse; any other fails their whole line or snapshot. */
const OLDER_FILE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "application/zip", "application/x-ole-storage", "text/plain"]);

export function compatibleDoorEntry(entry: DoorEntry, largeFiles: boolean, media = true): DoorEntry {
  if (!entry.files?.length || (largeFiles && media)) return entry;
  const fits = (file: RoomFile) => (media || OLDER_FILE_TYPES.has(file.type)) && (largeFiles || (!file.deleted && file.bytes <= 25 * 1024 ** 2));
  const files = entry.files.filter(fits).slice(0, largeFiles ? undefined : 10);
  const omitted = entry.files.filter((file) => !file.deleted && !files.includes(file));
  return { ...entry, files, text: [entry.text, ...omitted.map((file) => file.name)].filter(Boolean).join("\n").slice(0, 20_000) };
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

function write(stream: DoorStream, chunk: string): void {
  if (stream.res.writableEnded || stream.res.destroyed) return;
  stream.res.write(chunk);
  // A reader this far behind gets cut; it reconnects with `after` and catches up.
  if (stream.res.writableLength > MAX_BACKLOG_BYTES) stream.res.destroy();
}

function frameText(stream: DoorStream, frame: DoorFrame): string {
  const sent = frame.kind === "entry" ? { kind: "entry", entry: compatibleDoorEntry({ ...frame.entry, author: wireAuthor(frame.entry.author, stream.bots), turnRootId: stream.bots ? frame.entry.turnRootId : undefined, requestIds: stream.bots ? frame.entry.requestIds : undefined }, stream.largeFiles !== false, stream.media !== false) } : frame;
  return `data: ${JSON.stringify(sent)}\n\n`;
}

export function writeFrame(stream: DoorStream, frame: DoorFrame): void {
  write(stream, frameText(stream, frame));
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
export function openDoorStream(roomId: string, personId: string, res: ServerResponse, bots = false, largeFiles = true, media = true): DoorStream {
  const stream: DoorStream = { roomId, personId, res, bots, buffer: [], largeFiles, media };
  streams.add(stream);
  streamsChanged?.(roomId, personId);
  const heartbeat = setInterval(() => write(stream, ": ping\n\n"), HEARTBEAT_MS);
  res.once("close", () => {
    clearInterval(heartbeat);
    if (streams.delete(stream)) streamsChanged?.(roomId, personId);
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

const roomStreams = (roomId: string) => [...streams].filter((stream) => stream.roomId === roomId);

export function broadcastDoorDeleted(roomId: string, ids: string[], count: number): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "deleted", ids, count });
}

export function broadcastDoorEntry(roomId: string, entry: RoomEntry): void {
  if (!streams.size) return;
  const frame: DoorFrame = { kind: "entry", entry: doorEntry(entry) };
  for (const stream of roomStreams(roomId)) deliver(stream, frame);
}

export function broadcastDoorStop(roomId: string): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "stop" });
}

export function broadcastDoorReactions(roomId: string, lines: LineReactions[]): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "reactions", lines });
}

export function sendDoorState(roomId: string, stateFor: (personId: string) => DoorState | null): void {
  for (const stream of roomStreams(roomId)) {
    const state = stateFor(stream.personId);
    if (state) deliver(stream, { kind: "state", state });
  }
}

export function broadcastDoorPlan(roomId: string, plan: GroupPlan): void {
  for (const stream of roomStreams(roomId)) deliver(stream, { kind: "steps", plan });
}

type RoomStatus = { working: RoomWorking[]; online: string[]; waiting?: string[]; helpers?: HelperStatus[] };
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

const teamWorking = new Map<string, Map<string, { owner: string; since: number }>>();

/** An owner's PC says which of its bots answer now; a bot keeps the time it was first seen. */
export function setTeamBotsWorking(roomId: string, owner: string, ids: readonly string[]): void {
  const room = teamWorking.get(roomId) ?? new Map<string, { owner: string; since: number }>();
  for (const [id, bot] of room) {
    if (bot.owner !== owner || ids.includes(id)) continue;
    room.delete(id);
    hostSteps.clear(roomId, id);
  }
  for (const id of ids) if (!room.has(id)) room.set(id, { owner, since: Date.now() });
  if (room.size) teamWorking.set(roomId, room);
  else teamWorking.delete(roomId);
}

export const teamBotsWorking = (roomId: string): RoomWorking[] => [...(teamWorking.get(roomId) ?? [])].map(([id, { since }]) => ({ id, since }));

/** People with a live stream: their PC is on and in the room now. */
export const onlinePeople = (roomId: string) => [...new Set(roomStreams(roomId).map((stream) => stream.personId))];

export const doorStreamCount = (roomId: string, personId: string) =>
  roomStreams(roomId).filter((stream) => stream.personId === personId).length;

export const anyDoorStreams = () => streams.size > 0;

/** Sends `ended`, closes the person's streams and cuts every other socket of theirs but `keep`. */
export function endDoorPerson(roomId: string, personId: string, keep?: Duplex): void {
  const ending = new Set<Duplex>();
  for (const stream of roomStreams(roomId)) {
    if (stream.personId !== personId) continue;
    streams.delete(stream);
    const socket = stream.res.socket;
    if (socket) ending.add(socket);
    stream.res.end(`data: ${JSON.stringify({ kind: "ended" } satisfies DoorFrame)}\n\n`, () => socket?.destroy());
    setTimeout(() => socket?.destroy(), ENDED_FLUSH_MS).unref();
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
