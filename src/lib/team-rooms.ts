// People-only team rooms: one this PC hosts (a hosted group with no bots), or one it joined elsewhere.
import type { Group, Message, OwnerAsk, RoomJoin, TeamBot } from "@/state/store-types";
import { formatAskReset, readCantWork, type AskEnd } from "../../shared/ask-end";
import { BOTS_PAUSED_LINE } from "../../shared/bot-chain";
import type { LiveCouncil, RoomCouncil } from "../../shared/council";
import type { RoomModel } from "../../shared/room-model";
import type { OwnerAction } from "../../shared/room-owner";
import type { RoomRule } from "../../shared/room-routing";
import type { ToolStep } from "../../shared/tool-step";
import type { VisitorsHere } from "../../shared/visitors";

import { cleanRoomText, roomTextTooLong } from "../../shared/room-routing";

import { fetchResponse, once, request, responseBody } from "./api-request";
import { measurePicture, rememberFile } from "./chat-image";
import { groupPictureRoom } from "../../shared/group-picture";
import { hostRoomBase, isRoomPicture, roomFileUrl } from "./chat-media";
import { ConnectionError } from "./error-text";
import { askEndWhy, type roomByName } from "./group-jobs";
import { activeLocale, t, type LocaleId, type MessageKey, type Translate } from "./i18n";
import { readJoinedRoom } from "./joined-rooms";
import { phoneAccessSignInAccount } from "./phone-access-sign-in";
import { serverWords } from "./server-error-text";
import { relayError } from "./upload-link";

export type RoomFile = NonNullable<Message["roomFiles"]>[number];
export type RoomAuthor = NonNullable<Message["author"]>;

export interface RoomLine {
  id: string;
  entryId?: string;
  at: number;
  author: RoomAuthor;
  text: string;
  files: RoomFile[];
  /** the room's copies of files the line links, by href */
  links?: Message["roomLinks"];
  replyToId?: string;
  reactions?: ReactionMark[];
  visitorMarks?: Message["visitorMarks"];
  /** what several bots answered to this line */
  card?: RoomCouncil;
  message?: Message;
  color?: string;
  portrait?: string;
  mascotStyle?: string;
}

type ReactionMark = NonNullable<Message["reactions"]>[number];

export type TeamRoom = Group & { hosted: { roomId: string } };

/** A bot room always keeps a bot, so a hosted room with none is people-only. */
export const isTeamRoom = (group: Group | undefined): group is TeamRoom => Boolean(group?.hosted && group.memberIds.length === 0);

export const roomPeople = (group: Group) => (group.room && "people" in group.room ? group.room.people : []);
export const roomHost = (group: Group) => (group.room && "people" in group.room ? group.room.host : undefined);
export const roomHostSeats = (group: Group) => (group.room && "people" in group.room ? group.room.hostSeats : undefined);

/** The host's thread with each ask's end line in the host's words: "You stopped this." */
export function hostAskEnds(messages: readonly Message[], group: Group, translate: Translate, locale: LocaleId = activeLocale()): readonly Message[] {
  const told = (message: Message) => message.askWhy || message.text === BOTS_PAUSED_LINE || (message.role === "bot" && message.text && readCantWork(message.text));
  if (!messages.some(told)) return messages;
  const names = { me: { id: "", host: true }, people: roomPeople(group), hostSeats: roomHostSeats(group) };
  return messages.map((message) => {
    if (!told(message) || message.role !== "bot" || !message.text) return message;
    const text = askEndText(message.text, message.from?.name ?? message.author?.name ?? "", message.askEnd, message.askWhy, names, translate, locale);
    return text === message.text ? message : { ...message, text };
  });
}

export const roomMentionPeople = (people: JoinedPerson[], host?: string): JoinedPerson[] => host ? [{ id: "host", name: host }, ...people] : people;

const NO_BOTS: TeamBot[] = [];

export const roomTeamBots = (group: Group) => (group.room && "people" in group.room ? group.room.teamBots ?? NO_BOTS : NO_BOTS);

