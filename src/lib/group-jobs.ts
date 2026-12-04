// A group's bot jobs, read only from what the server did: the status frame names the turns running or queued now,
// and each bot row names the line its turn answered. A person's line never makes a job, and a row with no tie is not one.
import { legacyAskEnd, type AskEnd } from "../../shared/ask-end";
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
}

export interface JobBot { id: string; name: string; owner?: string; hidden?: boolean }

/** A bot the status frame lists; `lineId` is the line its turn answers, when the frame says. */
export interface LiveBot { id: string; since?: number; lineId?: string }

export interface GroupJobsInput {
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
  queued?: readonly LiveBot[];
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
const ENDED: ReadonlySet<GroupJobState> = new Set(["done", "failed", "cancelled"]);

export function groupJobs(input: GroupJobsInput): GroupJob[] {
  const { lines, bots, people, host, me, working, queued = [], online, live = true, needs, heard } = input;
  const here = input.here ?? new Set(bots.filter((bot) => (me.host ? !bot.owner : bot.owner === me.id)).map((bot) => bot.id));
  const index = new Map(lines.map((line, at) => [line.id, at]));
  const botOf = new Map(bots.map((bot) => [bot.id, bot]));
  const nameOf = (author: JobLine["author"]) => author.kind === "host" ? host || author.name : people.find((person) => person.id === author.id)?.name ?? author.name;
  const pcOf = (bot: JobBot) => here.has(bot.id) ? null : bot.owner ? people.find((person) => person.id === bot.owner)?.name ?? "" : host;
  const reachable = (bot: JobBot) => here.has(bot.id) || (live && !(bot.owner && online && !online.includes(bot.owner)));
  const jobs = new Map<string, GroupJob & { line: number }>();
  const rowJob = new Map<string, GroupJob>();
  const newest = new Map<string, GroupJob>();
  // who asked: the asked line's author; a bot's line passes on the asker of the job it is part of
  const askerOf = (line: JobLine) => line.author.kind === "bot" ? rowJob.get(line.id)?.asker ?? line.author.name
    : line.author.kind === "host" ? (me.host ? null : nameOf(line.author)) : line.author.id === me.id ? null : nameOf(line.author);
  const job = (at: number, bot: JobBot, state: GroupJobState) => {
    const ask = lines[at]!;
    return { id: `${ask.id}:${bot.id}`, askId: ask.id, botId: bot.id, bot: bot.name, asker: askerOf(ask), pc: pcOf(bot), state, since: ask.at, line: at };
  };
  lines.forEach((row, at) => {
    const bot = row.author.kind === "bot" ? botOf.get(row.author.id) : undefined;
    const asked = row.tie === undefined ? undefined : index.get(row.tie);
    if (!bot || asked === undefined || asked >= at || row.progress) return;
    const made = jobs.get(`${row.tie}:${bot.id}`) ?? job(asked, bot, "done");
    jobs.set(made.id, made);
    rowJob.set(row.id, made);
    newest.set(bot.id, made);
    // the turn's last row says how it ended
    if (row.end) Object.assign(made, { state: row.end, answerId: undefined, took: undefined });
    else Object.assign(made, { state: "done", answerId: row.id, took: Math.max(0, row.at - made.since) });
  });
  // A frame with no line (a teammate's PC, an older host): the newest person's line sent before the turn began.
  const lineOf = (entry: LiveBot) => {
    if (entry.lineId !== undefined) return index.get(entry.lineId);
    for (let at = lines.length - 1; at >= 0; at--) if (lines[at]!.author.kind !== "bot" && (entry.since === undefined || lines[at]!.at <= entry.since)) return at;
    return undefined;
  };
  const busy = new Set<string>();
  const add = (entry: LiveBot, state: "working" | "queued") => {
    const bot = botOf.get(entry.id);
    const at = lineOf(entry);
    if (!bot || at === undefined || (state === "working" && busy.has(bot.id))) return;
    const made = job(at, bot, state);
    if (jobs.get(made.id)?.state === "working") return;
    busy.add(bot.id);
    if (needs?.has(bot.id)) made.state = "waiting";
    else if (!reachable(bot)) Object.assign(made, { state: "unreachable", since: Math.max(made.since, heard ?? 0) });
    else if (state === "working" && entry.since !== undefined) made.since = entry.since;
    jobs.delete(made.id);
    jobs.set(made.id, made);
  };
  for (const entry of working) add(entry, "working");
  for (const entry of queued) add(entry, "queued");
  // a bot that asked a person something and stopped: its newest turn is the one waiting
  for (const botId of needs ?? []) {
    const last = newest.get(botId);
    if (last?.state === "done" && !busy.has(botId)) last.state = "waiting";
  }
  // newest ask first; of one ask's jobs, the one that started last
  const all = [...jobs.values()].reverse().sort((a, b) => b.line - a.line);
  const active = all.filter((each) => !ENDED.has(each.state));
  const finished = all.filter((each) => ENDED.has(each.state)).slice(0, FINISHED_MAX);
  return [...active, ...finished].map(({ line: _line, ...each }) => each);
}

/** A joined PC's log lines: a bot entry answers the line it replies to. */
export const joinedJobLines = (entries: readonly JoinedEntry[]): JobLine[] =>
  entries.map((entry) => {
    if (entry.author.kind !== "bot") return { id: entry.id, at: entry.at, author: entry.author };
    const tie = entry.turnRootId ?? entry.replyToId;
    const end = entry.askEnd ?? legacyAskEnd(entry.text, entry.author.name);
    return { id: entry.id, at: entry.at, author: entry.author, ...(tie ? { tie } : {}), ...(end ? { end } : {}) };
  });

/** The host's thread as log lines. In a shared group a turn's answer is the row it posted to the room. */
export function hostJobLines(messages: readonly Message[], hostName: string, hosted = false): JobLine[] {
  const out: JobLine[] = [];
  for (const message of messages) {
    if (message.role === "user" && message.kind === "text" && !message.placeholder) {
      out.push({ id: message.id, at: message.at, author: message.author ?? { kind: "host", id: "host", name: hostName } });
      continue;
    }
    if (message.role !== "bot") continue;
    const own = !message.author;
    const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : { kind: "bot" as const, id: "", name: "" });
    if (author.kind !== "bot") continue;
    const posted = Boolean(message.roomEntryId);
    const tied = message.turnLineId ?? message.replyToId;
    const tie = tied ? { tie: tied } : {};
    if (message.kind === "activity" && message.tool?.name.startsWith("error:")) {
      out.push({ id: message.id, at: message.at, author, ...tie, end: "failed" });
      continue;
    }
    const before = out.at(-1);
    if (message.kind === "screen") {
      // a turn's closing picture shows the answer above it
      const closing = hosted ? own && !posted : before?.author.kind === "bot" && before.author.id === author.id;
      out.push({ id: message.id, at: message.at, author, ...tie, ...(closing ? { progress: true as const } : {}) });
      continue;
    }
    if (message.kind !== "text" || !message.text?.trim() || message.quick || message.comm || message.summarized) continue;
    const end = message.askEnd ?? (message.stopped ? "cancelled" : posted ? legacyAskEnd(message.text, author.name) : undefined);
    out.push({
      id: message.id, at: message.at, author, ...tie,
      ...(hosted && own && author.id && !posted && !end ? { progress: true as const } : {}),
      ...(end ? { end } : {}),
    });
  }
  return out;
}
