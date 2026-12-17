// A group's current turns come from the status frame. Only a posted bot line can add to its history.
import { roomResponders, type RoomRule } from "../../shared/room-routing";
import { askWhyFits, legacyAskEnd, type AskEnd, type AskFailReason } from "../../shared/ask-end";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import type { ToolStep } from "../../shared/tool-step";
import type { Message } from "@/state/store";
import type { JoinedEntry } from "./team-rooms";

type GroupJobState = "queued" | "working" | "waiting" | "done" | "failed" | "cancelled" | "unreachable";

export interface JobLine {
  id: string;
  at: number;
  /** A bot row the host saved without its bot has id "". */
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  text?: string;
  picture?: boolean;
  file?: string;
  mentionIds?: string[];
  replyToId?: string;
  error?: boolean;
  /** A bot row: the line its turn answered. */
  tie?: string;
  /** Part of a turn whose answer is another row: never an answer of its own. */
  progress?: true;
  end?: AskEnd;
}

export interface JobBot { id: string; name: string; owner?: string; hidden?: boolean; color?: string; mascotStyle?: string | null; avatarUrl?: string | null; avatarCrop?: BotAvatarCrop; portrait?: string }

/** A bot the frame lists as answering now; a newer host says whose ask ("host" or "person:<id>") and its step. */
export interface LiveBot { id: string; since?: number; asker?: string; askId?: string; step?: ToolStep; label?: string }

export interface JobPage {
  lines: readonly JobLine[];
  ids?: readonly string[];
  older?: () => Promise<JobPage>;
}