/** "Pete-Coder · Peter's" for a teammate's bot whose owner is still in the room. */
export const ownerName = (author: RoomAuthor | undefined, people: readonly JoinedPerson[]): string | undefined =>
  author?.kind === "bot" && author.owner ? people.find((person) => person.id === author.owner)?.name : undefined;
const NO_IDS: string[] = [];
/** The bots whose owner shares them with everyone in the group. */
export const roomSharedBots = (group: Group) => (group.room && "people" in group.room ? group.room.shared ?? NO_IDS : NO_IDS);
export const joinedSharedBots = ({ state }: Pick<JoinedView, "state">) => [...(state?.bots ?? []), ...(state?.teamBots ?? [])].flatMap((bot) => (bot.shared ? [bot.id] : []));
const NO_ASKS: OwnerAsk[] = [];
export const roomOwnerAsks = (group: Group) => (group.room && "people" in group.room ? group.room.ownerAsks ?? NO_ASKS : NO_ASKS);
export const roomLessons = (group: Group) => (group.room && "people" in group.room ? group.room.lessons ?? NO_ASKS : NO_ASKS);
export const roomRemoved = (group: Group) => (group.room && "people" in group.room ? group.room.removed ?? [] : []);
/** The pin's preview stops at the cap; the host's room carries the whole line when it is longer. */
export const roomNoticeText = (group: Group) => (group.room && "people" in group.room ? group.room.noticeText : undefined) ?? group.notice?.text;

const NO_JOINS: RoomJoin[] = [];

// One empty list, so a memoized transcript keeps its props.
export const roomJoins = (group: Group) => (group.room && "joins" in group.room ? group.room.joins : NO_JOINS);

export const hostLines = (messages: readonly Message[], bots: readonly TeamBot[] = []): RoomLine[] =>
  messages.flatMap((message) => {
    // A bot's answer row carries `from`, not `author`; it stays once the room is back to no bots.
    const bot = !message.author && message.from;
    const author = bot ? { kind: "bot" as const, id: bot.botId, name: bot.name } : message.author;
    const look = author?.kind === "bot" ? bots.find((candidate) => candidate.id === author.id) : undefined;
    const mascotStyle = look?.mascotStyle;
    return author && message.roomEntryId
      ? [{ id: message.id, entryId: message.roomEntryId, at: message.at, author, text: message.text ?? "", files: message.roomFiles ?? [], links: message.roomLinks, replyToId: message.replyToId, ...(bot ? { color: bot.color } : {}), ...(mascotStyle ? { mascotStyle } : {}), ...(look?.portrait ? { portrait: look.portrait } : {}), message }]
      : [];
  });

type JoinedLink = "connecting" | "live" | "offline";

export interface JoinedPerson {
  id: string;
  name: string;
}

/** `askId` is the line whose turn asked it, `entryId` what the bot wrote with it, else the last line above it. */
export interface RoomQuestion { id: string; botId: string; at: number; text: string; options: string[]; details?: string[]; entryId?: string; askId?: string; /** Asked by a bot of this PC: the answer stays here and the group is not told. */ own?: true }

