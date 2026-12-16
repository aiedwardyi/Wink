// A group's bot jobs, read only from what the server did: the frame names the bots running or queued now, one row each,
// and each bot row names the line its turn answered. A person's line never makes a job, and a row with no tie is not one.
import { askWhyFits, legacyAskEnd, type AskEnd, type AskFailReason } from "../../shared/ask-end";
import type { ToolStep } from "../../shared/tool-step";
import type { HelperStatus } from "../../shared/helper-job";
import type { Message } from "@/state/store";
import type { JoinedEntry } from "./team-rooms";

export type GroupJobState = "queued" | "working" | "waiting" | "done" | "failed" | "cancelled" | "unreachable";

export interface JobLine {
  id: string;
  at: number;
  /** A bot row the host saved without its bot has id "". */
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  /** A bot row: the line its turn answered. */
  tie?: string;
  /** Part of a turn whose answer is another row: never an answer of its own. */
  progress?: true;
  end?: AskEnd;
  /** Beside `end`: who stopped it, or why it failed. */
  why?: string;
}

export interface JobBot { id: string; name: string; owner?: string; hidden?: boolean; color?: string; mascotStyle?: string | null; portrait?: string }

/** A bot the frame lists as answering now; a newer host says whose ask ("host" or "person:<id>") and its step. */
interface LiveBot { id: string; since?: number; asker?: string; step?: ToolStep }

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

