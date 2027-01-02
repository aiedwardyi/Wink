// The door for people outside the team. A guest's page opens a link, reads the group from that link on and writes
// into it; its key opens nothing else, and no other key opens this. The deal with the page is shared/visitors.ts.
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  isVisitor, VISITOR_DOOR, VISITOR_FILES_MAX, VISITOR_LINK_RE, VISITOR_MARK, VISITOR_PAGE_LINES, VISITOR_TEXT_MAX, visitorName,
  VISITOR_PICTURES, VISITOR_SHORT_RE, type VisitorAuthor, type VisitorEnd, type VisitorError, type VisitorFile, type VisitorFrame, type VisitorLine, type VisitorLineMarks, type VisitorsHere, type VisitorState,
} from "../../shared/visitors.ts";
import { EXTENDED_REACTIONS } from "../../shared/reactions.ts";
import { HOST_LABELS } from "../../shared/room-routing.ts";
import { RateLimiter, rateKey } from "../phone-auth.ts";
import { sha256 } from "../phone-devices.ts";
import { keepRelayPlace } from "../phone-relay/via.ts";
import type { Store } from "../store.ts";
import type { HostedGroup } from "./asks.ts";
import { committedAs, openLine, recentRoomEntries, roomEntriesAfter, roomEntriesById, roomEntry, RoomError, roomPeople, type RoomAuthor, type RoomEntry } from "./db.ts";
import { bearerOf, readJson, record } from "./door-body.ts";
import { endLive, HEARTBEAT_MS, onRoomLine, writeLive, type DoorState, type LineLinks, type LineReactions } from "./door-streams.ts";
import { fileIdsOf, reply, sameFiles } from "./file-routes.ts";
import { ownRoomFiles, serveRoomFile } from "./files.ts";
import { LinkTries } from "./link-tries.ts";
import { restoreVisitorPost, writeRoomEntry } from "./mirror.ts";
import { checkedRoomName, guestNameTaken, plainName } from "./names.ts";
import { portraitBytes, portraitVersion } from "./portrait.ts";
import { markPersonLine } from "./send.ts";
import { copyTurn, forgetCopies, previewsFor, projectPage } from "./visitor-copies.ts";
import { addressed, carriedFile, fileAddress, mayOpen, takeVisitorFile, visitorFile } from "./visitor-files.ts";
import { guestReactions, roomVisitorMarks, setVisitorMark, visitorMarks } from "./visitor-marks.ts";
import { hasMedia, visitorMedia, visitorThumb, type VisitorBridge } from "./visitor-media.ts";
import { shownPictures } from "./visitor-pictures.ts";
import { pageAddress, pageGuest, serveVisitorPage } from "./visitor-pages.ts";
import { visitorPlans } from "./visitor-plans.ts";
import { hideFolders } from "./visitor-paths.ts";
import { visitorText } from "./visitor-text.ts";
import {
  addVisitor, endVisitorLink, makeVisitorLink, mayRead, namedLinkRoom, rekeyVisitor, removeVisitor, roomVisitors, visitorByJoin, visitorByKey, visitorDeletions, visitorJoins, visitorLeft, visitorLinkRoom, visitorRooms, visitorSeen, visitorsSince, type EndedLinks, type Visitor,
} from "./visitors.ts";