export interface JoinedView {
  outbox?: Array<{ sendId: string; text: string; at: number; files?: RoomFile[]; failed?: boolean; full?: boolean }>;
  plans?: import("../../shared/group-steps").GroupPlan[];
  roomId: string;
  status: "joined" | "removed" | "left";
  link: JoinedLink | null;
  me: JoinedPerson & { host?: true };
  state: { roomName: string; instructions?: string; removed?: JoinedPerson[]; host: string; me?: { id: string; host?: true; pinned?: boolean; guestLinks?: true }; hostSeats?: string[]; hostPhoto?: string; people: Array<JoinedPerson & { works?: boolean; guestLinks?: true; photo?: string }>; workers?: string[]; answers?: RoomRule; picture?: string; bots?: JoinedBot[]; teamBots?: TeamBot[]; notice?: { entryId: string; by: string; at: number; text?: string }; visitors?: VisitorsHere; joins?: RoomJoin[] } | null;
  deletedFiles?: number;
  unread?: number;
  lastEntry?: JoinedEntry;
  /** False for an older host: no emoji row and no notice pin. */
  canReact?: boolean;
  /** Who may make this PC's bots work since before a bot could be shared: "host" or a person id. */
  works?: string[];
  /** This PC's own bots in the room: the host's id and the local bot's. */
  myBots?: Array<{ id: string; botId: string; working?: boolean; since?: number; waiting?: boolean; error?: "failed" }>;
  syncedBotIds?: string[];
  /** Teammates' questions to my bots that wait for my yes. */
  ownerAsks?: OwnerAsk[];
  /** The open questions of my bots here, and of the host's bots when I am the host on another PC. */
  questions?: RoomQuestion[];
  /** What teammates taught my bots, until I say where it counts. */
  lessons?: OwnerAsk[];
  /** Bot lines in a live handoff, for the strip. */
  botChain?: number;
  /** Other bots answering now, on the host's PC or a teammate's; a newer host says whose ask and the step. */
  working?: Array<{ id: string; since: number; asker?: string; askId?: string; step?: ToolStep }>;
  /** People with the room open now. */
  online?: string[];
  /** Who has something to stop; an older host does not say. */
  askers?: string[];
  /** Host bots waiting on a person's answer or approval. */
  waiting?: string[];
  /** The questions host bots answer now. */
  councils?: LiveCouncil[];
  helpers?: import("../../shared/helper-job").HelperStatus[];
  /** The host answered Leave with 404: the room was deleted. */
  gone?: boolean;
}

export interface JoinedBot {
  portrait?: string;
  /** Its engine and model name; absent from an older host. */
  model?: RoomModel;
  id: string;
  name: string;
  color: string;
  mascotStyle?: string;
  /** Its owner's Share with everyone; absent until used, and from an older host. */
  shared?: boolean;
}

export interface JoinedEntry {
  seq: number;
  id: string;
  at: number;
  author: RoomAuthor;
  text: string;
  typed?: string;
  responderIds?: string[];
  files?: RoomFile[];
  links?: Message["roomLinks"];
  replyToId?: string;
  /** A host bot's answer: the line its turn started from. */
  turnRootId?: string;
  /** An ask's line that ended it without an answer. */
  askEnd?: "failed" | "cancelled";
  /** Beside askEnd, from a newer host: who stopped it, or why it failed. */
  askWhy?: string;
  reactions?: ReactionMark[];
  visitorMarks?: Message["visitorMarks"];
  card?: RoomCouncil;
}

type Names = Parameters<typeof roomByName>[1];

/** "Scout is working on Mina's ask · Running a command": a newer host says whose ask and the step; an older one, neither. */
export function workingLine(name: string, asker: string | null | undefined, step?: ToolStep): string {
  if (asker === undefined) return t("teamRoom.botWorking", { name });
  const on = asker === null ? t("teamRoom.botWorkingOnYours", { name }) : t("teamRoom.botWorkingOn", { name, asker });
  return step ? `${on} · ${t(`activity.${step}`)}` : `${on}…`;
}

/** An ask's end line in this reader's words: who stopped it, or why it failed. An older host sends neither, and its line stands. */
function askEndText(text: string, bot: string, end: AskEnd | undefined, why: string | undefined, names: Names, translate: Translate = t, locale: LocaleId = activeLocale()): string {
  const cant = readCantWork(text);
  if (cant) return translate(cant.onAsk ? "askEnd.onAsk" : "askEnd.notShared", { name: cant.bot, host: cant.host });
  if (!end) return text === BOTS_PAUSED_LINE ? translate("chat.comms.unavailable") : text;
  const { stoppedBy, failReason, limitReset } = askEndWhy(end, why, names);
  if (limitReset !== undefined) {
    return limitReset === null
      ? translate("askEnd.limit", { name: bot })
      : translate("askEnd.limitUntil", { name: bot, time: formatAskReset(limitReset, locale) });
  }
  if (failReason) return translate("askEnd.failedWhy", { name: bot, reason: failReason === "plan-model" ? translate("chat.planModel") : translate(`askEnd.reason.${failReason}`) });
  if (stoppedBy === undefined) return text;
  return stoppedBy === null ? translate("askEnd.youStopped") : translate("askEnd.stoppedBy", { name: stoppedBy });
}

