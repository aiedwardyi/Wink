// A group's bot jobs, one per bot a line woke, read from the synced transcript and the live status frame on every PC.
import { legacyAskEnd, type AskEnd } from "../../shared/ask-end";
import { handoffTarget } from "../../shared/bot-chain";
import { roomResponders, type RoomReplyTo, type RoomRule } from "../../shared/room-routing";
import type { Message } from "@/state/store";
import type { JoinedEntry } from "./team-rooms";

export type GroupJobState = "queued" | "working" | "waiting" | "done" | "failed" | "cancelled" | "unreachable";

export interface JobLine {
  id: string;
  at: number;
  /** A bot row the host saved without its bot has id "". */
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  text: string;
  /** A person's quote, or a bot line's ask. */
  replyToId?: string;
  /** A host bot's answer on a joined PC: the line its turn started from. */
  turnRootId?: string;
  files?: number;
  /** Bots picked from the @ menu, which settle same-named bots. */
  picked?: readonly string[];
  /** The bot whose open question this typed line answers. */
  askedBy?: string;
  /** Sent into the bot's running turn, which answers it too. */
  steered?: true;
  /** Part of a turn whose answer is another row: never an answer of its own. */
  progress?: true;
  /** A settled turn's posted row: never a running turn's progress. */
  final?: true;
  end?: AskEnd;
}

export interface JobBot { id: string; name: string; owner?: string; hidden?: boolean }

export interface GroupJobsInput {
  lines: readonly JobLine[];
  bots: readonly JobBot[];
  rule: RoomRule;
  people: ReadonlyArray<{ id: string; name: string }>;
  host: string;
  me: { id: string; host?: boolean };
  /** Bots that run on this PC; by default the host's own, or a teammate's. */
  here?: ReadonlySet<string>;
  /** Bots answering now, from the status frame or this PC's own turns. */
  working: ReadonlyArray<{ id: string; since?: number }>;
  /** Person ids with the group open; undefined when this PC can't tell. */
  online?: readonly string[];
  /** This PC hears the host; false on a joined PC while the host is offline. */
  live?: boolean;
  /** Bots waiting on a person: an open question or approval. */
  needs?: ReadonlySet<string>;
  /** Bots whose last turn on this PC failed. */
  failed?: ReadonlySet<string>;
  /** When this PC last heard the group, for a job it can't reach. */
  heard?: number;
}

/** What a group's view hands the Workers tab; it reads the jobs only while the tab is open. */
export type GroupJobsSource = { read: () => GroupJobsInput; onJump: (messageId: string) => void };

export interface GroupJob {
  id: string;
  askId: string;
  answerId?: string;
  botId: string;
  bot: string;
  /** null: you asked */
  asker: string | null;
  /** null: your PC */
  pc: string | null;
  state: GroupJobState;
  /** Working: when it started; done: how long it took; unreachable: the last update. */
  since: number;
  took?: number;
}

type Job = GroupJob & { at: number; line: number; root: string; ruled: boolean; final?: boolean; riders: Job[]; spawned: Job[] };

const FINISHED_MAX = 20;
const MENTIONS: RoomRule = { kind: "mentions" };
const EVERYONE: RoomRule = { kind: "everyone" };

