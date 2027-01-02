// A group's current turns come from the status frame. Only a posted bot line can add to its history.
import { ROOM_LINE_WAKES_MS, roomResponders, type RoomRule } from "../../shared/room-routing";
import { askLimitReset, askWhyFits, isAskFailReason, legacyAskEnd, type AskEnd, type AskFailReason } from "../../shared/ask-end";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import type { RoomModel } from "../../shared/room-model";
import type { ToolStep } from "../../shared/tool-step";
import type { HelperStatus } from "../../shared/helper-job";
import { isVisitor } from "../../shared/visitors";
import type { Message } from "@/state/store";
import type { MediaFile } from "./show-media";
import type { JoinedEntry } from "./team-rooms";

export type GroupJobState = "queued" | "working" | "waiting" | "done" | "failed" | "cancelled" | "unreachable";

/** A picture, a clip or a file, as the Media tab keeps it. */
export type JobFile = Pick<MediaFile, "name" | "src" | "image" | "video" | "retryPicture">;

export interface JobLine {
  id: string;
  at: number;
  /** A bot row the host saved without its bot has id "". */
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  text?: string;
  picture?: boolean;
  file?: string;
  /** What it brought, read only for a row that shows. */
  files?: () => readonly JobFile[];
  mentionIds?: string[];
  responderIds?: string[];
  replyToId?: string;
  error?: boolean;
  /** A bot row: the line its turn answered. */
  tie?: string;
  /** Part of a turn whose answer is another row: never an answer of its own. */
  progress?: true;
  end?: AskEnd;
}

export interface JobBot { id: string; name: string; owner?: string; hidden?: boolean; color?: string; mascotStyle?: string | null; avatarUrl?: string | null; avatarCrop?: BotAvatarCrop; portrait?: string; model?: RoomModel }

/** A bot the frame lists as answering now; a newer host says whose ask ("host" or "person:<id>") and its step. */
interface LiveBot { id: string; since?: number; asker?: string; askId?: string; step?: ToolStep; label?: string }

export interface OfflineJob {
  id: string;
  owner?: string;
  since?: number;
  question?: boolean;
  /** The last line known when the bot was present. */
  through?: string;
  /** Request behind the last update, even if that update is later hidden. */
  round?: string;
  /** When that line was said, to place a later reply once the line is gone. */
  heard?: number;
}

export interface JobPage {
  lines: readonly JobLine[];
  ids?: readonly string[];
  older?: () => Promise<JobPage>;
}

/** A bot's open question or approval. */
export interface JobQuestion { id: string; botId: string; at: number; card?: { title: string; subtitle?: string; askUser?: boolean } }

export interface GroupJobsInput extends JobPage {
  offline?: readonly OfflineJob[];
  helpers?: readonly HelperStatus[];
  name?: string;
  plans?: readonly import("../../shared/group-steps").GroupPlan[];
  /** A joined bot waiting for a slot needs no answer from the reader. */
  answerable?: ReadonlySet<string>;
  questions?: readonly JobQuestion[];
  bots: readonly JobBot[];
  people: ReadonlyArray<{ id: string; name: string }>;
  host: string;
  me: { id: string; host?: boolean };
  /** Bots that run on this PC; by default the host's own, or a teammate's. */
  here?: ReadonlySet<string>;
  /** Bots answering now, from the status frame or this PC's own turns. */
  working: readonly LiveBot[];
  answers?: RoomRule;
  /** Bots the server queued for this group. */
  queued?: readonly string[];
  /** Person ids with the group open; undefined when this PC can't tell. */
  online?: readonly string[];
  /** This PC hears the host; false on a joined PC while the host is offline. */
  live?: boolean;
  /** Bots waiting on a person: an open question or approval. */
  needs?: ReadonlySet<string>;
  /** When this PC last heard the group, for a job it can't reach. */
  heard?: number;
}

/** Read only while Activity is open. */
export type GroupJobsSource = { read: () => GroupJobsInput; onJump: (messageId: string) => void };