export type JoinedPhase = "connecting" | "live" | "offline" | "removed" | "left";

export const joinedPhase = (view: JoinedView): JoinedPhase =>
  view.status !== "joined" ? view.status : view.link === "live" ? "live" : view.link === "offline" ? "offline" : "connecting";

/** Own marks read as "user", like the bot chat's. */
export const joinedLines = (entries: readonly JoinedEntry[], bots: readonly JoinedBot[] = [], meId?: string, host = false, names: Omit<Names, "me"> = {}, translate: Translate = t, locale: LocaleId = activeLocale()): RoomLine[] =>
  entries.map((entry) => {
    const bot = entry.author.kind === "bot" ? bots.find((candidate) => candidate.id === entry.author.id) : undefined;
    const reactions = entry.reactions?.map((mark) => (mark.by === (host ? "host" : `person:${meId}`) ? { ...mark, by: "user" } : mark));
    const text = entry.author.kind === "bot" ? askEndText(entry.text, entry.author.name, entry.askEnd, entry.askWhy, { ...names, ...(meId ? { me: { id: meId, host } } : {}) }, translate, locale) : entry.text;
    return { id: entry.id, at: entry.at, author: entry.author, text, files: entry.files ?? [], ...(entry.links ? { links: entry.links } : {}), replyToId: entry.replyToId, ...(reactions?.length ? { reactions } : {}), ...(entry.visitorMarks ? { visitorMarks: entry.visitorMarks } : {}), ...(entry.card ? { card: entry.card } : {}), ...(bot?.color ? { color: bot.color } : {}), ...(bot?.mascotStyle ? { mascotStyle: bot.mascotStyle } : {}), ...(bot?.portrait ? { portrait: bot.portrait } : {}) };
  });

/** Reactor names by mark `by`, for chip hovers. */
export function reactionNames(people: readonly JoinedPerson[], host?: string, bots: readonly JoinedBot[] = []): Map<string, string> {
  return new Map([
    ...(host ? [["host", host] as const] : []),
    ...people.map((person) => [`person:${person.id}`, person.name] as const),
    ...bots.map((bot) => [`bot:${bot.id}`, bot.name] as const),
  ]);
}

export function reactInJoinedRoom(roomId: string, entryId: string, emoji: string, on: boolean): Promise<unknown> {
  return request(`${joinedRoomBase(roomId)}/entries/${entryId}/reactions`, { method: "POST", body: JSON.stringify({ emoji, on }) });
}

export function setJoinedNotice(roomId: string, entryId: string | null): Promise<unknown> {
  return request(`${joinedRoomBase(roomId)}/notice`, { method: "POST", body: JSON.stringify({ entryId }) });
}

export function setHostNotice(groupId: string, entryId: string | null): Promise<unknown> {
  return request(`/api/groups/${groupId}`, { method: "PATCH", body: JSON.stringify({ notice: entryId }) });
}

/** Answers that show inside their question's card, by the question's line. A page without the question shows them as plain lines. */
export const foldedLines = (lines: readonly RoomLine[]): ReadonlyMap<string, string> =>
  new Map(lines.flatMap(({ id, card }) => (card?.answers ?? []).flatMap((answer) => (answer.vote.full ? [] : [[answer.id, id] as const]))));

