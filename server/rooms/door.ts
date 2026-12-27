// The relay-facing door to hosted team rooms: a teammate's PC joins with
// an invite code, then reads and sends in that one room. Routes and frames are
// frozen in the door protocol; the guest key opens nothing else.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { z } from "zod";

import { askWhyFits, type AskEnd, type AskWhy } from "../../shared/ask-end.ts";
import { askStates, isAskUserCard, isOpenRequest } from "../../shared/open-question.ts";
import { hasSeat, type CouncilVerdict, type LiveCouncil, type RoomCouncil } from "../../shared/council.ts";
import { groupPlanSchema } from "../../shared/group-steps.ts";
import { groupPlans, putPlan, sharedPlan } from "../group-steps.ts";
import { optionRows } from "../message-db.ts";
import { EXTENDED_REACTIONS } from "../../shared/reactions.ts";
import { provenMemberLabel } from "../../shared/relay-protocol.ts";
import { slotStep } from "../../shared/tool-step.ts";
import { RateLimiter, rateKey } from "../phone-auth.ts";
import { keepRelayPlace } from "../phone-relay/via.ts";
import { parseSendId } from "../send-idempotency.ts";
import { helperJobs, type RoomSeat } from "../helper-jobs.ts";
import type { HelperStatus } from "../../shared/helper-job.ts";
import { roomsDatabase } from "./db.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { openLessons } from "../group-lessons.ts";
import { answerLesson } from "../lesson-notes.ts";
import { isLessonAnswer, isOwnerAnswer, OWNER_ANSWERS, type OwnerAnswer } from "../owner-search.ts";
import { memoryFileRaw } from "../workspace.ts";
import { answerHeld, askById, askedBy, endAsk, roomAsks, ownerAsks, revalidatePersonAsks, startHeld, type HostedGroup } from "./asks.ts";
import { botShares, shareBot } from "./bot-sharing.ts";
import { botRoomText, committedAs, committedRoomText, hostPortrait, lastRoomPersonLine, personPortrait, pinnedText, recentRoomEntries, renameRoomPerson, roomEntriesAfter, roomEntry, RoomError, roomHostSeats, roomPeople, roomStops, ROOM_TEXT_MAX, setPersonPortrait, type RoomPerson } from "./db.ts";
import { hostBotPhoto } from "./bot-photos.ts";
import { bearerOf, readJson, record } from "./door-body.ts";
import { portraitVersion, validPortrait } from "./portrait.ts";
import {
  anyDoorStreams,
  bringLinks,
  broadcastDoorCouncils,
  broadcastDoorReactions,
  broadcastDoorStatus,
  statusFrames,
  guestEntry,
  doorEntry,
  doorStreamCount,
  endDoorRoom,
  goLive,
  hostSteps,
  landLinks,
  linksComing,
  onDoorStreamsChanged,
  onHostStep,
  onlinePeople,
  openDoorStream,
  ownerAskFrames,
  sendDoorState,
  sendOwnerAsks,
  setTeamBotsWorking,
  teamBotsWorking,
  trackDoorSocket,
  writeCatchUp,
  type DoorEntry,
  type DoorFrame,
  type DoorState,
  type LineReactions,
  type RoomWorking,
} from "./door-streams.ts";
import { FILE_PATH, fileAction, fileIdsOf, fileRoute, reply as replyRoomFile, sameFiles } from "./file-routes.ts";
import { deletedRoomFiles, discardUnpostedRoomFile, ownRoomFiles, saveRoomFile } from "./files.ts";
import { barRoomPerson, guestByKey, inviteRoomId, joinRoom, keepMemberLabel, removeGuest, roomCode, shortCodeTarget, shortRoomCode, type JoinResult } from "./invites.ts";
import { OWNER_SEAT_PREFIX } from "./seat-key.ts";
import { endTeamBotRequests, missedRequests } from "./missed.ts";
import { chainStopped, hostedSend, runEarlyTags, stopBotChain, teamBotSend } from "./send.ts";
import { recordRoomJoin } from "./share.ts";
import { holdsRoomLine } from "./mirror.ts";
import { lineLinks, linkRoomFiles, rowLinks } from "./shared-links.ts";
import { addTeamBot, removePersonTeamBots, removeTeamBot, teamBot, teamBots, updateTeamBotLook, updateTeamBotModel, type TeamBot } from "./team-bots.ts";
import { hostBotModel } from "./models.ts";
import { anyVisitorStreams, configureVisitorDoor, dropVisitorRooms, handleVisitorDoor, tellVisitors, tellVisitorsWho, visitorsHere } from "./visitor-door.ts";
import { VISITOR_DOOR } from "../../shared/visitors.ts";

const MINUTE = 60_000;
/** A line at the limit in any script (JSON spends at most 6 bytes a unit) and its other fields. */
const BODY_BYTES = ROOM_TEXT_MAX * 6 + 16 * 1024;
const JOIN_BODY_BYTES = 1024;
/** A bot's 4 KB room picture and its fields. */
const LOOK_BODY_BYTES = 5 * 1024;
const SNAPSHOT_ENTRIES = 200;
/** Under the 4 MiB reply cap older guests read, with room left for state. */
const SNAPSHOT_BYTES = 3 * 1024 * 1024;
const REPLAY_ENTRIES = 1_000;
const MAX_STREAMS = 2;
/** Under the 256 KB frame cap guests read. */
const LINE_FRAME_BYTES = 192 * 1024;
const ROUTE = /^\/room\/v1\/rooms\/([\w-]{1,64})\/(snapshot|stream|missed|send|stop|carried|leave|name|react|notice|invites|bot-look|bot-model|bots|bot-send|bot-picture|bot-links|discard|status|steps|asks\/[\w-]{1,64}\/cancel|bots\/([\w-]{1,64})\/(?:remove|share)|people\/([\w-]{1,64})\/remove|photo|photos\/([\w-]{1,64})|owner-asks\/([\w-]{1,64}))$/;
const METHODS: Record<string, string> = { snapshot: "GET", stream: "GET", missed: "GET", send: "POST", carried: "POST", leave: "POST", name: "POST", react: "POST", notice: "POST", invites: "POST", "bot-look": "POST", "bot-model": "POST", bots: "POST", "bot-send": "POST", "bot-picture": "POST", "bot-links": "POST", discard: "POST", steps: "POST", status: "POST", "remove-bot": "POST", "share-bot": "POST", "owner-ask": "POST", "remove-person": "POST", cancel: "POST", photo: "POST", "photo-get": "GET", upload: "POST", download: "GET", preview: "GET" };
const CODE = /^wkr1:([a-z0-9.-]{1,253}):([\w-]{1,64})\.(wki_[A-Za-z0-9_-]{43})$/;
const SHORT = /^[2-9A-HJ-NP-Z]{6}(?:[2-9A-HJ-NP-Z]{2})?$/i;
const JOIN_STATUS = {
  busy: 429,
  "no-invite": 404,
  "wrong-secret": 401,
  "too-many-tries": 401,
  "room-full": 409,
  "name-taken": 409,
  "bad-code": 400,
  removed: 403,
} satisfies Record<Extract<JoinResult, { ok: false }>["error"], number>;

export interface RoomDoorDeps {
  onHelperExit?: Parameters<typeof helperJobs>[3];
  store: Pick<Store, "groups" | "messagesFor" | "onChange" | "emit" | "bot" | "toggleReaction" | "patchGroup" | "patchMessage" | "appendMessage">;
  botSyncId?(id: string): string | null | undefined;
  removeMember?(group: HostedGroup, botId: string, allowed: () => boolean): Promise<boolean>;
  stopGroup?(group: HostedGroup): Promise<void>;
  answerLine?<T>(group: HostedGroup, text: string, cardId: string | undefined, work: (settled?: Message) => Promise<T>): Promise<T>;
  settleQuestion?(group: HostedGroup, cardId: string, reply: QuestionReply): Promise<{ status: number; body: unknown }>;
  hostName(): string;
  /** The host's Settings photo path; their room photo shows only while it still matches. */
  hostAvatar?(): string | undefined;
  /** The bot answering on a thread now, and the line it answers. */
  turnLine?(threadId: string): { from: { botId: string }; turnLineId?: string; stopped?: true } | undefined;
  /** Bots answering in slots of their own, beside the main speaker or in a tagged question to several. */
  replying?(threadId: string): { id: string; since: number; slot: string; short?: boolean }[];
  /** The host's bots whose turn in this chat is not over: an answer may still come. */
  inTurn?(threadId: string): string[];
  /** The questions several bots answer now. */
  councils?(threadId: string): LiveCouncil[];
  onPeopleChanged?(group: HostedGroup): void;
  /** A teammate's bot moved to a new step; `at` is null once its turn is over. */
  onStep?(roomId: string, id: string, at: number | null): void;
  /** A short code from the relay, null while it can't mint one. */
  mintRoomCode?(): Promise<{ code: string; exp: number } | null>;
}

/** What a person does with a bot's open question from another of their PCs. */
export type QuestionReply = { choice: string } | { dismissed: true };

type Guest = { roomId: string; person: RoomPerson };

let door: {
  deps: RoomDoorDeps;
  unauthenticated: RateLimiter;
  everyone: RateLimiter;
  badKeys: RateLimiter;
  snapshots: RateLimiter;
  connects: RateLimiter;
  names: RateLimiter;
  helperUpdates: RateLimiter;
  reacts: RateLimiter;
  notices: RateLimiter;
  looks: RateLimiter;
  photos: RateLimiter;
  statuses: RateLimiter;
  versions: Map<string, { version: number; ownerVersion: number; shared: string; owner: string; botSyncIds: Record<string, string> }>;
  /** The owner's waiting questions last sent, per room. */
  asks: Map<string, string>;
  /** The host bots' open questions last sent, per room. */
  questions: Map<string, string>;
  /** Group id to room id, for rooms that had a stream. */
  watched: Map<string, string>;
  /** The cards still open per room, as last sent. */
  councils: Map<string, Map<string, string>>;
  /** The last status frame per room, and the host's own bot answering now. */
  status: Map<string, { sent: string; host: string; speaking?: RoomWorking }>;
  unsubscribe: () => void;
} | null = null;