const MINUTE = 60_000;
const JOIN_BYTES = 2 * 1024;
const SEND_BYTES = VISITOR_TEXT_MAX * 6 + 4 * 1024;
/** The weight of one page of lines; a frame past the slow reader's limit would cut its own stream. */
const LINES_BYTES = 512 * 1024;
/** A gap up to this many lines is filled; past it the page starts over. */
const CATCH_UP = 200;
const QUOTE_CHARS = 300;
const READ_LINES = 1_000;
/** A phone that slept leaves a dead stream behind: the oldest goes, a new one is not refused. */
const OWN_STREAMS = 3;
/** Many phones of one mobile network share an address. */
const ADDRESS_STREAMS = 100;
/** The relay carries 256 connections for one PC (relay/src/limits.ts), the team's among them. */
const ALL_STREAMS = 120;
const ROOM_GUESTS = 200;
/** A page of pictures loads a few at a time. */
const OWN_FILES = 12;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,80}$/;
/** Words that show as nothing at all. */
const UNSEEN = /^[\s\p{Cc}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

export interface VisitorDoorDeps {
  bridge?: VisitorBridge;
  store: Pick<Store, "appendMessage" | "messagesFor" | "bot">;
  group(roomId: string): HostedGroup | null;
  /** The names of the host and every bot. */
  taken(group: HostedGroup): string[];
  faces(group: HostedGroup): Pick<DoorState, "roomName" | "host" | "hostPhoto" | "people" | "bots" | "teamBots">;
  working(group: HostedGroup): string[];
  /** The team's own marks, by line. */
  marks(group: HostedGroup): Map<string, LineReactions["marks"]>;
  /** A guest's marks on a line changed: the team's windows show it. */
  marked(group: HostedGroup, line: string): void;
  portrait(group: HostedGroup, id: string): string | null | undefined;
  /** A guest's page is open: the group's changes go to this door too. */
  opened(group: HostedGroup): void;
  /** Who is in or here is not what it was. */
  changed(group: HostedGroup): void;
  /** A link ended, so the relay must not lead to it. */
  linkEnded?(): void;
}

interface Seat {
  visitor: Visitor;
  group: HostedGroup;
}

/** A guest's answer that is still going out: a stream, with the state it was last told, or a file. */
interface Open {
  visitor: Visitor;
  address: string;
  res: ServerResponse;
  state?: string;
  marks?: boolean;
}

const open = new Set<Open>();
const working = new Map<string, string>();
const roomStreams = (roomId: string) => [...open].filter((each) => each.state !== undefined && each.visitor.roomId === roomId);

let door: {
  deps: VisitorDoorDeps;
  knocks: RateLimiter;
  links: RateLimiter;
  tries: LinkTries;
  strangers: RateLimiter;
  connects: RateLimiter;
  reads: RateLimiter;
  pages: RateLimiter;
  addressPages: RateLimiter;
  roomPages: RateLimiter;
  reacts: RateLimiter;
  roomReacts: RateLimiter;
  sends: RateLimiter;
  addressSends: RateLimiter;
  roomSends: RateLimiter;
  uploads: RateLimiter;
  addressUploads: RateLimiter;
} | null = null;

export function configureVisitorDoor(deps: VisitorDoorDeps | null): void {
  forgetCopies();
  door = null;
  onRoomLine(null);
  if (!deps) return;
  const perMinute = (count: number) => new RateLimiter(count, MINUTE);
  door = {
    deps,
    knocks: perMinute(60),
    links: perMinute(600),
    tries: new LinkTries(),
    strangers: perMinute(120),
    connects: perMinute(30),
    reads: perMinute(600),
    pages: perMinute(120),
    addressPages: perMinute(600),
    roomPages: perMinute(1_200),
    reacts: perMinute(60),
    roomReacts: perMinute(240),
    sends: perMinute(20),
    addressSends: perMinute(120),
    roomSends: perMinute(240),
    uploads: new RateLimiter(30, 10 * MINUTE),
    addressUploads: new RateLimiter(200, 10 * MINUTE),
  };
  onRoomLine({ line: lineWritten, links: picturesLanded, deleted: filesDeleted });
}

const frameText = (frame: VisitorFrame) => `data: ${JSON.stringify(frame)}\n\n`;
const refuse = (res: ServerResponse, status: number, error: VisitorError, unread?: IncomingMessage) => reply(res, status, { error }, unread && !unread.readableEnded ? unread : undefined);

const authorOf = (author: RoomAuthor): VisitorAuthor =>
  isVisitor(author) ? { kind: "visitor", id: author.id, name: visitorName(author) } : { kind: author.kind, id: author.id, name: hideFolders(author.name) };

/** Masked words by line: the log never changes, and every page opens the same lines. */
const read = new Map<string, string>();
function wordsFor(visitor: Visitor, entry: RoomEntry): string {
  if (entry.author.id === visitor.id) return entry.text;
  let words = read.get(entry.id);
  if (words === undefined) {
    read.set(entry.id, (words = visitorText(entry.text)));
    if (read.size > READ_LINES) read.delete(read.keys().next().value!);
  }
  return words;
}

function lineOf(roomId: string, id: string): RoomEntry | null {
  const entry = roomEntry(roomId, id);
  return entry && openLine(entry);
}

const quoted = (roomId: string, entry: RoomEntry) => (entry.replyToId ? lineOf(roomId, entry.replyToId) : null);

const filesFor = (roomId: string, entry: RoomEntry) => [...(entry.files ?? []), ...shownPictures(roomId, entry)].map(visitorFile);

function lineFor(visitor: Visitor, entry: RoomEntry, quote = quoted(visitor.roomId, entry)): VisitorLine {
  const files = filesFor(visitor.roomId, entry);
  return {
    seq: entry.seq,
    id: entry.id,
    at: entry.at,
    author: authorOf(entry.author),
    text: wordsFor(visitor, entry),
    ...(files.length ? { files } : {}),
    ...(quote && mayRead(visitor, quote) ? { quote: { id: quote.id, name: authorOf(quote.author).name, text: [...wordsFor(visitor, quote)].slice(0, QUOTE_CHARS).join("") } } : {}),
  };
}

/** The newest lines before `before` that this guest may read, oldest first. */
function linesBefore(visitor: Visitor, before?: number): { lines: VisitorLine[]; more: boolean } {
  const lines: VisitorLine[] = [];
  let bytes = 0;
  for (;;) {
    const rows = recentRoomEntries(visitor.roomId, VISITOR_PAGE_LINES + 1, before);
    for (const entry of [...rows].reverse()) {
      if (entry.seq < visitor.since) return { lines, more: false };
      if (!mayRead(visitor, entry)) continue;
      const line = lineFor(visitor, openLine(entry));
      bytes += Buffer.byteLength(JSON.stringify(line));
      if (lines.length === VISITOR_PAGE_LINES || (lines.length && bytes > LINES_BYTES)) return { lines, more: true };
      lines.unshift(line);
    }
    if (rows.length <= VISITOR_PAGE_LINES) return { lines, more: false };
    before = rows[0]!.seq;
  }
}

/** The marks on the lines from `from` up to `before` that this guest may read. */
function marksBetween(visitor: Visitor, group: HostedGroup, from: number, before = Infinity): VisitorLineMarks[] {
  const team = door!.deps.marks(group);
  const guests = roomVisitorMarks(visitor.roomId);
  const ids = [...new Set([...team.keys(), ...guests.keys()])];
  if (!ids.length) return [];
  const faces = door!.deps.faces(group);
  return [...roomEntriesById(visitor.roomId, ids).values()]
    .filter((entry) => entry.seq >= from && entry.seq < before && mayRead(visitor, entry))
    .map(({ id }) => ({ id, marks: guestReactions(team.get(id), guests.get(id), faces) }));
}

/** What an opening stream brings: the lines missed since `after`, or the newest ones for a page that holds none or is too far behind. */
function opening(visitor: Visitor, after?: number): Pick<Extract<VisitorFrame, { kind: "open" }>, "lines" | "more" | "reset" | "pictures"> {
  const head = recentRoomEntries(visitor.roomId, 1)[0]?.seq ?? 0;
  if (after !== undefined && after <= head && head - after <= CATCH_UP) {
    const lines = roomEntriesAfter(visitor.roomId, after, CATCH_UP).filter((entry) => mayRead(visitor, entry)).map((entry) => lineFor(visitor, openLine(entry)));
    // Only the files on a bot's line can change while the page is away.
    const pictures: Record<number, VisitorFile[]> = {};
    for (const entry of recentRoomEntries(visitor.roomId, VISITOR_PAGE_LINES, after + 1)) {
      if (entry.author.kind !== "bot" || !mayRead(visitor, entry)) continue;
      const files = filesFor(visitor.roomId, entry);
      if (files.length) pictures[entry.seq] = files;
    }
    if (Buffer.byteLength(JSON.stringify({ lines, pictures })) <= LINES_BYTES) return { lines, pictures, more: after >= visitor.since, reset: false };
  }
  return { ...linesBefore(visitor), reset: true };
}

function stateOf(group: HostedGroup): Omit<VisitorState, "me" | "plans"> {
  const { deps } = door!;
  const { roomName, host: hostName, hostPhoto, people, bots, teamBots } = deps.faces(group);
  const host = hideFolders(hostName);
  const shown = [
    ...bots.map(({ id, name, color, mascotStyle, photo }) => ({ id, name, color, mascotStyle, photo })),
    ...teamBots.map(({ id, name, color, mascotStyle, portrait }) => ({ id, name, color, mascotStyle, photo: portrait && portraitVersion(portrait) })),
  ];
  const busy = deps.working(group);
  working.set(group.hosted.roomId, busy.join());
  return {
    group: hideFolders(roomName),
    host,
    people: [{ id: "host", name: host, photo: hostPhoto }, ...people.map(({ id, name, photo }) => ({ id, name: hideFolders(name), photo })), ...roomVisitors(group.hosted.roomId).map(meOf)],
    bots: shown.map((bot) => ({ ...bot, name: hideFolders(bot.name) })),
    working: shown.flatMap(({ id }) => (busy.includes(id) ? [id] : [])),
  };
}

const meOf = ({ id, name }: Visitor) => ({ id, name });

/** The group as each guest may see it. */
function statesOf(group: HostedGroup): (visitor: Visitor) => VisitorState {
  const state = stateOf(group);
  const plansFor = visitorPlans(group.threadId, state.bots.map(({ id }) => id));
  const media = new Map<number, boolean>();
  return (visitor) => {
    if (!media.has(visitor.since)) media.set(visitor.since, hasMedia(visitor));
    const previews = previewsFor(visitor);
    const joins = visitorJoins(visitor).map((join) => ({ ...join, name: hideFolders(join.name) }));
    return { ...state, ...plansFor(visitor), ...(media.get(visitor.since) && { media: true }), ...(previews.length && { previews }), me: meOf(visitor), ...(joins.length ? { joins } : {}) };
  };
}

/** Names, faces, plans or the working bots changed; a page that knows it already hears nothing. */
export function tellVisitors(group: HostedGroup): void {
  const streams = door ? roomStreams(group.hosted.roomId) : [];
  if (!streams.length) return;
  const stateFor = statesOf(group);
  for (const stream of streams) {
    const state = stateFor(stream.visitor);
    const text = JSON.stringify(state);
    if (stream.state === text) continue;
    stream.state = text;
    writeLive(stream.res, frameText({ kind: "state", state }));
  }
}

/** A bot's every step comes by here; only who works matters. */
export function tellVisitorsWho(group: HostedGroup, busy: readonly string[]): void {
  if (working.get(group.hosted.roomId) !== busy.join()) tellVisitors(group);
}

function lineWritten(roomId: string, entry: RoomEntry): void {
  const streams = roomStreams(roomId);
  if (!streams.length) return;
  const line = openLine(entry);
  const quote = quoted(roomId, line);
  for (const { visitor, res } of streams) if (mayRead(visitor, line)) writeLive(res, frameText({ kind: "line", line: lineFor(visitor, line, quote) }));
  if (line.files?.length) mediaChanged(roomId);
}

export function visitorTurn(roomId: string, botId: string, cwd: string, lines: string[], changed: boolean, draw = projectPage(door?.deps.bridge)) {
  return copyTurn(roomId, botId, cwd, lines, changed, draw, () => mediaChanged(roomId));
}

function mediaChanged(roomId: string) {
  const group = door?.deps.group(roomId);
  if (group) tellVisitors(group);
}

/** A line's marks changed. */
export function tellVisitorMarks(group: HostedGroup, id: string, team: LineReactions["marks"] | undefined): void {
  const { roomId } = group.hosted;
  const streams = door ? roomStreams(roomId).filter((each) => each.marks) : [];
  const entry = streams.length ? roomEntry(roomId, id) : null;
  if (!entry) return;
  const text = frameText({ kind: "marks", lines: [{ id, marks: guestReactions(team, visitorMarks([id]).get(id), door!.deps.faces(group)) }] });
  for (const { visitor, res } of streams) if (mayRead(visitor, entry)) writeLive(res, text);
}

function picturesLanded(roomId: string, lines: LineLinks[]): void {
  if (!roomStreams(roomId).length) return;
  for (const { id } of lines) {
    const entry = roomEntry(roomId, id);
    if (entry) lineWritten(roomId, entry);
  }
  mediaChanged(roomId);
}

function filesDeleted(roomId: string, ids: string[]): void {
  for (const { visitor, res } of roomStreams(roomId)) {
    const files = ids.filter((id) => carriedFile(visitor, id));
    if (files.length) writeLive(res, frameText({ kind: "deleted", files }));
  }
  mediaChanged(roomId);
}

export const anyVisitorStreams = () => open.size > 0;

/** Undefined while nobody outside the team can read the group. */
export function visitorsHere(roomId: string): VisitorsHere | undefined {
  const since = visitorsSince(roomId);
  return since === undefined ? undefined : { since, here: visitorsOn(roomId).size };
}

/** Their rows are gone, so the key is already refused; this ends what still runs. */
function cut(gone: (visitor: Visitor) => boolean, why: VisitorEnd): void {
  for (const each of open) {
    if (!gone(each.visitor)) continue;
    open.delete(each);
    if (each.state === undefined) each.res.destroy();
    else endLive(each.res, frameText({ kind: "ended", why }));
  }
}

const changed = (roomId: string) => {
  const group = door?.deps.group(roomId);
  if (group) door!.deps.changed(group);
};

/** Whose page is open now. */
export const visitorsOn = (roomId: string): Set<string> => new Set(roomStreams(roomId).map(({ visitor }) => visitor.id));

/** The group's link; one that takes guests stays the one it is. */
export function openVisitorLink(roomId: string, personId?: string, press?: string): void {
  makeVisitorLink(roomId, personId, press);
  changed(roomId);
}

/** End: the link and everyone who came in by it. */
export function endVisitors(roomId: string): void {
  endVisitorLink(roomId);
  forgetCopies(roomId);
  cut((visitor) => visitor.roomId === roomId, "link");
  changed(roomId);
  door?.deps.linkEnded?.();
}

export function cutVisitors(roomId: string, { ids, link, named }: EndedLinks): void {
  if (link) forgetCopies(roomId);
  if (ids.length) cut((visitor) => ids.includes(visitor.id), "link");
  if (named) door?.deps.linkEnded?.();
}

export function putVisitorOut(roomId: string, id: string): boolean {
  const { ids, named } = removeVisitor(roomId, id);
  if (!ids.length) return false;
  forgetCopies(roomId);
  cut((visitor) => visitor.id === id, "removed");
  changed(roomId);
  if (named) door?.deps.linkEnded?.();
  return true;
}

/** A deleted group takes its link and its guests with it. */
export function dropVisitorRooms(): void {
  for (const roomId of visitorRooms()) if (!door?.deps.group(roomId)) endVisitors(roomId);
}

const seatOf = (req: IncomingMessage): Seat | null => {
  const visitor = visitorByKey(bearerOf(req) ?? "");
  const group = visitor && door!.deps.group(visitor.roomId);
  return visitor && group ? { visitor, group } : null;
};

/** "busy" for an address with too many wrong codes of this link behind it. */
function linkOf({ id, secret, link }: Record<string, unknown>, address: string): { roomId: string; open: boolean } | "busy" | null {
  if (link === undefined) return VISITOR_LINK_RE.test(`${id}.${secret}`) ? visitorLinkRoom(String(id), String(secret)) : null;
  const [, name, code] = VISITOR_SHORT_RE.exec(String(link)) ?? [];
  if (!name || !code) return null;
  if (!door!.tries.may(name, address)) return "busy";
  const found = namedLinkRoom(name, code);
  if (!found.known) door!.tries.wrong(name, address);
  return found.link;
}
const atAddress = (roomId: string, address: string) => `${roomId}\n${address}`;
/** All wrong links share one budget: a flood of them takes nothing from a group's own guests. */
const linkMay = (address: string, roomId = "wrong") => door!.knocks.take(atAddress(roomId, address)) && door!.links.take(roomId);

async function look(req: IncomingMessage, res: ServerResponse, address: string): Promise<void> {
  const body = await readJson(req, JOIN_BYTES);
  const link = linkOf((body.ok && record(body.value)) || {}, address);
  if (link === "busy") return refuse(res, 429, "busy", req);
  const group = link?.open ? door!.deps.group(link.roomId) : null;
  if (!linkMay(address, group?.hosted.roomId)) return refuse(res, 429, "busy", req);
  if (!group) return refuse(res, 410, "link-ended", req);
  reply(res, 200, { group: hideFolders(group.name), host: hideFolders(door!.deps.faces(group).host) });
}

async function join(req: IncomingMessage, res: ServerResponse, address: string): Promise<void> {
  const body = await readJson(req, JOIN_BYTES);
  const fields = (body.ok && record(body.value)) || {};
  const { name, joinId } = fields;
  if (typeof name !== "string" || (joinId !== undefined && !(typeof joinId === "string" && REQUEST_ID.test(joinId)))) return refuse(res, 400, "bad request", req);
  const link = linkOf(fields, address);
  if (link === "busy") return refuse(res, 429, "busy", req);
  const group = link && door!.deps.group(link.roomId);
  const held = group && joinId !== undefined ? visitorByJoin(link.roomId, joinId) : null;
  const opens = group && (link.open || held);
  if (!linkMay(address, opens ? link.roomId : undefined)) return refuse(res, 429, "busy");
  if (!opens) return refuse(res, 410, "link-ended");
  const { roomId } = link;
  const plain = plainName(name);
  if (!plain || !checkedRoomName(plain, []).ok) return refuse(res, 400, "bad-name");
  const guests = roomVisitors(roomId).filter((visitor) => visitor.id !== held?.id);
  const team = [...HOST_LABELS, ...door!.deps.taken(group), ...roomPeople(roomId).map((person) => person.name)];
  const checked = checkedRoomName(plain, guests.map((visitor) => visitor.name));
  if (!checked.ok || guestNameTaken(plain, team)) return refuse(res, 409, "name-taken");
  if (guests.length >= ROOM_GUESTS) return refuse(res, 429, "busy");
  const { visitor, key } = held ? rekeyVisitor(held.id, checked.name) : addVisitor(roomId, checked.name, joinId);
  if (held) cut((each) => each.id === held.id, "left");
  changed(roomId);
  reply(res, 200, { group: hideFolders(group.name), host: hideFolders(door!.deps.faces(group).host), key, me: meOf(visitor) });
}

/** At the relay ceiling, give a smaller group the oldest connection of the largest. */
function makeSpace(streams: Open[], roomId: string): boolean {
  const counts = new Map<string, number>();
  for (const { visitor } of streams) counts.set(visitor.roomId, (counts.get(visitor.roomId) ?? 0) + 1);
  const most = Math.max(...counts.values());
  if ((counts.get(roomId) ?? 0) >= most) return false;
  streams.find((each) => counts.get(each.visitor.roomId) === most)!.res.destroy();
  return true;
}

function stream(res: ServerResponse, url: URL, { visitor, group }: Seat, address: string): void {
  const after = url.searchParams.get("after");
  const marks = url.searchParams.get("marks");
  if ([after, marks].some((seq) => seq !== null && !/^\d{1,15}$/.test(seq))) return refuse(res, 400, "bad request");
  if (!door!.connects.take(visitor.id)) return refuse(res, 429, "busy");
  const streams = [...open].filter((each) => each.state !== undefined && !each.res.destroyed);
  const own = streams.filter((each) => each.visitor.id === visitor.id);
  const same = streams.filter((each) => each.address === address);
  const old = own.length >= OWN_STREAMS ? own[0] : undefined;
  const full = same.length >= ADDRESS_STREAMS && old?.address !== address ? same : !old && streams.length >= ALL_STREAMS ? streams : null;
  if (full && !makeSpace(full, visitor.roomId)) return refuse(res, 429, "busy");
  old?.res.destroy();
  door!.deps.opened(group);
  const state = statesOf(group)(visitor);
  keepRelayPlace(res);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const page = opening(visitor, after === null ? undefined : Number(after));
  writeLive(res, frameText({ kind: "open", state, ...page }));
  // Also when there are none: one can have been taken back while the page was away.
  if (marks !== null) writeLive(res, frameText({ kind: "marks", reset: true, lines: marksBetween(visitor, group, page.reset ? page.lines[0]?.seq ?? Infinity : Number(marks)) }));
  if (after !== null) {
    const files = visitorDeletions(visitor, Number(after));
    if (files.length) writeLive(res, frameText({ kind: "deleted", files }));
  }
  const live: Open = { visitor, address, res, state: JSON.stringify(state), marks: marks !== null };
  open.add(live);
  const heartbeat = setInterval(() => writeLive(res, ": ping\n\n"), HEARTBEAT_MS);
  res.once("close", () => {
    clearInterval(heartbeat);
    if (!open.delete(live) || !door) return;
    visitorSeen(visitor);
    if (!roomStreams(visitor.roomId).some((each) => each.visitor.id === visitor.id)) changed(visitor.roomId);
  });
  visitorSeen(visitor);
  if (!own.length) changed(visitor.roomId);
}

async function send(req: IncomingMessage, res: ServerResponse, address: string): Promise<void> {
  const body = await readJson(req, SEND_BYTES);
  // They can have been put out while the words were on their way.
  const seat = seatOf(req);
  if (!seat) return refuse(res, 401, "ended", req);
  const { visitor, group } = seat;
  const { roomId } = group.hosted;
  const { sendId, text, replyToId, fileIds } = (body.ok && record(body.value)) || {};
  const ids = fileIdsOf(fileIds);
  if (typeof sendId !== "string" || !REQUEST_ID.test(sendId) || typeof text !== "string" || text.length > VISITOR_TEXT_MAX || !ids || (!ids.length && UNSEEN.test(text)) || ids.length > VISITOR_FILES_MAX || new Set(ids).size < ids.length || (replyToId !== undefined && typeof replyToId !== "string")) return refuse(res, 400, "bad request", req);
  const { store } = door!.deps;
  const id = sha256(`${visitor.id}:${sendId}`).slice(0, 36);
  const earlier = lineOf(roomId, id);
  if (earlier) {
    if (!committedAs(earlier.text, text) || earlier.replyToId !== replyToId || !sameFiles((earlier.files ?? []).map((file) => file.id), ids)) return refuse(res, 400, "bad request");
    if (restoreVisitorPost(store, roomId, group.threadId, earlier)) markPersonLine(group, earlier);
    return reply(res, 200, { line: lineFor(visitor, earlier) });
  }
  const quote = replyToId === undefined ? null : lineOf(roomId, replyToId);
  if (replyToId !== undefined && !(quote && mayRead(visitor, quote))) return refuse(res, 404, "not found");
  if (!door!.sends.take(visitor.id) || !door!.addressSends.take(atAddress(roomId, address)) || !door!.roomSends.take(roomId)) return refuse(res, 429, "busy");
  const files = ids.length ? ownRoomFiles(roomId, visitor.id, ids) : [];
  const line = openLine(writeRoomEntry(store, group, {
    id,
    author: { kind: "person", id: visitor.id, name: visitor.name + VISITOR_MARK },
    text,
    typed: "",
    ...(quote ? { replyToId: quote.id } : {}),
    ...(files.length ? { files } : {}),
  }).entry);
  markPersonLine(group, line);
  visitorSeen(visitor);
  reply(res, 200, { line: lineFor(visitor, line, quote) });
}

async function react(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, JOIN_BYTES);
  const seat = seatOf(req);
  if (!seat) return refuse(res, 401, "ended", req);
  const { visitor, group } = seat;
  const { lineId, emoji, on } = (body.ok && record(body.value)) || {};
  if (typeof lineId !== "string" || typeof on !== "boolean" || !(EXTENDED_REACTIONS as readonly unknown[]).includes(emoji)) return refuse(res, 400, "bad request", req);
  if (!door!.reacts.take(visitor.id) || !door!.roomReacts.take(visitor.roomId)) return refuse(res, 429, "busy");
  const entry = roomEntry(visitor.roomId, lineId);
  if (!entry || !mayRead(visitor, entry)) return refuse(res, 404, "not found");
  if (setVisitorMark(visitor, lineId, emoji as string, on)) {
    door!.deps.marked(group, lineId);
    tellVisitorMarks(group, lineId, door!.deps.marks(group).get(lineId));
  }
  reply(res, 200, { ok: true });
}