export const roomMessage = (line: RoomLine): Message => line.message ?? ({
  id: line.id, at: line.at, role: "user", kind: "text", text: line.text,
  author: line.author, roomEntryId: line.id, roomFiles: line.files, replyToId: line.replyToId, reactions: line.reactions, visitorMarks: line.visitorMarks,
});

const JOINED = "joined:";

/** The sidebar selection for a joined room. It never matches a bot or group id. */
export const joinedSelection = (roomId: string) => `${JOINED}${roomId}`;

export const joinedRoomIdOf = (selectedId: string): string | null => (selectedId.startsWith(JOINED) ? selectedId.slice(JOINED.length) : null);

const CODE = /^wkr1:[a-z0-9.-]{1,253}:[\w-]{1,64}\.wki_[A-Za-z0-9_-]{43}$/;

export const looksLikeRoomCode = (text: string) => CODE.test(text.trim());

export function joinErrorKey(status: number, error: string, short = false): MessageKey {
  if (error === "room-full") return "teamRoom.full";
  if (status === 403 && error === "removed") return "teamRoom.removed";
  if (status === 429) return "teamRoom.busy";
  if (status === 503) return "teamRoom.unreachable";
  return short ? "teamRoom.badShortCode" : "teamRoom.badCode";
}

export { hostRoomBase, isRoomPicture, roomFileUrl };
export const groupPictureBase = (group: Group) => hostRoomBase(groupPictureRoom(group));
export const joinedRoomBase = (roomId: string) => `/api/joined/rooms/${roomId}`;

export type EditableRoom = JoinedView & { state: NonNullable<JoinedView["state"]> };

export function canEditRoom(room?: JoinedView | null): room is EditableRoom {
  return Boolean(room?.status === "joined" && room.me.host && room.state?.me?.host && room.state.me.id === room.me.id && room.state.removed);
}

export const ownerAction = (roomId: string, change: OwnerAction) =>
  request(`${joinedRoomBase(roomId)}/owner`, { method: "POST", body: JSON.stringify(change) });

export function ownerProblem(cause: unknown): MessageKey {
  const error = serverWords(cause);
  if (error === "this group is working or waiting on you - finish that turn first") return "errors.groupBusy";
  if (error === "this group is working - stop that turn first") return "errors.groupWorking";
  if (error === "room files folder is unavailable") return "teamRoom.folderError";
  return error === "unavailable" || cause instanceof TypeError ? "teamRoom.unreachable" : "errors.request";
}

export async function changeJoinedSend(base: string, sendId: string, text?: string): Promise<boolean> {
  const result = await request(`${base}/outbox/${sendId}`, text === undefined ? { method: "DELETE" } : { method: "PATCH", body: JSON.stringify({ text }) }).catch(() => null);
  await readJoinedRoom(base.split("/").at(-1)!);
  return Boolean(result);
}
/** Where this PC's windows load someone's Settings photo in a room; `photo` is its version. */
export const roomPhotoBase = (roomId: string) => `/api/room-photos/${roomId}`;

export const ROOM_IMAGE_MAX_BYTES = 100 * 1024 ** 2;
export const ROOM_DOCUMENT_MAX_BYTES = 1024 ** 3;

export function createTeamRoom(name: string): Promise<{ group: Group }> {
  return request("/api/groups", { method: "POST", body: JSON.stringify({ name, hosted: true, peopleOnly: true, memberIds: [] }) });
}

/** `groupId` is the room this PC hosts, when its own code was entered. */
type Refused = { status: number; error: string; groupId?: string };

const refused = (status: number, body: any): Refused => ({
  status, error: typeof body?.error === "string" ? body.error : "", ...(typeof body?.groupId === "string" ? { groupId: body.groupId } : {}),
});

/** `short` is the 8-character code (6 if minted before), missing while this PC's relay can't mint one. */
export type RoomInviteCode = { code: string; short?: string };

const shortOf = (body: any) => (typeof body?.short === "string" ? { short: body.short } : {});