export function groupJobs(input: GroupJobsInput): GroupJob[] {
  const { lines, bots, rule, people, host, me, working, online, live = true, needs, failed, heard } = input;
  const here = input.here ?? new Set(bots.filter((bot) => (me.host ? !bot.owner : bot.owner === me.id)).map((bot) => bot.id));
  const index = new Map(lines.map((line, at) => [line.id, at]));
  const names = [host, ...people.map((person) => person.name)].filter(Boolean);
  const own = bots.filter((bot) => !bot.owner);
  const nameOf = (author: JobLine["author"]) => author.kind === "host" ? host || author.name : people.find((person) => person.id === author.id)?.name ?? author.name;
  const mine = (author: JobLine["author"]) => author.kind === "host" ? Boolean(me.host) : author.kind === "person" && author.id === me.id;
  const pcOf = (bot: JobBot) => here.has(bot.id) ? null : bot.owner ? people.find((person) => person.id === bot.owner)?.name ?? "" : host;
  const reachable = (bot: JobBot) => here.has(bot.id) || (live && !(bot.owner && online && !online.includes(bot.owner)));
  const busy = new Map(working.map((bot) => [bot.id, bot.since]));
  const jobs: Job[] = [];
  /** Lines Who answers routed, which a bot's answer proves it took. */
  const ruled = new Set<number>();
  const lastRow = new Map<string, number>();
  const lastJob = new Map<string, Job>();
  const pending = new Map<string, string[]>();
  const open = (job: Job) => job.state === "queued";
  const add = (line: JobLine, at: number, bot: JobBot, asker: string | null, root: string, byRule: boolean) => {
    const job: Job = { id: `${line.id}:${bot.id}`, askId: line.id, botId: bot.id, bot: bot.name, asker, pc: pcOf(bot), state: "queued", since: line.at, at: line.at, line: at, root, ruled: byRule, riders: [], spawned: [] };
    jobs.push(job);
    return job;
  };
  // A bot takes its asks in order: one it answered past ended without an answer. Stop leaves no line for a host's ask,
  // while a teammate's ask that ends unanswered always gets one, so it was answered along.
  const passOlder = (queue: readonly Job[], job: Job) => {
    for (const older of queue) {
      if (older.line >= job.line || lines[older.line]!.steered) continue;
      const author = lines[older.line]!.author;
      older.state = author.kind === "person" || author.owner ? "done" : "cancelled";
      older.final = true;
    }
  };
  // A row from before turnLineId: the bot's rows up to the next person's line answer its newest asks.
  const untied = (queue: Job[], at: number, bot: JobBot): Job | undefined => {
    const leads = queue.filter((job) => !lines[job.line]!.steered);
    if (leads.length < 2) return queue[0];
    let more = 0;
    for (let next = at + 1; next < lines.length && lines[next]!.author.kind === "bot"; next++) {
      const row = lines[next]!;
      if (row.author.id === bot.id && !row.progress && !row.end && (row.turnRootId ?? row.replyToId) === undefined) more++;
    }
    return leads[Math.max(0, leads.length - 1 - more)];
  };
  const settle = (job: Job, row: JobLine) => {
    job.final = Boolean(row.final);
    if (row.end) {
      job.state = row.end;
      return;
    }
    job.state = "done";
    job.answerId = row.id;
    job.took = Math.max(0, row.at - job.at);
  };
  // The bot answered this line, so it took it: a lead changed since, or a namesake, never rewrites who ran.
  const claim = (at: number, bot: JobBot): Job | undefined => {
    if (jobs.some((job) => job.line === at && job.botId === bot.id)) return undefined;
    const line = lines[at]!;
    const instead = (job: Job) => job.line === at && open(job) && ((job.ruled && rule.kind === "member") || job.bot === bot.name);
    for (const job of jobs.filter(instead)) jobs.splice(jobs.indexOf(job), 1);
    return add(line, at, bot, mine(line.author) ? null : nameOf(line.author), line.id, ruled.has(at));
  };
  const bind = (row: JobLine, at: number, bot: JobBot): Job | undefined => {
    const tie = row.turnRootId ?? row.replyToId;
    const queue = jobs.filter((job) => job.botId === bot.id && open(job) && job.line < at);
    let job: Job | undefined;
    if (tie !== undefined) {
      const tiedAt = index.get(tie);
      if (tiedAt === undefined) return undefined;
      job = queue.find((each) => each.askId === tie) ?? queue.find((each) => each.root === tie);
      if (job) passOlder(queue, job);
      if (!job && lines[tiedAt]!.author.kind !== "bot") job = claim(tiedAt, bot);
      if (!job) return lastJob.get(bot.id)?.askId === tie ? lastJob.get(bot.id) : undefined;
    } else {
      const after = lastRow.get(bot.id) ?? -1;
      const routed = [...ruled].find((line) => line > after && line < at && !jobs.some((each) => each.line === line && each.botId === bot.id));
      job = untied(queue, at, bot);
      if (job) passOlder(queue, job);
      else if (routed !== undefined) job = claim(routed, bot);
    }
    if (!job) {
      // more of the same answer: its last row is the one to open
      const last = lastJob.get(bot.id);
      if (last?.state === "done" && !row.end) settle(last, row);
      return undefined;
    }
    settle(job, row);
    for (const rider of queue) {
      if (rider === job || rider.line < job.line || !lines[rider.line]!.steered) continue;
      settle(rider, row);
      job.riders.push(rider);
    }
    return job;
  };
  lines.forEach((line, at) => {
    if (line.author.kind !== "bot") {
      const replyTo = replyOf(line, lines, index);
      // a typed answer to a bot's question goes to that bot; a tag still wins
      const asked = line.askedBy === undefined ? undefined : own.find((bot) => bot.id === line.askedBy && !bot.hidden);
      const lineRule: RoomRule = asked ? { kind: "member", botId: asked.id } : rule;
      const woke = roomResponders(line.text, bots, lineRule, replyTo, line.picked, names);
      const tagged = lineRule.kind === "mentions" ? woke : roomResponders(line.text, bots, MENTIONS, replyTo, line.picked, names);
      const byRule = !tagged.length && (lineRule.kind === "everyone" ? woke : roomResponders(line.text, bots, EVERYONE, replyTo, line.picked, names)).length > 0;
      if (byRule) ruled.add(at);
      const asker = mine(line.author) ? null : nameOf(line.author);
      for (const bot of woke) add(line, at, bot, asker, line.id, byRule);
      return;
    }
    const botId = line.author.id || jobs.find((job) => open(job) && job.line < at)?.botId;
    const bot = bots.find((candidate) => candidate.id === botId);
    if (!bot) return;
    if (line.progress) {
      pending.set(bot.id, [...(pending.get(bot.id) ?? []), line.text]);
      return;
    }
    const text = [...(pending.get(bot.id) ?? []), line.text].join("\n\n");
    pending.delete(bot.id);
    const job = bind(line, at, bot) ?? lastJob.get(bot.id);
    lastRow.set(bot.id, at);
    if (job) lastJob.set(bot.id, job);
    if (line.end) return;
    // the handoffs this room dispatches for a settled turn's words
    const target = handoffTarget({ ...line, text, files: Array(line.files ?? 0) }, bots, names);
    // a file post's caption hands off nothing, from any bot
    const woke = bot.owner || line.files
      ? (target ? [target] : [])
      : [...roomResponders(text, own.filter((each) => each !== bot), MENTIONS, null, undefined, names), ...(target?.owner ? [target] : [])];
    for (const next of woke) {
      if (next.hidden || jobs.some((each) => each.line === at && each.botId === next.id)) continue;
      const spawned = add(line, at, next, job ? job.asker : line.author.name, job?.root ?? line.id, false);
      job?.spawned.push(spawned);
    }
  });
  // A busy bot left with nothing open is still on the job its newest row answered.
  for (const botId of busy.keys()) {
    const last = lastJob.get(botId);
    if (!last || last.final || last.state !== "done" || jobs.some((job) => job.botId === botId && open(job))) continue;
    for (const job of [last, ...last.riders]) {
      job.state = "queued";
      delete job.answerId;
      delete job.took;
    }
    const drop = (job: Job): void => {
      jobs.splice(jobs.indexOf(job), 1);
      job.spawned.forEach(drop);
    };
    last.spawned.forEach(drop);
  }
  // A bot's open jobs, oldest first: the first is the one it is on.
  const first = new Set<string>();
  for (const job of jobs) {
    if (!open(job)) continue;
    const bot = bots.find((candidate) => candidate.id === job.botId)!;
    if (first.has(job.botId)) {
      if (!busy.has(job.botId) && !reachable(bot)) Object.assign(job, { state: "unreachable", since: Math.max(job.at, heard ?? 0) });
      continue;
    }
    first.add(job.botId);
    if (needs?.has(job.botId)) job.state = "waiting";
    else if (busy.has(job.botId)) Object.assign(job, { state: "working", since: busy.get(job.botId) ?? job.since });
    else if (failed?.has(job.botId)) job.state = "failed";
    else if (!reachable(bot)) Object.assign(job, { state: "unreachable", since: Math.max(job.at, heard ?? 0) });
  }
  const ended = (job: Job) => job.state === "done" || job.state === "failed" || job.state === "cancelled";
  const active = jobs.filter((job) => !ended(job)).reverse();
  const finished = jobs.filter(ended).reverse().slice(0, FINISHED_MAX);
  return [...active, ...finished].map(({ at: _at, line: _line, root: _root, ruled: _ruled, final: _final, riders: _riders, spawned: _spawned, ...job }) => job);
}

