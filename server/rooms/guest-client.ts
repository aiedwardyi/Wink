// The teammate's side of a team room: joins a host's room through the relay
// with a pasted code, keeps joined.db in step with the door's stream, sends
// and leaves. Keeps completed bot answers until the host takes them.
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request } from "node:https";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";

import type { Message } from "../store.ts";
import { openLaunches } from "../worker-permissions.ts";
import { parseWorkerLaunch } from "../../src/lib/worker-runs.ts";
import type { LiveCouncil } from "../../shared/council.ts";
import { groupPlanSchema, type GroupPlan } from "../../shared/group-steps.ts";
import { mentionPlaces } from "../../shared/mention-picks.ts";
import { isRealTime } from "../../shared/real-time.ts";
import { groupPlans, sharedPlan } from "../group-steps.ts";
import { answerLines, handsOff } from "../../shared/bot-chain.ts";
import { PORTRAIT_BYTES, roomPhotoUrl } from "../../shared/room-portrait.ts";
import { roomModelSchema, type RoomModel } from "../../shared/room-model.ts";
import { ownerActionSchema, roomRuleSchema } from "../../shared/room-owner.ts";
import { hostFor, LABEL_RE, labelFromHost, ROOM_CODE_RE } from "../../shared/relay-protocol.ts";
import { TOOL_STEPS, type ToolStep } from "../../shared/tool-step.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { askEndLine, type AskEnd, type AskWhy } from "../../shared/ask-end.ts";
import { cleanRoomText, roomAuthorIsMine, roomMentionsHost } from "../../shared/room-routing.ts";
import { GUEST_SHORT_LINK_RE, isLinkName } from "../../shared/link-name.ts";
import { VISITOR_LINK_RE, VISITOR_PAGE, type GuestLinkAction, type VisitorLinkView } from "../../shared/visitors.ts";
import { HttpsError, httpsRequest, type HttpsDeps } from "../phone-relay/https.ts";
import { answerLesson } from "../lesson-notes.ts";
import { mayLink } from "../shared-files.ts";
import type { QuestionReply } from "./door.ts";
import { ROOM_LINE_BATCH } from "./door-streams.ts";
import { isLessonAnswer, isOwnerAnswer, OWNER_ANSWERS, type OwnerAsk } from "../owner-search.ts";
import { memoryFileRaw } from "../workspace.ts";
import { RoomSteps } from "./steps.ts";
import { DOCUMENT_MAX_BYTES, IMAGE_MAX_BYTES, ROOM_FILE_TYPES } from "./files.ts";
import {
  addJoinedEntries,
  canChangePost,
  changeJoinedPost,
  finishJoinedPost,
  joinedOutbox,
  joinedUpload,
  keepJoinedPost,
  nextJoinedPost,
  noteHostedUpload,
  unsentLine,
  botLineKey,
  endJoined,
  endMyShare,
  joinedCode,
  joinedCursor,
  joinedDeletedCount,
  joinedEntries,
  joinedEntry,
  joinedHeldThrough,
  joinedFile,
  joinedMedia,
  joinedPictureFile,
  joinedReceipt,
  joinedKey,
  pinJoinedBox,
  joinedRoom,
  joinedRooms,
  joinedSentName,
  joinedSummary,
  joinedWorks,
  keepJoinedPicture,
  keepOlderMedia,
  keepBotAnswer,
  keepSentLine,
  keepsBotShare,
  nextBotAnswer,
  openJoined,
  botAnswerWaits,
  closeJoinedGap,
  endJoinedGap,
  fillJoinedStandIns,
  joinedGap,
  joinedStandIns,
  finishBotAnswer,
  takenEchoes,
  dropMyRoomBot,
  myBotAsks,
  myBotLessons,
  myRoomBots,
  syncedRoomBots,
  takeMyBotAsk,
  takeSharedAsks,
  saveMyRoomBot,
  markJoinedFilesDeleted,
  moveJoined,
  personLineKey,
  readJoined,
  resetJoined,
  removeJoined,
  retiredJoinedPost,
  saveJoined,
  saveJoinedCode,
  seatTaken,
  sentLine,
  setJoinedBotShared,
  setJoinedDeletedCount,
  setJoinedCouncils,
  setJoinedLinks,
  setJoinedReactions,
  setJoinedVisitorMarks,
  setJoinedState,
  setJoinedSentName,
  setJoinedWorks,
  type JoinedEntry,
  type JoinedFile,
  type JoinedMark,
  type JoinedPost,
  type JoinedRoom,
  type JoinedState,
} from "./joined.ts";
import { alertAuthor, alertWhenUnread, roomLineText, type RoomAlert } from "./alerts.ts";
import { cachedJoinedFile, dropJoinedFiles, keepJoinedFile, removeJoinedFiles, waitingDir } from "./joined-files.ts";
import { mediaThumb } from "./media-thumb.ts";
import { NAME_MAX } from "./names.ts";
import { isOwnerRoomCode } from "./seat-key.ts";
import { GuestBox, type BoxGuestDeps } from "./box-guest.ts";
import { boxProof, type BoxAccess } from "./box-link.ts";
import { PHOTO_VERSION, portraitBytes, portraitVersion, validPortrait } from "./portrait.ts";
import { readable } from "./visitor-lines.ts";

const CODE = /^wkr1:([a-z0-9.-]{1,253}):([\w-]{1,64})\.(wki_[A-Za-z0-9_-]{43})$/;
const SEND_ID = /^[A-Za-z0-9_-]{16,80}$/;
const REQUEST_MS = 15_000;
const REPLY_BYTES = 32 * 1024 * 1024;
const FRAME_BYTES = 256 * 1024;
/** Photos kept in memory, a few KB each. */
const PHOTOS_KEPT = 2_000;
const SEND_TRIES = 2;
const VIEW_ENTRIES = 200;
const UPLOAD_MS = 10 * 60_000;
/** About 1 Mbps, the slowest uplink an upload may average before it is cut. */
const UPLOAD_BYTES_PER_MS = 125;

/** An unknown length gets the largest file's time. */
export const uploadDeadline = (length?: string) => UPLOAD_MS + Math.ceil((Number(length) || DOCUMENT_MAX_BYTES) / UPLOAD_BYTES_PER_MS);

const id = z.string().regex(/^[\w-]{1,64}$/);
const jobId = z.string().regex(/^[\w-]{1,128}$/);
/** A time from another PC: 0 when it is no real date, so its line still comes in. */
const time = z.number().catch(0).transform((at) => (isRealTime(at) ? at : 0));
const helperStatus = z.object({
  id: jobId, botId: id, nick: z.string().max(40).optional(), pc: z.string().min(1).max(80), at: time,
  state: z.enum(["queued", "working", "done", "failed", "cancelled", "unreachable"]),
  after: jobId.optional(),
});
type Helper = z.infer<typeof helperStatus>;
const name = z.string().max(200);
const personSchema = z.object({ id, name });
const meSchema = personSchema.extend({ host: z.literal(true).optional() });
const fileSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{24}$/),
  name: z.string().max(200),
  type: z.enum(ROOM_FILE_TYPES),
  bytes: z.number().int().positive().max(DOCUMENT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  deleted: z.boolean().optional(),
}).refine((file) => !file.type.startsWith("image/") || file.bytes <= IMAGE_MAX_BYTES);
const mediaSchema = z.object({ files: z.array(fileSchema.safeExtend({ at: time, seq: z.number().int().positive(), sender: name })) });
const verdictSchema = z.object({ decision: z.string(), reason: z.string(), agree: z.array(id) });
const councilSchema = z.object({
  id,
  council: z.object({
    seats: z.array(z.object({ botId: id, name, color: z.string().max(64).optional(), engine: z.string().max(64).optional() })),
    ends: z.record(id, z.enum(["failed", "limit", "stopped"])).optional(),
    verdict: verdictSchema.optional(),
  }),
  answers: z.array(z.object({ id, botId: id, vote: z.object({ pick: z.string().optional(), decision: z.string().optional(), reason: z.string().optional(), model: z.string().optional(), full: z.literal(true).optional() }) })),
  live: z.object({ seats: z.record(id, z.enum(["asked", "lookup", "work", "failed", "limit", "stopped"])), judging: z.literal(true).optional(), verdict: verdictSchema.optional() }).optional(),
});
const entrySchema = z.object({
  seq: z.number().int().positive(),
  id,
  at: time,
  author: z.object({ kind: z.enum(["host", "person", "bot"]), id, name, owner: id.optional() }),
  seat: id.optional(),
  text: z.string().max(20_000),
  standIn: z.literal(true).optional().catch(undefined),
  replyToId: id.optional(),
  turnRootId: id.optional(),
  requestIds: z.array(id).max(1_000).optional().catch(undefined),
  responderIds: z.array(id).optional().catch([]),
  files: z.array(fileSchema).optional(),
  typed: z.string().max(20_000).optional(),
  askEnd: z.enum(["failed", "cancelled"]).optional().catch(undefined),
  askWhy: z.string().max(80).optional().catch(undefined),
  unshared: z.boolean().optional().catch(undefined),
});
// a bad model drops alone; the bot stays
const modelSchema = roomModelSchema.optional().catch(undefined);
const marksSchema = z.array(z.object({ emoji: z.string().max(16), by: z.string().max(80) })).max(2_000);
const ownerAsksSchema = z.array(z.object({ id, botId: id, person: z.object({ id, name }), text: z.string(), over: z.string().optional() })).catch([]);
const questionsSchema = z.array(z.object({ id, botId: id, at: time, text: z.string(), options: z.array(z.string()), details: z.array(z.string()).optional(), entryId: id.optional(), askId: id.optional() })).catch([]);
type RoomQuestion = z.infer<typeof questionsSchema>[number] & { /** Asked by a bot of this PC: it is answered here. */ own?: true };
const stateSchema = z.object({
  version: z.number().int().nonnegative(),
  picture: fileSchema.shape.id.optional(),
  notice: z.object({ entryId: id, by: z.string().max(80), at: time, text: z.string().max(20_000).optional() }).optional(),
  roomName: z.string().max(200),
  instructions: z.string().max(20_000),
  answers: roomRuleSchema.optional().catch(undefined),
  host: name,
  me: meSchema.extend({ pinned: z.boolean().optional().catch(undefined), guestLinks: z.literal(true).optional().catch(undefined) }),
  removed: z.array(personSchema).optional().catch(undefined),
  hostSeats: z.array(id).optional(),
  joins: z.array(z.object({ personId: id, name, at: time, afterId: id.nullish() })).optional().catch(undefined),
  visitors: z.object({ since: z.number().int().nonnegative(), here: z.number().int().nonnegative() }).optional().catch(undefined),
  botSyncIds: z.record(id, z.string().min(1).max(96)).optional().catch(undefined),
  lessons: ownerAsksSchema.optional(),
  hostPhoto: z.string().regex(PHOTO_VERSION).optional().catch(undefined),
  people: z.array(personSchema.extend({ works: z.boolean().optional(), guestLinks: z.literal(true).optional().catch(undefined), photo: z.string().regex(PHOTO_VERSION).optional().catch(undefined) })).max(100),
  workers: z.array(id).max(100).optional().catch(undefined),
  bots: z.array(z.object({ id, name, color: z.string().max(64), mascotStyle: z.string().max(64).optional(), photo: z.string().regex(PHOTO_VERSION).optional().catch(undefined), model: modelSchema, shared: z.boolean().optional() })).max(100).default([]),
  teamBots: z.array(z.object({ id, name, color: z.string().max(64), owner: id, portrait: z.string().max(PORTRAIT_BYTES).optional(), mascotStyle: z.string().max(64).optional(), model: modelSchema, shared: z.boolean().optional() })).optional(),
});
const joinSchema = z.object({
  roomId: id, person: meSchema, key: z.string().regex(/^wkg_[A-Za-z0-9_-]{43}$/), code: z.string().regex(CODE).optional(),
  box: z.object({ pk: z.string().regex(/^[\w-]{43}$/), host: z.string(), state: stateSchema }).optional(),
});
const snapshotSchema = z.object({ head: z.number().int().nonnegative(), entries: z.array(entrySchema).max(1_000), state: stateSchema });
const linesSchema = z.object({ entries: z.array(entrySchema.nullable().catch(null)).max(1_000) });
const missedSchema = z.object({ requests: z.array(z.object({ entry: entrySchema, bots: z.array(id), lines: z.array(entrySchema) })), through: z.number().int().nonnegative() });
const frameSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entry"), entry: entrySchema, coming: z.boolean().optional() }),
  z.object({ kind: z.literal("state"), state: stateSchema }),
  z.object({ kind: z.enum(["ownerAsks", "questions"]), part: z.string(), offset: z.number().int().nonnegative(), more: z.boolean() }),
  z.object({ kind: z.literal("reactions"), reset: z.boolean().optional(), lines: z.array(z.object({ id, marks: marksSchema })).max(10_000) }),
  z.object({ kind: z.literal("visitorMarks"), reset: z.boolean().optional(), lines: z.array(z.object({ id, marks: z.array(z.object({ emoji: z.string().max(16), id, name: z.string().max(80) })) })).max(10_000) }),
  z.object({ kind: z.literal("links"), reset: z.boolean().optional(), lines: z.array(z.object({ id, links: z.record(z.string().max(20_000), fileSchema) })).max(10_000), coming: z.array(id).optional() }),
  z.object({ kind: z.literal("councils"), reset: z.boolean().optional(), lines: z.array(councilSchema) }),
  z.object({ kind: z.literal("deleted"), ids: z.array(fileSchema.shape.id).max(5_000), count: z.number().int().nonnegative().optional() }),
  z.object({ kind: z.literal("reset") }),
  z.object({ kind: z.enum(["stop", "stopped"]), seq: z.number().int().nonnegative().optional(), until: z.number().int().optional(), by: id.optional() }),
  z.object({ kind: z.literal("ended") }),
  // whose ask and the step are fixed words; anything else drops, so no tool name or path ever shows
  z.object({ kind: z.literal("steps"), plan: groupPlanSchema.optional() }),
  z.object({ kind: z.literal("clock"), steps: z.array(z.object({ id, ago: z.number().nonnegative().nullable() })).max(1_000) }),
  z.object({ kind: z.literal("status"), helping: z.array(z.object({ id, since: z.number() })).optional().catch(undefined), working: z.array(z.object({ id, since: z.number(), askId: id.optional().catch(undefined), asker: z.string().regex(/^(?:host|person:[\w-]{1,64})$/).optional().catch(undefined), step: z.enum(TOOL_STEPS).optional().catch(undefined) })), online: z.array(id).max(1_000), askers: z.array(id).max(1_000).optional().catch(undefined), waiting: z.array(id).optional(), turns: z.array(id).optional().catch(undefined),
    helpers: z.array(helperStatus).max(200).optional(), offset: z.number().int().nonnegative().optional(), more: z.boolean().optional() }),
]);