/** `joined`: from another of the owner's PCs, which asks the host PC. */
export async function inviteToRoom(roomId: string, joined = false): Promise<RoomInviteCode | Refused> {
  try {
    const res = await fetchResponse(`${(joined ? joinedRoomBase : hostRoomBase)(roomId)}/invites`, { method: "POST" });
    const body = await responseBody(res);
    return res.ok && typeof body?.code === "string" ? { code: body.code, ...shortOf(body) } : refused(res.status, body);
  } catch {
    return { status: 0, error: "" };
  }
}

/** Invite's one tap: turns on the Devices switch, as Settings does. False when this PC has to be set up there first. */
export async function turnOnPhoneAccess(): Promise<boolean> {
  try {
    const res = await fetchResponse("/api/phone-relay", { method: "PUT", body: JSON.stringify({ enabled: true }) });
    if (res.status !== 409) return res.ok;
    const status = await request("/api/phone-relay/status");
    if (status?.joinable !== true) return false;
    if (await phoneAccessSignInAccount(null, () => request("/api/google-account"))) return false;
    return (await fetchResponse("/api/phone-relay/google-enroll", { method: "POST" })).ok;
  } catch {
    return false;
  }
}

export const inviteErrorKey = (status: number): MessageKey => (status === 409 ? "teamRoom.phoneOff" : "errors.request");

/** Invite in a group: the first press shares it, later ones hand back the same code. */
export async function shareGroup(groupId: string): Promise<RoomInviteCode & { group: Group } | Refused> {
  try {
    const res = await fetchResponse(`/api/groups/${groupId}/share`, { method: "POST" });
    const body = await responseBody(res);
    return res.ok && typeof body?.code === "string" && body.group ? { code: body.code, ...shortOf(body), group: body.group } : refused(res.status, body);
  } catch {
    return { status: 0, error: "" };
  }
}

export const typedRoomName = (value: string) => value.normalize("NFC").trim();

/** What joinerName on the PC takes whole. */
export const OWN_NAME_MAX = 36;

/** Why a group can't take `name` as the person's own. */
export const ownNameProblem = (name: string): MessageKey | null =>
  !name ? "teamRoom.nameRequired" : /[@<\r\n]/.test(name) ? "accounts.name.invalidCharacter" : [...name].length > OWN_NAME_MAX ? "groupWizard.nameTooLong" : null;

export const shareErrorKey = ({ status, error }: Refused): MessageKey =>
  error === "phone access is off" ? "teamRoom.phoneOff" : status === 409 ? "teamRoom.shareBusy" : "errors.request";

/** Remove always retires the room code; `barred` when their PC is listed under Let back in. */
export function removeFromRoom(roomId: string, personId: string): Promise<{ ok: true; codeChanged?: true; barred?: true }> {
  return request(`${hostRoomBase(roomId)}/people/${personId}`, { method: "DELETE" });
}

/** Takes away what 1.0.351 gave one person; sharing a bot took its place, so nothing gives it any more. */
export function endCanWork(base: string, personId: string): Promise<unknown> {
  return request(`${base}/people/${personId}/works`, { method: "POST", body: JSON.stringify({ on: false }) });
}

export function setGuestLinks(roomId: string, personId: string, on: boolean): Promise<unknown> {
  return request(`${hostRoomBase(roomId)}/people/${personId}/guest-link`, { method: "POST", body: JSON.stringify({ on }) });
}

export function shareHostBot(roomId: string, botId: string, on: boolean): Promise<{ ok: true }> {
  return request(`${hostRoomBase(roomId)}/bots/${botId}/share`, { method: "POST", body: JSON.stringify({ on }) });
}

export type QuestionReply = { choice: string } | { dismissed: true };
export type OwnerAnswer = "allow" | "share" | "deny" | "everywhere" | "here";

/** `ok` is false when another screen answered first. */
export function answerOwnerAsk(base: string, askId: string, answer: OwnerAnswer): Promise<{ ok: boolean }> {
  return settleQuestion(base, askId, { answer });
}