function replyOf(line: JobLine, lines: readonly JobLine[], index: ReadonlyMap<string, number>): RoomReplyTo | null {
  const quoted = line.replyToId === undefined ? undefined : lines[index.get(line.replyToId) ?? -1];
  return quoted ? { author: quoted.author } : null;
}

/** A joined PC's log lines: each bot entry is a settled turn's answer. */
export const joinedJobLines = (entries: readonly JoinedEntry[]): JobLine[] =>
  entries.map((entry) => {
    const end = entry.author.kind === "bot" ? entry.askEnd ?? legacyAskEnd(entry.text, entry.author.name) : undefined;
    return {
      id: entry.id, at: entry.at, author: entry.author, text: entry.text,
      ...(entry.replyToId ? { replyToId: entry.replyToId } : {}),
      ...(entry.turnRootId ? { turnRootId: entry.turnRootId } : {}),
      ...(entry.files?.length ? { files: entry.files.length } : {}),
      ...(entry.author.kind === "bot" ? { final: true as const } : {}),
      ...(end ? { end } : {}),
    };
  });

/** The host's thread as log lines. In a shared group a turn's answer is the row it posted to the room. */
export function hostJobLines(messages: readonly Message[], hostName: string, hosted = false): JobLine[] {
  const out: JobLine[] = [];
  for (const message of messages) {
    if (message.role === "user" && message.kind === "text" && !message.placeholder) {
      const author = message.author ?? { kind: "host" as const, id: "host", name: hostName };
      out.push({ id: message.id, at: message.at, author, text: message.text ?? "", ...(message.replyToId ? { replyToId: message.replyToId } : {}), ...(message.mentionIds?.length ? { picked: message.mentionIds } : {}), ...(message.askedBy ? { askedBy: message.askedBy } : {}), ...(message.steered ? { steered: true as const } : {}) });
      continue;
    }
    if (message.role !== "bot") continue;
    const own = !message.author;
    const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : { kind: "bot" as const, id: "", name: "" });
    if (author.kind !== "bot") continue;
    const posted = Boolean(message.roomEntryId);
    const tie = message.turnLineId ? { turnRootId: message.turnLineId } : {};
    if (message.kind === "activity" && message.tool?.name.startsWith("error:")) {
      out.push({ id: message.id, at: message.at, author, text: "", end: "failed", final: true });
      continue;
    }
    const before = out.at(-1);
    if (message.kind === "screen") {
      // a turn's closing picture shows the answer above it
      const closing = hosted ? own && !posted : before?.author.kind === "bot" && before.author.id === author.id;
      if (author.id) out.push({ id: message.id, at: message.at, author, text: "", ...tie, ...(closing ? { progress: true as const } : {}), ...(posted ? { final: true as const } : {}) });
      continue;
    }
    if (message.kind !== "text" || !message.text?.trim() || message.quick || message.comm || message.summarized) continue;
    const end = message.askEnd ?? (message.stopped ? "cancelled" : posted ? legacyAskEnd(message.text, author.name) : undefined);
    out.push({
      id: message.id, at: message.at, author, text: message.text,
      ...(message.replyToId ? { replyToId: message.replyToId } : {}),
      ...tie,
      ...(message.roomFiles?.length ? { files: message.roomFiles.length } : {}),
      ...(hosted && own && author.id && !posted && !end ? { progress: true as const } : {}),
      ...(posted || end ? { final: true as const } : {}),
      ...(end ? { end } : {}),
    });
  }
  return out;
}