const anyStreams = () => anyDoorStreams() || anyVisitorStreams();

export function configureRoomDoor(deps: RoomDoorDeps | null): void {
  door?.unsubscribe();
  door = null;
  configureVisitorDoor(deps && {
    store: deps.store,
    group: doorGroup,
    taken: takenNames,
    faces: sharedState,
    working: (group) => roomStatus(group, []).working.map((bot) => bot.id),
    portrait: (group, id) => teamBot(group.hosted.roomId, id)?.portrait ?? portraitOf(group, id),
    opened: (group) => void door!.watched.set(group.id, group.hosted.roomId),
    changed: (group) => {
      pushRoomState(group.hosted.roomId);
      tellHost(group.hosted.roomId);
    },
  });
  if (!deps) return;
  const now = () => Date.now();
  door = {
    deps,
    unauthenticated: new RateLimiter(120, MINUTE, now),
    everyone: new RateLimiter(1_200, MINUTE, now, 1),
    badKeys: new RateLimiter(20, MINUTE, now),
    snapshots: new RateLimiter(30, MINUTE, now),
    connects: new RateLimiter(10, MINUTE, now),
    names: new RateLimiter(10, MINUTE, now),
    // Each helper sends two pulses a minute, plus reservations, starts and exits; a working bot sends its step once a second.
    helperUpdates: new RateLimiter(1_200, MINUTE, now),
    reacts: new RateLimiter(60, MINUTE, now),
    notices: new RateLimiter(10, MINUTE, now),
    looks: new RateLimiter(20, MINUTE, now),
    // one fetch per person per new photo; a whole large group fits in one minute
    photos: new RateLimiter(600, MINUTE, now),
    statuses: new RateLimiter(60, MINUTE, now),
    versions: new Map(),
    asks: new Map(),
    questions: new Map(),
    watched: new Map(),
    councils: new Map(),
    status: new Map(),
    unsubscribe: deps.store.onChange((change) => {
      // a question or approval opening or closing changes who waits on a person; a tool starting or ending, the step
      if ((change.type === "message" || change.type === "message.patch") && (change.message.kind === "options" || change.message.kind === "activity" || change.message.role === "user") && anyStreams()) {
        const group = deps.store.groups.find((candidate) => candidate.hosted && candidate.threadId === change.threadId) as HostedGroup | undefined;
        if (group && door?.watched.has(group.id)) pushRoomStatus(group.hosted.roomId);
      }
      if (change.type === "message.patch") {
        if (!change.message.roomEntryId || !anyDoorStreams()) return;
        const group = deps.store.groups.find((candidate) => candidate.hosted && candidate.threadId === change.threadId) as HostedGroup | undefined;
        if (!group) return;
        broadcastDoorReactions(group.hosted.roomId, [lineReactions(change.message)]);
        const question = change.message.council ? change.message.id : change.message.vote && change.message.turnLineId;
        if (question) roomCouncilsChanged(group, question);
        return;
      }
      if (change.type === "bot") return hostBotChanged(change.botId);
      if (change.type === "group.deleted" && change.hosted) dropVisitorRooms();
      const roomId = (change.type === "group" || change.type === "group.deleted") && door?.watched.get(change.groupId);
      if (!roomId || !anyStreams()) return;
      if (doorGroup(roomId)) {
        pushRoomStatus(roomId);
        return pushRoomState(roomId);
      }
      endDoorRoom(roomId);
      door!.versions.delete(roomId);
      door!.asks.delete(roomId);
      door!.questions.delete(roomId);
      door!.status.delete(roomId);
      door!.councils.delete(roomId);
      door!.watched.delete(change.groupId);
    }),
  };
  onHostStep((roomId, id, at) => {
    // the host's windows hear their own bots' turns directly
    if (!doorGroup(roomId)?.memberIds.includes(id)) deps.onStep?.(roomId, id, at);
  });
  onDoorStreamsChanged((roomId, personId) => {
    // a PC that went away takes its bots' working line with it
    if (!doorStreamCount(roomId, personId)) setTeamBotsWorking(roomId, personId, []);
    pushRoomStatus(roomId);
    runEarlyTags(roomId);
  });
}

/** Which bots answer now, on the host's PC or a teammate's, who has the room open, and which host bots wait on a person. */
const registries = new WeakMap<ReturnType<typeof roomsDatabase>, ReturnType<typeof helperJobs>>();

export function roomHelpers() {
  const db = roomsDatabase();
  let registry = registries.get(db);
  if (!registry) {
    registry = helperJobs(db, {
      member: (room, person) => !!doorGroup(room) && (person === "host" || roomPeople(room, true).some(p => p.id === person)),
      owns: (room, person, bot) => person === "host"
        ? !!doorGroup(room)?.memberIds.includes(bot) && !!door?.deps.store.bot(bot)
        : teamBot(room, bot)?.owner === person,
    }, Date.now, (bot, pane, activity) => door?.deps.onHelperExit?.(bot, pane, activity));
    registries.set(db, registry);
  }
  return registry;
}

let expiry: ReturnType<typeof setTimeout> | undefined;
export function helperReceipt(bot: string, pane: string, run: string, event: "start" | "pulse" | "exit", code?: number, origin?: RoomSeat) {
  const jobs = roomHelpers();
  const room = jobs.receipt(bot, pane, run, event, code, origin);
  if (!room) return false;
  pushRoomStatus(room);
  if (!expiry && event !== "exit") {
    const check = () => {
      expiry = undefined;
      for (const id of jobs.expire()) pushRoomStatus(id);
      if (jobs.active()) expiry = setTimeout(check, 30_000).unref();
    };
    expiry = setTimeout(check, 30_000).unref();
  }
  return true;
}

export function localHelpers(roomId: string) {
  return roomHelpers().read({ roomId, personId: "host" }, undefined, true);
}

export function sharedHelpers(roomId: string, botId?: string, lookup?: string): HelperStatus[] {
  if (!doorGroup(roomId)) return [];
  const seat: RoomSeat = { roomId, personId: "host", ...(botId ? { botId } : {}) };
  return roomHelpers().read(seat, lookup);
}

/** The questions and approvals in a chat that wait for a person. */
export function openAsks(threadId: string, messages: () => readonly Message[]): Message[] {
  const cards = optionRows(threadId);
  // Only a question that could still be waiting needs the text that answered it.
  const questions = cards.some((row) => isAskUserCard(row) && !row.card?.answered && !row.card?.dismissed);
  const pending = questions ? [...askStates(messages())].flatMap(([card, ask]) => (ask.state === "waiting" ? [card] : [])) : [];
  return pending.concat(cards.filter(isOpenRequest));
}

/** The host bots' open questions, as JSON text for the owner's own PCs alone. */
function openQuestions(group: HostedGroup, open: readonly Message[]): string {
  const asked = open.filter((row) => isAskUserCard(row) && row.from && group.memberIds.includes(row.from.botId));
  const messages = asked.length ? door!.deps.store.messagesFor(group.threadId) : [];
  const entryOf = (id?: string) => id && messages.find((message) => message.id === id)?.roomEntryId;
  return JSON.stringify(asked.map(({ id, at, from, card, turnLineId }) => {
    const above = () => messages.slice(0, messages.findIndex((message) => message.id === id)).findLast((message) => message.roomEntryId)?.roomEntryId;
    const [entryId, askId] = [entryOf(card!.replyId) ?? above(), entryOf(turnLineId)];
    return { id, botId: from!.botId, at, text: card!.subtitle ?? "", options: card!.options, ...(card!.details ? { details: card!.details } : {}), ...(entryId ? { entryId } : {}), ...(askId ? { askId } : {}) };
  }));
}

function pushQuestions(group: HostedGroup, open: readonly Message[]): string {
  const { roomId } = group.hosted;
  const questions = openQuestions(group, open);
  if (questions === (door!.questions.get(roomId) ?? "[]")) return questions;
  door!.questions.set(roomId, questions);
  const people = roomPeople(roomId, true);
  sendOwnerAsks(roomId, (personId) => people.some((person) => person.id === personId && person.host), questions, "questions");
  return questions;
}

const groupAsks = (group: HostedGroup) => openAsks(group.threadId, () => door!.deps.store.messagesFor(group.threadId));