export function settleQuestion(base: string, id: string, body: QuestionReply | { answer: OwnerAnswer }): Promise<{ ok: boolean }> {
  return request(`${base}/owner-asks/${id}`, { method: "POST", body: JSON.stringify(body) });
}

export function removeTeamBot(roomId: string, botId: string): Promise<{ ok: true }> {
  return request(`${hostRoomBase(roomId)}/bots/${botId}`, { method: "DELETE" });
}

export function addMyBot(roomId: string, botId: string): Promise<unknown> {
  return request(`${joinedRoomBase(roomId)}/bots`, { method: "POST", body: JSON.stringify({ botId }) });
}

export function removeJoinedPerson(roomId: string, personId: string): Promise<unknown> {
  return request(`${joinedRoomBase(roomId)}/people/${personId}`, { method: "DELETE" });
}

export function shareMyBot(roomId: string, id: string, on: boolean): Promise<unknown> {
  return request(`${joinedRoomBase(roomId)}/bots/${id}/share`, { method: "POST", body: JSON.stringify({ on }) });
}

export function removeMyBot(roomId: string, id: string): Promise<unknown> {
  return request(`${joinedRoomBase(roomId)}/bots/${id}`, { method: "DELETE" });
}

export function letBackIn(roomId: string, personId: string): Promise<{ ok: true }> {
  const path = `${hostRoomBase(roomId)}/people/${personId}/back`;
  return once(path, () => request(path, { method: "POST" }));
}

export async function joinRoom(code: string): Promise<{ room: JoinedView } | Refused> {
  try {
    const res = await fetchResponse("/api/joined/join", { method: "POST", body: JSON.stringify({ code: code.trim() }) });
    const body = await responseBody(res);
    return res.ok && body?.room ? { room: body.room } : refused(res.status, body);
  } catch {
    return { status: 503, error: "" };
  }
}

export async function rejoinRoom(roomId: string, code?: string): Promise<{ room: JoinedView } | Refused> {
  try {
    const res = await fetchResponse(`${joinedRoomBase(roomId)}/rejoin`, { method: "POST", ...(code === undefined ? {} : { body: JSON.stringify({ code: code.trim() }) }) });
    const body = await responseBody(res);
    return res.ok && body?.room ? { room: body.room } : refused(res.status, body);
  } catch {
    return { status: 503, error: "" };
  }
}

/** `lost`: no answer came, so the line may be there. `reached`: this PC answers other requests. */
export type RoomProblem = { key: MessageKey; vars?: Record<string, string>; lost?: true; reached?: boolean };

/** Size checks before any byte leaves this PC; the server checks again. */
export function filesProblem(files: readonly Pick<File, "name" | "size" | "type">[]): RoomProblem | null {
  const big = files.find((file) => file.size > (isRoomPicture(file) ? ROOM_IMAGE_MAX_BYTES : ROOM_DOCUMENT_MAX_BYTES));
  return big ? { key: "teamRoom.tooBig", vars: { name: big.name } } : null;
}

export const roomTextProblem = (text: string): RoomProblem | null => (roomTextTooLong(text) ? { key: "teamRoom.tooLong" } : null);

function uploadProblem(status: number, name: string, error?: string): RoomProblem {
  if (status === 413) return { key: "teamRoom.tooBig", vars: { name } };
  if (status === 415) return { key: "teamRoom.fileKinds" };
  if (status === 429) return { key: "teamRoom.tooFast" };
  if (status === 507) return { key: "teamRoom.outOfSpace" };
  if (status === 503 && error === "room files folder is unavailable") return { key: "teamRoom.folderError" };
  return { key: "teamRoom.sendFailed" };
}

/** A group send the room refused over its length or the host's files, in a teammate send's words; null for any other failure. */
export function roomFileRefusal(error: unknown): string | null {
  const { code, status, file } = error as { code?: string; status?: number; file?: string };
  if (code === "ROOM_TEXT") return t("teamRoom.tooLong");
  if (code !== "ROOM_FILE") return null;
  const problem = file === undefined ? { key: "teamRoom.tooMany" as const } : uploadProblem(status ?? 500, file, serverWords(error));
  return t(problem.key, problem.vars);
}