export interface GroupJobsInput {
  offline?: readonly OfflineJob[];
  helpers?: readonly HelperStatus[];
  lines: readonly JobLine[];
  bots: readonly JobBot[];
  people: ReadonlyArray<{ id: string; name: string }>;
  host: string;
  me: { id: string; host?: boolean };
  /** Bots that run on this PC; by default the host's own, or a teammate's. */
  here?: ReadonlySet<string>;
  /** Bots answering now, from the status frame or this PC's own turns. */
  working: readonly LiveBot[];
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

/** What a group's view hands the Workers tab; it reads the jobs only while the tab is open. */
export type GroupJobsSource = { read: () => GroupJobsInput; onJump: (messageId: string) => void };

export interface GroupJob {
  id: string;
  /** Absent on a live row: it names no ask. */
  askId?: string;
  answerId?: string;
  botId: string;
  bot: string;
  /** null: you asked */
  asker?: string | null;
  /** null: your PC */
  pc: string | null;
  state: GroupJobState;
  /** Working: when it started; done: how long it took; unreachable: the last update. */
  since: number;
  took?: number;
  /** Working: the step it is on. */
  step?: ToolStep;
  /** Cancelled: who pressed Stop; null is you. */
  stoppedBy?: string | null;
  /** Failed: why, when the host could tell. */
  failReason?: AskFailReason;
}

/** "host" or "person:<id>" as this PC names them: null is you, undefined someone it can't name. */
export function roomByName(by: string, view: { me?: { id: string; host?: boolean }; host?: string; people?: ReadonlyArray<{ id: string; name: string }>; hostSeats?: readonly string[] }): string | null | undefined {
  const id = by.startsWith("person:") ? by.slice("person:".length) : undefined;
  if (by === "host" || (id && view.hostSeats?.includes(id))) return view.me?.host ? null : view.host || undefined;
  if (!id) return undefined;
  return id === view.me?.id ? null : view.people?.find((person) => person.id === id)?.name || undefined;
}

/** How an ask's end reads, from the fields a newer host sends: who stopped it, or why it failed. */
export function askEndWhy(end: AskEnd, why: string | undefined, view: Parameters<typeof roomByName>[1]): Pick<GroupJob, "stoppedBy" | "failReason"> {
  if (!why || !askWhyFits(end, why)) return {};
  if (end === "failed") return { failReason: why as AskFailReason };
  const by = roomByName(why, view);
  return by === undefined ? {} : { stoppedBy: by };
}

const FINISHED_MAX = 20;
const ENDED: ReadonlySet<GroupJobState> = new Set(["done", "failed", "cancelled"]);

/** A helper's earlier receipt stands against a later one once it ended, or when the later one is no newer. */
export const keepsReceipt = (prior: { state: GroupJobState; at: number }, at: number) => ENDED.has(prior.state) || prior.at >= at;

function roomBotHere(bot: JobBot, { here, me }: Pick<GroupJobsInput, "here" | "me">): boolean {
  return here?.has(bot.id) ?? (me.host ? !bot.owner : bot.owner === me.id);
}

export function roomBotPc(bot: JobBot, room: Pick<GroupJobsInput, "here" | "me" | "people" | "host">): string | null {
  return roomBotHere(bot, room) ? null : bot.owner ? room.people.find(person => person.id === bot.owner)?.name ?? "" : room.host;
}

export function roomBotReachable(bot: JobBot, room: Pick<GroupJobsInput, "here" | "me" | "live" | "online">): boolean {
  return roomBotHere(bot, room) || (room.live !== false && !(bot.owner && room.online && !room.online.includes(bot.owner)));
}

export function groupJobs(input: GroupJobsInput): GroupJob[] {
  const { lines, bots, people, host, me, working, queued = [], needs, heard } = input;
  const index = new Map(lines.map((line, at) => [line.id, at]));
  const botOf = new Map(bots.map((bot) => [bot.id, bot]));
  const nameOf = (author: JobLine["author"]) => author.kind === "host" ? host || author.name : people.find((person) => person.id === author.id)?.name ?? author.name;
  const jobs = new Map<string, GroupJob & { askId: string; line: number }>();
  const rowJob = new Map<string, GroupJob>();
  const newest = new Map<string, GroupJob & { line: number }>();
  // who asked: the asked line's author; a bot's line passes on the asker of the job it is part of
  const askerOf = (line: JobLine) => line.author.kind === "bot" ? rowJob.get(line.id)?.asker ?? line.author.name
    : line.author.kind === "host" ? (me.host ? null : nameOf(line.author)) : line.author.id === me.id ? null : nameOf(line.author);
  const job = (at: number, bot: JobBot, state: GroupJobState) => {
    const ask = lines[at]!;
    return { id: `${ask.id}:${bot.id}`, askId: ask.id, botId: bot.id, bot: bot.name, asker: askerOf(ask), pc: roomBotPc(bot, input), state, since: ask.at, line: at };
  };
  const lastReply = input.offline?.length ? new Map<string, number>() : undefined;
  lines.forEach((row, at) => {
    const bot = row.author.kind === "bot" ? botOf.get(row.author.id) : undefined;
    if (lastReply && bot && !row.progress && row.tie) lastReply.set(`${row.tie}:${bot.id}`, at);
    const asked = row.tie === undefined ? undefined : index.get(row.tie);
    if (!bot || asked === undefined || asked >= at || row.progress) return;
    const made = jobs.get(`${row.tie}:${bot.id}`) ?? job(asked, bot, "done");
    jobs.set(made.id, made);
    rowJob.set(row.id, made);
    // A late end for an older request must not replace the current question.
    if (asked > (newest.get(bot.id)?.line ?? -1)) newest.set(bot.id, made);
    // the turn's last row says how it ended
    const ended = { stoppedBy: undefined, failReason: undefined };
    if (row.end) Object.assign(made, ended, { state: row.end, answerId: undefined, took: undefined, ...askEndWhy(row.end, row.why, { me, host, people }) });
    else Object.assign(made, ended, { state: "done", answerId: row.id, took: Math.max(0, row.at - made.since) });
  });
  const now: GroupJob[] = [];
  // rows that remember when their own bot was last heard; the room's time says nothing about that PC
  const heardOwn = new Set<GroupJob>();
  const add = (entry: LiveBot, state: "working" | "queued" | "waiting" | "unreachable") => {
    const bot = botOf.get(entry.id);
    if (!bot || now.some((each) => each.botId === bot.id)) return;
    const asker = entry.asker === undefined ? undefined : roomByName(entry.asker, { me, host, people });
    const made: GroupJob = { id: `live:${bot.id}`, botId: bot.id, bot: bot.name, ...(asker === undefined ? {} : { asker }), pc: roomBotPc(bot, input), state, since: entry.since ?? 0, ...(entry.step ? { step: entry.step } : {}) };
    if (state !== "unreachable" && needs?.has(bot.id)) made.state = "waiting";
    now.push(made);
    return made;
  };
  for (const entry of working) add(entry, "working");
  for (const id of queued) add({ id }, "queued");
  // a bot that asked a person something and stopped: its newest turn is the one waiting
  for (const botId of needs ?? []) {
    const last = newest.get(botId);
    if (last?.state === "done" && !now.some((each) => each.botId === botId)) last.state = "waiting";
    // An open request may be the only loaded evidence. Never turn a cancellation into a waiting row.
    if (!last) add({ id: botId }, "waiting");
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
    if (last?.state !== "done" || !last.answerId || after(index.get(last.answerId)!)) continue;
    const author = lines[last.line]!.author;
    if (author.kind === "person" && author.id !== me.id && !people.some(person => person.id === author.id)) continue;
    if (!now.some(each => each.botId === bot.id)) last.state = "unreachable";
  }
  // newest ask first; of one ask's jobs, the one that started last
  const all = [...jobs.values()].reverse().sort((a, b) => b.line - a.line);
  const active = all.filter((each) => !ENDED.has(each.state));
  for (const current of [...now, ...active]) {
    const bot = botOf.get(current.botId);
    if (bot && (current.state === "unreachable" || !roomBotReachable(bot, input))) {
      current.state = "unreachable";
      if (!heardOwn.has(current)) current.since = Math.max(current.since, heard ?? 0);
    }
  }
  const finished = all.filter((each) => ENDED.has(each.state)).slice(0, FINISHED_MAX);
  return [...now, ...[...active, ...finished].map(({ line: _line, ...each }) => each)];
}

/** Only explicit helper receipts can add a finished row to Workers. */
export function workerJobs(input: GroupJobsInput): GroupJob[] {
  const live = groupJobs(input).filter((job) => !ENDED.has(job.state));
  if (!input.helpers?.length) return live;
  const bots = new Map(input.bots.filter((bot) => !bot.hidden).map((bot) => [bot.id, bot]));
  const helpers = new Map<string, GroupJob>();
  for (const { id, botId, pc, state, at } of input.helpers) {
    const bot = bots.get(botId);
    if (!bot || !id || !pc || !Number.isSafeInteger(at) || at < 0 || at > 8640000000000000) continue;
    const prior = helpers.get(id);
    if (prior && keepsReceipt({ state: prior.state, at: prior.since }, at)) continue;
    const offline = !ENDED.has(state) && !roomBotReachable(bot, input);
    helpers.set(id, { id: `helper:${id}`, botId, bot: bot.name, pc, state: offline ? "unreachable" : state, since: at });
  }
  const rows = [...helpers.values()].sort((a, b) => b.since - a.since);
  return [...live, ...rows.filter((row) => !ENDED.has(row.state)), ...rows.filter((row) => ENDED.has(row.state)).slice(0, FINISHED_MAX)];
}

/** A joined PC's log lines: a bot entry answers the line it replies to. */
export const joinedJobLines = (entries: readonly JoinedEntry[]): JobLine[] =>
  entries.map((entry) => {
    if (entry.author.kind !== "bot") return { id: entry.id, at: entry.at, author: entry.author };
    const tie = entry.turnRootId ?? entry.replyToId;
    const end = entry.askEnd ?? legacyAskEnd(entry.text, entry.author.name);
    return { id: entry.id, at: entry.at, author: entry.author, ...(tie ? { tie } : {}), ...(end ? { end } : {}), ...(entry.askEnd && entry.askWhy ? { why: entry.askWhy } : {}) };
  });

/** The host's thread as log lines. A turn's answer is the row it ended on, or posted to the room; its rows before are progress. */
export function hostJobLines(messages: readonly Message[], hostName: string): JobLine[] {
  const out: JobLine[] = [];
  for (const message of messages) {
    const line = hostJobLine(message, hostName);
    if (line) out.push(line);
  }
  return out;
}

/** One host message as a log line; undefined for a message that is none, such as an approval card. */
export function hostJobLine(message: Message, hostName: string): JobLine | undefined {
  if (message.role === "user" && message.kind === "text" && !message.placeholder) {
    return { id: message.id, at: message.at, author: message.author ?? { kind: "host", id: "host", name: hostName } };
  }
  if (message.role !== "bot") return;
  const own = !message.author;
  const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : { kind: "bot" as const, id: "", name: "" });
  if (author.kind !== "bot") return;
  const ended = Boolean(message.roomEntryId || message.turnEnd);
  const tied = message.turnLineId ?? message.replyToId;
  const tie = tied ? { tie: tied } : {};
  if (message.kind === "activity" && message.tool?.name.startsWith("error:")) return { id: message.id, at: message.at, author, ...tie, end: "failed" };
  if (message.kind === "screen") return { id: message.id, at: message.at, author, ...tie, ...(own && !ended ? { progress: true as const } : {}) };
  const peerAnswer = message.comm?.peer === "reply" && message.turnLineId && message.turnEnd;
  if (message.kind !== "text" || !message.text?.trim() || message.quick || (message.comm && !peerAnswer) || message.summarized) return;
  const end = message.askEnd ?? (message.stopped ? "cancelled" : message.roomEntryId ? legacyAskEnd(message.text, author.name) : undefined);
  return {
    id: message.id, at: message.at, author, ...tie,
    ...(own && author.id && !ended && !end ? { progress: true as const } : {}),
    ...(end ? { end } : {}),
    ...(message.askEnd && message.askWhy ? { why: message.askWhy } : {}),
  };
}