function roomStatus(group: HostedGroup, open: readonly Message[]): { working: RoomWorking[]; online: string[]; waiting?: string[]; turns?: string[]; helpers?: HelperStatus[] } {
  const roomId = group.hosted.roomId;
  const last = door!.status.get(roomId)?.speaking;
  // a bot at its own work shows that, not the short answer it gives meanwhile
  const beside = (door!.deps.replying?.(group.threadId) ?? []).filter((run) => group.memberIds.includes(run.id) && !(run.short && run.id === group.busyBotId));
  const busy = group.busyBotId && group.memberIds.includes(group.busyBotId) && !beside.some((run) => run.id === group.busyBotId) ? group.busyBotId : undefined;
  const messages = busy || beside.length ? door!.deps.store.messagesFor(group.threadId) : [];
  const stopped = (slot: string, id: string) => { const turn = door!.deps.turnLine?.(slot); return turn?.from.botId === id && turn.stopped; };
  const speaking = busy && !stopped(group.threadId, busy) ? { id: busy, since: last?.id === busy ? last.since : Date.now(), ...busyTurn(group.threadId, busy, messages) } : undefined;
  const replying = beside.filter((run) => !stopped(run.slot, run.id)).map(({ id, since, slot }) => ({ id, since, ...busyTurn(slot, id, messages) }));
  const waiting = [...new Set(open.flatMap((message) => (message.from && group.memberIds.includes(message.from.botId) ? [message.from.botId] : [])))];
  const helpers = sharedHelpers(roomId);
  const turns = [...new Set(door!.deps.inTurn?.(group.threadId))].filter((id) => group.memberIds.includes(id));
  return { working: [...(speaking ? [speaking] : []), ...replying, ...teamBotsWorking(roomId)], online: onlinePeople(roomId), ...(waiting.length ? { waiting } : {}), ...(turns.length ? { turns } : {}), ...(helpers.length ? { helpers } : {}) };
}

/** Whose ask a busy host bot answers on this chat or slot, and the step it is on: the host's own step line, as a fixed word. */
function busyTurn(slot: string, busy: string, messages: readonly Message[]): Pick<RoomWorking, "asker" | "askId" | "step"> {
  const turn = door!.deps.turnLine?.(slot);
  const line = turn?.from.botId === busy && turn.turnLineId ? messages.findLast((message) => message.id === turn.turnLineId) : undefined;
  const author = line?.role === "user" ? line.author : undefined;
  const asker = line?.role !== "user" ? undefined : !author || author.kind === "host" ? "host" : author.kind === "person" ? `person:${author.id}` : undefined;
  const step = slotStep(messages, slot, busy);
  return { ...(asker ? { asker } : {}), ...(line?.roomEntryId ? { askId: line.roomEntryId } : {}), ...(step ? { step } : {}) };
}

export function pushRoomStatus(roomId: string): void {
  const group = door && doorGroup(roomId);
  if (!group) return;
  const open = groupAsks(group);
  const status = roomStatus(group, open);
  pushQuestions(group, open);
  const last = door!.status.get(roomId);
  const sent = JSON.stringify(status);
  const host = JSON.stringify([teamBotsWorking(roomId), status.online, ...(status.helpers ? [status.helpers] : [])]);
  door!.status.set(roomId, { sent, host, speaking: status.working.find((bot) => bot.id === group.busyBotId) });
  if (last?.sent !== sent) broadcastDoorStatus(roomId, status);
  tellVisitorsWho(group, status.working.map((bot) => bot.id));
  // the host's own views read teammates' bots and who is on from the group frame
  if ((last?.host ?? JSON.stringify([[], []])) !== host) tellHost(roomId);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

const notFound = (res: ServerResponse) => send(res, 404, { error: "not found" });

/** The hosted group the door serves for a room; anything else reads as absent. */
function doorGroup(roomId: string): HostedGroup | null {
  return (door?.deps.store.groups.find((candidate) => candidate.hosted?.roomId === roomId) as HostedGroup | undefined) ?? null;
}

/** The host's and the bots' names, which no guest may take. */
const takenNames = (group: HostedGroup) => [
  door!.deps.hostName(), ...group.memberIds.flatMap((id) => door!.deps.store.bot(id)?.name ?? []), ...teamBots(group.hosted.roomId).map((bot) => bot.name),
];

function sharedState(group: HostedGroup) {
  // only a short version per photo: each PC fetches a picture once per version, so the frame never grows with photos
  const roster = roomPeople(group.hosted.roomId);
  const shares = botShares(group.hosted.roomId);
  const shared = (id: string) => (shares.has(id) ? { shared: shares.get(id)! } : {});
  const hostPhoto = hostPortrait(door!.deps.hostAvatar?.())?.v;
  const hostSeats = roomHostSeats(group.hosted.roomId);
  const outside = visitorsHere(group.hosted.roomId);
  const pinned = group.notice && roomEntry(group.hosted.roomId, group.notice.entryId);
  const bots = group.memberIds.flatMap((id) => {
    const bot = door!.deps.store.bot(id);
    const model = bot && hostBotModel(bot.id);
    const photo = bot && hostBotPhoto(bot)?.v;
    return bot && !bot.hidden ? [{ id: bot.id, name: bot.name, color: bot.color, ...(bot.mascotStyle ? { mascotStyle: bot.mascotStyle } : {}), ...(photo ? { photo } : {}), ...(model ? { model } : {}), ...shared(bot.id) }] : [];
  });
  const people = roster.map((person) => ({ id: person.id, name: person.name, works: bots.length ? bots.some((bot) => bot.shared ?? person.works) : person.works, ...(person.photo ? { photo: person.photo } : {}) }));
  const teamBotList = teamBots(group.hosted.roomId).map(({ id, name, color, owner, mascotStyle, portrait, model }) => ({ id, name, color, owner, ...(portrait ? { portrait } : {}), ...(mascotStyle ? { mascotStyle } : {}), ...(model ? { model } : {}), ...shared(id) }));
  return {
    roomName: group.name, instructions: group.bulletin ?? "", answers: group.defaultResponder, host: door!.deps.hostName(), people, workers: roster.filter((person) => person.works).map((person) => person.id), bots, teamBots: teamBotList,
    ...(hostSeats.length ? { hostSeats } : {}),
    ...(hostPhoto ? { hostPhoto } : {}),
    ...(group.picture ? { picture: group.picture } : {}),
    ...(outside ? { visitors: outside } : {}),
    ...(group.notice ? { notice: { ...group.notice, ...(pinned ? { text: pinnedText(pinned) } : {}) } } : {}),
  };
}

/** Pins, bot sync ids and lessons waiting for the owner advance only the owner's stream. */
function versionedState(group: HostedGroup) {
  const roomId = group.hosted.roomId;
  const shared = sharedState(group);
  const text = JSON.stringify(shared);
  const last = door!.versions.get(roomId);
  const pinned = Boolean(group.pinned);
  const botSyncIds = Object.fromEntries(shared.bots.flatMap(({ id }) => {
    const syncId = door!.deps.botSyncId?.(id);
    return syncId ? [[id, syncId]] : [];
  }));
  const lessons = openLessons(roomId, memoryFileRaw);
  const owner = JSON.stringify([pinned, botSyncIds, lessons]);
  const sameShared = last?.shared === text;
  const unchanged = sameShared && last.owner === owner;
  const version = sameShared ? last.version : Math.max((last?.version ?? 0) + 1, Date.now());
  const ownerVersion = unchanged ? last.ownerVersion : Math.max((last?.ownerVersion ?? 0) + 1, Date.now());
  door!.versions.set(roomId, { version, ownerVersion, shared: text, owner, botSyncIds });
  return { shared, pinned, botSyncIds, lessons, version, ownerVersion, sameShared, unchanged };
}

function doorState(group: HostedGroup, person: RoomPerson, state = versionedState(group)): DoorState {
  const { shared, pinned, version, ownerVersion } = state;
  const me = person.host ? { id: person.id, name: shared.host, host: true as const, pinned } : { id: person.id, name: person.name };
  const own = person.host && Object.keys(state.botSyncIds).length ? { botSyncIds: state.botSyncIds } : {};
  return { version: person.host ? ownerVersion : version, ...shared, ...own, lessons: person.host && state.lessons.length ? state.lessons : undefined, me, myAsks: [] };
}

function pushRoomState(roomId: string): void {
  const group = doorGroup(roomId);
  if (!group) return;
  tellVisitors(group);
  const state = versionedState(group);
  const asks = JSON.stringify(ownerAsks(roomId));
  const sameAsks = asks === (door!.asks.get(roomId) ?? "[]");
  if (state.unchanged && sameAsks) return;
  const people = roomPeople(roomId, true);
  if (!state.unchanged) sendDoorState(roomId, (personId) => {
    const person = people.find((candidate) => candidate.id === personId);
    return person && (!state.sameShared || person.host) ? doorState(group, person, state) : null;
  });
  if (sameAsks) return;
  door!.asks.set(roomId, asks);
  sendOwnerAsks(roomId, (personId) => people.some((person) => person.id === personId && person.host), asks);
}

/** The store keeps the host's own marks as "user" and a bot's as its id. */
const wireBy = (by: string) => (by === "user" ? "host" : by.startsWith("person:") ? by : `bot:${by}`);

const lineReactions = (message: Message): LineReactions => ({
  id: message.roomEntryId!,
  marks: (message.reactions ?? []).map((mark) => ({ emoji: mark.emoji, by: wireBy(mark.by) })),
});

/** A room's whole set in frames a guest reads, a reset frame first. */
function lineFrames<L>(lines: L[]): Array<{ reset?: true; lines: L[] }> {
  const frames: Array<{ reset?: true; lines: L[] }> = [{ reset: true, lines: [] }];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(JSON.stringify(line)) + 1;
    if (bytes + size > LINE_FRAME_BYTES && frames.at(-1)!.lines.length) {
      frames.push({ lines: [] });
      bytes = 0;
    }
    frames.at(-1)!.lines.push(line);
    bytes += size;
  }
  return frames;
}

/** A choice goes out in the words its own line has in the room. */
const roomVerdict = ({ decision, reason, agree }: CouncilVerdict): CouncilVerdict => ({ decision: botRoomText(decision), reason: botRoomText(reason), agree });

/** The answers by their question, read once for all cards. */
function votesByQuestion(rows: Message[]): Map<string, Message[]> {
  const votes = new Map<string, Message[]>();
  for (const row of rows) if (row.vote && row.turnLineId) votes.set(row.turnLineId, [...votes.get(row.turnLineId) ?? [], row]);
  return votes;
}