/** `offline` covers a host that is off, unreachable or answering with errors. */
export type JoinedLink = "connecting" | "live" | "offline";

export interface JoinedView {
  roomId: string;
  status: JoinedRoom["status"];
  link: JoinedLink | null;
  deletedFiles?: number;
  me: { id: string; name: string };
  state: JoinedState | null;
  unread: number;
  lastEntry?: JoinedEntry;
  /** The host's stream sent reactions, so it takes reactions and notices. */
  canReact: boolean;
  /** Who may make this PC's bots work: "host" or a person id. */
  works: string[];
  /** This PC's own bots the room still lists, by the host's id. */
  myBots: Array<{ id: string; botId: string; working?: boolean; since?: number; stepAt?: number; waiting?: boolean; error?: string }>;
  syncedBotIds?: string[];
  /** Teammates' questions to this person's bots that wait for their yes. */
  ownerAsks?: OwnerAsk[];
  /** The host bots' open questions, on the owner's own PCs. */
  questions?: RoomQuestion[];
  lessons?: OwnerAsk[];
  plans?: GroupPlan[];
  /** Other bots answering now, on the host's PC or a teammate's; only while live. `stepAt` is their latest step on this PC's clock. */
  working: Array<{ id: string; since: number; stepAt?: number; asker?: string; askId?: string; step?: ToolStep }>;
  /** People with the room open now; empty from a host that does not say. */
  online: string[];
  /** Who has something to stop; an older host does not say. */
  askers?: string[];
  /** Host bots waiting on a person's answer or approval; only while live. */
  waiting: string[];
  /** The questions host bots answer now; only while live. */
  councils?: LiveCouncil[];
  helpers?: Helper[];
  /** Bot lines in a live handoff, for the strip. */
  botChain: number;
  /** The host answered 404: the room was deleted. */
  gone?: true;
}

/** `groupId` is the room this PC hosts, when its own code was entered. */
export type GuestResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string; groupId?: string };

/** The line of each part of an answer; undefined for one the host never took. */
export type PostedLines = Promise<JoinedEntry | undefined>[];

export interface GuestClientDeps extends BoxGuestDeps {
  boxes?: BoxAccess;
  /** Relay bases a code's host may sit under: the enrolled one and the baked team one. */
  bases(): ReadonlyArray<string | null>;
  /** This PC as the host sees it: its own name and a steady id a Remove can bar. */
  joiner(): { name: string; device: string };
  /** Proof of this PC's own relay label for that host, group and member; null without a relay identity. */
  memberProof?(hostLabel: string, roomId: string, personId: string): string | null;
  /** The group this PC hosts behind `code`, so the host never joins its own room. */
  ownRoom?(code: string): string | null;
  onChange?(roomId: string): void;
  /** A line this PC sent, as the host stored it. */
  onSent?(roomId: string, entry: JoinedEntry): void;
  /** A line stored here for the first time live, or this PC's own bot's line. */
  /** `replayed` until onCaughtUp: older lines still come. */
  onLine?(roomId: string, entry: JoinedEntry, replayed?: boolean): void;
  /** A request to these bots of this PC in a gap too long to replay, with the lines it came with. Kept before this returns. */
  onMissed?(roomId: string, request: { entry: JoinedEntry; bots: string[]; lines: JoinedEntry[] }): void;
  /** This PC holds every line the host had when the stream opened. */
  onCaughtUp?(roomId: string): void;
  /** The room said anew which bots work. */
  onStatus?(): void;
  /** The host took an answer kept with this echo. It comes again until strikeEcho. */
  onAnswered?(sendId: string, echo: string): void;
  /** This PC's person said yes to a teammate's question to their bot. */
  onAllowed?(roomId: string, id: string, entryId: string): void;
  /** The host pressed the room's Stop at line `seq`; `until` is the first person's line after it. An older host says neither. */
  onStop?(roomId: string, seq?: number, until?: number, by?: string): void;
  /** My bot is about to leave the room: ends what it still owes there. */
  onRemoveBot?(roomId: string, id: string): Promise<void>;
  /** The line a working bot answers: null once it was stopped, undefined while it waits for this PC's person. */
  botAsk?(roomId: string, id: string): string | null | undefined;
  /** Since when a helper works on for this bot, whose own turn is over. */
  botHelping?(roomId: string, id: string, asks?: Set<string | undefined>): number | undefined;
  /** What this PC's bots in the room are doing now. */
  botTurn?(roomId: string, id: string): { working?: boolean; since?: number; waiting?: boolean; error?: string } | undefined;
  /** What this PC's bots in the room asked their owner. */
  botQuestions?(roomId: string): RoomQuestion[];
  /** Whether an answer to one of those was taken; undefined when none of them asked it. */
  settleBotQuestion?(roomId: string, askId: string, reply: QuestionReply): Promise<boolean | undefined>;
  /** A bot in the room moved to a new step; `at` is null once its turn is over. */
  onStep?(roomId: string, id: string, at: number | null): void;
  botChain?(roomId: string): number;
  alert?(alert: RoomAlert): void;
  https?: HttpsDeps;
  /** Silence before a stream counts as dropped, and the reconnect backoff. */
  timing?: { silenceMs?: number; retryMs?: number; maxRetryMs?: number; alertMs?: number };
}

/** The relay host of a strictly well-formed code under one of `bases`, else null. */
export function roomCodeHost(code: string, bases: ReadonlyArray<string | null>): string | null {
  const host = CODE.exec(code)?.[1];
  return host && bases.some((base) => base && labelFromHost(host, base) !== null) ? host : null;
}

/** `host`'s label under each other base: where the same PC answers once its relay name moves. */
export function movedHosts(host: string, bases: ReadonlyArray<string | null>): string[] {
  const label = host.split(".", 1)[0]!;
  if (!LABEL_RE.test(label)) return [];
  return [...new Set(bases.flatMap((base) => (base && labelFromHost(host, base) === null ? [hostFor(label, base)] : [])))];
}

const failed = (status: number, error: string): { ok: false; status: number; error: string } => ({ ok: false, status, error });
const unavailable = () => failed(503, "unavailable");
/** The post may land when it is sent again; any other refusal stays one. */
const lost = (reply: GuestResult<unknown>) => !reply.ok && (reply.status >= 500 || reply.status === 429 || reply.status === 408);

function doorError(status: number, body: Buffer): { ok: false; status: number; error: string } {
  try {
    const error = (JSON.parse(body.toString("utf8")) as { error?: unknown }).error;
    if (typeof error === "string" && error.length <= 200) return failed(status, error);
  } catch {}
  return failed(status, "unavailable");
}

const withStep = <T extends { id: string }>(bot: T, stepAt: number | undefined): T & { stepAt?: number } => (stepAt === undefined ? bot : { ...bot, stepAt });

interface Sync {
  box?: GuestBox;
  link: JoinedLink;
  /** Media can list files from before this PC joined. */
  ownerFiles?: Map<string, JoinedFile>;
  ownerRead?: symbol;
  req: ClientRequest | null;
  timer: NodeJS.Timeout | null;
  tries: number;
  /** Set by reset; only a snapshot that lands clears it. */
  needsSnapshot: boolean;
  snapshotting: Promise<boolean> | null;
  stopped: boolean;
  /** Set per live stream by the host's first reactions frame; an older host never sends one. */
  reacts: boolean;
  helperNames?: boolean;
  /** What the host calls this live stream; an older one does not say. */
  streamId?: string;
  /** Set per live stream when a deleted file's copy stays, so the count holds and the next stream sends it again. */
  undropped: boolean;
  /** Set per live stream once this PC holds every line the host had when it opened. */
  caughtUp?: boolean;
  /** Set per live stream once the host heard how this PC's own bots are shared. */
  told?: boolean;
  plans?: GroupPlan[];
  /** The host's last status frame on this stream. */
  status?: { working: Array<{ id: string; since: number; asker?: string; askId?: string; step?: ToolStep }>; helping?: Array<{ id: string; since: number }>; online: string[]; askers?: string[]; waiting?: string[]; turns?: string[] };
  /** The host's open cards on this stream. */
  councils?: Map<string, LiveCouncil>;
  /** The other bots' latest steps, for this live stream. */
  clock?: Map<string, number>;
  /** How far the host's clock runs ahead of this PC's. */
  ahead?: number;
  /** The start of each bot the host last named, as it said it and on this PC's clock. */
  starts?: Map<string, { said: number; since: number }>;
  /** The host takes this PC's bots' steps; an older one does not. */
  takesSteps?: boolean;
  /** The host keeps copies of files this PC's bots link; an older one does not. */
  takesLinks?: boolean;
  /** Deletions that overtook the older file list, or true once it landed on this stream. */
  media?: Set<string> | true;
  /** Lines whose linked files are on their way to the host, as it last said, and who waits for that to change. */
  coming?: Set<string>;
  landed?: Array<() => void>;
  /** The host can say which requests a long gap held; an older one can not. */
  takesMissed?: boolean;
  takesLineIds?: boolean;
  takesHelping?: boolean;
  helpers?: Helper[];
  partialHelpers?: Helper[];
  /** Questions waiting for the owner of the host's bots, only on the owner's own PCs. */
  ownerAsks?: OwnerAsk[];
  questions?: RoomQuestion[];
  partialAsks?: string;
  statusConfirmed?: { stream: ClientRequest; working: string };
  statusQueued?: string;
  postingAnswers?: Promise<void>;
  retryAnswers?: NodeJS.Timeout;
  answerTries?: number;
  /** What else goes to the host again while this stream is live. */
  again?: Map<string, { timer?: NodeJS.Timeout; tries: number }>;
}

export class GuestClient {
  private readonly renaming = new Map<string, Promise<void>>();
  private readonly oldNames = new Set<string>();
  private readonly syncs = new Map<string, Sync>();
  private readonly pages = new Set<{ roomId: string; deleted: Set<string> }>();
  private readonly statusPosts = new Map<string, Promise<unknown>>();
  /** This PC's own bots' latest steps. */
  readonly steps = new RoomSteps((roomId, id, at) => {
    this.deps.onStep?.(roomId, id, at);
    if (at !== null) void this.sendStep(roomId, id);
  });
  /** Step posts on their way; true when a newer step waits behind one. */
  private readonly stepPosts = new Map<string, boolean>();
  private readonly sending = new Map<string, string>();
  private readonly photos = new Map<string, Promise<Buffer | null>>();
  private readonly alerts = new Map<string, RoomAlert>();
  /** Keys whose leave is in flight. */
  private readonly leaving = new Set<string>();
  private readonly gone = new Set<string>();
  private readonly changing = new Set<string>();
  /** Who waits for the line the host makes of a kept answer, by its send id. */
  private readonly taking = new Map<string, { roomId: string; take(line?: JoinedEntry): void }>();
  private joining = 0;
  private joins: Promise<unknown> = Promise.resolve();
  private readonly fetching = new Map<string, Promise<GuestResult<{ file: JoinedFile; path: string }>>>();
  private started = false;
  private readonly deps: GuestClientDeps;

  constructor(deps: GuestClientDeps) {
    this.deps = deps;
  }

  /** Resumes every joined room's stream. Safe to call again. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.tellAnswers();
    this.oldNames.clear();
    for (const room of joinedRooms()) if (room.status === "joined" && !this.syncs.has(room.roomId)) this.follow(room.roomId);
    void this.nameChanged();
  }

  stop(): void {
    this.started = false;
    for (const roomId of [...this.syncs.keys()]) this.unfollow(roomId);
  }

  rooms(): JoinedView[] {
    return joinedRooms().map((room) => this.view(room));
  }

  /** Held rows only, contiguous from the oldest held to the newest, so `hasMore` is the oldest seq past 1. `from` reaches back to a row a reader has open. */
  room(roomId: string, limit = VIEW_ENTRIES, from = Infinity): (JoinedView & { entries: JoinedEntry[]; hasMore: boolean; noticeEntry?: JoinedEntry; outbox?: ReturnType<typeof joinedOutbox> }) | null {
    const room = joinedRoom(roomId);
    if (!room) return null;
    const notice = room.state?.notice && joinedEntry(roomId, room.state.notice.entryId);
    const open = Math.trunc((joinedEntries(roomId, 1)[0]?.seq ?? 0) - from) + 1;
    const count = Math.max(1, Math.trunc(limit) || VIEW_ENTRIES, open);
    const entries = joinedEntries(roomId, Number.isSafeInteger(count) ? count : VIEW_ENTRIES).map((line) => openJoined(roomId, line));
    const box = this.syncs.get(roomId)?.box;
    if (box) entries.push(...box.view(room));
    const outbox = joinedOutbox(roomId).filter((line) => !box?.delivered(line.sendId))
      .map((line) => box?.isFull(line.sendId) ? { ...line, full: true } : line);
    const view = this.view(room);
    // Session IDs belong only in the local room detail, never in a shared receipt or a bot's job list.
    if (view.helpers?.some(job => job.state === "working") && view.myBots.length) {
      const sessions = new Map<string, string>();
      for (const { id, botId, threadId } of myRoomBots(roomId)) {
        if (!threadId || !view.myBots.some(bot => bot.id === id && bot.botId === botId)) continue;
        for (const { message } of openLaunches(threadId)) {
          if (!message.helperId || message.from?.botId !== botId) continue;
          const sessionId = parseWorkerLaunch(message).sessionId;
          if (sessionId) sessions.set(`${id}:${message.helperId}`, sessionId);
        }
      }
      view.helpers = view.helpers.map(job => {
        const sessionId = job.state === "working" && sessions.get(`${job.botId}:${job.id}`);
        return sessionId ? { ...job, sessionId } : job;
      });
    }
    return { ...view, plans: this.syncs.get(roomId)?.plans, entries, hasMore: (entries[0]?.seq ?? 1) > 1, ...(notice ? { noticeEntry: openJoined(roomId, notice) } : {}), ...(outbox.length && { outbox }) };
  }