/** Only a face the state names now, in the version it names. */
function photo(res: ServerResponse, { group }: Seat, id: string, version: string): void {
  const { people, bots } = stateOf(group);
  const portrait = [...people, ...bots].some((each) => each.id === id && each.photo === version) && door!.deps.portrait(group, id);
  if (!portrait) return refuse(res, 404, "not found");
  res.writeHead(200, { "content-type": "image/webp", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(portraitBytes(portrait));
}

async function upload(req: IncomingMessage, res: ServerResponse, url: URL, { visitor }: Seat, address: string): Promise<void> {
  if (!door!.uploads.take(visitor.id) || !door!.addressUploads.take(atAddress(visitor.roomId, address))) return refuse(res, 429, "busy", req);
  stoppable({ visitor, address, res });
  try {
    const file = await takeVisitorFile(req, visitor, url.searchParams.get("name") ?? "", () => seatOf(req)?.visitor.id === visitor.id);
    return file ? reply(res, 200, { file }) : refuse(res, 429, "busy", req);
  } catch (error) {
    const { status } = error as { status?: number };
    if (status === 400) return refuse(res, 400, "bad request", req);
    if (status === 401) return refuse(res, 401, "ended", req);
    if (status === 413) return refuse(res, 413, "too-big", req);
    if (status === 415) return refuse(res, 415, "type", req);
    if (status === undefined) throw error;
    refuse(res, 429, "busy", req);
  }
}

/** Among the open answers while it runs, so End and Remove stop it halfway. */
function stoppable(running: Open): void {
  open.add(running);
  running.res.once("close", () => open.delete(running));
}

async function download(req: IncomingMessage, res: ServerResponse, visitor: Visitor, address: string, id: string, picture: boolean): Promise<void> {
  if ([...open].filter((each) => each.state === undefined && each.visitor.id === visitor.id).length >= OWN_FILES) return refuse(res, 429, "busy");
  stoppable({ visitor, address, res });
  if (!(await serveRoomFile(req, res, visitor.roomId, id, picture, false))) refuse(res, 404, "not found");
}

const ROUTES = new Set(["GET stream", "GET lines", "GET media", "GET thumb/id", "POST send", "POST react", "POST leave", "GET photo/id/version", "POST files", "GET files/id", "POST files/id/open", "POST files/id/play", "POST files/id/page"]);

async function route(req: IncomingMessage, res: ServerResponse, url: URL, address: string): Promise<void> {
  const [action = "", id = "", last = "", ...more] = url.pathname.slice(VISITOR_DOOR.length).split("/");
  const call = more.length ? "" : `${req.method} ${action}${id && "/id"}${last && (action === "photo" ? "/version" : `/${last}`)}`;
  if (call === "POST look" || call === "POST join") {
    return call === "POST look" ? look(req, res, address) : join(req, res, address);
  }
  if (call === "GET get/id") {
    const found = addressed(id);
    if (found && door!.deps.group(found.visitor.roomId)) return door!.reads.take(found.visitor.id) ? download(req, res, found.visitor, address, found.file.id, false) : refuse(res, 429, "busy");
    return door!.strangers.take(address) ? refuse(res, 404, "not found") : refuse(res, 429, "busy");
  }
  if (call === "GET page/id" && url.pathname === `${VISITOR_DOOR}page/${id}/` && !url.search) {
    const visitor = pageGuest(id);
    if (!visitor || !door!.deps.group(visitor.roomId) || (req.headers.authorization && seatOf(req)?.visitor.id !== visitor.id)) {
      return door!.strangers.take(address) ? refuse(res, 404, "not found") : refuse(res, 429, "busy");
    }
    if (!door!.reads.take(visitor.id)) return refuse(res, 429, "busy");
    const running: Open = { visitor, address, res };
    open.add(running);
    res.once("close", () => open.delete(running));
    if (!(await serveVisitorPage(req, res, id))) refuse(res, 404, "not found");
    return;
  }
  if (!ROUTES.has(call)) return refuse(res, 404, "not found", req);
  const seat = seatOf(req);
  if (!seat) return door!.strangers.take(address) ? refuse(res, 401, "ended", req) : refuse(res, 429, "busy", req);
  if (!door!.reads.take(seat.visitor.id)) return refuse(res, 429, "busy", req);
  if (call === "GET stream" || call === "GET lines" || call === "GET media") {
    const { id, roomId } = seat.visitor;
    if (!door!.pages.take(id) || !door!.addressPages.take(atAddress(roomId, address)) || !door!.roomPages.take(roomId)) return refuse(res, 429, "busy");
  }
  switch (call) {
    case "GET stream":
      return stream(res, url, seat, address);
    case "GET media": {
      const kind = url.searchParams.get("kind");
      const before = url.searchParams.get("before");
      if ((kind !== "photos" && kind !== "files") || (before !== null && !/^\d{1,15}$/.test(before))) return refuse(res, 400, "bad request");
      return reply(res, 200, visitorMedia(seat.visitor, kind, before ? Number(before) : undefined));
    }
    case "GET thumb/id": {
      const thumb = await visitorThumb(seat.visitor, id, door!.deps.bridge?.());
      if (!thumb || seatOf(req)?.visitor.id !== seat.visitor.id || !mayOpen(seat.visitor, id)) return refuse(res, 404, "not found");
      res.writeHead(200, { "content-type": "image/webp", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(thumb);
      return;
    }
    case "GET lines": {
      const before = url.searchParams.get("before") ?? "";
      if (!/^\d{1,15}$/.test(before)) return refuse(res, 400, "bad request");
      const page = linesBefore(seat.visitor, Number(before));
      return reply(res, 200, { ...page, marks: page.lines.length ? marksBetween(seat.visitor, seat.group, page.lines[0]!.seq, Number(before)) : [] });
    }
    case "POST send":
      return send(req, res, address);
    case "POST react":
      return react(req, res);
    case "POST files":
      return upload(req, res, url, seat, address);
    case "GET files/id": {
      const file = mayOpen(seat.visitor, id);
      return file && (VISITOR_PICTURES as readonly string[]).includes(file.type) ? download(req, res, seat.visitor, address, file.id, true) : refuse(res, 404, "not found");
    }
    case "POST files/id/open":
    case "POST files/id/play": {
      const path = fileAddress(seat.visitor, id, last === "play");
      return path ? reply(res, 200, { url: path }) : refuse(res, 404, "not found", req);
    }
    case "POST files/id/page": {
      const path = pageAddress(seat.visitor, id);
      return path ? reply(res, 200, { url: path }) : refuse(res, 404, "not found", req);
    }
    case "POST leave": {
      const { named } = visitorLeft(seat.visitor.roomId, seat.visitor.id);
      cut((visitor) => visitor.id === seat.visitor.id, "left");
      changed(seat.visitor.roomId);
      if (named) door!.deps.linkEnded?.();
      return reply(res, 200, { ok: true });
    }
    default:
      return photo(res, seat, id, last);
  }
}

/** Everything under VISITOR_DOOR. What went wrong inside stays inside: a stranger reads only the deal's own words. */
export async function handleVisitorDoor(req: IncomingMessage, res: ServerResponse, url: URL, peer: string | null): Promise<void> {
  if (!door) return refuse(res, 404, "not found", req);
  try {
    await route(req, res, url, rateKey(peer));
  } catch (error) {
    if (!(error instanceof RoomError)) console.error("[rooms] a guest's request failed", error);
    if (res.headersSent) return void res.destroy();
    if (error instanceof RoomError) return error.status === 404 ? refuse(res, 404, "not found", req) : refuse(res, 400, "bad request", req);
    refuse(res, 503, "busy", req);
  }
}