function roomCouncil(question: Message, votes: Map<string, Message[]>, open?: LiveCouncil): RoomCouncil {
  const { verdict, ...asked } = question.council!;
  return {
    id: question.roomEntryId!,
    council: { ...asked, ...(verdict ? { verdict: roomVerdict(verdict) } : {}) },
    answers: (votes.get(question.id) ?? []).flatMap(({ roomEntryId: id, from, vote }) => (vote && id && from && hasSeat(asked, from.botId)
      ? [{ id, botId: from.botId, vote: { ...vote, ...(vote.model ? { model: botRoomText(vote.model) } : {}), ...(vote.decision ? { decision: botRoomText(vote.decision) } : {}), ...(vote.reason ? { reason: botRoomText(vote.reason) } : {}) } }] : [])),
    ...(open ? { live: { seats: open.seats, ...(open.judging ? { judging: true as const } : {}), ...(open.verdict ? { verdict: roomVerdict(open.verdict) } : {}) } } : {}),
  };
}

/** Sends the cards still open, those that just ended and `changed`, each only when it reads differently. */
export function roomCouncilsChanged(group: HostedGroup, changed?: string): void {
  if (!door || !anyDoorStreams()) return;
  const { roomId } = group.hosted;
  const open = new Map((door.deps.councils?.(group.threadId) ?? []).map((council) => [council.id, council]));
  const sent = door.councils.get(roomId) ?? new Map<string, string>();
  const ids = new Set([...sent.keys(), ...open.keys(), ...(changed ? [changed] : [])]);
  if (!ids.size) return;
  const rows = door.deps.store.messagesFor(group.threadId);
  const votes = votesByQuestion(rows);
  const lines = rows.flatMap((row) => {
    if (!row.roomEntryId || !ids.has(row.id)) return [];
    // most bots had to work: no seats takes the card back
    const line = row.council ? roomCouncil(row, votes, open.get(row.id)) : { id: row.roomEntryId, council: { seats: [] }, answers: [] };
    const text = JSON.stringify(line);
    if (sent.get(row.id) === text) return [];
    sent.set(row.id, text);
    return [line];
  });
  for (const id of sent.keys()) if (!open.has(id)) sent.delete(id);
  door.councils.set(roomId, sent);
  if (lines.length) broadcastDoorCouncils(roomId, lines);
}

/** Every reaction, linked file and card in the room. */
function markFrames(group: HostedGroup): DoorFrame[] {
  const rows = door!.deps.store.messagesFor(group.threadId).filter((message) => message.roomEntryId);
  const open = door!.deps.councils?.(group.threadId) ?? [];
  const votes = votesByQuestion(rows);
  // a card this guest gets here must be taken back too, though no change of it went out yet
  const { roomId } = group.hosted;
  const sent = door!.councils.get(roomId) ?? new Map<string, string>();
  for (const { id } of open) if (!sent.has(id)) sent.set(id, "");
  door!.councils.set(roomId, sent);
  return [
    ...lineFrames(rows.filter((message) => message.reactions?.length).map(lineReactions)).map((frame) => ({ kind: "reactions" as const, ...frame })),
    ...lineFrames(rows.flatMap((message) => (message.roomLinks ? rowLinks(message, message.roomLinks) : []))).map((frame) => ({ kind: "links" as const, ...frame, ...linksComing(group.hosted.roomId) })),
    ...lineFrames(rows.flatMap((message) => (message.council ? roomCouncil(message, votes, open.find(({ id }) => id === message.id)) : []))).map((frame) => ({ kind: "councils" as const, ...frame })),
  ];
}

export function hostBotChanged(botId?: string): void {
  if (!door || !anyStreams()) return;
  const { store, botSyncId } = door.deps;
  for (const roomId of new Set(door.watched.values())) {
    const previous = door.versions.get(roomId)?.botSyncIds;
    const changed = doorGroup(roomId)?.memberIds.some(id => {
      if (botId !== undefined) return id === botId;
      const bot = store.bot(id);
      return bot && !bot.hidden && previous?.[id] !== (botSyncId?.(id) ?? undefined);
    });
    if (changed) pushRoomState(roomId);
  }
}

export function hostNameChanged(): void {
  for (const group of door?.deps.store.groups ?? []) if (group.hosted) pushRoomState(group.hosted.roomId);
}

async function rename(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.names.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const body = await readJson(req, JOIN_BODY_BYTES);
  if (!body.ok) return bodyError(res, body.status);
  const group = doorGroup(roomId);
  const still = guestByKey(bearerOf(req) ?? "");
  if (!group || still?.roomId !== roomId || still.person.id !== person.id) return send(res, 401, { error: "unauthorized" });
  const value = record(body.value)?.name;
  if (typeof value !== "string") return send(res, 400, { error: "bad request" });
  if (still.person.host) return send(res, 200, { name: door!.deps.hostName() });
  const name = renameRoomPerson(roomId, person.id, value, takenNames(group));
  pushRoomState(roomId);
  door!.deps.onPeopleChanged?.(group);
  send(res, 200, { name });
}

/** A react or notice body, once the room and person are checked again after the upload. */
async function guestFields(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, bytes = JOIN_BODY_BYTES): Promise<{ group: HostedGroup; fields: Record<string, unknown> } | null> {
  const body = await readJson(req, bytes);
  const group = doorGroup(roomId);
  const still = guestByKey(bearerOf(req) ?? "");
  if (!body.ok) bodyError(res, body.status);
  else if (!group) notFound(res);
  else if (still?.roomId !== roomId || still.person.id !== person.id) send(res, 403, { error: "removed" });
  else return { group, fields: record(body.value) ?? {} };
  return null;
}

async function react(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.reacts.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  const { entryId, emoji } = call.fields;
  if (typeof entryId !== "string" || typeof emoji !== "string" || !(EXTENDED_REACTIONS as readonly string[]).includes(emoji)) return send(res, 400, { error: "bad request" });
  const message = door!.deps.store.messagesFor(call.group.threadId).find((candidate) => holdsRoomLine(candidate, entryId));
  if (!message) return send(res, 404, { error: "no such message in this room" });
  const patched = door!.deps.store.toggleReaction(call.group.threadId, message.id, emoji, person.host ? "user" : `person:${person.id}`) ?? message;
  send(res, 200, { marks: lineReactions(patched).marks });
}

/** Anyone pins and the newest wins; here only the pinner unpins, the host unpins any from its own UI. */
async function pinNotice(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.notices.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  const { entryId } = call.fields;
  const by = person.host ? "host" : `person:${person.id}`;
  if (entryId === null) {
    if (call.group.notice && call.group.notice.by !== by) return send(res, 403, { error: "forbidden" });
    door!.deps.store.patchGroup(call.group.id, { notice: undefined });
    return send(res, 200, { notice: null });
  }
  if (typeof entryId !== "string") return send(res, 400, { error: "bad request" });
  const entry = /^[\w-]{1,64}$/.test(entryId) ? roomEntry(roomId, entryId) : null;
  if (!entry) return send(res, 404, { error: "no such message in this room" });
  const notice = { entryId, by, at: Date.now(), text: pinnedText(entry) };
  door!.deps.store.patchGroup(call.group.id, { notice });
  send(res, 200, { notice });
}

/** A teammate adds one of their own bots; it answers only them, from their PC. */
async function addBot(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.names.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  try {
    const people = roomPeople(roomId).map((candidate) => candidate.name);
    const bot = addTeamBot(roomId, person.id, call.fields.name, call.fields.color, [...takenNames(call.group), ...people], call.fields.mascotStyle);
    pushRoomState(roomId);
    tellHost(roomId);
    send(res, 200, { bot });
  } catch (error) {
    if (!(error instanceof RoomError)) throw error;
    send(res, error.status, { error: error.message });
  }
}

/** A teammate's own bot's picture and pick, sent whenever they change on its PC. */
async function botLook(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.looks.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person, LOOK_BODY_BYTES);
  if (!call) return;
  if (typeof call.fields.id !== "string") return notFound(res);
  try {
    if (updateTeamBotLook(roomId, person.id, call.fields.id, call.fields)) {
      pushRoomState(roomId);
      tellHost(roomId);
    }
    send(res, 200, { ok: true });
  } catch (error) {
    if (!(error instanceof RoomError)) throw error;
    send(res, error.status, { error: error.message });
  }
}

/** A teammate's own bot's engine and model name, sent whenever its PC moves it to another model; none clears it. */
async function botModel(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.looks.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  if (typeof call.fields.id !== "string") return notFound(res);
  try {
    if (updateTeamBotModel(roomId, person.id, call.fields.id, call.fields.model)) {
      pushRoomState(roomId);
      tellHost(roomId);
    }
    send(res, 200, { ok: true });
  } catch (error) {
    if (!(error instanceof RoomError)) throw error;
    send(res, error.status, { error: error.message });
  }
}

/** A person's own Settings photo, sent whenever it changes on their PC; no portrait clears it. The host's other PCs show the host's own. */
async function personPhoto(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  if (!door!.looks.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person, LOOK_BODY_BYTES);
  if (!call) return;
  const portrait = call.fields.portrait ?? null;
  if (portrait !== null && !validPortrait(portrait)) return send(res, 400, { error: "bad portrait" });
  if (!person.host && setPersonPortrait(roomId, person.id, portrait, portrait && portraitVersion(portrait))) {
    pushRoomState(roomId);
    tellHost(roomId);
  }
  send(res, 200, { ok: true });
}