  private async readPage<T extends { entries: (JoinedEntry | null)[] }>(roomId: string, host: string, key: string, schema: z.ZodType<T>, query = "") {
    const page = { roomId, deleted: new Set<string>() };
    this.pages.add(page);
    try {
      const reply = await this.call(host, "GET", `/room/v1/rooms/${roomId}/snapshot?with=bots${query}`, key).catch(unavailable);
      const data = reply.ok ? schema.safeParse(reply.value).data : undefined;
      if (data && page.deleted.size) {
        for (const entry of data.entries) {
          for (const file of entry?.files ?? []) if (page.deleted.has(file.id)) file.deleted = true;
        }
      }
      return { reply, data };
    } finally {
      this.pages.delete(page);
    }
  }

  /** Local rows first; else the host's page before `before`. False when nothing older can be had. */
  async older(roomId: string, before: unknown): Promise<GuestResult<boolean>> {
    if (!joinedRoom(roomId)) return failed(404, "not found");
    if (typeof before !== "number" || !Number.isSafeInteger(before) || before < 1) return failed(400, "bad request");
    if (joinedEntries(roomId, 1, before).length) return { ok: true, value: true };
    const creds = joinedKey(roomId);
    if (before === 1 || !creds) return { ok: true, value: false };
    const { reply, data } = await this.readPage(roomId, creds.relayHost, creds.key, snapshotSchema, `&before=${before}`);
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    if (!data) return unavailable();
    // An older host ignores `before` and sends its newest page.
    const older = data.entries.filter((entry) => entry.seq < before);
    if (joinedKey(roomId)?.key !== creds.key) return { ok: true, value: false };
    addJoinedEntries(roomId, older);
    return { ok: true, value: older.length > 0 };
  }