export interface GroupJob {
  id: string;
  askId?: string;
  answerId?: string;
  botId: string;
  bot: string;
  /** null: you asked */
  asker?: string | null;
  pc?: string | null;
  nick?: string;
  sessionId?: string;
  state: GroupJobState;
  since: number;
}

/** "host" or "person:<id>" as this PC names them: null is you, undefined someone it can't name. */
export function roomByName(by: string, view: { me?: { id: string; host?: boolean }; host?: string; people?: ReadonlyArray<{ id: string; name: string }>; hostSeats?: readonly string[] }): string | null | undefined {
  const id = by.startsWith("person:") ? by.slice("person:".length) : undefined;
  if (by === "host" || (id && view.hostSeats?.includes(id))) return view.me?.host ? null : view.host || undefined;
  if (!id) return undefined;
  return id === view.me?.id ? null : view.people?.find((person) => person.id === id)?.name || undefined;
}

/** How an ask's end reads, from the fields a newer host sends: who stopped it, or why it failed. */
export function askEndWhy(end: AskEnd, why: string | undefined, view: Parameters<typeof roomByName>[1]): { stoppedBy?: string | null; failReason?: AskFailReason; limitReset?: number | null } {
  if (!why || !askWhyFits(end, why)) return {};
  if (end === "failed") {
    const limitReset = askLimitReset(why);
    if (limitReset !== undefined) return { limitReset };
    return isAskFailReason(why) ? { failReason: why } : {};
  }
  const by = roomByName(why, view);
  return by === undefined ? {} : { stoppedBy: by };
}

const FINISHED_MAX = 20;
export const ENDED: ReadonlySet<GroupJobState> = new Set(["done", "failed", "cancelled"]);

/** A helper's earlier receipt stands against a later one once it ended, or when the later one is no newer. */
export const keepsReceipt = (prior: { state: GroupJobState; at: number }, at: number) => ENDED.has(prior.state) || prior.at >= at;
function roomBotHere(bot: JobBot, { here, me }: Pick<GroupJobsInput, "here" | "me">): boolean {
  return here?.has(bot.id) ?? (me.host ? !bot.owner : bot.owner === me.id);
}

export function roomBotPc(bot: JobBot, room: Pick<GroupJobsInput, "here" | "me" | "people" | "host"> & { hostSeats?: readonly string[] }): string | null {
  if (roomBotHere(bot, room)) return null;
  // the owner's other PCs join under seats that are not in the people list
  if (!bot.owner || room.hostSeats?.includes(bot.owner)) return room.host;
  return room.people.find(person => person.id === bot.owner)?.name ?? "";
}

export function roomBotReachable(bot: JobBot, room: Pick<GroupJobsInput, "here" | "me" | "live" | "online">): boolean {
  return roomBotHere(bot, room) || (room.live !== false && !(bot.owner && room.online && !room.online.includes(bot.owner)));
}

// Older hosts only identify the bot. Leave an ambiguous turn without a target.
function liveTarget({ id, since, asker, askId }: LiveBot, { lines, bots, people, answers }: GroupJobsInput, index: Map<string, number>) {
  if (askId) return askId;
  const addressed = lines.findLast(line => {
    // no bot ever answers a guest
    if (line.author.kind === "bot" || isVisitor(line.author) || (since && line.at > since)) return false;
    if (asker && asker !== (line.author.kind === "host" ? "host" : `person:${line.author.id}`)) return false;
    if (line.responderIds) return line.responderIds.includes(id);
    const quoted = line.replyToId ? index.get(line.replyToId) : undefined;
    const reply = quoted === undefined ? undefined : lines[quoted];
    const responders = roomResponders(line.text ?? "", bots, answers ?? { kind: "mentions" }, reply, line.mentionIds, people);
    return responders.some(bot => bot.id === id) || Boolean(asker && !responders.length && !reply && !line.text?.includes("@"));
  });
  if (addressed && !lines.some(line => line.author.id === id && line.tie === addressed.id && !line.progress)) return addressed.id;
}

/** `ids`: bots whose PC is off, as Members shows them. `waits`: the ones among them a person's line still waits for, once each. */
export interface RoomAway { ids: ReadonlySet<string>; waits: Array<{ id: string; name: string; pc: string }> }

