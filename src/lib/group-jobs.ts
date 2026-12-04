// A group's bot jobs, one per bot a line woke, read from the synced transcript and the live status frame on every PC.
import { botLineResponder, roomResponders, type RoomReplyTo, type RoomRule } from "../../shared/room-routing";
import type { Message } from "@/state/store";
import type { JoinedEntry } from "./team-rooms";

export type GroupJobState = "queued" | "working" | "waiting" | "done" | "failed" | "unreachable";

export interface JobLine {
  id: string;
  at: number;
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  text: string;
  /** A person's quote, or a bot line's ask. */
  replyToId?: string;
  /** A bot line's turn root on the host's log. */
  turnRootId?: string;
  /** The bot's turn ended on an error. */
  failed?: true;
}

export interface JobBot { id: string; name: string; owner?: string; hidden?: boolean }

export interface GroupJobsInput {
  lines: readonly JobLine[];
  bots: readonly JobBot[];
  rule: RoomRule;
  people: ReadonlyArray<{ id: string; name: string }>;
  host: string;
  me: { id: string; host?: boolean };
  /** Bots answering now, from the status frame or this PC's own turns. */
  working: ReadonlyArray<{ id: string; since?: number }>;
  /** Person ids with the group open; empty from a host that does not say. */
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

const FINISHED_MAX = 20;

export function groupJobs(input: GroupJobsInput): GroupJob[] {
  const { lines, bots, rule, people, host, me, working, online = [], live = true, needs, failed, heard } = input;
  const index = new Map(lines.map((line, at) => [line.id, at]));
  const names = [host, ...people.map((person) => person.name)].filter(Boolean);
  const nameOf = (author: JobLine["author"]) => author.kind === "host" ? host || author.name : people.find((person) => person.id === author.id)?.name ?? author.name;
  const mine = (author: JobLine["author"]) => author.kind === "host" ? Boolean(me.host) : author.kind === "person" && author.id === me.id;
  const ownerMine = (bot: JobBot) => bot.owner ? !me.host && bot.owner === me.id : Boolean(me.host);
  const ownerName = (bot: JobBot) => bot.owner ? people.find((person) => person.id === bot.owner)?.name ?? "" : host;
  const reachable = (bot: JobBot) => ownerMine(bot) || (live && !(bot.owner && online.length && !online.includes(bot.owner)));
  const busy = new Map(working.map((bot) => [bot.id, bot.since]));
  const asked = new Map<string, string | null>();
  const jobs: Array<GroupJob & { at: number }> = [];
  lines.forEach((line, at) => {
    const woke = line.author.kind === "bot"
      ? [botLineResponder(line.text, bots, names, line.author.id)].filter((bot): bot is JobBot => Boolean(bot && !bot.hidden))
      : roomResponders(line.text, bots, rule, replyOf(line, lines, index), undefined, names);
    if (!woke.length) return;
    const root = line.author.kind === "bot" ? rootOf(line, lines, index) : undefined;
    const asker = line.author.kind !== "bot" ? (mine(line.author) ? null : nameOf(line.author)) : root !== undefined && asked.has(root) ? asked.get(root)! : line.author.name;
    asked.set(line.id, asker);
    for (const bot of woke) {
      const outcome = outcomeOf(lines, index, at, bot.id);
      const base = { id: `${line.id}:${bot.id}`, askId: line.id, botId: bot.id, bot: bot.name, asker, pc: ownerMine(bot) ? null : ownerName(bot), at: line.at };
      // A busy bot's answer to an older ask leaves this one waiting; an idle one's answered it too, as one turn answers queued asks.
      const settled = outcome && !(outcome.tied === "earlier" && busy.has(bot.id));
      if (settled && outcome.line.failed) jobs.push({ ...base, state: "failed", since: line.at });
      else if (settled) jobs.push({ ...base, state: "done", ...(outcome.tied === "later" ? {} : { answerId: outcome.line.id }), since: line.at, took: Math.max(0, outcome.line.at - line.at) });
      else jobs.push({ ...base, state: "queued", since: line.at });
    }
  });
  // A bot's open jobs, oldest first: the first is the one it is on.
  const first = new Set<string>();
  for (const job of jobs) {
    if (job.state !== "queued" || first.has(job.botId)) continue;
    first.add(job.botId);
    const bot = bots.find((candidate) => candidate.id === job.botId)!;
    if (needs?.has(job.botId)) job.state = "waiting";
    else if (busy.has(job.botId)) { job.state = "working"; job.since = busy.get(job.botId) ?? job.since; }
    else if (failed?.has(job.botId)) job.state = "failed";
    else if (!reachable(bot)) { job.state = "unreachable"; job.since = Math.max(job.at, heard ?? 0); }
  }
  for (const job of jobs) {
    const bot = bots.find((candidate) => candidate.id === job.botId)!;
    if (job.state === "queued" && !busy.has(job.botId) && !reachable(bot)) { job.state = "unreachable"; job.since = Math.max(job.at, heard ?? 0); }
  }
  const open = jobs.filter((job) => job.state !== "done" && job.state !== "failed").reverse();
  const finished = jobs.filter((job) => job.state === "done" || job.state === "failed").reverse().slice(0, FINISHED_MAX);
  return [...open, ...finished].map(({ at: _at, ...job }) => job);
}

function replyOf(line: JobLine, lines: readonly JobLine[], index: ReadonlyMap<string, number>): RoomReplyTo | null {
  const quoted = line.replyToId === undefined ? undefined : lines[index.get(line.replyToId) ?? -1];
  return quoted ? { author: quoted.author } : null;
}

/** The person's line a bot line answers, through the chain of bot lines. */
function rootOf(line: JobLine, lines: readonly JobLine[], index: ReadonlyMap<string, number>): string | undefined {
  let at = index.get(line.id)!;
  for (let hops = 0; hops < lines.length; hops++) {
    const current = lines[at]!;
    if (current.author.kind !== "bot") return current.id;
    const parent = current.turnRootId ?? current.replyToId;
    const next = parent === undefined ? undefined : index.get(parent);
    if (next === undefined || next >= at) return parent;
    at = next;
  }
  return undefined;
}

/** The bot's first line after the ask, its answer or its error, and whether the log ties it to another ask. */
function outcomeOf(lines: readonly JobLine[], index: ReadonlyMap<string, number>, at: number, botId: string): { line: JobLine; tied?: "earlier" | "later" } | undefined {
  const ask = lines[at]!.id;
  let found: { line: JobLine; tied?: "earlier" | "later" } | undefined;
  for (let next = at + 1; next < lines.length; next++) {
    const line = lines[next]!;
    if (line.author.kind !== "bot" || line.author.id !== botId) continue;
    const tied = line.turnRootId ?? line.replyToId;
    if (tied === ask) return { line };
    if (found) continue;
    const tiedAt = tied === undefined ? undefined : index.get(tied);
    found = { line, ...(tiedAt === undefined ? {} : { tied: tiedAt < at ? "earlier" as const : "later" as const }) };
  }
  return found;
}

/** A joined PC's log lines. */
export const joinedJobLines = (entries: readonly JoinedEntry[]): JobLine[] =>
  entries.map((entry) => ({ id: entry.id, at: entry.at, author: entry.author, text: entry.text, ...(entry.replyToId ? { replyToId: entry.replyToId } : {}), ...(entry.turnRootId ? { turnRootId: entry.turnRootId } : {}) }));

/** The host's thread as log lines: what people said, each bot's words and its errors. */
export function hostJobLines(messages: readonly Message[], hostName: string): JobLine[] {
  return messages.flatMap((message): JobLine[] => {
    if (message.role === "user" && message.kind === "text" && !message.placeholder) {
      const author = message.author ?? { kind: "host" as const, id: "host", name: hostName };
      return [{ id: message.id, at: message.at, author, text: message.text ?? "", ...(message.replyToId ? { replyToId: message.replyToId } : {}) }];
    }
    if (message.role !== "bot") return [];
    const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : undefined);
    if (author?.kind !== "bot") return [];
    if (message.kind === "activity" && message.tool?.name.startsWith("error:")) return [{ id: message.id, at: message.at, author, text: "", failed: true }];
    if (message.kind !== "text" || !message.text?.trim() || message.quick || message.comm || message.summarized) return [];
    return [{ id: message.id, at: message.at, author, text: message.text, ...(message.replyToId ? { replyToId: message.replyToId } : {}) }];
  });
}