  async react(roomId: string, entryId: unknown, emoji: unknown, on?: unknown): Promise<GuestResult<JoinedMark[]>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    if (typeof entryId !== "string" || typeof emoji !== "string" || (on !== undefined && typeof on !== "boolean")) return failed(400, "bad request");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/react`, creds.key, JSON.stringify({ entryId, emoji, on }));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    const marks = z.object({ marks: marksSchema }).safeParse(reply.value);
    if (!marks.success) return unavailable();
    setJoinedReactions(roomId, [{ id: entryId, marks: marks.data.marks }]);
    this.changed(roomId);
    return { ok: true, value: marks.data.marks };
  }

  /** Pins a line as the room's notice, or null to unpin this PC's own. */
  async notice(roomId: string, entryId: unknown): Promise<GuestResult<unknown>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    if (entryId !== null && typeof entryId !== "string") return failed(400, "bad request");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/notice`, creds.key, JSON.stringify({ entryId }));
    if (!reply.ok && reply.status === 401) this.end(roomId, creds.key);
    return reply;
  }

  read(roomId: string, seq: unknown): GuestResult<JoinedView> {
    const room = joinedRoom(roomId);
    if (!room) return failed(404, "not found");
    const last = joinedEntries(roomId, 1)[0]?.seq ?? 0;
    if (typeof seq === "number" && seq > last && this.syncs.get(roomId)?.box?.read(room, seq)) {
      if (!last) return { ok: true, value: this.view(room) };
      seq = last;
    }
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq > last) return failed(400, "bad-read");
    const readSeq = Math.min(seq, joinedHeldThrough(roomId));
    if (readSeq > 0 && readJoined(roomId, readSeq)) this.changed(roomId);
    return { ok: true, value: this.view(room) };
  }

  /** The whole join: the pasted code in, a synced room out. */
  async join(code: string): Promise<GuestResult<JoinedView>> {
    if (this.changing.size) return failed(409, "room is busy");
    const own = this.deps.ownRoom?.(code);
    if (own) return { ...failed(409, "own-room"), groupId: own };
    // only the person's own sync may bring an owner's code: it makes this PC trust the host
    if (isOwnerRoomCode(code.trim())) return failed(400, "bad-code");
    return this.queued(() => this.joinNow(code));
  }

  /** Sync may upgrade a live guest seat in place. A left or removed seat stays read-only. */
  async seat(code: string, roomId: string): Promise<GuestResult<JoinedView>> {
    if (this.changing.size) return failed(409, "room is busy");
    if (this.deps.ownRoom?.(code)) return failed(409, "own-room");
    return this.queued(() => {
      const upgrade = isOwnerRoomCode(code) && Boolean(joinedKey(roomId)) && !isOwnerRoomCode(joinedCode(roomId));
      return seatTaken(roomId) && !upgrade ? Promise.resolve(failed(409, "seated")) : this.joinNow(code, roomId);
    });
  }

  /** One join at a time: the host gives a returning PC a fresh key each time, so the last reply must be the last key. */
  private queued(work: () => Promise<GuestResult<JoinedView>>): Promise<GuestResult<JoinedView>> {
    this.joining++;
    const run = this.joins.then(work).finally(() => this.joining--);
    this.joins = run.catch(() => {});
    return run;
  }

  /** The host a short code points at, from the first of `bases` whose relay knows it. */
  private async shortCodeHost(code: string): Promise<GuestResult<string>> {
    let answered = false;
    for (const base of new Set(this.deps.bases())) {
      if (!base) continue;
      const reply = await this.call(`relay.${base}`, "GET", `/v1/room-codes/${code}`, null);
      const label = reply.ok ? (reply.value as { label?: unknown } | null)?.label : undefined;
      if (typeof label === "string" && LABEL_RE.test(label)) return { ok: true, value: hostFor(label, base) };
      if (!reply.ok && reply.status === 429) return reply;
      if (reply.ok || reply.status !== 503) answered = true;
    }
    return answered ? failed(404, "no-invite") : unavailable();
  }

  private async joinNow(code: string, expectedRoomId?: string, shortHost?: string): Promise<GuestResult<JoinedView>> {
    const pasted = code.trim();
    const short = (!expectedRoomId || shortHost) && ROOM_CODE_RE.test(pasted.toUpperCase()) ? pasted.toUpperCase() : null;
    const found = short && !shortHost ? await this.shortCodeHost(short) : null;
    if (found && !found.ok) return found;
    const relayHost = shortHost ?? (found ? found.value : roomCodeHost(pasted, this.deps.bases()));
    if (!relayHost) return failed(400, "bad-code");
    const { name, device } = this.deps.joiner();
    // The door refuses join bodies over 1 KB, and a profile name has no cap.
    const prior = expectedRoomId && isOwnerRoomCode(pasted) ? joinedKey(expectedRoomId) : null;
    const priorKey = prior?.relayHost === relayHost ? prior.key : null;
    if (prior && !priorKey) return failed(400, "bad-code");
    const reply = await this.call(relayHost, "POST", "/room/v1/join", priorKey, JSON.stringify({ code: short ?? pasted, name: [...name].slice(0, NAME_MAX).join(""), device, ...(expectedRoomId ? { roomId: expectedRoomId } : {}) }));
    if (!reply.ok) return reply;
    const joined = joinSchema.safeParse(reply.value);
    if (!joined.success) return unavailable();
    const { roomId, person, key, box } = joined.data;
    if (box && (!this.deps.boxes || CODE.exec(pasted)?.[2] !== `box_${roomId}` || expectedRoomId || person.host || box.state.me.host ||
      box.state.me.id !== person.id || joinedKey(roomId) || !this.deps.bases().some((base) => base && labelFromHost(box.host, base) !== null))) return failed(400, "bad-code");
    if (expectedRoomId && roomId !== expectedRoomId) return failed(400, "bad-code");
    // A short code expires, so a rejoin needs the long one the door hands back.
    const saved = short ? joined.data.code : pasted;
    if (!saved || CODE.exec(saved)?.[1] !== relayHost) return unavailable();
    if (short && isOwnerRoomCode(saved)) return failed(400, "bad-code");
    if (priorKey && (joinedKey(roomId)?.key !== priorKey || this.leaving.has(priorKey))) return failed(409, "seated");
    const needsSnapshot = this.syncs.get(roomId)?.needsSnapshot;
    this.unfollow(roomId);
    if (priorKey && person.host && key === priorKey && joinedRoom(roomId)?.me.id === person.id) saveJoinedCode(roomId, saved);
    else saveJoined(roomId, box?.host ?? relayHost, person, key, saved);
    if (box) {
      pinJoinedBox(roomId, box.pk);
      setJoinedState(roomId, box.state);
    }
    setJoinedSentName(roomId, name);
    this.oldNames.delete(roomId);
    this.gone.delete(roomId);
    this.follow(roomId, needsSnapshot);
    this.changed(roomId);
    return { ok: true, value: this.view(joinedRoom(roomId)!) };
  }

  async nameChanged(onlyRoomId?: string): Promise<void> {
    await Promise.all(joinedRooms().filter((room) => room.status === "joined" && !room.me.host && (onlyRoomId === undefined || room.roomId === onlyRoomId)).map((room) => {
      const roomId = room.roomId;
      const next = (this.renaming.get(roomId) ?? Promise.resolve()).then(async () => {
        const creds = joinedKey(roomId);
        const name = this.deps.joiner().name;
        if (!creds || this.oldNames.has(roomId) || joinedSentName(roomId) === name) return;
        const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/name`, creds.key, JSON.stringify({ name: [...name].slice(0, NAME_MAX).join("") }));
        if (joinedKey(roomId)?.key !== creds.key) return;
        if (reply.ok) setJoinedSentName(roomId, name);
        else if (reply.status === 404) this.oldNames.add(roomId);
        else if (reply.status === 401) this.end(roomId, creds.key);
      }).finally(() => {
        if (this.renaming.get(roomId) === next) this.renaming.delete(roomId);
      });
      this.renaming.set(roomId, next);
      return next;
    }));
  }

  /** True once nothing more can reach the host: every line it lacks was sent, or can never be (an older host, or a group or task it does not have, answers 404). */
  async carry(roomId: string, groupId: string, threadId: string, lines: Message[]): Promise<boolean> {
    const creds = joinedKey(roomId);
    if (!creds || !joinedRoom(roomId)?.me.host || this.syncs.get(roomId)?.link !== "live") return false;
    const ids = [...new Set(lines.flatMap((row) => row.replyToId ? [row.id, row.replyToId] : [row.id]))];
    const held = new Map<string, string | undefined>();
    let active = true;
    for (let start = 0; start < ids.length; start += 1000) {
      const body = JSON.stringify({ groupId, threadId, ids: ids.slice(start, start + 1000) });
      const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/carried`, creds.key, body);
      if (!reply.ok) return reply.status === 404;
      const parsed = z.object({ held: z.array(z.object({ id, entry: id.optional() })), active: z.boolean() }).safeParse(reply.value);
      if (!parsed.success) return false;
      active &&= parsed.data.active;
      for (const row of parsed.data.held) held.set(row.id, row.entry);
    }
    for (const row of lines) {
      if (held.has(row.id)) continue;
      if (!active || joinedKey(roomId)?.key !== creds.key) return false;
      const text = cleanRoomText(row.text ?? "");
      const quote = row.replyToId && held.get(row.replyToId);
      // a file, an empty line, or a reply to a line the host lacks can never be carried
      if (!text || /<\/?attached-/i.test(text) || (row.replyToId && !quote)) continue;
      const sendId = `carry-${row.id}`;
      if (retiredJoinedPost(roomId, sendId)) continue;
      const result = await this.send(roomId, text, quote, sendId, undefined, row.mentionIds, undefined, undefined, row.responderIds);
      if (!result.ok || result.value?.text !== text) return false;
      held.set(row.id, result.value.id);
    }
    return true;
  }

  async leave(roomId: string): Promise<GuestResult<JoinedView>> {
    const room = joinedRoom(roomId);
    if (!room) return failed(404, "not found");
    const creds = joinedKey(roomId);
    if (!creds) return { ok: true, value: this.view(room) };
    this.leaving.add(creds.key);
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/leave`, creds.key, "{}");
    // A deleted room or a host that never answers would otherwise keep a dead room here for good.
    const done = reply.ok || [401, 404, 503].includes(reply.status);
    if (done) this.end(roomId, creds.key, "left");
    if (!reply.ok && reply.status === 404) this.gone.add(roomId);
    this.leaving.delete(creds.key);
    if (!done) return reply;
    return { ok: true, value: this.view(joinedRoom(roomId)!) };
  }

  async rejoin(roomId: string, suppliedCode?: unknown): Promise<GuestResult<JoinedView>> {
    const room = joinedRoom(roomId);
    if (!room) return failed(404, "not found");
    if (room.status === "removed") return failed(403, "removed");
    if (room.status !== "left" || this.changing.has(roomId) || this.joining) return failed(409, "room is busy");
    if (suppliedCode !== undefined && (typeof suppliedCode !== "string" || isOwnerRoomCode(suppliedCode.trim()))) return failed(400, "bad-code");
    const code = typeof suppliedCode === "string" ? suppliedCode : joinedCode(roomId);
    if (!code) return failed(409, "no-saved-code");
    const short = ROOM_CODE_RE.test(code.trim().toUpperCase());
    this.changing.add(roomId);
    try {
      const found = short ? await this.shortCodeHost(code.trim().toUpperCase()) : null;
      if (found && !found.ok) return found;
      const host = found ? found.value : roomCodeHost(code.trim(), this.deps.bases());
      if (!host || (host !== room.relayHost && !movedHosts(room.relayHost, this.deps.bases()).includes(host))) return failed(400, "bad-code");
      return await this.joinNow(code, roomId, found?.value);
    } finally {
      this.changing.delete(roomId);
    }
  }

  async remove(roomId: string): Promise<GuestResult<boolean>> {
    const room = joinedRoom(roomId);
    if (!room) return failed(404, "not found");
    if (room.status === "joined" || this.changing.has(roomId) || this.joining) return failed(409, "room is busy");
    this.changing.add(roomId);
    try {
      await removeJoinedFiles(roomId);
      this.unfollow(roomId);
      const removed = removeJoined(roomId);
      if (removed) this.changed(roomId);
      return { ok: true, value: removed };
    } finally {
      this.changing.delete(roomId);
    }
  }

  botSyncIdsChanged(ids: ReadonlySet<string>): void {
    for (const room of joinedRooms()) {
      if (room.status === "joined" && syncedRoomBots(room, this.deps.localBotId).some(bot => ids.has(bot.syncId))) this.changed(room.roomId);
    }
  }

  /** Adds one of this PC's bots to the room; the host mints its room id. */
  async addBot(roomId: string, botId: string, name: string, color: string, mascotStyle?: string | null): Promise<GuestResult<{ id: string }>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    const member = syncedRoomBots(joinedRoom(roomId)!, this.deps.localBotId).find((bot) => bot.botId === botId);
    if (member) {
      this.changed(roomId);
      return { ok: true, value: { id: member.id } };
    }
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bots`, creds.key, JSON.stringify({ name: [...name].slice(0, NAME_MAX).join(""), color, ...(mascotStyle ? { mascotStyle } : {}) }));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    const bot = z.object({ bot: z.object({ id }) }).safeParse(reply.value);
    if (!bot.success) return unavailable();
    saveMyRoomBot(roomId, bot.data.bot.id, botId);
    this.changed(roomId);
    return { ok: true, value: bot.data.bot };
  }

  /** This PC's bot's picture and pick, sent again whenever its owner changes them. */
  async updateLook(roomId: string, id: string, look: { mascotStyle?: string; portrait?: string }): Promise<GuestResult<boolean>> {
    const creds = joinedKey(roomId);
    if (!creds || !myRoomBots(roomId).some((bot) => bot.id === id)) return failed(404, "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bot-look`, creds.key, JSON.stringify({ id, mascotStyle: look.mascotStyle, portrait: look.portrait }));
    return reply.ok ? { ok: true, value: true } : reply;
  }

  /** This PC's bot's engine and model name, sent again whenever it moves to another model; none clears it. An older host answers 404. */
  async updateModel(roomId: string, id: string, model?: RoomModel): Promise<GuestResult<boolean>> {
    const creds = joinedKey(roomId);
    if (!creds || !myRoomBots(roomId).some((bot) => bot.id === id)) return failed(404, "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bot-model`, creds.key, JSON.stringify({ id, model }));
    return reply.ok ? { ok: true, value: true } : reply;
  }

  /** This PC's person's Settings photo; none clears it. An older host answers 404. */
  async updatePhoto(roomId: string, portrait?: string): Promise<GuestResult<boolean>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(404, "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/photo`, creds.key, JSON.stringify({ portrait }));
    return reply.ok ? { ok: true, value: true } : reply;
  }

  /** Someone's photo, or a host bot's, at the version the host named, asked of the host once. Only a busy or unreachable host is asked again. */
  photo(roomId: string, personId: string, version: string): Promise<Buffer | null> {
    const state = joinedRoom(roomId)?.state;
    const named = personId === "host" ? state?.hostPhoto : [...(state?.people ?? []), ...(state?.bots ?? [])].find((each) => each.id === personId)?.photo;
    if (!named || named !== version) return Promise.resolve(null);
    const key = `${roomId}/${personId}/${version}`;
    const kept = this.photos.get(key);
    if (kept) return kept;
    const job = (async () => {
      const creds = joinedKey(roomId);
      if (!creds) return null;
      const reply = await this.call(creds.relayHost, "GET", `/room/v1/rooms/${roomId}/photos/${personId}`, creds.key);
      if (!reply.ok) {
        if (reply.status === 408 || reply.status === 429 || reply.status >= 500) this.photos.delete(key);
        return null;
      }
      const portrait = (reply.value as { portrait?: unknown } | null)?.portrait;
      return validPortrait(portrait) && portraitVersion(portrait) === version ? portraitBytes(portrait) : null;
    })();
    this.photos.set(key, job);
    if (this.photos.size > PHOTOS_KEPT) this.photos.delete(this.photos.keys().next().value!);
    return job;
  }

  async ownerAction(roomId: string, body: unknown): Promise<GuestResult<unknown>> {
    const change = ownerActionSchema.safeParse(body);
    if (!change.success) return failed(400, "bad request");
    const creds = joinedKey(roomId);
    const state = joinedRoom(roomId)?.state;
    if (!creds || !state?.me.host || !state.removed) return failed(403, "forbidden");
    const sync = this.syncs.get(roomId);
    if (sync?.link !== "live") return unavailable();
    const reading = "files" in change.data ? Symbol() : undefined;
    if (reading) sync.ownerRead = reading;
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/owner`, creds.key, JSON.stringify(change.data));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    if ("files" in change.data) {
      const list = z.object({
        files: z.array(fileSchema.safeExtend({ at: time, sender: name })),
        used: z.number(), capacity: z.number(), error: z.literal("unavailable").nullable(),
      }).safeParse(reply.value);
      if (!list.success || sync.stopped) return unavailable();
      if (sync.ownerRead === reading) sync.ownerFiles = new Map(list.data.files.map((file) => [file.id, file]));
      return { ok: true, value: list.data };
    }
    const saved = z.object({ ok: z.literal(true) }).safeParse(reply.value);
    if (!saved.success) return unavailable();
    if ("deleteGroup" in change.data) this.end(roomId, creds.key);
    return { ok: true, value: saved.data };
  }

  async guestLink(roomId: string, action: GuestLinkAction, value?: unknown): Promise<GuestResult<VisitorLinkView>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(404, "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/guest-link`, creds.key, JSON.stringify(action === "remove" ? { action, guest: value } : { action, name: value }));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    const link = z.object({
      on: z.boolean(), open: z.boolean().optional(), url: z.string().optional(), shortUrl: z.string().regex(GUEST_SHORT_LINK_RE).optional(), name: z.string().refine(isLinkName).optional().catch(undefined), madeAt: z.number().optional(),
      guests: z.array(z.object({ id, name: z.string(), joinedAt: z.number(), lastAt: z.number().optional(), here: z.boolean() })),
    }).safeParse(reply.value);
    if (!link.success) return unavailable();
    const prefix = `https://${creds.relayHost}${VISITOR_PAGE}#`;
    const { url } = link.data;
    if (url !== undefined && (!url.startsWith(prefix) || !VISITOR_LINK_RE.test(url.slice(prefix.length)))) return unavailable();
    return { ok: true, value: link.data };
  }

  /** The owner's Invite from this PC: the host hands back the room's code. */
  async invite(roomId: string): Promise<GuestResult<{ code: string; short?: string }>> {
    const sync = this.syncs.get(roomId);
    if (sync?.box && sync.link === "offline") {
      const value = await sync.box.invite().catch(() => undefined);
      if (value) return { ok: true, value };
    }
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/invites`, creds.key, "{}");
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    const code = z.object({ code: z.string().regex(CODE), short: z.string().regex(ROOM_CODE_RE).optional() }).safeParse(reply.value);
    if (!code.success || CODE.exec(code.data.code)?.[1] !== creds.relayHost) return unavailable();
    return { ok: true, value: code.data };
  }

  /** The owner's Remove from this PC. */
  async removePerson(roomId: string, personId: string): Promise<GuestResult<boolean>> {
    const sync = this.syncs.get(roomId);
    if (sync?.box && sync.link === "offline" && await sync.box.remove(personId).catch(() => false)) return { ok: true, value: true };
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/people/${personId}/remove`, creds.key, "{}");
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    return { ok: true, value: true };
  }

  async removeBot(roomId: string, id: string): Promise<GuestResult<boolean>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    await this.deps.onRemoveBot?.(roomId, id);
    // the host takes no line of a bot that left
    await this.syncs.get(roomId)?.postingAnswers;
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bots/${id}/remove`, creds.key, "{}");
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      if (reply.status !== 404 || joinedRoom(roomId)?.state?.bots?.some((bot) => bot.id === id)) return reply;
    }
    dropMyRoomBot(roomId, id);
    this.changed(roomId);
    return { ok: true, value: true };
  }

  /** Share with everyone for the owner's bot; the host checks whose it is. Off in this PC's own record counts even when the host can't be told. */
  async shareBot(roomId: string, id: string, on: unknown, askId?: string): Promise<GuestResult<boolean>> {
    if (typeof on !== "boolean") return failed(400, "on must be true or false");
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    const keep = () => {
      setJoinedBotShared(roomId, id, on);
      this.startShared(roomId, askId);
      this.changed(roomId);
    };
    if (!on && keepsBotShare(roomId, id)) keep();
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bots/${id}/share`, creds.key, JSON.stringify({ on }));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      // an older host has no such switch, and this PC decides about its own bot
      if (reply.status !== 404 || joinedRoom(roomId)?.state?.workers || !keepsBotShare(roomId, id)) return reply;
    }
    keep();
    return { ok: true, value: on };
  }

  /** Sharing is the yes to what waited for it, wherever the owner shared; a bot list that did not load keeps it waiting. */
  private startShared(roomId: string, askId?: string): void {
    const teamBots = joinedRoom(roomId)?.state?.teamBots;
    const shared = myRoomBots(roomId).filter((own) => teamBots?.some((bot) => bot.id === own.id && bot.shared) && this.deps.hasBot?.(own.botId) !== false);
    for (const ask of takeSharedAsks(roomId, shared.map((own) => own.id), askId)) this.deps.onAllowed?.(roomId, ask.id, ask.entryId);
  }

  /** A host that updated since hears how this PC's own bots are shared. */
  private tellShares(roomId: string, sync: Sync, said: JoinedState): void {
    const creds = joinedKey(roomId);
    if (!creds) return;
    for (const { id, shared } of joinedRoom(roomId)?.state?.teamBots ?? []) {
      if (shared === undefined || shared === said.teamBots?.find((bot) => bot.id === id)?.shared || !keepsBotShare(roomId, id)) continue;
      void this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bots/${id}/share`, creds.key, JSON.stringify({ on: shared })).catch(unavailable)
        .then((reply) => this.tried(sync, `share ${id}`, reply, () => this.tellShares(roomId, sync, said)));
    }
  }

  /** The owner's answer to a question or a lesson waiting for them: about this PC's bot here, else on the host's PC. */
  async answerOwnerAsk(roomId: string, askId: string, answer: unknown): Promise<GuestResult<boolean>> {
    if (!isOwnerAnswer(answer)) return failed(400, OWNER_ANSWERS);
    if (isLessonAnswer(answer)) {
      const first = answerLesson(roomId, askId, answer, (botId) => myRoomBots(roomId).find((bot) => bot.id === botId)?.botId);
      if (first) this.changed(roomId);
      if (first !== undefined) return { ok: true, value: first };
    }
    const room = joinedRoom(roomId);
    const asked = room && myBotAsks(room).find((ask) => ask.id === askId);
    // the question waits for a start that reads the bot list
    if (asked && answer !== "deny" && this.deps.hasBot?.(myRoomBots(roomId).find((bot) => bot.id === asked.botId)?.botId ?? "") === false) return unavailable();
    const mine = isLessonAnswer(answer) ? null : takeMyBotAsk(roomId, askId, answer);
    if (mine) {
      const shared = answer === "share" ? await this.shareBot(roomId, mine.id, true, askId) : undefined;
      if (shared) endMyShare(askId, shared.ok);
      if (answer === "deny") void this.botSend(roomId, mine.id, askEndLine("cancelled", ""), mine.entryId, true, undefined, undefined, undefined, undefined, { askEnd: "cancelled" });
      if (answer === "allow") this.deps.onAllowed?.(roomId, mine.id, mine.entryId);
      this.changed(roomId);
      return shared?.ok === false ? shared : { ok: true, value: true };
    }
    return this.settleOnHost(roomId, askId, { answer });
  }

  async stopOnHost(roomId: string, seq: number): Promise<GuestResult<boolean>> {
    const creds = joinedKey(roomId);
    const me = joinedRoom(roomId)?.me;
    if (!creds || !me) return failed(403, "forbidden");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/stop`, creds.key, JSON.stringify({ seq, mine: !me.host }));
    if (!reply.ok) return reply;
    const head = (reply.value as { seq?: unknown } | null)?.seq;
    const stopped = typeof head === "number" && Number.isSafeInteger(head) && head >= seq ? head : seq;
    this.deps.onStop?.(roomId, stopped, undefined, me.host ? undefined : me.id);
    return { ok: true, value: true };
  }

  /** A yes, or what the owner did with a bot's open question: a bot of this PC hears it here, a host bot on the PC that keeps the group. */
  async settleOnHost(roomId: string, askId: string, body: QuestionReply | { answer: unknown }): Promise<GuestResult<boolean>> {
    const own = "answer" in body ? undefined : await this.deps.settleBotQuestion?.(roomId, askId, body);
    if (own !== undefined) return { ok: true, value: own };
    const creds = joinedKey(roomId);
    if (!creds) return failed(joinedRoom(roomId) ? 409 : 404, joinedRoom(roomId) ? "this room is read-only" : "not found");
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/owner-asks/${askId}`, creds.key, JSON.stringify(body));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    return { ok: true, value: (reply.value as { ok?: unknown } | null)?.ok === true };
  }

  /** This PC's older per-person switch for the host or someone else in the room. */
  setWorks(roomId: string, personId: string, on: unknown): GuestResult<boolean> {
    if (typeof on !== "boolean") return failed(400, "on must be true or false");
    if (!setJoinedWorks(roomId, personId, on)) return failed(404, "not found");
    this.changed(roomId);
    return { ok: true, value: on };
  }

  postBot(roomId: string, id: string, text: string, syncId?: string, unshared = false, share?: (posted: PostedLines) => void, asOwner?: boolean, sourceId?: string) {
    if (!syncId) return this.botSend(roomId, id, text, undefined, undefined, unshared, undefined, share, undefined, { sourceId }, asOwner);
    const body = { botId: id, syncId, unshared, asOwner, sourceId, text: redactSecretsInText(cleanRoomText(text)), links: Boolean(share) && mayLink(text), sendId: randomBytes(18).toString("base64url") };
    const posting = this.sendBotEntry(roomId, "bot-send", JSON.stringify(body));
    share?.([posting.then((posted) => (posted.ok ? posted.value : undefined), () => undefined)]);
    return posting;
  }

  /** Redact before splitting so a secret cannot straddle two messages. `share` gets the line of each part, whenever the host takes it; `allowed` when it ends a turn my yes started; `end` when it is the line of a turn without an answer. */
  async botSend(roomId: string, id: string, text: string, replyToId?: string, starterLimited?: boolean, unshared = false, echo?: string, share?: (posted: PostedLines) => void, allowed?: boolean, { untagged, handoff, ...end }: { askEnd?: AskEnd; askWhy?: AskWhy; untagged?: boolean; handoff?: string; sourceId?: string } = {}, asOwner?: boolean): Promise<GuestResult<JoinedEntry | null>> {
    const state = joinedRoom(roomId)?.state;
    const box = this.syncs.get(roomId)?.box;
    if (box && replyToId && state?.bots.some((bot) => bot.id === id)) {
      return await box.reply(id, replyToId, redactSecretsInText(cleanRoomText(text))) ? { ok: true, value: null } : unavailable();
    }
    const parts = answerLines(redactSecretsInText(cleanRoomText(text)), { kind: "bot", id }, () => [[...(state?.bots ?? []), ...(state?.teamBots ?? [])], state ? [state.host, ...state.people.map((person) => person.name)] : []], untagged, handoff)
      .map((part) => ({ sendId: randomBytes(18).toString("base64url"), ...part, ...end }));
    const kept = parts.length > 0 && keepBotAnswer(roomId, id, replyToId, parts, starterLimited, unshared, echo, allowed, asOwner);
    share?.(kept ? parts.map(({ sendId }) => new Promise((take) => this.taking.set(sendId, { roomId, take }))) : []);
    if (!kept) return failed(409, "this room is read-only");
    const sync = this.syncs.get(roomId);
    return sync ? this.postAnswers(roomId, sync, parts.at(-1)!.sendId) : { ok: true, value: null };
  }

  private async postAnswers(roomId: string, sync: Sync, last?: string): Promise<GuestResult<JoinedEntry | null>> {
    const waiting = { ok: true as const, value: null };
    if (sync.postingAnswers) return waiting;
    let done = () => {};
    sync.postingAnswers = new Promise((resolve) => (done = resolve));
    clearTimeout(sync.retryAnswers);
    sync.retryAnswers = undefined;
    let result: GuestResult<JoinedEntry | null> = waiting;
    try {
      while (!sync.stopped && sync.link === "live") {
        const part = nextBotAnswer(roomId);
        if (!part) {
          sync.answerTries = 0;
          break;
        }
        const posted = await this.sendBotEntry(roomId, "bot-send", part.body).catch(unavailable);
        if (sync.stopped) {
          // 401 ends the room inside sendBotEntry; surface permanent failures instead of claiming queued.
          if (posted.ok) {
            finishBotAnswer(part.sendId, posted.value.seq, part.echo);
            this.taken(part.sendId, posted.value);
            if (part.sendId === last) result = posted;
          } else if (posted.status === 401 || (part.sendId === last && posted.status < 500 && posted.status !== 429 && posted.status !== 408)) {
            result = posted;
          }
          break;
        }
        if (lost(posted)) {
          // A single post can fail while the room stream stays live.
          if (sync.link === "live") {
            const tries = sync.answerTries ?? 0;
            sync.answerTries = tries + 1;
            sync.retryAnswers = setTimeout(() => {
              sync.retryAnswers = undefined;
              void this.postAnswers(roomId, sync);
            }, this.backoff(tries));
            sync.retryAnswers.unref();
          }
          break;
        }
        sync.answerTries = 0;
        if (posted.ok) finishBotAnswer(part.sendId, posted.value.seq, part.echo);
        else finishBotAnswer(part.sendId);
        this.taken(part.sendId, posted.ok ? posted.value : undefined);
        this.tellAnswers();
        if (part.sendId === last) result = posted;
      }
      return result;
    } finally {
      sync.postingAnswers = undefined;
      done();
      this.tellAnswers();
    }
  }

  /** Every answer a host took that its bot's 1:1 was not told of yet. */
  tellAnswers(): void {
    try {
      for (const { sendId, echo } of takenEchoes()) this.deps.onAnswered?.(sendId, echo);
    } catch (error) {
      console.warn("[rooms] taken answers could not be read", error);
    }
  }

  private taken(sendId: string, line?: JoinedEntry): void {
    this.taking.get(sendId)?.take(line);
    this.taking.delete(sendId);
  }

  botFiles(roomId: string, botId: string, text: string, fileIds: string[], syncId?: string, unshared = false, asOwner?: boolean): Promise<GuestResult<JoinedEntry>> {
    // Older hosts ignore fileIds on bot-send but take them on bot-picture.
    return this.sendBotEntry(roomId, "bot-picture", JSON.stringify({ botId, syncId, text, fileIds, unshared, asOwner, sendId: randomBytes(18).toString("base64url") }));
  }

  botPicture(roomId: string, id: string, text: string, replyToId: string, name: string, bytes: Buffer, signal: AbortSignal, starterLimited?: boolean, unshared = false): Promise<GuestResult<JoinedEntry>> {
    const metadata = Buffer.from(JSON.stringify({ botId: id, text: text.slice(0, 500), replyToId, starterLimited, unshared, name: name.slice(0, 200), sendId: randomBytes(18).toString("base64url") })).toString("base64url");
    return this.sendBotEntry(roomId, "bot-picture", bytes, { metadata, signal });
  }

  private async sendBotEntry(roomId: string, action: "bot-send" | "bot-picture", body: string | Buffer, picture?: { metadata: string; signal: AbortSignal }): Promise<GuestResult<JoinedEntry>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    const length = Buffer.isBuffer(body) ? String(body.length) : undefined;
    const sent = picture?.metadata ?? String(body);
    const post = JSON.parse(picture ? Buffer.from(sent, "base64url").toString() : sent);
    // a host from before `typed` on bot lines sends the line back without it
    const typed = this.syncs.get(roomId)?.takesMissed ? post.typed : undefined;
    if (!post.syncId) keepSentLine(roomId, sent, botLineKey({ ...post, typed }, picture ? 1 : post.fileIds?.length));
    // said beside the kept answer: one posted after a restart has no files left to follow it
    if (this.taking.has(post.sendId) && mayLink(post.text)) body = JSON.stringify({ ...post, links: true });
    let reply: GuestResult<unknown> = unavailable();
    for (let tries = 0; tries < SEND_TRIES && !reply.ok && reply.status === 503; tries++) {
      if (picture?.signal.aborted) return failed(409, "the turn was stopped");
      reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/${action}`, creds.key, body, length, length ? uploadDeadline(length) : undefined, picture);
    }
    if (!reply.ok) {
      if (picture?.signal.aborted) return failed(409, "the turn was stopped");
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    const entry = z.object({ entry: entrySchema }).safeParse(reply.value);
    if (!entry.success) return unavailable();
    if (addJoinedEntries(roomId, [entry.data.entry])) {
      this.changed(roomId);
      this.deps.onLine?.(roomId, entry.data.entry);
    }
    return { ok: true, value: entry.data.entry };
  }

  /** Streams `body` to the door, which sniffs and caps it. The caller owns uploadId and resends it on retry; no retry here, the body is spent. */
  async upload(roomId: string, body: Buffer | Readable, name: string, uploadId: string, length?: string): Promise<GuestResult<JoinedFile> & { uploadId?: string }> {
    if (!joinedRoom(roomId)) return failed(404, "not found");
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    if (!SEND_ID.test(uploadId)) return failed(400, "bad uploadId");
    const query = new URLSearchParams({ uploadId, name: name.slice(0, 200) });
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/files?${query}`, creds.key, body, length, uploadDeadline(length));
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return { ...reply, uploadId };
    }
    const file = z.object({ file: fileSchema }).safeParse(reply.value);
    return file.success ? { ok: true, value: file.data.file, uploadId } : { ...unavailable(), uploadId };
  }

  /** As the host last said; undefined until it was heard. */
  takesLinks(roomId: string): boolean | undefined {
    return this.syncs.get(roomId)?.takesLinks;
  }

  /** Puts this PC's uploads behind the links in its own bot's line. */
  async linkFiles(roomId: string, entryId: string, links: Record<string, string>): Promise<GuestResult<unknown>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    return this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bot-links`, creds.key, JSON.stringify({ entryId, links }));
  }

  /** Tells the host that no more files come for this PC's bot's line. */
  async linksOver(roomId: string, entryId: string): Promise<GuestResult<unknown>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    return this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/bot-links`, creds.key, JSON.stringify({ entryId, over: true }));
  }

  /** Ends once no file the line links is on its way any more, or this PC lost the host that would say so. */
  async linksLanded(roomId: string, entryId: string): Promise<void> {
    const sync = this.syncs.get(roomId);
    while (sync?.coming?.has(entryId)) await new Promise<void>((resolve) => (sync.landed ??= []).push(resolve));
  }

  private setComing(sync: Sync, lines: readonly string[] = []): void {
    sync.coming = new Set(lines);
    for (const go of sync.landed?.splice(0) ?? []) go();
  }

  /** Posts again until the host took or refused it, for as long as this PC is in the room. */
  async resend<T>(roomId: string, post: () => Promise<GuestResult<T>>): Promise<GuestResult<T>> {
    for (let tries = 0; ; tries += 1) {
      const reply = await post();
      if (!lost(reply) || !this.syncs.has(roomId)) return reply;
      await new Promise<void>((resolve) => void setTimeout(resolve, this.backoff(tries)).unref());
    }
  }

  /** Gives back this PC's uploads no message took. An older host has no such route and keeps them until its day-old sweep. */
  async discard(roomId: string, fileIds: string[]): Promise<GuestResult<unknown>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    return this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/discard`, creds.key, JSON.stringify({ fileIds }));
  }

  media(roomId: string) {
    const creds = joinedKey(roomId);
    if (!creds || this.gone.has(roomId)) return null;
    const { before, files } = joinedMedia(roomId);
    const sync = this.syncs.get(roomId);
    if (before > 1 && sync?.link === "live" && !sync.media) {
      const deleted = sync.media = new Set<string>();
      void this.call(creds.relayHost, "GET", `/room/v1/rooms/${roomId}/media?before=${before}`, creds.key).then(reply => {
        if (sync.stopped || sync.media !== deleted || joinedKey(roomId)?.key !== creds.key) return;
        if (!reply.ok) {
          sync.media = lost(reply) ? undefined : true;
          if (reply.status === 401) this.end(roomId, creds.key);
          return;
        }
        const list = mediaSchema.safeParse(reply.value);
        sync.media = list.success || undefined;
        if (!list.success) return;
        keepOlderMedia(roomId, list.data.files.filter(file => file.seq < before && !file.deleted && !deleted.has(file.id)));
        this.changed(roomId);
      }).catch(error => {
        if (sync.media === deleted) sync.media = undefined;
        console.warn("[rooms] could not read older media", error);
      });
    }
    return files;
  }

  private listedFile(roomId: string, fileId: string) {
    return joinedFile(roomId, fileId) ?? this.syncs.get(roomId)?.ownerFiles?.get(fileId);
  }

  async thumb(roomId: string, fileId: string): Promise<Buffer | null> {
    const creds = joinedKey(roomId);
    if (!creds || this.gone.has(roomId)) return null;
    const file = this.listedFile(roomId, fileId);
    if (!file?.type.startsWith("image/")) return null;
    const path = cachedJoinedFile(roomId, file);
    if (path) return mediaThumb(file, path);
    const reply = await this.call(creds.relayHost, "GET", `/room/v1/rooms/${roomId}/files/${fileId}/thumb`, creds.key);
    if (!reply.ok) {
      if (reply.status === 401) this.end(roomId, creds.key);
      return null;
    }
    const png = (reply.value as { png?: unknown } | null)?.png;
    return typeof png === "string" && joinedKey(roomId)?.key === creds.key && this.listedFile(roomId, fileId) ? Buffer.from(png, "base64") : null;
  }

  /** A file a held entry carries: the local copy, else fetched through the door with this room's key. */
  file(roomId: string, fileId: string): Promise<GuestResult<{ file: JoinedFile; path: string }>> {
    const file = this.listedFile(roomId, fileId);
    if (!file) return Promise.resolve(failed(404, "not found"));
    const path = cachedJoinedFile(roomId, file);
    if (path) return Promise.resolve({ ok: true, value: { file, path } });
    const key = `${roomId}\n${fileId}`;
    let fetching = this.fetching.get(key);
    if (!fetching) {
      fetching = this.fetchFile(roomId, file).finally(() => this.fetching.delete(key));
      this.fetching.set(key, fetching);
    }
    return fetching;
  }

  async picture(roomId: string): Promise<GuestResult<{ file: JoinedFile; path: string }>> {
    const id = joinedRoom(roomId)?.state?.picture;
    if (!id) return failed(404, "not found");
    const file = joinedPictureFile(roomId);
    const path = file && cachedJoinedFile(roomId, file);
    if (file && path) return { ok: true, value: { file, path } };
    const key = `${roomId}\n${id}`;
    let fetching = this.fetching.get(key);
    if (!fetching) {
      fetching = this.fetchFile(roomId, file ?? undefined, id).finally(() => this.fetching.delete(key));
      this.fetching.set(key, fetching);
    }
    const result = await fetching;
    if (joinedRoom(roomId)?.state?.picture !== id) return failed(404, "not found");
    if (result.ok) keepJoinedPicture(roomId, result.value.file);
    return result;
  }

  private async fetchFile(roomId: string, file?: JoinedFile, pictureId?: string): Promise<GuestResult<{ file: JoinedFile; path: string }>> {
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    const https = this.deps.https ?? {};
    const res = await new Promise<IncomingMessage | null>((resolve) => {
      const req = request({
        method: "GET",
        protocol: "https:",
        hostname: creds.relayHost,
        servername: creds.relayHost,
        port: https.port ?? 443,
        path: `/room/v1/rooms/${roomId}/files/${file?.id ?? pictureId}${pictureId ? "/preview" : ""}`,
        headers: { host: creds.relayHost, authorization: `Bearer ${creds.key}` },
        ca: https.ca,
        lookup: https.lookup,
        agent: false,
        timeout: REQUEST_MS,
      }, resolve);
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
      req.end();
    });
    if (!res) return unavailable();
    if (res.statusCode !== 200) {
      res.resume();
      if (res.statusCode === 401) this.end(roomId, creds.key);
      return res.statusCode === 404 ? failed(404, "not found") : unavailable();
    }
    if (!file) {
      const parsed = fileSchema.safeParse({ id: pictureId, name: "picture", type: res.headers["content-type"], bytes: Number(res.headers["content-length"]), sha256: res.headers["x-content-sha256"] });
      if (!parsed.success || !parsed.data.type.startsWith("image/")) {
        res.destroy();
        return unavailable();
      }
      file = parsed.data;
    }
    if (!(await keepJoinedFile(roomId, file, res))) return unavailable();
    return { ok: true, value: { file, path: cachedJoinedFile(roomId, file)! } };
  }

  /** A null entry means this PC has the line but the group's PC has not answered yet. */
  async send(roomId: string, text: unknown, replyToId?: unknown, sendId?: unknown, fileIds?: unknown, mentionIds?: unknown, questionId?: unknown, mentionAt?: unknown, responderIds?: string[]): Promise<GuestResult<JoinedEntry | null> & { sendId?: string }> {
    if (!joinedRoom(roomId)) return failed(404, "not found");
    const creds = joinedKey(roomId);
    if (!creds) return failed(409, "this room is read-only");
    if (typeof text !== "string" || (replyToId !== undefined && typeof replyToId !== "string")) return failed(400, "bad request");
    if (sendId !== undefined && (typeof sendId !== "string" || !SEND_ID.test(sendId))) return failed(400, "bad sendId");
    if (fileIds !== undefined && !(Array.isArray(fileIds) && fileIds.every((fileId) => typeof fileId === "string"))) return failed(400, "bad request");
    if (mentionIds !== undefined && !(Array.isArray(mentionIds) && mentionIds.every((id) => typeof id === "string"))) return failed(400, "bad request");
    if (questionId !== undefined && typeof questionId !== "string") return failed(400, "bad request");
    const chosen = (sendId as string | undefined) ?? randomBytes(18).toString("base64url");
    const post = { text: cleanRoomText(text), ...(replyToId === undefined ? {} : { replyToId }), sendId: chosen, ...(fileIds?.length ? { fileIds } : {}), ...(mentionIds?.length ? { mentionIds, mentionAt: mentionPlaces(mentionAt, mentionIds) } : {}), ...(questionId === undefined ? {} : { questionId }), ...(responderIds && { responderIds }) };
    const accepted = joinedReceipt(roomId, JSON.stringify(post));
    if (accepted) return { ok: true, value: accepted, sendId: chosen };
    const fresh = keepJoinedPost(roomId, post);
    this.changed(roomId);
    const sync = this.syncs.get(roomId);
    if (fresh && sync?.link === "offline") sync.box?.sync();
    if (fresh && this.syncs.get(roomId)?.link !== "offline" && !this.sending.has(roomId) && nextJoinedPost(roomId)?.sendId === chosen) {
      return { ...await this.postNext(roomId, chosen), sendId: chosen };
    }
    return { ok: true, value: null, sendId: chosen };
  }

  changePost(roomId: string, sendId: string, text?: unknown): GuestResult<boolean> {
    if (text !== undefined && (typeof text !== "string" || !cleanRoomText(text))) return failed(400, "bad request");
    if (this.sending.get(roomId) === sendId || !canChangePost(roomId, sendId) || this.syncs.get(roomId)?.box?.locked(sendId)) return failed(409, "unavailable");
    if (text === undefined) this.finishPost(roomId, sendId, "cancelled");
    else if (changeJoinedPost(roomId, sendId, cleanRoomText(text))) this.changed(roomId);
    else return failed(409, "unavailable");
    return { ok: true, value: true };
  }

  private finishPost(roomId: string, sendId: string, end: Parameters<typeof finishJoinedPost>[2]) {
    for (const id of finishJoinedPost(roomId, sendId, end)) void rm(join(waitingDir(roomId), id), { force: true }).catch(() => {});
    this.changed(roomId);
  }

  private async postNext(roomId: string, direct?: string): Promise<GuestResult<JoinedEntry | null>> {
    const waiting = { ok: true, value: null } as const;
    const sync = this.syncs.get(roomId);
    if (this.sending.has(roomId) || (!direct && sync?.link !== "live")) return waiting;
    const post = nextJoinedPost(roomId);
    const creds = joinedKey(roomId);
    if (!post || !creds) return waiting;
    this.sending.set(roomId, post.sendId);
    const stream = sync?.req;
    const result = await this.sendNow(roomId, creds, post).catch(unavailable);
    this.sending.delete(roomId);
    if (joinedKey(roomId)?.key !== creds.key) {
      void this.postNext(roomId);
      return result;
    }
    if (!result.ok && lost(result) && result.status !== 507) {
      sync?.box?.sync();
      if (sync && sync === this.syncs.get(roomId) && stream === sync.req) this.tried(sync, "send", result, () => void this.postNext(roomId));
      else void this.postNext(roomId);
      this.changed(roomId);
      return waiting;
    }
    sync?.again?.delete("send");
    this.finishPost(roomId, post.sendId, result.ok ? "sent" : direct ? "refused" : "failed");
    void this.postNext(roomId);
    return result;
  }

  private async sendNow(roomId: string, creds: { key: string; relayHost: string }, post: JoinedPost): Promise<GuestResult<JoinedEntry>> {
    const fileIds: string[] = [];
    const reused: string[] = [];
    for (const id of post.fileIds ?? []) {
      const held = joinedUpload(roomId, id);
      if (!held || held.hosted) {
        if (held) reused.push(id);
        fileIds.push(held?.hosted ?? id);
        continue;
      }
      const { file } = held;
      const bytes = createReadStream(join(waitingDir(roomId), file.id));
      const uploaded = await this.upload(roomId, bytes, file.name, file.id, String(file.bytes)).finally(() => bytes.destroy());
      if (bytes.errored) return failed(404, "file not found");
      if (!uploaded.ok) return uploaded;
      if (joinedKey(roomId)?.key !== creds.key) return failed(409, "this room is read-only");
      noteHostedUpload(roomId, id, uploaded.value.id);
      fileIds.push(uploaded.value.id);
    }
    const body = JSON.stringify(post);
    const line = personLineKey(post.text, post.replyToId, fileIds);
    const first = keepSentLine(roomId, body, line);
    const sent = fileIds.length ? JSON.stringify({ ...post, fileIds }) : body;
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/send`, creds.key, sent);
    const refresh = this.syncs.get(roomId)?.snapshotting;
    if (reply.ok && refresh && !await refresh) return unavailable();
    if (joinedKey(roomId)?.key !== creds.key) return failed(409, "this room is read-only");
    if (!reply.ok) {
      if (first && (reply.beforeSend || reply.status === 429 || reply.status === 503 && reply.error === "phone access is off")) unsentLine(roomId, body);
      if (reused.length && reply.status === 404 && reply.error === "no such file in this room") {
        for (const id of reused) noteHostedUpload(roomId, id, null);
        return unavailable();
      }
      if (reply.status === 401) this.end(roomId, creds.key);
      return reply;
    }
    const entry = z.object({ entry: entrySchema }).safeParse(reply.value);
    if (!entry.success) return unavailable();
    addJoinedEntries(roomId, [entry.data.entry], undefined, body);
    this.syncs.get(roomId)?.box?.final([entry.data.entry]);
    if (sentLine(roomId, entry.data.entry) === line) this.deps.onSent?.(roomId, entry.data.entry);
    return { ok: true, value: entry.data.entry };
  }

  /** A transport failure or a non-JSON reply reads as 503 `unavailable`. */
  private async call(
    relayHost: string, method: "GET" | "POST", path: string, key: string | null, body?: string | Buffer | Readable, length?: string, timeoutMs = REQUEST_MS, picture?: { metadata: string; signal: AbortSignal },
  ): Promise<GuestResult<unknown> & { beforeSend?: boolean }> {
    const headers: Record<string, string> = { host: relayHost, "x-orbit-room-files": "1", "x-orbit-room-media": "1", "x-orbit-room-many-files": "1", "x-orbit-room-visitors": "1", ...(method === "POST" ? { origin: `https://${relayHost}` } : {}) };
    if (key) {
      headers.authorization = `Bearer ${key}`;
      headers["x-wink-device"] = this.deps.joiner().device;
    }
    if (length) headers["content-length"] = length;
    if (this.deps.boxes && path === "/room/v1/join" && typeof body === "string") {
      const code = CODE.exec(JSON.parse(body).code)?.[2];
      if (code?.startsWith("box_")) headers["x-wink-box"] = boxProof(this.deps.boxes.dir, relayHost, code.slice(4), "join", this.deps.joiner().device);
    }
    if (picture) headers["x-orbit-room-picture"] = picture.metadata;
    const contentType = typeof body === "string" ? undefined : "application/octet-stream";
    try {
      const res = await httpsRequest({ method, url: `https://${relayHost}${path}`, body, contentType, headers, timeoutMs, maxBytes: REPLY_BYTES, signal: picture?.signal }, this.deps.https);
      if (res.status !== 200) return doorError(res.status, res.body);
      return { ok: true, value: JSON.parse(res.body.toString("utf8")) };
    } catch (error) {
      if (error instanceof HttpsError && error.beforeSend && path.endsWith("/send")) return { ...unavailable(), beforeSend: true };
      if (error instanceof HttpsError || error instanceof SyntaxError) return unavailable();
      throw error;
    }
  }

  private helperSeat(botId: string, threadId: string) {
    for (const room of joinedRooms()) {
      if (room.status !== "joined") continue;
      const own = myRoomBots(room.roomId).find(bot => bot.botId === botId && bot.threadId === threadId);
      if (!own || !room.state?.teamBots?.some(bot => bot.id === own.id && bot.owner === room.me.id)) continue;
      return { room, own, helperNames: this.syncs.get(room.roomId)?.helperNames };
    }
    return undefined;
  }

  helperRows(botId: string, threadId: string) {
    const seat = this.helperSeat(botId, threadId);
    return seat ? this.view(seat.room).helpers ?? [] : undefined;
  }

  async helperPost(botId: string, threadId: string, update: object) {
    const seat = this.helperSeat(botId, threadId);
    if (!seat) return;
    const roomId = seat.room.roomId;
    const creds = joinedKey(roomId);
    if (!creds) return;
    // Older hosts reject the entire reservation if it includes a name.
    const body = JSON.stringify({ helper: { ...update, ...(!seat.helperNames && { nick: undefined }), botId: seat.own.id } });
    const reply = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/status`, creds.key, body);
    const current = this.helperSeat(botId, threadId);
    if (!reply.ok || current?.room.roomId !== roomId || current.own.id !== seat.own.id || joinedKey(roomId)?.key !== creds.key) return;
    const result = z.union([z.object({ run: z.string().uuid() }), z.object({ helpers: z.array(helperStatus).max(1) }), z.object({ ok: z.literal(true) })]).safeParse(reply.value);
    if (result.success) return result.data;
  }

  private view(room: JoinedRoom): JoinedView {
    const link = room.status === "joined" ? (this.syncs.get(room.roomId)?.link ?? "offline") : null;
    const sync = this.syncs.get(room.roomId);
    const listed = new Set(room.state?.teamBots?.filter((bot) => bot.owner === room.me.id).map((bot) => bot.id));
    const syncedBotIds = syncedRoomBots(room, this.deps.localBotId).map((bot) => bot.botId);
    const myBots = room.status === "joined" && listed.size
      ? myRoomBots(room.roomId).filter((bot) => listed.has(bot.id)).map(({ id, botId }) => {
          const since = this.deps.botHelping?.(room.roomId, id);
          return withStep({ id, botId, ...this.deps.botTurn?.(room.roomId, id), ...(since === undefined ? {} : { working: true, since }) }, this.steps.at(room.roomId, id));
        })
      : [];
    const status = link === "live" ? sync?.status : undefined;
    const working = [...status?.working ?? [], ...status?.helping ?? []].filter((bot) => !listed.has(bot.id)).map((bot) => withStep(bot, sync?.clock?.get(bot.id)));
    const helpers = room.status === "joined" ? sync?.helpers?.map(job => !status && (job.state === "working" || job.state === "queued")
      ? { ...job, state: "unreachable" as const } : job) : undefined;
    const view: JoinedView = {
      roomId: room.roomId, status: room.status, link, me: room.me, state: room.state && { ...room.state, bots: room.state.bots.map(({ photo, ...bot }) => (photo ? { ...bot, portrait: roomPhotoUrl(room.roomId, bot.id, photo) } : bot)) }, ...joinedSummary(room),
      canReact: link === "live" && Boolean(sync?.reacts), works: [...joinedWorks(room.roomId)], myBots,
      working, askers: status?.askers, online: status?.online ?? [], waiting: status?.waiting ?? [], botChain: this.deps.botChain?.(room.roomId) ?? 0,
    };
    if (room.state?.removed) view.deletedFiles = joinedDeletedCount(room.roomId);
    const pending = sync?.box?.summary(room);
    if (pending?.lastEntry) {
      view.lastEntry = pending.lastEntry;
      view.unread += pending.unread;
    }
    if (view.lastEntry) view.lastEntry = openJoined(room.roomId, view.lastEntry);
    if (syncedBotIds.length) view.syncedBotIds = syncedBotIds;
    // only the owner's own other PCs draw a question the host sends
    const hostAsks = sync?.ownerAsks && isOwnerRoomCode(joinedCode(room.roomId)) ? sync.ownerAsks : [];
    const asks = room.status === "joined" && !this.gone.has(room.roomId) ? [...hostAsks, ...myBotAsks(room)] : [];
    if (asks.length) view.ownerAsks = asks;
    const questions = [...(status && isOwnerRoomCode(joinedCode(room.roomId)) ? sync?.questions ?? [] : []), ...(myBots.length ? this.deps.botQuestions?.(room.roomId) ?? [] : [])];
    if (questions.length) view.questions = questions;
    const lessons = room.status === "joined" && !this.gone.has(room.roomId) ? [...(isOwnerRoomCode(joinedCode(room.roomId)) ? room.state?.lessons ?? [] : []), ...myBotLessons(room, memoryFileRaw)] : [];
    if (lessons.length) view.lessons = lessons;
    if (helpers?.length) view.helpers = helpers;
    if (link === "live" && sync?.councils?.size) view.councils = [...sync.councils.values()];
    if (this.gone.has(room.roomId)) view.gone = true;
    return view;
  }

  private alertLine(roomId: string, entry: JoinedEntry): void {
    const room = joinedRoom(roomId);
    if (!room || roomAuthorIsMine(entry.author, room.me)) return;
    const state = room.state;
    // a handoff pings no one; the line that closes it does
    if (state && handsOff(entry, [...state.bots, ...(state.teamBots ?? [])], [state.host, ...state.people.map((person) => person.name)])) return;
    if (room.me.host && state && roomMentionsHost(entry.text, state.host, [...state.bots, ...(state.teamBots ?? []), ...state.people].map((person) => person.name))) return;
    const chat = `joined:${roomId}`;
    const line = { chat, threadId: chat, roomSeq: entry.seq, room: room.state?.roomName ?? "", ...alertAuthor(entry.author), text: roomLineText(entry.text, entry.files) };
    alertWhenUnread(line, () => joinedSummary(room).unread > 0, this.deps.alert, this.deps.timing?.alertMs, this.alerts);
  }

  private changed(roomId: string): void {
    // An answer that went with its bot or its room gets no line.
    for (const [sendId, answer] of this.taking) if (answer.roomId === roomId && !botAnswerWaits(sendId)) this.taken(sendId);
    this.deps.onChange?.(roomId);
  }

  async joinBox(roomId: string, secret: string, fields: Record<string, unknown>, proof: unknown) {
    const sync = this.syncs.get(roomId);
    if (sync?.box && sync.link === "offline") return sync.box.join(secret, fields, proof);
    return { status: 404, body: { error: "no-invite" } };
  }

  private follow(roomId: string, needsSnapshot = false): void {
    const sync: Sync = { link: "connecting", req: null, timer: null, tries: 0, needsSnapshot, snapshotting: null, stopped: false, reacts: false, undropped: false };
    this.syncs.set(roomId, sync);
    if (this.deps.boxes) {
      sync.box = new GuestBox(roomId, this.deps.boxes, this.deps, () => this.changed(roomId), () => !sync.stopped && sync.link !== "live");
      sync.box.start();
    }
    void this.connect(roomId, sync);
  }

  private clearAnswerRetry(sync: Sync): void {
    clearTimeout(sync.retryAnswers);
    sync.retryAnswers = undefined;
    sync.answerTries = 0;
    for (const { timer } of sync.again?.values() ?? []) clearTimeout(timer);
    sync.again = undefined;
  }

  /** After each try of `work`: one that was lost runs again while the stream stays live. */
  private tried(sync: Sync, what: string, reply: GuestResult<unknown>, work: () => void): void {
    const last = sync.again?.get(what);
    if (sync.stopped || sync.link !== "live" || last?.timer) return;
    if (!lost(reply)) return void sync.again?.delete(what);
    const next: { timer?: NodeJS.Timeout; tries: number } = { tries: (last?.tries ?? 0) + 1 };
    next.timer = setTimeout(() => {
      next.timer = undefined;
      work();
    }, this.backoff(next.tries - 1));
    next.timer.unref();
    (sync.again ??= new Map()).set(what, next);
  }

  private unfollow(roomId: string): void {
    const sync = this.syncs.get(roomId);
    if (!sync) return;
    sync.stopped = true;
    sync.box?.close();
    this.setComing(sync);
    this.clearAnswerRetry(sync);
    if (sync.timer) clearTimeout(sync.timer);
    sync.req?.destroy();
    this.syncs.delete(roomId);
  }

  /** Only while `key` is still the room's key: a late reply from before a rejoin changes nothing. */
  private end(roomId: string, key: string, status?: "removed" | "left"): void {
    if (joinedKey(roomId)?.key !== key) return;
    this.unfollow(roomId);
    if (endJoined(roomId, status ?? (this.leaving.has(key) ? "left" : "removed"))) this.changed(roomId);
  }

  private setLink(roomId: string, sync: Sync, link: JoinedLink): void {
    if (sync.stopped || sync.link === link) return;
    sync.link = link;
    sync.plans = undefined;
    sync.clock = undefined;
    sync.councils = undefined;
    sync.partialHelpers = undefined;
    sync.status = undefined;
    sync.questions = undefined;
    sync.statusQueued = undefined;
    // The host clears working bots on stream open. A late POST can overwrite that reset,
    // so a POST with no reply keeps the list unknown until a later POST confirms it.
    if (link !== "live") {
      sync.media = undefined;
      sync.helperNames = false;
      sync.takesSteps = false;
      this.clearAnswerRetry(sync);
      if (sync.statusConfirmed?.working !== "?") sync.statusConfirmed = undefined;
      this.deps.onStatus?.();
    }
    if (link === "live") {
      void this.postNext(roomId);
      this.botsWorking(roomId);
      for (const { id } of this.steps.ages(roomId)) void this.sendStep(roomId, id);
      void this.postAnswers(roomId, sync);
      void this.askMissed(roomId, sync);
      void this.askStandIns(roomId, sync);
    }
    this.changed(roomId);
  }

  private async askStandIns(roomId: string, sync: Sync): Promise<void> {
    const stream = sync.req;
    while (!sync.stopped && sync.link === "live" && sync.req === stream) {
      const creds = joinedKey(roomId);
      const batch = joinedStandIns(roomId, ROOM_LINE_BATCH);
      if (!creds || !batch.length) return;
      const query = sync.takesLineIds ? `ids=${batch.map((line) => line.id).join(",")}` : `before=${batch[0]!.seq + 1}`;
      const { reply, data } = await this.readPage(roomId, creds.relayHost, creds.key, linesSchema, `&${query}`);
      if (sync.stopped || sync.req !== stream || joinedKey(roomId)?.key !== creds.key) return;
      this.tried(sync, "standIns", reply, () => void this.askStandIns(roomId, sync));
      if (lost(reply)) return;
      const entries = data?.entries.filter((entry) => entry !== null) ?? [];
      // An older host sends a page ending at the newest stand-in. Others may lie above that page.
      const asked = sync.takesLineIds ? batch : batch.filter(({ seq }, i) => i === 0 || entries.some((entry) => entry.seq === seq));
      if (fillJoinedStandIns(roomId, asked, entries)) this.changed(roomId);
    }
  }

  /** The requests in a gap too long to replay, asked for once the newest lines are here. */
  private async askMissed(roomId: string, sync: Sync): Promise<void> {
    const stream = sync.req;
    while (sync.takesMissed && sync.link === "live" && sync.req === stream) {
      const creds = joinedKey(roomId);
      const gap = joinedGap(roomId);
      if (!creds || !gap) return;
      const reply = await this.call(creds.relayHost, "GET", `/room/v1/rooms/${roomId}/missed?after=${gap.after}&through=${gap.through}`, creds.key).catch(unavailable);
      if (sync.stopped || sync.req !== stream || joinedGap(roomId)?.after !== gap.after) return;
      this.tried(sync, "missed", reply, () => void this.askMissed(roomId, sync));
      const missed = reply.ok ? missedSchema.safeParse(reply.value) : null;
      if (!missed?.success) return;
      for (const request of missed.data.requests) this.deps.onMissed?.(roomId, request);
      closeJoinedGap(roomId, missed.data.through);
    }
  }

  // Only a host that sent the opening steps frame can accept these posts.
  sendPlans(roomId: string, changedId?: string): void {
    const sync = this.syncs.get(roomId);
    if (!sync?.plans || sync.link !== "live") return;
    const creds = joinedKey(roomId);
    if (!creds) return;
    for (const { id, threadId } of myRoomBots(roomId)) {
      if (!threadId || (changedId && changedId !== id)) continue;
      const plan = groupPlans(threadId).find(p => p.botId === id);
      if (plan) void this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/steps`, creds.key, JSON.stringify(sharedPlan(plan))).catch(unavailable)
        .then((reply) => this.tried(sync, `plan ${id}`, reply, () => this.sendPlans(roomId, id)));
    }
  }

  inTurn(roomId: string, id: string): boolean {
    const status = this.syncs.get(roomId)?.status;
    return Boolean(status?.turns?.includes(id) || status?.working.some((bot) => bot.id === id));
  }

  /** Tells the host which of this PC's bots answer now, so everyone in the room sees it. */
  botsWorking(roomId: string): void {
    const creds = joinedKey(roomId);
    const sync = this.syncs.get(roomId);
    const stream = sync?.req;
    if (!creds || sync?.link !== "live" || !stream) return;
    const asks: Record<string, string | undefined> = {};
    const working = myRoomBots(roomId).flatMap(({ id }) => {
      const ask = this.deps.botAsk?.(roomId, id);
      if (ask === null || !this.deps.botTurn?.(roomId, id)?.working) return [];
      asks[id] = ask;
      return [id];
    });
    const asked = new Set<string | undefined>();
    const helping = myRoomBots(roomId).flatMap(({ id }) => this.deps.botHelping?.(roomId, id, asked) === undefined ? [] : [id]);
    const held = [...asked].filter((ask) => ask !== undefined);
    const wanted = [...working.map((id) => `${id} ${asks[id] ?? ""}`), ...helping.map((id) => `+${id}`), ...held.map((ask) => `?${ask}`)].join(",");
    const previous = this.statusPosts.get(roomId);
    const queued = sync.statusQueued;
    const isConfirmed = () => {
      const confirmed = sync.statusConfirmed;
      return wanted ? confirmed?.stream === stream && confirmed.working === wanted : !confirmed?.working;
    };
    if (queued === wanted || (!previous && isConfirmed())) return;
    sync.statusQueued = wanted;
    // Each POST replaces this PC's whole working list.
    const next = (previous ?? Promise.resolve()).then(async () => {
      if (sync.stopped || sync.req !== stream || sync.link !== "live" || joinedKey(roomId)?.key !== creds.key) return;
      if (previous && queued === undefined && isConfirmed()) return;
      // The host applies before replying, so a lost reply leaves its list unknown until the next post lands.
      sync.statusConfirmed = { stream, working: "?" };
      const sentWorking = sync.takesHelping ? working : [...working, ...helping];
      const result = await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/status`, creds.key, JSON.stringify({ stream: sync.streamId, working: sentWorking, asks, ...(helping.length ? { helping } : {}), ...(held.length || (helping.length && asked.size) ? { held } : {}) })).catch(unavailable);
      this.tried(sync, "working", result, () => this.botsWorking(roomId));
      const current = this.syncs.get(roomId);
      if (result.ok && current && joinedKey(roomId)?.key === creds.key) current.statusConfirmed = { stream, working: wanted };
    }).catch(() => {}).finally(() => {
      if (this.statusPosts.get(roomId) !== next) return;
      this.statusPosts.delete(roomId);
      sync.statusQueued = undefined;
    });
    this.statusPosts.set(roomId, next);
  }

  /** Tells the host when this PC's bot last moved, after the list that says it is working. */
  private async sendStep(roomId: string, id: string): Promise<void> {
    if (!this.syncs.get(roomId)?.takesSteps) return;
    const key = `${roomId}\n${id}`;
    if (this.stepPosts.has(key)) return void this.stepPosts.set(key, true);
    this.stepPosts.set(key, false);
    try {
      await this.statusPosts.get(roomId);
      const at = this.steps.at(roomId, id);
      const creds = joinedKey(roomId);
      if (at === undefined || !creds || !this.syncs.get(roomId)?.takesSteps) return;
      await this.call(creds.relayHost, "POST", `/room/v1/rooms/${roomId}/status`, creds.key, JSON.stringify({ clock: { id, ago: Math.max(0, Date.now() - at) } }));
    } catch {
      // the next step says it again
    } finally {
      const newer = this.stepPosts.get(key);
      this.stepPosts.delete(key);
      if (newer) void this.sendStep(roomId, id);
    }
  }

  private backoff(tries: number): number {
    const { retryMs = 1_000, maxRetryMs = 60_000 } = this.deps.timing ?? {};
    return Math.min(maxRetryMs, retryMs * 2 ** Math.min(tries, 16));
  }

  private retry(roomId: string, sync: Sync): void {
    sync.req = null;
    if (sync.stopped || sync.timer) return;
    this.setLink(roomId, sync, "offline");
    if (sync.box) {
      sync.box.start();
      void sync.box.sync();
    }
    // the host's next stream says what is still on its way; one that can't be reached brings nothing
    if (sync.tries) this.setComing(sync);
    const wait = this.backoff(sync.tries++);
    sync.timer = setTimeout(() => {
      sync.timer = null;
      void this.connect(roomId, sync);
    }, wait);
    sync.timer.unref();
  }

  /** Only the host's own Wink answers 404: one that is off or asleep is not gone. */
  private noGroup(roomId: string, sync: Sync): void {
    if (sync.stopped || this.gone.has(roomId)) return;
    this.gone.add(roomId);
    this.changed(roomId);
  }

  /** The saved host, and after each failed try the same PC under the next current base. */
  private dialed(saved: string, sync: Sync): string {
    const hosts = [saved, ...movedHosts(saved, this.deps.bases())];
    return hosts[sync.tries % hosts.length]!;
  }

  /** One request at a time per room. False when the room ended or the snapshot could not be had. */
  private snapshot(roomId: string, sync: Sync): Promise<boolean> {
    sync.snapshotting ??= this.loadSnapshot(roomId, sync).finally(() => {
      sync.snapshotting = null;
    });
    return sync.snapshotting;
  }

  private async loadSnapshot(roomId: string, sync: Sync): Promise<boolean> {
    const creds = joinedKey(roomId);
    if (!creds || sync.stopped) return false;
    const host = this.dialed(creds.relayHost, sync);
    const { reply, data } = await this.readPage(roomId, host, creds.key, snapshotSchema);
    if (sync.stopped) return false;
    if (!reply.ok && reply.status === 401) this.end(roomId, creds.key);
    if (!reply.ok && reply.status === 404) this.noGroup(roomId, sync);
    if (!data) return false;
    if (host !== creds.relayHost) {
      moveJoined(roomId, creds.key, host);
      sync.tries = 0;
    }
    addJoinedEntries(roomId, data.entries, data.head);
    sync.box?.final(data.entries);
    endJoinedGap(roomId);
    setJoinedState(roomId, data.state);
    this.startShared(roomId);
    sync.needsSnapshot = false;
    this.changed(roomId);
    this.deps.onCaughtUp?.(roomId);
    return true;
  }

  /** A snapshot first when nothing is held yet, then the stream from the newest seq held. */
  private async connect(roomId: string, sync: Sync): Promise<void> {
    if (sync.stopped) return;
    if ((sync.needsSnapshot || !joinedRoom(roomId)?.state) && !(await this.snapshot(roomId, sync))) return this.retry(roomId, sync);
    const creds = joinedKey(roomId);
    if (!creds || sync.stopped) return;
    const head = joinedCursor(roomId);
    const { silenceMs = 45_000 } = this.deps.timing ?? {};
    const https = this.deps.https ?? {};
    const host = this.dialed(creds.relayHost, sync);
    const proof = this.deps.memberProof?.(host.split(".", 1)[0]!, roomId, joinedRoom(roomId)!.me.id);
    const box = this.deps.boxes && boxProof(this.deps.boxes.dir, host, roomId, joinedRoom(roomId)!.me.id, this.deps.joiner().device);
    const req = request({
      method: "GET",
      protocol: "https:",
      hostname: host,
      servername: host,
      port: https.port ?? 443,
      path: `/room/v1/rooms/${roomId}/stream?after=${head}&with=bots&deleted=${joinedDeletedCount(roomId)}`,
      headers: { host, accept: "text/event-stream", authorization: `Bearer ${creds.key}`, "x-wink-device": this.deps.joiner().device, "x-orbit-room-files": "1", "x-orbit-room-media": "1", "x-orbit-room-many-files": "1", "x-orbit-room-visitors": "1", "x-orbit-room-helping": "1", ...(proof ? { "x-wink-member": proof } : {}), ...(box ? { "x-wink-box": box } : {}) },
      ca: https.ca,
      lookup: https.lookup,
      agent: false,
    });
    const asked = Date.now();
    sync.req = req;
    sync.reacts = false;
    sync.undropped = false;
    sync.told = false;
    let silence: NodeJS.Timeout | null = null;
    const quiet = () => {
      if (silence) clearTimeout(silence);
      silence = setTimeout(() => req.destroy(), silenceMs);
      silence.unref();
    };
    quiet();
    req.on("response", (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        if (res.statusCode === 401) return this.end(roomId, creds.key);
        if (res.statusCode === 404) this.noGroup(roomId, sync);
        req.destroy();
        return;
      }
      if (host !== creds.relayHost) moveJoined(roomId, creds.key, host);
      const boxKey = res.headers["x-wink-box"];
      if (typeof boxKey === "string") sync.box?.start(boxKey);
      sync.tries = 0;
      this.gone.delete(roomId);
      sync.helperNames = res.headers["x-orbit-helper-names"] === "1";
      sync.streamId = res.headers["x-orbit-stream"]?.toString();
      sync.takesSteps = res.headers["x-orbit-bot-steps"] === "1";
      sync.takesLinks = res.headers["x-orbit-bot-links"] === "1";
      sync.takesMissed = res.headers["x-orbit-missed"] === "1";
      sync.takesLineIds = res.headers["x-orbit-room-lines"] === "1";
      sync.takesHelping = res.headers["x-orbit-room-helping"] === "1";
      // The host stamped it, in whole seconds, between the question and now: only a date outside that is another clock.
      const date = Date.parse(res.headers.date ?? ""), here = Date.now();
      if (date - here > (sync.ahead ?? 0) || date + 2_000 - asked < (sync.ahead ?? 0)) sync.ahead = date + 500 - (asked + here) / 2;
      // an older host does not say
      const head = Number(res.headers["x-orbit-room-head"] ?? 0);
      sync.caughtUp = false;
      this.setLink(roomId, sync, "live");
      if (!sync.stopped) void this.nameChanged(roomId);
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        quiet();
        text += chunk;
        let cut: number;
        while ((cut = text.indexOf("\n\n")) >= 0) {
          const block = text.slice(0, cut);
          text = text.slice(cut + 2);
          if (block.startsWith("data: ")) void this.frame(roomId, sync, creds.key, block.slice(6));
        }
        if (!sync.caughtUp && !sync.stopped && !sync.needsSnapshot && joinedHeldThrough(roomId) >= head) {
          sync.caughtUp = true;
          this.deps.onCaughtUp?.(roomId);
        }
        if (text.length > FRAME_BYTES) req.destroy();
      });
      res.on("error", () => {});
    });
    req.on("error", () => {});
    req.on("close", () => {
      if (silence) clearTimeout(silence);
      if (sync.req === req) this.retry(roomId, sync);
    });
    req.end();
  }

  private async frame(roomId: string, sync: Sync, key: string, json: string): Promise<void> {
    if (sync.stopped) return;
    let parsed: z.infer<typeof frameSchema>;
    try {
      const result = frameSchema.safeParse(JSON.parse(json));
      if (!result.success) return;
      parsed = result.data;
    } catch {
      return;
    }
    if (parsed.kind === "entry") {
      if (parsed.coming) (sync.coming ??= new Set()).add(parsed.entry.id);
      // The cursor holds until a reset's snapshot lands, so a restart meanwhile replays from the start.
      if (addJoinedEntries(roomId, [parsed.entry], sync.needsSnapshot ? undefined : parsed.entry.seq)) {
        sync.box?.final([parsed.entry]);
        this.changed(roomId);
        this.alertLine(roomId, parsed.entry);
        // one that lands while a reset's snapshot loads is asked for with the gap
        if (!sync.needsSnapshot || !sync.takesMissed) this.deps.onLine?.(roomId, readable(parsed.entry), !sync.caughtUp);
      }
    } else if (parsed.kind === "state") {
      if (setJoinedState(roomId, parsed.state)) {
        this.startShared(roomId);
        this.deps.onStatus?.();
        this.changed(roomId);
      }
      if (parsed.state.workers && !sync.told) {
        sync.told = true;
        this.tellShares(roomId, sync, parsed.state);
      }
    } else if (parsed.kind === "ownerAsks" || parsed.kind === "questions") {
      if (parsed.offset === 0) sync.partialAsks = "";
      if (sync.partialAsks?.length !== parsed.offset) return;
      sync.partialAsks += parsed.part;
      if (parsed.more) return;
      try {
        const list = JSON.parse(sync.partialAsks);
        if (parsed.kind === "questions") sync.questions = questionsSchema.parse(list);
        else sync.ownerAsks = ownerAsksSchema.parse(list);
      } catch {
        return;
      }
      sync.partialAsks = undefined;
      this.changed(roomId);
    } else if (parsed.kind === "reactions") {
      sync.reacts = true;
      setJoinedReactions(roomId, parsed.lines, parsed.reset);
      this.changed(roomId);
    } else if (parsed.kind === "visitorMarks") {
      setJoinedVisitorMarks(roomId, parsed.lines, parsed.reset);
      this.changed(roomId);
    } else if (parsed.kind === "links") {
      setJoinedLinks(roomId, parsed.lines, parsed.reset);
      this.setComing(sync, parsed.coming);
      this.changed(roomId);
    } else if (parsed.kind === "councils") {
      setJoinedCouncils(roomId, parsed.lines, parsed.reset);
      if (parsed.reset) sync.councils = undefined;
      for (const { id, live } of parsed.lines) {
        if (live) (sync.councils ??= new Map()).set(id, { id, ...live });
        else sync.councils?.delete(id);
      }
      this.changed(roomId);
    } else if (parsed.kind === "deleted") {
      for (const page of this.pages) if (page.roomId === roomId) for (const id of parsed.ids) page.deleted.add(id);
      if (sync.media instanceof Set) for (const id of parsed.ids) sync.media.add(id);
      const reading = sync.ownerRead;
      sync.ownerRead = undefined;
      for (const id of parsed.ids) sync.ownerFiles?.delete(id);
      if (!(await dropJoinedFiles(roomId, parsed.ids).then(() => true, () => false))) sync.undropped = true;
      // A leave or remove can land during the drop, and the count write would put its row back
      if (sync.stopped) return;
      const changed = markJoinedFilesDeleted(roomId, parsed.ids);
      if (parsed.count !== undefined && !sync.undropped) setJoinedDeletedCount(roomId, parsed.count);
      if (changed || reading || sync.ownerFiles) this.changed(roomId);
    } else if (parsed.kind === "stop" || parsed.kind === "stopped") {
      this.deps.onStop?.(roomId, parsed.seq, parsed.until, parsed.by);
    } else if (parsed.kind === "ended") {
      this.end(roomId, key);
    } else if (parsed.kind === "steps") {
      const plan = parsed.plan;
      if (!plan) {
        sync.plans = [];
        this.sendPlans(roomId);
      } else {
        sync.plans = [...(sync.plans ?? []).filter(p => p.botId !== plan.botId), sharedPlan(plan)];
      }
      this.changed(roomId);
    } else if (parsed.kind === "clock") {
      const mine = new Set(myRoomBots(roomId).map((bot) => bot.id));
      for (const { id, ago } of parsed.steps) {
        if (mine.has(id)) continue;
        const at = ago === null ? null : Date.now() - ago;
        if (at === null) sync.clock?.delete(id);
        else (sync.clock ??= new Map()).set(id, at);
        this.deps.onStep?.(roomId, id, at);
      }
    } else if (parsed.kind === "status") {
      if (parsed.offset === undefined) {
        sync.partialHelpers = undefined;
        sync.helpers = parsed.helpers;
      } else {
        if (parsed.offset === 0) sync.partialHelpers = [];
        if (!parsed.helpers?.length || sync.partialHelpers?.length !== parsed.offset) {
          sync.partialHelpers = undefined;
          return;
        }
        sync.partialHelpers.push(...parsed.helpers);
        if (parsed.more) return;
        sync.helpers = sync.partialHelpers;
        sync.partialHelpers = undefined;
      }
      // a start is read once, by the clock it was said on
      const starts = new Map(parsed.working.map(({ id, since }) => {
        const held = sync.starts?.get(id);
        return [id, held?.said === since ? held : { said: since, since: since - (sync.ahead ?? 0) }];
      }));
      sync.starts = starts;
      sync.status = { working: parsed.working.map((bot) => ({ ...bot, since: starts.get(bot.id)!.since })), helping: parsed.helping?.map((bot) => ({ ...bot, since: bot.since - (sync.ahead ?? 0) })), online: parsed.online, askers: parsed.askers, ...(parsed.waiting ? { waiting: parsed.waiting } : {}), ...(parsed.turns ? { turns: parsed.turns } : {}) };
      this.changed(roomId);
      this.deps.onStatus?.();
    } else if (!sync.snapshotting) {
      // Live entries keep arriving on this stream while the snapshot loads; both are deduped by seq.
      sync.needsSnapshot = true;
      sync.media = undefined;
      resetJoined(roomId);
      if (await this.snapshot(roomId, sync)) void this.askMissed(roomId, sync);
      else sync.req?.destroy();
    }
  }
}