/** What the chat says about bots whose PC is off; undefined when every bot can be reached. `readLines` runs only when one can't and the chat's newest line, `heard`, is recent enough to wait. */
export function roomAway(
  room: Pick<GroupJobsInput, "bots" | "people" | "host" | "me" | "here" | "live" | "online" | "answers" | "heard"> & { hostSeats?: readonly string[] },
  readLines: () => readonly JobLine[],
): RoomAway | undefined {
  const away = room.bots.filter((bot) => !bot.hidden && !roomBotReachable(bot, room));
  if (!away.length) return;
  const ids = new Set(away.map((bot) => bot.id));
  // While the host is out of reach the chat says that instead: which other PC is on can't be told.
  const stale = Date.now() - ROOM_LINE_WAKES_MS;
  if (room.live === false || !room.heard || room.heard < stale) return { ids, waits: [] };
  const input = { ...room, lines: readLines(), working: [] };
  const index = new Map(input.lines.map((line, at) => [line.id, at]));
  const waits = away.flatMap((bot) => {
    const at = index.get(liveTarget({ id: bot.id }, input, index) ?? "");
    if (at === undefined || input.lines[at]!.at < stale) return [];
    return [{ id: bot.id, name: bot.name, pc: roomBotPc(bot, room) ?? "" }];
  });
  return { ids, waits };
}