export interface GroupJobsInput extends JobPage {
  name?: string;
  plans?: readonly import("../../shared/group-steps").GroupPlan[];
  /** A joined bot waiting for a slot needs no answer from the reader. */
  answerable?: ReadonlySet<string>;
  questions?: ReadonlyMap<string, { id: string; at: number; card?: { title: string } }>;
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
export function askEndWhy(end: AskEnd, why: string | undefined, view: Parameters<typeof roomByName>[1]): { stoppedBy?: string | null; failReason?: AskFailReason } {
  if (!why || !askWhyFits(end, why)) return {};
  if (end === "failed") return { failReason: why as AskFailReason };
  const by = roomByName(why, view);
  return by === undefined ? {} : { stoppedBy: by };
}

function roomBotHere(bot: JobBot, { here, me }: Pick<GroupJobsInput, "here" | "me">): boolean {
  return here?.has(bot.id) ?? (me.host ? !bot.owner : bot.owner === me.id);
}

export function roomBotPc(bot: JobBot, room: Pick<GroupJobsInput, "here" | "me" | "people" | "host">): string | null {
  return roomBotHere(bot, room) ? null : bot.owner ? room.people.find(person => person.id === bot.owner)?.name ?? "" : room.host;
}

export function roomBotReachable(bot: JobBot, room: Pick<GroupJobsInput, "here" | "me" | "live" | "online">): boolean {
  return roomBotHere(bot, room) || (room.live !== false && !(bot.owner && room.online && !room.online.includes(bot.owner)));
}

// Older hosts only identify the bot. Leave an ambiguous turn without a target.
function liveTarget({ id, since, asker, askId }: LiveBot, { lines, bots, people, answers }: GroupJobsInput, index: Map<string, number>) {
  if (askId) return askId;
  const addressed = lines.findLast(line => {
    if (line.author.kind === "bot" || (since && line.at > since)) return false;
    if (asker && asker !== (line.author.kind === "host" ? "host" : `person:${line.author.id}`)) return false;
    const quoted = line.replyToId ? index.get(line.replyToId) : undefined;
    const reply = quoted === undefined ? undefined : lines[quoted];
    const responders = roomResponders(line.text ?? "", bots, answers ?? { kind: "mentions" }, reply, line.mentionIds, people);
    return responders.some(bot => bot.id === id) || Boolean(asker && !responders.length && !reply && !line.text?.includes("@"));
  });
  if (addressed && !lines.some(line => line.author.id === id && line.tie === addressed.id && !line.progress)) return addressed.id;
}

export function groupJobs(input: GroupJobsInput): GroupJob[] {
  const { lines, bots, people, host, me, working, queued = [], needs, heard } = input;
  const index = new Map(lines.map((line, at) => [line.id, at]));
  const botOf = new Map(bots.map(bot => [bot.id, bot]));
  const posts = new Map<string, GroupJob>();
  const askerOf = (line: JobLine) => {
    const author = line.author;
    if (author.kind === "bot") return posts.has(line.id) ? posts.get(line.id)?.asker : author.name;
    if (author.kind === "host") return me.host ? null : host || author.name;
    return author.id === me.id ? null : people.find(person => person.id === author.id)?.name ?? author.name;
  };

  // A local error stands in for a turn only until a reply appears.
  const turn = (row: JobLine) => `${row.tie}:${row.author.id}`;
  const published = new Set(lines.filter(row => row.tie && !row.error && !row.progress).map(turn));
  for (const row of lines) {
    if (row.author.kind !== "bot" || row.progress) continue;
    if (row.error && (!row.tie || published.has(turn(row)))) continue;
    const bot = botOf.get(row.author.id) ?? row.author;
    if (!bot.name) continue;
    const at = row.tie ? index.get(row.tie) : undefined;
    posts.set(row.id, {
      id: row.id, botId: bot.id, bot: bot.name, state: row.end ?? "done", since: row.at,
      answerId: row.end ? undefined : row.id, askId: row.tie, asker: at === undefined ? undefined : askerOf(lines[at]!),
    });
  }

  const now: GroupJob[] = [];
  const add = (entry: LiveBot, state: "working" | "queued") => {
    const bot = botOf.get(entry.id);
    if (!bot || now.some(job => job.botId === bot.id)) return;
    const askId = liveTarget(entry, input, index);
    const at = askId ? index.get(askId) : undefined;
    let asker = entry.asker === undefined ? undefined : roomByName(entry.asker, input);
    if (asker === undefined && at !== undefined) asker = askerOf(lines[at]!);
    const job: GroupJob = { id: `live:${bot.id}`, botId: bot.id, bot: bot.name, askId, asker, state, since: entry.since ?? 0 };
    if (needs?.has(bot.id)) job.state = "waiting";
    else if (!roomBotReachable(bot, input)) {
      job.state = "unreachable";
      job.since = Math.max(job.since, heard ?? 0);
    }
    now.push(job);
  };
  for (const entry of working) add(entry, "working");
  for (const id of queued) add({ id }, "queued");
  const history = [...posts.values()].reverse().sort((a, b) => b.since - a.since);
  for (const id of needs ?? []) {
    if (now.some(job => job.botId === id)) continue;
    const latest = history.find(job => job.botId === id && job.answerId);
    if (latest) latest.state = "waiting";
  }
  return [...now, ...history];
}

function content(text?: string, files?: readonly { name: string; type: string }[]) {
  const file = files?.[0];
  return { text, ...(file ? file.type.startsWith("image/") ? { picture: true } : { file: file.name } : {}) };
}

/** A joined PC's log lines: a bot entry answers the line it replies to. */
export const joinedJobLines = (entries: readonly JoinedEntry[]): JobLine[] =>
  entries.map((entry) => {
    const line = { id: entry.id, at: entry.at, author: entry.author, ...content(entry.text, entry.files) };
    if (entry.author.kind !== "bot") return entry.replyToId ? { ...line, replyToId: entry.replyToId } : line;
    const tie = entry.turnRootId ?? entry.replyToId;
    const end = entry.askEnd ?? legacyAskEnd(entry.text, entry.author.name);
    return { ...line, ...(tie ? { tie } : {}), ...(end ? { end } : {}) };
  });

/** The host's thread as log lines. A turn's answer is the row it ended on, or posted to the room; its rows before are progress. */
export function hostJobLines(messages: readonly Message[], hostName: string): JobLine[] {
  const out: JobLine[] = [];
  for (const message of messages) {
    if (message.role === "user" && message.kind === "text" && !message.placeholder) {
      out.push({ id: message.id, at: message.at, author: message.author ?? { kind: "host", id: "host", name: hostName }, text: message.text, mentionIds: message.mentionIds, replyToId: message.replyToId });
      continue;
    }
    if (message.role !== "bot" || message.roomEcho) continue;
    const own = !message.author;
    const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : { kind: "bot" as const, id: "", name: "" });
    if (author.kind !== "bot") continue;
    const ended = Boolean(message.roomEntryId || message.turnEnd);
    const tied = message.turnLineId ?? message.replyToId;
    const tie = tied ? { tie: tied } : {};
    // An interrupted shared ask posts its own end. The partial text has no turn line.
    if (message.stopped && !tied && !ended && !message.askEnd) continue;
    if (message.kind === "activity" && message.tool?.name.startsWith("error:")) {
      out.push({ id: message.id, at: message.at, author, ...tie, error: true, end: "failed" });
      continue;
    }
    if (message.kind === "screen") {
      out.push({ id: message.id, at: message.at, author, ...tie, picture: true, ...(own && !ended && !message.shown ? { progress: true as const } : {}) });
      continue;
    }
    const peerAnswer = message.comm?.peer === "reply" && message.turnLineId && message.turnEnd;
    if (message.kind !== "text" || (!message.text?.trim() && !message.roomFiles?.length) || message.placeholder || message.quick || (message.comm && !peerAnswer) || message.summarized) continue;
    const end = message.askEnd ?? (message.stopped ? "cancelled" : message.roomEntryId ? legacyAskEnd(message.text ?? "", author.name) : undefined);
    out.push({
      id: message.id, at: message.at, author, ...tie, ...content(message.text, message.roomFiles),
      ...(own && author.id && tied && !ended && !end ? { progress: true as const } : {}),
      ...(end ? { end } : {}),
    });
  }
  return out;
}