/** A retry skips files the room already took and resends the same uploadId for the rest. */
const uploaded = new WeakMap<File, { base: string; uploadId: string; id?: string }>();

/** Uploads each file, then sends one message. A retry reuses `sendId`, so it never posts twice. */
export async function sendToRoom(base: string, text: string, files: readonly File[], sendId: string, replyToId?: string, mentionIds?: readonly string[], uploads?: { ready?: (ids: string[]) => boolean; fileIds?: string[]; signal?: AbortSignal }, questionId?: string, mentionAt?: number[]): Promise<RoomProblem | null> {
  const ahead = roomTextProblem(text) ?? filesProblem(files);
  if (ahead) return ahead;
  const signal = uploads?.signal;
  try {
    const fileIds: string[] = uploads?.fileIds ?? [];
    for (const file of files) {
      let held = uploaded.get(file);
      if (held?.base !== base) uploaded.set(file, held = { base, uploadId: crypto.randomUUID() });
      if (!held.id) {
        const query = new URLSearchParams({ name: file.name, uploadId: held.uploadId });
        if (base.startsWith("/api/joined/rooms/")) query.set("sendId", sendId);
        const measuring = isRoomPicture(file) ? measurePicture(file) : undefined;
        const res = await fetchResponse(`${base}/files?${query}`, { method: "POST", signal, body: file, headers: { "content-type": "application/octet-stream" } });
        const body = await responseBody(res);
        if (signal && relayError(res.status) && uploadProblem(res.status, file.name, body?.error).key === "teamRoom.sendFailed") throw new ConnectionError();
        if (!res.ok || typeof body?.file?.id !== "string") return uploadProblem(res.status, file.name, body?.error);
        const id: string = body.file.id;
        held.id = id;
        await measuring;
        rememberFile(roomFileUrl(base, { id }, true), file);
      }
      fileIds.push(held.id!);
    }
    if (uploads?.ready && !uploads.ready(fileIds)) return { key: "teamRoom.sendFailed" };
    const res = await fetchResponse(`${base}/send`, { method: "POST", signal, body: JSON.stringify({ text, sendId, ...(replyToId !== undefined ? { replyToId } : {}), ...(fileIds.length ? { fileIds } : {}), ...(mentionIds?.length ? { mentionIds, mentionAt } : {}), ...(questionId === undefined ? {} : { questionId }) }) });
    if (res.ok) {
      if (res.status === 202) void readJoinedRoom(base.split("/").at(-1)!);
      // an older host PC cuts a line and still answers 200
      const kept = (await responseBody(res))?.entry?.text;
      return typeof kept === "string" && kept.length < cleanRoomText(text).length ? { key: "teamRoom.cut" } : null;
    }
    if (signal && fileIds.length && relayError(res.status)) throw new ConnectionError();
    if (res.status === 404) for (const file of files) uploaded.delete(file);
    if (res.status === 409 && questionId !== undefined && (await responseBody(res))?.error === "question already settled") return { key: "serverErrors.questionSettled" };
    return { key: res.status === 429 ? "teamRoom.askLimit" : "teamRoom.sendFailed" };
  } catch {
    if (!signal) return { key: "teamRoom.sendFailed" };
    // a file that can no longer be read throws like a lost link
    const reached = !signal.aborted && await fetchResponse(base).then((res) => res.status < 500, () => false);
    return { key: "teamRoom.sendFailed", lost: true, reached };
  }
}

export function roomPictureUrl(base: string, picture?: string | null): string | undefined {
  if (!picture) return undefined;
  return base.startsWith("/api/joined/") ? `${base}/picture?id=${encodeURIComponent(picture)}` : `${base}/files/${encodeURIComponent(picture)}/preview`;
}