export function groupJobs(input: GroupJobsInput): GroupJob[] {
  const { lines, bots, people, host, me, working, queued = [], needs, heard } = input;
  const index = new Map(lines.map((line, at) => [line.id, at]));
  const botOf = new Map(bots.map(bot => [bot.id, bot]));
  const posts = new Map<string, GroupJob>();
  const newest = new Map<string, { line: number; job: GroupJob }>();
  const turnLatest = new Map<string, GroupJob>();
  const askerOf = (line: JobLine) => {
    const author = line.author;
    if (author.kind === "bot") return posts.has(line.id) ? posts.get(line.id)?.asker : author.name;
    if (author.kind === "host") return me.host ? null : host || author.name;
    return author.id === me.id ? null : people.find(person => person.id === author.id)?.name ?? author.name;
  };

  // A local error stands in for a turn only until a reply appears.
  const turn = (row: JobLine) => `${row.tie}:${row.author.id}`;
  const published = new Set(lines.filter(row => row.tie && !row.error && !row.progress).map(turn));
  const lastReply = input.offline?.length ? new Map<string, number>() : undefined;
  lines.forEach((row, pos) => {
    if (row.author.kind !== "bot" || row.progress) return;
    if (lastReply && botOf.has(row.author.id) && row.tie) lastReply.set(`${row.tie}:${row.author.id}`, pos);
    if (row.error && (!row.tie || published.has(turn(row)))) return;
    const bot = botOf.get(row.author.id) ?? row.author;
    if (!bot.name) return;
    const at = row.tie ? index.get(row.tie) : undefined;
    const post: GroupJob = {
      id: row.id, botId: bot.id, bot: bot.name, state: row.end ?? "done", since: row.at,
      answerId: row.end ? undefined : row.id, askId: row.tie, asker: at === undefined ? undefined : askerOf(lines[at]!),
    };
    posts.set(row.id, post);
    if (post.askId) turnLatest.set(`${post.botId}:${post.askId}`, post);
    // A late end for an older request must not replace the current question.
    if (botOf.has(row.author.id) && at !== undefined && at < pos && at >= (newest.get(bot.id)?.line ?? -1)) {
      newest.set(bot.id, { line: at, job: post });
    }
  });
  const now: GroupJob[] = [];
  // rows that remember when their own bot was last heard; the room's time says nothing about that PC
  const heardOwn = new Set<GroupJob>();
  const add = (entry: LiveBot, state: "working" | "queued" | "waiting" | "unreachable") => {
    const bot = botOf.get(entry.id);
    if (!bot || now.some(job => job.botId === bot.id)) return;
    const askId = liveTarget(entry, input, index);
    const at = askId ? index.get(askId) : undefined;
    let asker = entry.asker === undefined ? undefined : roomByName(entry.asker, input);
    if (asker === undefined && at !== undefined) asker = askerOf(lines[at]!);
    const job: GroupJob = { id: `live:${bot.id}`, botId: bot.id, bot: bot.name, askId, asker, state, since: entry.since ?? 0 };
    if (state !== "unreachable" && needs?.has(bot.id)) job.state = "waiting";
    now.push(job);
    return job;
  };
  for (const entry of working) add(entry, "working");
  for (const id of queued) add({ id }, "queued");
  const history = [...posts.values()].reverse().sort((a, b) => b.since - a.since);
  // a bot that asked a person something and stopped: its newest uncancelled reply is the one waiting
  for (const botId of needs ?? []) {
    if (now.some((each) => each.botId === botId)) continue;
    const last = history.find(job => job.botId === botId && job.state === "done" && job.answerId
      && (!job.askId || turnLatest.get(`${botId}:${job.askId}`) === job));
    if (last) last.state = "waiting";
    // An open request may be the only loaded evidence. Never turn a cancellation into a waiting row.
    else if (!history.some(job => job.botId === botId)) add({ id: botId }, "waiting");
  }
  for (const lost of input.offline ?? []) {
    const bot = botOf.get(lost.id);
    if (!bot || bot.hidden || bot.owner !== lost.owner || roomBotHere(bot, input)) continue;
    const through = lost.through ? index.get(lost.through) : -1;
    // A line hidden since (a turn's answer covers its notes) or deleted is placed by when it was said.
    const after = (at: number) => through === undefined ? lost.heard === undefined || lines[at]!.at > lost.heard : at > through;
    if (!lost.question) {
      const tail = through === undefined ? undefined : lines[through];
      const round = lost.round ?? tail?.tie ?? lost.through;
      const reply = round ? lastReply?.get(`${round}:${bot.id}`) : undefined;
      if (reply !== undefined && after(reply)) continue;
      // its last update is the last line heard while it was here, not when it started
      const row = add({ ...lost, since: Math.max(lost.since ?? 0, lost.heard ?? 0) }, "unreachable");
      if (row && lost.heard !== undefined) heardOwn.add(row);
      continue;
    }
    // A later answer or cancellation cannot inherit the old question.
    const last = newest.get(bot.id);
    if (!last || last.job.state !== "done" || !last.job.answerId || after(index.get(last.job.answerId)!)) continue;
    const author = lines[last.line]!.author;
    if (author.kind === "person" && author.id !== me.id && !people.some(person => person.id === author.id)) continue;
    if (!now.some(each => each.botId === bot.id)) last.job.state = "unreachable";
  }
  for (const current of [...now, ...history]) {
    if (ENDED.has(current.state)) continue;
    const bot = botOf.get(current.botId);
    if (bot && (current.state === "unreachable" || !roomBotReachable(bot, input))) {
      current.state = "unreachable";
      if (!heardOwn.has(current)) current.since = Math.max(current.since, heard ?? 0);
    }
  }
  return [...now, ...history];
}

function content(text?: string, files?: readonly { name: string; type: string }[]) {
  const file = files?.[0];
  return { text, ...(file ? file.type.startsWith("image/") ? { picture: true } : { file: file.name } : {}) };
}

/** Shared helper receipts without scanning chat history. */
export function helperJobs(input: Pick<GroupJobsInput, "helpers" | "bots" | "people" | "host" | "me" | "here" | "live" | "online">): GroupJob[] {
  if (!input.helpers?.length) return [];
  const bots = new Map(input.bots.filter((bot) => !bot.hidden).map((bot) => [bot.id, bot]));
  const helpers = new Map<string, GroupJob>();
  for (const { id, botId, pc, state, at, nick, sessionId } of input.helpers) {
    const bot = bots.get(botId);
    if (!bot || !id || !pc || !Number.isSafeInteger(at) || at < 0 || at > 8640000000000000) continue;
    const prior = helpers.get(id);
    if (prior && keepsReceipt({ state: prior.state, at: prior.since }, at)) continue;
    const offline = !ENDED.has(state) && !roomBotReachable(bot, input);
    helpers.set(id, { id: `helper:${id}`, botId, bot: bot.name, pc, nick, sessionId, state: offline ? "unreachable" : state, since: at });
  }
  const rows = [...helpers.values()].sort((a, b) => b.since - a.since);
  return [...rows.filter((row) => !ENDED.has(row.state)), ...rows.filter((row) => ENDED.has(row.state)).slice(0, FINISHED_MAX)];
}