/** One person's photo, the host's, or one of the host's bots'. */
function portraitOf(group: HostedGroup, id: string): string | null | undefined {
  const { roomId } = group.hosted;
  const bot = group.memberIds.includes(id) ? door!.deps.store.bot(id) : null;
  return bot ? hostBotPhoto(bot)?.portrait : id === "host" ? hostPortrait(door!.deps.hostAvatar?.())?.portrait : roomPeople(roomId).some((each) => each.id === id) ? personPortrait(roomId, id) : null;
}

/** The frame only names a photo's version. */
function photoOf(res: ServerResponse, roomId: string, person: RoomPerson, id: string): void {
  if (!door!.photos.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const group = doorGroup(roomId);
  const portrait = group && portraitOf(group, id);
  if (!portrait) return notFound(res);
  send(res, 200, { portrait });
}

async function saveSteps(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson) {
  if (!door!.statuses.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const call = await guestFields(req, res, roomId, person, 32 * 1024);
  if (!call) return;
  const parsed = groupPlanSchema.safeParse(call.fields);
  if (!parsed.success) return send(res, 400, { error: "bad request" });
  if (teamBot(roomId, parsed.data.botId)?.owner !== person.id) return send(res, 403, { error: "not your bot" });
  putPlan(call.group.threadId, sharedPlan(parsed.data), call.group, door!.deps.store);
  send(res, 200, { ok: true });
}

/** A teammate's own uploads that no message took, given back after its post failed. */
async function discardFiles(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  const call = await guestFields(req, res, roomId, person, 4 * 1024);
  if (!call) return;
  const ids = fileIdsOf(call.fields.fileIds);
  if (!ids) return send(res, 400, { error: "bad request" });
  for (const id of ids) discardUnpostedRoomFile(roomId, id, person.id);
  send(res, 200, { ok: true });
}

/** A teammate's uploads take their place behind the links in their own bot's line; the owner's other PC posts as the group's own bots too. */
async function botLinks(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  const call = await guestFields(req, res, roomId, person, BODY_BYTES);
  if (!call) return;
  const { entryId } = call.fields;
  const links = Object.entries(record(call.fields.links) ?? {});
  const ids = fileIdsOf(links.map(([, id]) => id));
  const entry = typeof entryId === "string" ? roomEntry(roomId, entryId) : null;
  const over = call.fields.over === true;
  if (!entry || (!over && !ids?.length)) return send(res, 400, { error: "bad request" });
  const own = teamBot(roomId, entry.author.id)?.owner === person.id || (person.host && call.group.memberIds.includes(entry.author.id));
  if (entry.author.kind !== "bot" || !own) return send(res, 403, { error: "not your bot" });
  if (over) {
    landLinks([entry.id]);
    return send(res, 200, { ok: true });
  }
  try {
    const files = ownRoomFiles(roomId, person.id, ids!);
    const hrefs = await lineLinks(entry);
    const held = links.map(([href], at) => [href, files[at]!] as const).filter(([href]) => hrefs.has(href));
    const linked = held.length > 0 && linkRoomFiles(door!.deps.store, call.group, entry, Object.fromEntries(held));
    send(res, linked ? 200 : 400, linked ? { ok: true } : { error: "bad request" });
  } catch (error) {
    if (!(error instanceof RoomError)) throw error;
    send(res, error.status, { error: error.message });
  }
}

/** A teammate's PC says which of its own bots answer now. */
const helperId = z.string().regex(/^[\w-]{1,128}$/);
const helperUpdate = z.union([
  z.object({ botId: helperId, lookup: helperId }).strict(),
  z.object({ botId: helperId, jobId: helperId, release: z.string().uuid() }).strict(),
  z.object({ botId: helperId, jobId: helperId, pc: z.string().min(1).max(80), nick: z.string().max(40).optional(), after: helperId.optional() }).strict(),
  z.object({ botId: helperId, run: z.string().uuid(), pane: z.string().regex(/^[a-f0-9]{64}$/), event: z.enum(["start", "pulse", "exit"]), code: z.number().int().optional() }).strict(),
]);

const stepUpdate = z.object({ id: helperId, ago: z.number().int().nonnegative() }).strict();

async function botsWorking(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  const body = await readJson(req, JOIN_BODY_BYTES);
  if (!body.ok) return bodyError(res, body.status);
  const helper = record(body.value)?.helper;
  const clock = record(body.value)?.clock;
  const budget = helper === undefined && clock === undefined ? door!.statuses : door!.helperUpdates;
  if (!budget.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const still = guestByKey(bearerOf(req) ?? "");
  if (!doorGroup(roomId) || still?.roomId !== roomId || still.person.id !== person.id) return send(res, 401, { error: "unauthorized" });
  if (helper !== undefined) {
    const parsed = helperUpdate.safeParse(helper);
    if (!parsed.success) return send(res, 400, { error: "bad request" });
    const update = parsed.data;
    if (teamBot(roomId, update.botId)?.owner !== person.id) return send(res, 403, { error: "forbidden" });
    const owner = { roomId, personId: person.id, botId: update.botId };
    if ("lookup" in update) return send(res, 200, { helpers: roomHelpers().read(owner, update.lookup) });
    if ("event" in update) {
      const ok = helperReceipt(update.botId, update.pane, update.run, update.event, update.code, owner);
      return send(res, ok ? 200 : 403, { ok });
    }
    const jobs = roomHelpers();
    if ("release" in update) {
      if (!jobs.release(owner, update.jobId, update.release)) return send(res, 409, { error: "job conflict" });
      pushRoomStatus(roomId);
      return send(res, 200, { ok: true });
    }
    if (!jobs.reserve(owner, update.jobId, update.pc, update.after, update.nick)) return send(res, 409, { error: "job conflict" });
    const run = globalThis.crypto.randomUUID();
    const claimed = jobs.take(owner, update.jobId, run);
    pushRoomStatus(roomId);
    return send(res, 200, claimed ? { run } : { helpers: jobs.read(owner, update.jobId) });
  }
  if (clock !== undefined) {
    const step = stepUpdate.safeParse(clock).data;
    if (!step) return send(res, 400, { error: "bad request" });
    if (teamBot(roomId, step.id)?.owner !== person.id) return send(res, 403, { error: "forbidden" });
    // one that lands after the bot finished changes nothing
    if (teamBotsWorking(roomId).some((bot) => bot.id === step.id)) hostSteps.note(roomId, step.id, Date.now() - step.ago);
    return send(res, 200, { ok: true });
  }
  const working = record(body.value)?.working;
  if (!Array.isArray(working) || working.length > 50 || !working.every((id) => typeof id === "string")) return send(res, 400, { error: "bad request" });
  const asks = record(record(body.value)?.asks);
  setTeamBotsWorking(roomId, person.id, working.filter((id) => /^[\w-]{1,64}$/.test(id) && teamBot(roomId, id)?.owner === person.id), (id) => helperId.safeParse(asks?.[id]).data);
  pushRoomStatus(roomId);
  runEarlyTags(roomId);
  send(res, 200, { ok: true });
}

/** A teammate takes out their own bot; the owner, from any of their PCs, anyone's. */
async function removeBot(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, botId: string): Promise<void> {
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  if (person.host && call.group.memberIds.includes(botId)) {
    const stillOwner = () => {
      const seat = guestByKey(bearerOf(req) ?? "");
      return seat?.roomId === roomId && seat.person.id === person.id && Boolean(seat.person.host) && doorGroup(roomId)?.id === call.group.id;
    };
    if (!await door!.deps.removeMember?.(call.group, botId, stillOwner)) return notFound(res);
    return send(res, 200, { ok: true });
  }
  if (person.host) endTeamBotRequests(call.group, botId);
  if (!removeTeamBot(roomId, botId, person.host ? undefined : person.id)) return notFound(res);
  pushRoomState(roomId);
  tellHost(roomId);
  send(res, 200, { ok: true });
}

/** Share with everyone, from the host's PC or the owner's own; only the bot's owner may. */
export function shareRoomBot(roomId: string, seat: string, botId: string, on: boolean): boolean {
  const group = doorGroup(roomId);
  if (!group || !shareBot(group, seat, botId, on)) return false;
  if (on) startHeld(roomId, botId);
  pushRoomState(roomId);
  tellHost(roomId);
  return true;
}

/** What waits for the host changed: their own screens draw it. */
export function ownerAsksChanged(roomId: string): void {
  pushRoomState(roomId);
  tellHost(roomId);
}

/** The host's answer to a question or a lesson waiting for them; false when another screen gave it first, undefined when the question still waits. */
export function answerOwnerAsk(roomId: string, askId: string, answer: OwnerAnswer): boolean | undefined {
  if (isLessonAnswer(answer)) {
    const first = answerLesson(roomId, askId, answer, (botId) => botId) ?? false;
    if (first) ownerAsksChanged(roomId);
    return first;
  }
  const ask = askById(askId);
  if (ask?.roomId !== roomId) return false;
  // sharing starts every question held for the bot, this one in its turn
  if (answer === "share" && ask.state === "held" && door?.deps.store.bot(ask.botId)) return shareRoomBot(roomId, "host", ask.botId, true);
  const first = answer !== "share" && answerHeld(askId, answer === "allow");
  if (!first && askById(askId)?.state === "held") return undefined;
  ownerAsksChanged(roomId);
  return first;
}

async function ownerShare(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, botId: string): Promise<void> {
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  if (typeof call.fields.on !== "boolean") return send(res, 400, { error: "on must be true or false" });
  if (!shareRoomBot(roomId, person.host ? "host" : person.id, botId, call.fields.on)) return notFound(res);
  send(res, 200, { ok: true });
}

async function ownerAnswer(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, askId: string): Promise<void> {
  if (!person.host) return notFound(res);
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  const { choice, dismissed } = call.fields;
  if (door!.deps.settleQuestion && (typeof choice === "string" || dismissed === true)) {
    const { status, body } = await door!.deps.settleQuestion(call.group, askId, typeof choice === "string" ? { choice } : { dismissed: true });
    const said = record(body);
    if (status < 300 && !said?.cancelled) return send(res, 200, { ok: true });
    // another screen settled it first
    if (status === 409 && said?.message) return send(res, 200, { ok: false });
    return send(res, status < 300 ? 409 : status, { error: said?.error ?? "stopped" });
  }
  if (!isOwnerAnswer(call.fields.answer)) return send(res, 400, { error: OWNER_ANSWERS });
  const ok = answerOwnerAsk(roomId, askId, call.fields.answer);
  if (ok === undefined) return send(res, 503, { error: "unavailable" });
  send(res, 200, { ok });
}

/** The host's Invite from any of the owner's PCs: the room's one code, and a short one when the relay mints it. */
async function ownerInvite(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, relayHost: string): Promise<void> {
  if (!person.host) return send(res, 403, { error: "forbidden" });
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  const stillOwner = () => {
    const still = guestByKey(bearerOf(req) ?? "");
    return still?.roomId === roomId && still.person.id === person.id && Boolean(still.person.host) && doorGroup(roomId) !== null;
  };
  // a seat removed during the mint must not leave a short code nobody was given
  const { mintRoomCode } = door!.deps;
  const short = mintRoomCode ? await shortRoomCode(roomId, mintRoomCode, stillOwner) : null;
  if (!stillOwner()) return send(res, 403, { error: "removed" });
  const { id, secret } = roomCode(roomId);
  send(res, 200, { code: `wkr1:${relayHost}:${id}.${secret}`, ...(short ? { short } : {}) });
}

/** The host's Remove from any of the owner's PCs: that PC stays out and the code changes. */
async function removePerson(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, personId: string): Promise<void> {
  if (!person.host) return send(res, 403, { error: "forbidden" });
  const call = await guestFields(req, res, roomId, person);
  if (!call) return;
  // roomPeople leaves out the owner's own seats
  if (!roomPeople(roomId).some((each) => each.id === personId) || !removeRoomPerson(roomId, personId)) return notFound(res);
  const barred = barRoomPerson(roomId, personId);
  door!.deps.onPeopleChanged?.(call.group);
  send(res, 200, { ok: true, ...(barred ? { barred } : {}) });
}

/** The host's Remove for any teammate's bot. */
export function removeRoomTeamBot(roomId: string, botId: string): boolean {
  const group = doorGroup(roomId);
  if (group) endTeamBotRequests(group, botId);
  const removed = removeTeamBot(roomId, botId);
  if (removed) {
    pushRoomState(roomId);
    tellHost(roomId);
  }
  return removed;
}

function pictureMetadata(value: string | string[] | undefined): unknown {
  if (typeof value !== "string" || value.length > 8 * 1024 || !/^[\w-]+$/.test(value)) return null;
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** The end line of a teammate's bot; only its owner can have stopped it. */
function botEnd(fields: Record<string, unknown> | null, owner: string): { askEnd: AskEnd; askWhy?: AskWhy } | undefined {
  const { askEnd, askWhy } = fields ?? {};
  if (askEnd !== "failed" && askEnd !== "cancelled") return undefined;
  const why = typeof askWhy === "string" && askWhyFits(askEnd, askWhy) && (askEnd === "failed" || askWhy === `person:${owner}`);
  return { askEnd, ...(why ? { askWhy } : {}) };
}

// a picture has its own action: an older host's bot-send would post its caption and drop the file
async function botSend(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson, picture = false): Promise<void> {
  const upload = picture && req.headers["content-type"] === "application/octet-stream";
  const body = upload ? { ok: true as const, value: pictureMetadata(req.headers["x-orbit-room-picture"]) } : await readJson(req, BODY_BYTES);
  if (!body.ok) return bodyError(res, body.status);
  const answer = (status: number, value: unknown) =>
    upload && !req.readableEnded ? replyRoomFile(res, status, value, req) : send(res, status, value);
  const group = doorGroup(roomId);
  if (!group) return answer(404, { error: "not found" });
  const bearer = bearerOf(req);
  const still = () => bearer ? guestByKey(bearer) : null;
  const guest = still();
  if (guest?.roomId !== roomId || guest.person.id !== person.id) return answer(401, { error: "unauthorized" });
  const fields = record(body.value);
  const { botId, text, replyToId, name, starterLimited } = fields ?? {};
  if (starterLimited !== undefined && typeof starterLimited !== "boolean") return answer(400, { error: "bad request" });
  const pictureName = typeof name === "string" ? name : null;
  const fileIds = picture && !upload ? fileIdsOf(fields?.fileIds) : [];
  if (typeof botId !== "string" || typeof text !== "string" || (replyToId !== undefined && typeof replyToId !== "string")) return answer(400, { error: "bad request" });
  if (!fileIds || (picture && !upload && !fileIds.length) || (upload && (pictureName === null || text.length > 500))) return answer(400, { error: "bad request" });
  const syncId = fields?.syncId;
  let bot: TeamBot | BotRecord | null = syncId === undefined && /^[\w-]{1,64}$/.test(botId) ? teamBot(roomId, botId) : null;
  if (syncId === undefined && bot?.owner !== person.id) return answer(403, { error: "forbidden" });
  if (replyToId !== undefined && !/^[\w-]{1,64}$/.test(replyToId)) return answer(404, { error: "no such message in this room" });
  let sendId: string | undefined;
  try {
    sendId = parseSendId(fields?.sendId === undefined ? undefined : String(fields.sendId));
  } catch {
    return answer(400, { error: "bad sendId" });
  }
  if (upload && !sendId) return answer(400, { error: "bad sendId" });
  const sentAlready = () => sendId ? door!.deps.store.messagesFor(group.threadId).find((message) => message.sendId === sendId && message.author?.id === botId) : undefined;
  const canPost = () => !res.destroyed && !req.socket.destroyed && still()?.person.id === person.id
    && doorGroup(roomId)?.threadId === group.threadId && teamBot(roomId, botId)?.owner === person.id;
  let uploaded: string | undefined;
  try {
    if (!bot) {
      const { store, botSyncId } = door!.deps;
      if (!guest.person.host || upload || replyToId !== undefined || !group.memberIds.includes(botId)) return answer(403, { error: "forbidden" });
      const member = store.bot(botId);
      if (!member || member.hidden || !syncId || botSyncId?.(botId) !== syncId) return answer(403, { error: "forbidden" });
      bot = member;
    }
    let earlier = sentAlready();
    const sourceId = typeof fields?.sourceId === "string" ? fields.sourceId : undefined;
    if (!earlier && fields?.sourceId !== undefined) {
      const source = sourceId && roomEntry(roomId, sourceId);
      if (!source) throw new RoomError(404, "no such message in this room");
      if (chainStopped(roomId, source)) throw new RoomError(409, "the room turn was cancelled");
    }
    if (upload && !earlier) {
      if (replyToId !== undefined && !roomEntry(roomId, replyToId)) throw new RoomError(404, "no such message in this room");
      const file = await saveRoomFile(req, roomId, { owner: person.id, name: pictureName, uploadId: sendId!, still: canPost });
      uploaded = file.id;
      if (!canPost()) {
        discardUnpostedRoomFile(roomId, uploaded);
        if (!res.destroyed) answer(401, { error: "unauthorized" });
        return;
      }
      earlier = sentAlready();
    }
    // An older Wink can't say what started its bot's turn, so nothing its line wakes shares files.
    const unshared = fields?.unshared !== false;
    if (fields?.links === true && !earlier && doorStreamCount(roomId, person.id)) bringLinks(roomId, botId, person.id);
    const entry = earlier?.roomEntryId ? roomEntry(roomId, earlier.roomEntryId)
      : earlier ? null : teamBotSend(group, person, bot, text, replyToId, sendId, uploaded ? [uploaded] : fileIds, syncId === undefined ? starterLimited : undefined, unshared, picture ? undefined : botEnd(fields, person.id), fields?.asOwner === true, !picture && typeof fields?.typed === "string" ? fields.typed : undefined, sourceId);
    if (upload && earlier && (!entry?.files?.length || entry.replyToId !== replyToId || entry.text !== committedRoomText("bot", text))) {
      throw new RoomError(409, "sendId was used for another message");
    }
    if (!entry) throw new RoomError(409, "sendId was used for another message");
    if (earlier && syncId !== undefined && (entry.text !== committedRoomText("bot", text) || !sameFiles((entry.files ?? []).map(file => file.id), fileIds))) {
      throw new RoomError(409, "sendId was used for another message");
    }
    answer(200, { entry: guestEntry(res, doorEntry(entry)) });
  } catch (error) {
    if (uploaded) discardUnpostedRoomFile(roomId, uploaded);
    const status = (error as { status?: number }).status;
    if (status === undefined) throw error;
    if (!res.destroyed) answer(status, { error: (error as Error).message });
  }
}

function bodyError(res: ServerResponse, status: 400 | 413): void {
  if (status === 413) send(res, 413, { error: "too large" }, { connection: "close" });
  else send(res, 400, { error: "bad request" });
}

/** Each peer gets its own share, so one stranger can't spend every guest's. */
const unauthenticatedOk = (peer: string | null) => door!.unauthenticated.take(rateKey(peer)) && door!.everyone.take("door");

async function join(req: IncomingMessage, res: ServerResponse, relayHost: string, peer: string | null): Promise<void> {
  const { deps } = door!;
  if (!unauthenticatedOk(peer)) return send(res, 429, { error: "rate-limited" });
  const body = await readJson(req, JOIN_BODY_BYTES);
  if (!body.ok) return bodyError(res, body.status);
  const fields = record(body.value);
  const text = fields?.code;
  // An unknown short code becomes an empty one, so joinRoom still spends the join limit on it.
  const short = typeof text === "string" && SHORT.test(text) ? (shortCodeTarget(text) ?? { id: "", secret: "" }) : null;
  const parts = short || typeof text !== "string" ? null : CODE.exec(text);
  if (!short && (!parts || parts[1] !== relayHost)) return send(res, 400, { error: "bad-code" });
  const [codeId, secret] = short ? [short.id, short.secret] : [parts![2]!, parts![3]!];
  // An unknown invite still goes through joinRoom, so it spends the join limit.
  const roomId = inviteRoomId(codeId);
  if (fields?.roomId !== undefined && fields.roomId !== roomId) return send(res, 400, { error: "bad-code" });
  if (codeId.startsWith(OWNER_SEAT_PREFIX) && fields?.roomId === undefined) return send(res, 400, { error: "bad-code" });
  const group = roomId ? doorGroup(roomId) : null;
  if (roomId && !group) return send(res, 404, { error: "no-invite" });
  const result = joinRoom(codeId, secret, group ? takenNames(group) : [deps.hostName()], { name: fields?.name, device: fields?.device, key: bearerOf(req) }, rateKey(peer));
  if (!result.ok) return send(res, JOIN_STATUS[result.error], { error: result.error });
  if (group && result.person.host) mergeHostSeat(group, result.person);
  else recordRoomJoin(result.roomId, result.person);
  pushRoomState(result.roomId);
  tellHost(result.roomId);
  const { id, name, host } = result.person;
  send(res, 200, { roomId: result.roomId, person: { id, name, ...(host ? { host } : {}) }, key: result.key, ...(short ? { code: `wkr1:${relayHost}:${codeId}.${secret}` } : {}) });
}

function mergeHostSeat(group: HostedGroup, person: RoomPerson): void {
  const { store } = door!.deps;
  const messages = store.messagesFor(group.threadId);
  const by = `person:${person.id}`;
  const readAt = group.readAt ?? messages.findLast((message) => message.role === "user" && message.author?.kind !== "person")?.at ?? 0;
  let hadOwnUnread = false;
  let otherUnread = false;
  for (const message of messages) {
    const own = message.author?.kind === "person" && message.author.id === person.id;
    if (message.at > readAt) {
      if (own) hadOwnUnread = true;
      else if (message.kind === "text" && (message.author?.kind === "person" || (message.role === "bot" && !message.summarized && !message.roomEcho))) otherUnread = true;
    }
    const reactions = message.reactions?.some((mark) => mark.by === by) ? message.reactions.flatMap((mark) => mark.by !== by ? [mark] :
      message.reactions!.some((existing) => existing.by === "user" && existing.emoji === mark.emoji) ? [] : [{ ...mark, by: "user" }]) : undefined;
    if (own || reactions) store.patchMessage(group.threadId, message.id, { ...(own ? { author: { kind: "host", id: "host", name: person.name }, origin: undefined } : {}), ...(reactions ? { reactions } : {}) });
  }
  const notice = group.notice?.by === by ? { ...group.notice, by: "host" } : undefined;
  if (notice || (group.unread && hadOwnUnread && !otherUnread)) store.patchGroup(group.id, { ...(notice ? { notice } : {}), ...(hadOwnUnread && !otherUnread ? { unread: false } : {}) });
}

function guestFor(req: IncomingMessage, res: ServerResponse, peer: string | null): Guest | null {
  const { badKeys } = door!;
  const bearer = bearerOf(req);
  const guest = bearer ? guestByKey(bearer, req.headers["x-wink-device"]) : null;
  if (guest) {
    keepRelayPlace(res);
    return guest;
  }
  const limited = !unauthenticatedOk(peer) || (bearer !== undefined && !badKeys.take(rateKey(peer)));
  send(res, limited ? 429 : 401, { error: limited ? "rate-limited" : "unauthorized" });
  return null;
}

/** The newest entries that fit SNAPSHOT_BYTES, oldest first. */
function newestThatFit(entries: DoorEntry[]): DoorEntry[] {
  let bytes = 0;
  let from = entries.length;
  for (; from > 0; from--) {
    const size = Buffer.byteLength(JSON.stringify(entries[from - 1])) + 1;
    if (bytes + size > SNAPSHOT_BYTES) break;
    bytes += size;
  }
  return entries.slice(from);
}

function snapshot(res: ServerResponse, url: URL, group: HostedGroup, person: RoomPerson, largeFiles: boolean, media: boolean): void {
  if (!door!.snapshots.take(person.id)) return send(res, 429, { error: "rate-limited" });
  const before = url.searchParams.get("before") ?? "";
  const entries = recentRoomEntries(group.hosted.roomId, SNAPSHOT_ENTRIES, /^\d{1,15}$/.test(before) ? Number(before) : undefined);
  const bots = url.searchParams.get("with") === "bots";
  send(res, 200, { head: entries.at(-1)?.seq ?? 0, entries: newestThatFit(entries.map((entry) => guestEntry(res, doorEntry(entry, bots), largeFiles, media))), state: doorState(group, person) });
}

/** The requests to the person's own bots in a gap too long to replay. */
function missed(res: ServerResponse, url: URL, group: HostedGroup, person: RoomPerson, largeFiles: boolean, media: boolean): void {
  const [after = "", through = ""] = ["after", "through"].map((key) => url.searchParams.get(key) ?? "");
  if (!/^\d{1,15}$/.test(after) || !/^\d{1,15}$/.test(through)) return send(res, 400, { error: "bad range" });
  if (!door!.snapshots.take(person.id)) return send(res, 429, { error: "rate-limited" });
  send(res, 200, missedRequests(group, person, Number(after), Number(through), REPLAY_ENTRIES, SNAPSHOT_BYTES, (entry) => {
    const line = guestEntry(res, doorEntry(entry), largeFiles, media);
    // the reader can't see what lies between such a line and its request, so it vouches for no one
    return line.author.kind === "bot" && !line.author.owner && !line.requestIds ? { ...line, requestIds: [] } : line;
  }));
}

/** Register and buffer, state, replay after `after` (or reset), flush, live. */
async function stream(res: ServerResponse, url: URL, group: HostedGroup, person: RoomPerson, largeFiles: boolean, media: boolean): Promise<void> {
  const roomId = group.hosted.roomId;
  const raw = url.searchParams.get("after") ?? "";
  if (!/^\d{1,15}$/.test(raw)) return send(res, 400, { error: "bad after" });
  if (!door!.connects.take(person.id)) return send(res, 429, { error: "rate-limited" });
  if (doorStreamCount(roomId, person.id) >= MAX_STREAMS) return send(res, 429, { error: "too many streams" });
  const after = Number(raw);
  const head = recentRoomEntries(roomId, 1)[0]?.seq ?? 0;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-orbit-helper-names": "1", "x-orbit-bot-steps": "1", "x-orbit-bot-links": "1", "x-orbit-missed": "1", "x-orbit-room-head": String(head) });
  door!.watched.set(group.id, roomId);
  // versioned before the open, whose online change reaches the host and must not push this state again
  const state = doorState(group, person);
  const asks = groupAsks(group);
  const questions = pushQuestions(group, asks);
  setTeamBotsWorking(roomId, person.id, []);
  const open = openDoorStream(roomId, person.id, res, url.searchParams.get("with") === "bots", largeFiles, media);
  // a stream that changed who is online already holds the status frame its opening sent
  const told = open.buffer?.some((frame) => frame.kind === "status");
  const frames: DoorFrame[] = [{ kind: "state", state }, ...(person.host ? [...ownerAskFrames(JSON.stringify(ownerAsks(roomId))), ...ownerAskFrames(questions, "questions")] : []), ...(told ? [] : statusFrames(roomStatus(group, asks))), ...markFrames(group)];
  // One plan per frame keeps even a full roster within the stream limit.
  const members = new Set([...state.bots, ...state.teamBots].map(bot => bot.id));
  const steps = hostSteps.ages(roomId);
  if (steps.length) frames.push({ kind: "clock", steps });
  frames.push({ kind: "steps" });
  for (const plan of groupPlans(group.threadId)) {
    if (members.has(plan.botId)) frames.push({ kind: "steps", plan: sharedPlan(plan) });
  }
  // A teammate who was away missed the deletions sent live.
  const seen = url.searchParams.get("deleted") ?? "";
  const deleted = deletedRoomFiles(roomId, /^\d{1,15}$/.test(seen) ? Number(seen) : 0);
  if (deleted.ids.length) frames.push({ kind: "deleted", ...deleted });
  for (const stop of roomStops(roomId)) frames.push({ kind: "stopped", ...stop });
  if (after > head || head - after > REPLAY_ENTRIES) frames.push({ kind: "reset" });
  else for (const entry of roomEntriesAfter(roomId, after, REPLAY_ENTRIES)) frames.push({ kind: "entry", entry: doorEntry(entry) });
  await writeCatchUp(open, frames);
  goLive(open, head);
}

/** Only an owner seat may check the original group and task before sending missing lines. */
async function carried(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson) {
  if (!person.host) return send(res, 403, { error: "forbidden" });
  const call = await guestFields(req, res, roomId, person, BODY_BYTES);
  if (!call) return;
  const { group, fields: { groupId, threadId, ids } } = call;
  if (groupId !== group.id || typeof threadId !== "string" ||
      (threadId !== group.threadId && !group.tasks?.some((task) => task.threadId === threadId))) return notFound(res);
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return send(res, 400, { error: "bad request" });
  const wanted = new Set(ids);
  const held = door!.deps.store.messagesFor(threadId).flatMap((row) => {
    const id = row.author?.kind === "host" && row.sendId?.startsWith("carry-") ? row.sendId.slice(6) : row.id;
    return wanted.has(id) ? [{ id, entry: row.roomEntryId }] : [];
  });
  send(res, 200, { held, active: threadId === group.threadId });
}

async function sendLine(req: IncomingMessage, res: ServerResponse, roomId: string, person: RoomPerson): Promise<void> {
  const body = await readJson(req, BODY_BYTES);
  if (!body.ok) return bodyError(res, body.status);
  // The room, key or person may have gone while the body was uploading.
  const group = doorGroup(roomId);
  if (!group) return notFound(res);
  const bearer = bearerOf(req);
  const still = bearer ? guestByKey(bearer) : null;
  if (still?.roomId !== roomId || still.person.id !== person.id) return send(res, 401, { error: "unauthorized" });
  const fields = record(body.value);
  const text = fields?.text;
  const replyToId = fields?.replyToId;
  const fileIds = fileIdsOf(fields?.fileIds);
  if (typeof text !== "string" || !fileIds || (replyToId !== undefined && typeof replyToId !== "string")) return send(res, 400, { error: "bad request" });
  if (replyToId !== undefined && !/^[\w-]{1,64}$/.test(replyToId)) return send(res, 404, { error: "no such message in this room" });
  const questionId = person.host && typeof fields?.questionId === "string" ? fields.questionId : undefined;
  let sendId: string | undefined;
  try {
    sendId = parseSendId(fields?.sendId === undefined ? undefined : String(fields.sendId));
  } catch {
    return send(res, 400, { error: "bad sendId" });
  }
  const post = async (settled?: Message) => {
    const earlier = sendId ? door!.deps.store.messagesFor(group.threadId).find((message) => message.sendId === sendId && message.author?.id === (still.person.host ? "host" : person.id)) : undefined;
    if (earlier) {
      const entry = earlier.roomEntryId ? roomEntry(roomId, earlier.roomEntryId) : null;
      if (!entry || (still.person.host && entry.seat !== person.id) || !committedAs(entry.text, text) || (replyToId !== undefined && entry.replyToId !== replyToId) || !sameFiles((entry.files ?? []).map((file) => file.id), fileIds)) {
        return send(res, 409, { error: "sendId was used for another message" });
      }
      return send(res, 200, { entry: guestEntry(res, doorEntry(entry)) });
    }
    if (settled) throw new RoomError(409, "question already settled");
    const picked = Array.isArray(fields?.mentionIds) ? fields.mentionIds.filter((id): id is string => typeof id === "string") : [];
    const { entry } = hostedSend(group, { kind: "person", id: person.id }, text, replyToId, sendId, fileIds, undefined, undefined, picked, questionId);
    send(res, 200, { entry: guestEntry(res, doorEntry(entry)) });
  };
  try {
    if (person.host && door!.deps.answerLine) await door!.deps.answerLine(group, text, questionId, post);
    else await post();
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === undefined) throw error;
    send(res, status, { error: (error as Error).message });
  }
}

/** The host's own views read the room's people from the group frame. */
function tellHost(roomId: string): void {
  const group = doorGroup(roomId);
  if (group) door!.deps.store.emit({ type: "group", groupId: group.id });
}

/** A member's PC shows its relay label with its stream; only the host's own PCs ever learn it. */
function noteMemberLabel(req: IncomingMessage, relayHost: string, { roomId, person }: Guest): void {
  const { "x-wink-member": proof, "x-wink-device": device } = req.headers;
  if (typeof proof !== "string" || typeof device !== "string") return;
  const label = provenMemberLabel(proof, relayHost.split(".", 1)[0]!, roomId, person.id);
  if (label && keepMemberLabel(roomId, person.id, device, label)) tellHost(roomId);
}

/** Remove and Leave: the person and keys go, `ended` goes out, their sockets are cut. */
export function removeRoomPerson(roomId: string, personId: string, keep?: Duplex): boolean {
  const removed = removeGuest(roomId, personId, keep);
  if (removed) {
    removePersonTeamBots(roomId, personId);
    void revalidatePersonAsks(roomId, personId);
    pushRoomState(roomId);
    tellHost(roomId);
  }
  return removed;
}

/** Every relay request under /room. Unknown paths and other rooms are 404 before any room lookup. */
export async function handleRoomDoor(req: IncomingMessage, res: ServerResponse, relay: { host: string; peer: string | null }): Promise<void> {
  if (!door) return notFound(res);
  const url = new URL(req.url ?? "/", "https://relay.invalid");
  const method = req.method ?? "GET";
  if (url.pathname.startsWith(VISITOR_DOOR)) return handleVisitorDoor(req, res, url, relay.peer);
  if (url.pathname === "/room/v1/join") return method === "POST" ? join(req, res, relay.host, relay.peer) : notFound(res);
  const file = url.pathname.startsWith("/room/v1/") ? FILE_PATH.exec(url.pathname.slice("/room/v1".length)) : null;
  const route = file ?? ROUTE.exec(url.pathname);
  const action = file ? fileAction(file) : route?.[2]?.startsWith("asks/") ? "cancel" : route?.[3] ? (route[2]!.endsWith("/share") ? "share-bot" : "remove-bot") : route?.[4] ? "remove-person" : route?.[5] ? "photo-get" : route?.[6] ? "owner-ask" : route?.[2];
  if (!route || !action || (method !== (METHODS[action] ?? "POST") && !(file && method === "DELETE"))) return notFound(res);
  const guest = guestFor(req, res, relay.peer);
  if (!guest) return;
  if (guest.roomId !== route[1]) return notFound(res);
  if (file && method === "DELETE") return send(res, 403, { error: "forbidden" });
  const group = doorGroup(guest.roomId);
  if (!group) return notFound(res);
  trackDoorSocket(guest.roomId, guest.person.id, req.socket);
  // Not a new x-orbit-room-files value: older hosts give large files only when that header is exactly "1".
  const media = req.headers["x-orbit-room-media"] === "1";
  if (file) return fileRoute(file, req, res, url, guest.roomId, guest.person.id, () => guestByKey(bearerOf(req) ?? "")?.person.id === guest.person.id && doorGroup(guest.roomId) !== null, media);
  const largeFiles = req.headers["x-orbit-room-files"] === "1";
  if (action === "snapshot") return snapshot(res, url, group, guest.person, largeFiles, media);
  if (action === "missed") return missed(res, url, group, guest.person, largeFiles, media);
  if (action === "steps") return saveSteps(req, res, guest.roomId, guest.person);
  if (action === "stream") noteMemberLabel(req, relay.host, guest);
  if (action === "stream") return stream(res, url, group, guest.person, largeFiles, media);
  if (action === "carried") return carried(req, res, guest.roomId, guest.person);
  if (action === "stop") {
    const call = await guestFields(req, res, guest.roomId, guest.person);
    if (!call) return;
    if (!guest.person.host && call.fields.mine !== true) return send(res, 403, { error: "forbidden" });
    const { seq } = call.fields;
    const head = recentRoomEntries(guest.roomId, 1)[0]?.seq ?? 0;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq > head || seq < (lastRoomPersonLine(guest.roomId)?.seq ?? 0)) {
      return send(res, 409, { error: "the room changed" });
    }
    if (guest.person.host) {
      if (!door.deps.stopGroup) return notFound(res);
      await door.deps.stopGroup(call.group);
    } else {
      const by = guest.person.id;
      const asks = roomAsks(guest.roomId, ["queued", "running"]).filter(ask => askedBy(ask, by));
      stopBotChain(guest.roomId, by);
      await Promise.all(asks.map(ask => endAsk(ask.id, "cancelled", undefined, `person:${by}`)));
    }
    return send(res, 200, { ok: true, seq: head });
  }
  if (action === "send") return sendLine(req, res, guest.roomId, guest.person);
  if (action === "name") return rename(req, res, guest.roomId, guest.person);
  if (action === "react") return react(req, res, guest.roomId, guest.person);
  if (action === "notice") return pinNotice(req, res, guest.roomId, guest.person);
  if (action === "bot-look") return botLook(req, res, guest.roomId, guest.person);
  if (action === "bot-model") return botModel(req, res, guest.roomId, guest.person);
  if (action === "photo") return personPhoto(req, res, guest.roomId, guest.person);
  if (action === "photo-get") return photoOf(res, guest.roomId, guest.person, route![5]!);
  if (action === "bots") return addBot(req, res, guest.roomId, guest.person);
  if (action === "remove-bot") return removeBot(req, res, guest.roomId, guest.person, route![3]!);
  if (action === "share-bot") return ownerShare(req, res, guest.roomId, guest.person, route![3]!);
  if (action === "owner-ask") return ownerAnswer(req, res, guest.roomId, guest.person, route![6]!);
  if (action === "invites") return ownerInvite(req, res, guest.roomId, guest.person, relay.host);
  if (action === "remove-person") return removePerson(req, res, guest.roomId, guest.person, route![4]!);
  if (action === "bot-send" || action === "bot-picture") return botSend(req, res, guest.roomId, guest.person, action === "bot-picture");
  if (action === "bot-links") return botLinks(req, res, guest.roomId, guest.person);
  if (action === "discard") return discardFiles(req, res, guest.roomId, guest.person);
  if (action === "status") return botsWorking(req, res, guest.roomId, guest.person);
  if (action === "cancel") return send(res, 404, { error: "no such ask" });
  removeRoomPerson(guest.roomId, guest.person.id, req.socket);
  send(res, 200, { ok: true }, { connection: "close" });
}