/** Only explicit helper receipts can add a finished row to Workers. */
export function workerJobs(input: GroupJobsInput): GroupJob[] {
  const live = groupJobs(input).filter((job) => !ENDED.has(job.state));
  return input.helpers?.length ? [...live, ...helperJobs(input)] : live;
}

/** A joined PC's log lines: a bot entry answers the line it replies to. */
export const joinedJobLines = (entries: readonly JoinedEntry[], files?: (entry: JoinedEntry) => readonly JobFile[]): JobLine[] =>
  entries.map((entry) => {
    const line = { id: entry.id, at: entry.at, author: entry.author, ...content(entry.text, entry.files), files: files && (() => files(entry)) };
    if (entry.author.kind !== "bot") return { ...line, replyToId: entry.replyToId, responderIds: entry.responderIds };
    const tie = entry.turnRootId ?? entry.replyToId;
    const end = entry.askEnd ?? legacyAskEnd(entry.text, entry.author.name);
    return { ...line, ...(tie ? { tie } : {}), ...(end ? { end } : {}), ...(entry.typed === "" ? { progress: true as const } : {}) };
  });

/** The host's thread as log lines. A turn's answer is the row it ended on, or posted to the room; its rows before are progress. */
export function hostJobLines(messages: readonly Message[], hostName: string, files?: (message: Message) => readonly JobFile[]): JobLine[] {
  const out: JobLine[] = [];
  for (const message of messages) {
    const line = hostJobLine(message, hostName);
    if (line) out.push(files ? { ...line, files: () => files(message) } : line);
  }
  return out;
}

/** One host message as a log line; undefined for a message that is none, such as an approval card. */
export function hostJobLine(message: Message, hostName: string): JobLine | undefined {
  if (message.role === "user" && message.kind === "text" && !message.placeholder) {
    return { id: message.id, at: message.at, author: message.author ?? { kind: "host", id: "host", name: hostName }, text: message.text, mentionIds: message.mentionIds, responderIds: message.responderIds, replyToId: message.replyToId };
  }
  if (message.role !== "bot" || message.roomEcho) return;
  const own = !message.author;
  const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : { kind: "bot" as const, id: "", name: "" });
  if (author.kind !== "bot") return;
  const ended = Boolean(message.roomEntryId || message.turnEnd);
  const tied = message.turnLineId ?? message.replyToId;
  const tie = tied ? { tie: tied } : {};
  // An interrupted shared ask posts its own end. The partial text has no turn line.
  if (message.stopped && !tied && !ended && !message.askEnd) return;
  if (message.kind === "activity" && message.tool?.name.startsWith("error:")) return { id: message.id, at: message.at, author, ...tie, error: true, end: "failed" };
  if (message.kind === "screen") return { id: message.id, at: message.at, author, ...tie, text: message.text, picture: true, ...(own && !ended && !message.shown ? { progress: true as const } : {}) };
  const peerAnswer = message.comm?.peer === "reply" && message.turnLineId && message.turnEnd;
  if (message.kind !== "text" || (!message.text?.trim() && !message.roomFiles?.length) || message.placeholder || message.quick || (message.comm && !peerAnswer) || message.summarized) return;
  const end = message.askEnd ?? (message.stopped ? "cancelled" : message.roomEntryId ? legacyAskEnd(message.text ?? "", author.name) : undefined);
  return {
    id: message.id, at: message.at, author, ...tie, ...content(message.text, message.roomFiles),
    ...((own && author.id && tied && !ended && !end) || (!own && message.replySource === "partial_answer") ? { progress: true as const } : {}),
    ...(end ? { end } : {}),
  };
}
