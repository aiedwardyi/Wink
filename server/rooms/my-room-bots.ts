// This PC's own bots in rooms it joined. Anyone in the room wakes them by @name
// or a reply to their line, and a room bot by @name; it works here in one hidden
// task per room and its answer goes back through the door under its room name.
import { readFile } from "node:fs/promises";

import { askEndLine, askLimitLine, askLimitWhy, cantWorkLine, legacyAskEnd, restartLine, type AskEnd, type AskLimit, type AskWhy } from "../../shared/ask-end.ts";
import { answerParts, botChain, CHAIN_LINES, handoffTargets, lineWakes, republishWhenLapsed, tagsAgain, tookHandoff, type ChainLapses } from "../../shared/bot-chain.ts";
import { hostBotWorks } from "../../shared/bot-sharing.ts";
import { diesAtRestart, fromMember, oneLineName } from "../../shared/room-routing.ts";
import { isVisitor } from "../../shared/visitors.ts";
import { validateBotCwdAsync } from "../bot-cwd.ts";
import type { LessonTurn } from "../group-lessons.ts";
import { ownerSaidYesLine, type OwnerAsk } from "../owner-search.ts";
import { threadPanes } from "../pane-owners.ts";
import { choseSilence, failedRow } from "../quiet-turn.ts";
import { asIs, inert, PromptText } from "../replies.ts";
import type { RoomLimitNext } from "../room-limit.ts";
import type { Message } from "../store.ts";
import { joinedGuestsRead } from "../turn-audience.ts";
import { hearsAtWork, hearsStarted, meetsAtWork, roomAtWork } from "./at-work.ts";
import type { GuestClient, JoinedLink, PostedLines } from "./guest-client.ts";
import { dropMyBotJob, dropMyYes, holdMyBotAsk, joinedBotReplies, joinedEntries, joinedEntry, joinedLinks, joinedRoom, joinedRooms, joinedSpoken, joinedStops, joinedTeamEntries, joinedVisitorLine, joinedWorks, keepMyBotJob, myAnswerWaits, myBotAsks, myBotJobLines, myBotJobs, myRoomBots, myYeses, sentLine, setMyRoomBotTurn, stopJoinedRoom, threadRoom, type JoinedEntry, type JoinedFile, type JoinedRoom, type JoinedState, type MyRoomBot } from "./joined.ts";
import { joinedBotShared, memberLineMay, memberLineWorks } from "./member-access.ts";
import { collabLine, handoffText, LINKED_FILES_LINE, REACH_LINE, rowsForOthers } from "./multiplayer.ts";
import { FILES_LINE, missingFiles } from "./shared-links.ts";
import { aboutGuest, chainHalted, membersBegan, passedByOwn, roomTurnRoot, type RoomStop } from "./turn-root.ts";
import { guestsNote, quotedGuest } from "./visitor-prompt.ts";
import { WINDOW_CHARS, WINDOW_ENTRIES } from "./windows.ts";

export type MyBotTurn = { working?: boolean; since?: number; waiting?: boolean; error?: "failed" };

export interface MyRoomBotDeps {
  client: Pick<GuestClient, "botSend" | "botPicture" | "file">;
  bot(botId: string): { id: string; name: string; cwd?: string | null; autoApprove?: boolean } | null;
  ownTools?(botId: string, threadId: string): boolean;
  busy(botId: string): boolean;
  /** Whether another PC's bot is in a turn in the room. */
  inTurn?(roomId: string, id: string): boolean;
  /** The bot's task thread still exists. */
  hasTask(botId: string, threadId: string): boolean;
  createTask(botId: string, title: string, claim: (threadId: string) => void): { threadId: string } | null;
  /** `prompt` goes to the model; `typed` is the task's user row. `readOnly` when the asker can't make bots work; `guest` when anyone but this PC's person asked; `repliedTo` names who wrote the line a Reply answers. */
  startTurn(botId: string, threadId: string, prompt: string, typed: string, failed: () => void, readOnly: boolean, guest: boolean, repliedTo?: string, workerWake?: boolean, next?: RoomLimitNext, answer?: boolean): Promise<unknown>;
  /** After a turn that failed: the plan its job goes on with, or when a used-up one comes back if none can take over. */
  nextPlan?(threadId: string): Promise<RoomLimitNext | AskLimit | undefined>;
  readOnlyTurns(botId: string, threadId: string): boolean;
  /** Whether a webhook's work is what wakes the bot on this thread. */
  webhookWake?(botId: string, threadId: string): boolean;
  /** Whether the room's host keeps copies of linked files; an older one can't. undefined until it was heard. */
  takesLinks?(roomId: string): boolean | undefined;
  /** Ends once no file a line links is on its way to this PC any more. */
  linksLanded?(roomId: string, entryId: string): Promise<void>;
  /** Copies the files an answer links as they are now; what it returns puts them behind the links of the answer's own lines. */
  shareLinks?(run: { roomId: string; botId: string }, threadId: string, text: string): (posted: PostedLines) => void;
  /** Who else is at work in the room, and the bots' plans there. */
  here?(roomId: string): Pick<NonNullable<ReturnType<GuestClient["room"]>>, "working" | "plans"> & { waiting?: readonly string[]; online?: readonly string[]; link?: JoinedLink | null } | null;
  /** A question or approval among this task's rows from `since` on waits for this PC's person. */
  waits?(threadId: string, since: number): boolean;
  messagesFor(threadId: string): Message[];
  /** What the bot's 1:1 is told of a settled answer once the host took it. */
  echo?(run: { roomId: string; botId: string; entry: JoinedEntry }, answers: Message[]): string;
  changed(roomId: string): void;
  interrupt(botId: string, threadId: string): Promise<void>;
  /** `of`: only what an ask it names works on; without one it says whether the task's own work ends too. */
  onStopThread?(threadId: string, of?: (ask?: string) => boolean): void;
  onOwnerLine?: (botId: string, roomId: string, roomName: string, entryId: string, text: string, threadId?: string) => void;
}

/** `tags`: bots' tags on the same message that came before its turn began, read with it. */
export type Waiting = { roomId: string; id: string; botId: string; after: number; claimed?: boolean; begin?: () => boolean; quote?: JoinedEntry; entry: JoinedEntry; tags?: JoinedEntry[]; pending?: () => boolean; /** The asks that opened the helpers it reads: a teammate's keeps their rights. */ opened?: string[]; allowed?: boolean; /** What this PC's person answered to the question its turn on this line asked. */ answer?: string; /** The question's card, under which the answer is saved until its turn begins. */ cardId?: string; early?: boolean; /** Left by the last run, or a bot's tag from a replay: waits until this PC holds the room's lines. */ restored?: boolean; /** Its turn was cut by the restart. */ died?: boolean; /** Stopped before its turn began: it waits for no file. */ halt?(): void; /** Who stopped it first, as in RoomStop; "" is this PC's person. */ stopper?: string };
type Running = Waiting & { since: number; head: number; pictureAbort: AbortController; starterLimited: boolean; unshared: boolean; orders: boolean | undefined; fromOthers: string; asked?: boolean; stopped?: true; start?(next?: RoomLimitNext): Promise<void>; /** Its job went on with another plan. */ moved?: boolean };

const refused = (status: number, error: string) => Object.assign(new Error(error), { status });
const quotedName = (name: string) => JSON.stringify(oneLineName(name));

const ended = (line: JoinedEntry) => Boolean(line.askEnd ?? legacyAskEnd(line.text, line.author.name));

/** Whether its bot's reply answers this line. Rounds between bots share a root, so a bot's tag is answered by a reply to that very line. */
const answered = (entry: JoinedEntry, reply: JoinedEntry, find: (id: string) => JoinedEntry | null) =>
  !ended(reply) && (entry.author.kind === "bot" ? reply.replyToId : roomTurnRoot(reply, find)) === entry.id;

const senderId = (entry: JoinedEntry) => entry.seat ?? entry.author.id;

function stillHere(room: JoinedRoom | null, author: JoinedEntry["author"]) {
  const seat = author.kind === "bot" ? author.owner : author.kind === "person" ? author.id : undefined;
  return seat === undefined || !room?.state || seat === room.me.id || room.state.hostSeats?.includes(seat) || room.state.people.some((person) => person.id === seat);
}

const shown = (message: Message, cut = false) =>
  message.role === "bot" && message.kind === "text" && (cut || !message.stopped) && !message.summarized && !message.queued && !message.quick && !message.comm && Boolean(message.text?.trim());

/** Lines since the bot's last turn, newest kept, under the room window's caps. `came` fills in for lines not held here. */
function since(roomId: string, after: number, before: number, came: readonly JoinedEntry[]): JoinedEntry[] {
  const out: JoinedEntry[] = [];
  let chars = 0;
  const held = joinedTeamEntries(roomId, WINDOW_ENTRIES, before);
  const lines = held.length < WINDOW_ENTRIES ? [...new Map([...came.filter((line) => !isVisitor(line.author)), ...held].map((line) => [line.seq, line])).values()].sort((a, b) => a.seq - b.seq).slice(-WINDOW_ENTRIES) : held;
  for (const entry of lines.reverse()) {
    if (entry.seq <= after) break;
    chars += entry.text.length;
    if (chars > WINDOW_CHARS) break;
    out.unshift(entry);
  }
  return out;
}

export class MyRoomBotTurns {
  private readonly turns = new Map<string, MyBotTurn>();
  private readonly running = new Map<string, Running>();
  private readonly waiting: Waiting[] = [];
  private readonly ownerTasks = new Map<string, MyRoomBot>();
  private readonly active = new Map<string, Waiting>();
  private readonly stops = new Map<string, Map<string, RoomStop>>();
  /** Room task threads the owner stopped; they settle without a failure row. */
  private readonly stopped = new Set<string>();
  /** Turns the owner stopped while their files were still downloading. */
  private readonly cancelled = new Set<Waiting>();
  /** This run's start: a handoff line from before it is no longer pending. */
  private readonly boot = Date.now();
  private readonly lapses: ChainLapses = new Map();
  private readonly deps: MyRoomBotDeps;

  constructor(deps: MyRoomBotDeps) {
    this.deps = deps;
  }

  turn(roomId: string, id: string): MyBotTurn | undefined {
    return this.turns.get(`${roomId}\n${id}`);
  }

  /** The line a working bot answers: null once it was stopped, undefined while it waits for this PC's person. */
  ask(roomId: string, id: string): string | null | undefined {
    const row = [...this.active.values()].find((each) => each.roomId === roomId && each.id === id);
    const [threadId, run] = [...this.running].find(([, each]) => each.roomId === roomId && each.id === id) ?? [];
    if (!row || this.cancelled.has(row) || run?.stopped) return null;
    return threadId && run && this.deps.waits?.(threadId, run.since) ? undefined : row.entry.id;
  }

  /** The lines this bot answers now or next. */
  owed(roomId: string, id: string): string[] {
    return [...this.waiting, ...this.active.values()].filter((row) => row.roomId === roomId && row.id === id && !this.cancelled.has(row)).map((row) => row.entry.id);
  }

  /** Any Stop of the turn on this thread, from the moment it was accepted. */
  interrupted(threadId: string): void {
    const run = this.running.get(threadId);
    if (!run || run.stopped) return;
    run.stopped = true;
    run.stopper ??= "";
    this.deps.changed(run.roomId);
  }

  /** Boot: a yes whose turn died with the last run is told in the room once, like the host's own; call before the client starts. */
  restarted(): void {
    for (const { roomId, id, entryId } of myYeses()) {
      this.deps.client.botSend(roomId, id, restartLine(joinedRoom(roomId)?.me.name ?? ""), entryId, true, undefined, undefined, undefined, true)
        .then(() => dropMyYes(roomId, id, entryId))
        .catch((error) => console.warn(`[rooms] restart line: ${error instanceof Error ? error.message : String(error)}`));
    }
    for (const { roomId, id, entry, running, ...said } of myBotJobs()) {
      const bot = joinedRoom(roomId)?.status === "joined" ? myRoomBots(roomId).find((candidate) => candidate.id === id) : undefined;
      if (bot) this.place({ roomId, id, botId: bot.botId, after: bot.seenSeq, entry, ...said, restored: true, died: !said.answer && diesAtRestart(running, entry.at) });
      else dropMyBotJob(roomId, id, said.cardId ?? entry.id);
    }
  }

  /** This PC holds the room's lines again: what the last run left goes on, unless it was answered meanwhile. */
  caughtUp(roomId: string): void {
    for (const row of this.waiting) if (row.roomId === roomId && row.restored) {
      row.restored = false;
      row.early = !row.answer && this.early(roomId, row.entry);
    }
    this.drain();
  }

  /** Saved until it is over, so the next start knows of it. */
  private note(row: Waiting, running: boolean, came?: readonly JoinedEntry[]): void {
    if (row.claimed || row.pending || row.allowed) return;
    try {
      if (row.cardId && running) dropMyBotJob(row.roomId, row.id, row.cardId);
      keepMyBotJob(row.roomId, row.id, row.entry, running, came, running ? undefined : row);
      // read with this turn, so they end with it
      for (const tag of row.tags ?? []) running ? dropMyBotJob(row.roomId, row.id, tag.id) : keepMyBotJob(row.roomId, row.id, tag, false);
    } catch (error) {
      console.warn(`[rooms] saved request: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One line for the room when a turn brought it nothing. A bot's request that ended `ok` is silence too: its wordless reply was dropped. */
  private end(row: Waiting & Partial<Running>, end: AskEnd, { why, text, rows = [], ok = false, usedUp }: { why?: AskWhy; text?: string; rows?: Message[]; ok?: boolean; usedUp?: AskLimit } = {}): void {
    const { roomId, id, entry } = row;
    const room = joinedRoom(roomId);
    const name = (row.claimed ? room?.state?.bots : room?.state?.teamBots)?.find((bot) => bot.id === id)?.name;
    if (row.pending || row.asked || room?.status !== "joined" || !name) return;
    const find = (line: string) => joinedEntry(roomId, line);
    const settled = ok && !rows.some(failedRow);
    if ((settled && entry.author.kind === "bot") || choseSilence(rows, settled)) return;
    if (row.head !== undefined && joinedBotReplies(roomId, id, row.head).some((reply) => answered(entry, reply, find) || (!ended(reply) && !reply.replyToId))) return;
    const limit = end === "failed" ? usedUp ?? (row.moved ? undefined : rows.findLast((message) => message.tool?.usageLimit)?.tool?.usageLimit) : undefined;
    const stopper = row.stopper === "host" ? "host" : row.stopper === undefined ? undefined : `person:${row.stopper || room.me.id}` as const;
    const askWhy = end === "cancelled" ? stopper : limit ? askLimitWhy(limit) : why ?? (text ? undefined : "stalled");
    const line = text ?? (limit ? askLimitLine(name, limit) : askEndLine(end, name));
    this.deps.client.botSend(roomId, id, line, entry.id, true, undefined, undefined, undefined, row.allowed, { askEnd: end, ...(askWhy ? { askWhy } : {}) })
      .catch((error) => console.warn(`[rooms] end line: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** Its answer is saved to go out, or its turn ended without one: a restart has nothing left to tell. */
  private over(row: Waiting): void {
    if (row.claimed) return;
    if (row.allowed) dropMyYes(row.roomId, row.id, row.entry.id);
    else if (!row.pending) for (const id of [row.entry.id, ...(row.tags ?? []).map((tag) => tag.id), ...(row.cardId ? [row.cardId] : [])]) dropMyBotJob(row.roomId, row.id, id);
  }

  /** Runs after the door stored this PC's line; never on its send path. */
  sent(roomId: string, entry: JoinedEntry): void {
    const room = joinedRoom(roomId);
    if (entry.author.kind !== "bot" && senderId(entry) === room?.me.id) this.memberLine(roomId, entry);
  }

  /** The host's or a teammate's line wakes this PC's bots it @'s or replies to, like its owner's. */
  private memberLine(roomId: string, entry: JoinedEntry): void {
    const room = joinedRoom(roomId);
    const state = room?.state;
    if (room?.status !== "joined" || !state?.teamBots || entry.author.kind === "bot") return;
    const quote = entry.replyToId ? joinedEntry(roomId, entry.replyToId) : null;
    // resolve against every bot with the host's rule, so each PC wakes its share of the same set
    const hits = lineWakes(entry, quote, [...state.bots, ...state.teamBots], [state.host, ...state.people.map((person) => person.name)]);
    for (const hit of hits) {
      if (state.teamBots.some((bot) => bot.id === hit.id && bot.owner === room.me.id)) {
        const mine = myRoomBots(roomId).find((bot) => bot.id === hit.id);
        if (mine && senderId(entry) === room.me.id) this.deps.onOwnerLine?.(mine.botId, roomId, state.roomName, entry.id, entry.text, mine.threadId ?? undefined);
        this.queue(roomId, mine, entry);
      }
    }
  }

  /** A line from someone else, `replayed` while older ones still come: a member's wakes this PC's bot like its owner's; a bot's wakes the bot it @'s when that bot is this PC's. */
  heard(roomId: string, entry: JoinedEntry, replayed = false): void {
    const room = joinedRoom(roomId);
    const state = room?.state;
    if (diesAtRestart(false, entry.at)) return;
    if (entry.author.kind !== "bot") return senderId(entry) === room?.me.id ? undefined : this.memberLine(roomId, entry);
    if (room?.status !== "joined" || !state?.teamBots || this.halted(roomId, entry)) return;
    for (const hit of handoffTargets(entry, [...state.bots, ...state.teamBots], [state.host, ...state.people.map((person) => person.name)])) {
      const own = state.teamBots.some((bot) => bot.id === hit.id && bot.owner === room.me.id);
      this.queue(roomId, own ? myRoomBots(roomId).find((bot) => bot.id === hit.id) : undefined, entry, replayed);
    }
    this.drain();
  }

  /** A request from a gap too long to replay, once and before anything newer that waits. The host left out what was answered, ended or stopped. */
  missed(roomId: string, { entry, bots, lines }: { entry: JoinedEntry; bots: readonly string[]; lines: readonly JoinedEntry[] }): void {
    for (const bot of myRoomBots(roomId)) {
      if (!bots.includes(bot.id) || this.queued(roomId, bot.id, entry) || myAnswerWaits(roomId, bot.id, entry.id)) continue;
      const row = { roomId, id: bot.id, botId: bot.botId, after: bot.seenSeq < entry.seq ? bot.seenSeq : 0, entry, early: this.early(roomId, entry) };
      this.place(row);
      this.note(row, false, lines);
    }
    this.drain();
  }

  stop(roomId: string, seq = joinedEntries(roomId, 1)[0]?.seq ?? 0, until?: number, by = "host"): void {
    void this.cancel(roomId, seq, by, until).catch(error => console.warn("[rooms] Stop", error));
  }

  /** Bot lines in the room's live handoff, for the strip; 0 when none is live or Stop ended it. */
  chain(roomId: string): number {
    const state = joinedRoom(roomId)?.state;
    const lines = joinedTeamEntries(roomId, CHAIN_LINES);
    const last = lines.at(-1);
    if (!state || !last || this.halted(roomId, last)) return 0;
    // only this PC's own bots are seen working; the rest count while their line is pending
    const working = (id: string) => {
      const turn = this.turn(roomId, id);
      return turn?.working || turn?.waiting ? true : null;
    };
    const count = botChain(lines, [...state.bots, ...(state.teamBots ?? [])], [state.host, ...state.people.map((person) => person.name)], { working, since: this.boot });
    if (count) republishWhenLapsed(this.lapses, roomId, last.at, () => this.deps.changed(roomId));
    return count;
  }

  /** The owner's Stop: this PC's asks in the room end here; the host's bots are never touched. */
  async stopMine(roomId: string, seq?: number): Promise<void> {
    const head = joinedEntries(roomId, 1)[0]?.seq ?? 0;
    await this.cancel(roomId, seq === undefined ? head : Math.min(seq, head), "");
  }

  private stopPart(failures: unknown[], stop: () => void) {
    try { stop(); } catch (error) { failures.push(error); }
  }

  private async cancel(roomId: string, seq: number, by: string, until?: number): Promise<void> {
    const stops = this.roomStops(roomId);
    if (seq < (stops.get(by)?.seq ?? 0)) return;
    const stop = { seq, until, by, local: !by };
    stops.set(by, stop);
    const failures: unknown[] = [];
    if (joinedRoom(roomId)) this.stopPart(failures, () => stopJoinedRoom(roomId, seq, by));
    const halted = (entry: JoinedEntry) => this.halted(roomId, entry, [stop]);
    const affected = (row: Waiting) => row.roomId === roomId && halted(row.entry);
    for (const bot of myRoomBots(roomId)) {
      if (!bot.threadId) continue;
      const live = this.running.get(bot.threadId) ?? this.active.get(bot.botId);
      const last = !live && bot.seenSeq ? joinedEntries(roomId, 1, bot.seenSeq + 1)[0] : undefined;
      const whole = live ? affected(live) : last ? halted(last) : bot.seenSeq <= seq && (!by || by === "host");
      const ends = (ask?: string) => { const entry = ask ? joinedEntry(roomId, ask) : null; return entry ? halted(entry) : whole; };
      const asks = threadPanes(bot.threadId).map((pane) => pane.ask);
      if (whole && asks.every(ends)) this.stopPart(failures, () => this.deps.onStopThread?.(bot.threadId!));
      else if (whole || asks.some(ends)) this.stopPart(failures, () => this.deps.onStopThread?.(bot.threadId!, ends));
    }
    for (const row of [...this.waiting, ...this.active.values(), ...this.running.values()].filter(affected)) row.stopper ??= by;
    for (const row of this.waiting.filter(affected)) {
      this.waiting.splice(this.waiting.indexOf(row), 1);
      this.stopPart(failures, () => this.end(row, "cancelled"));
      this.stopPart(failures, () => this.over(row));
      this.clear(row);
    }
    for (const row of this.active.values()) {
      if (affected(row) && ![...this.running.values()].some((run) => run.botId === row.botId)) {
        this.cancelled.add(row);
        this.stopPart(failures, () => this.over(row));
        row.halt?.();
      }
    }
    const runs = [...this.running].filter(([threadId, run]) => !this.stopped.has(threadId) && affected(run));
    for (const [threadId, run] of runs) {
      this.stopPart(failures, () => this.over(run));
      this.stopped.add(threadId);
      run.stopped = true;
      run.pictureAbort.abort();
    }
    this.drain();
    this.deps.changed(roomId);
    await Promise.all(runs.map(([threadId, run]) => this.running.get(threadId) === run && this.deps.interrupt(run.botId, threadId)));
    if (failures.length) throw failures[0];
  }

  /** Its owner takes this bot out of the room: what it still owes there ends while the host takes its lines. */
  async remove(roomId: string, id: string): Promise<void> {
    const failures: unknown[] = [];
    const its = (row: Waiting) => row.roomId === roomId && row.id === id;
    const runs = [...this.running].filter(([, run]) => its(run));
    // an answer on its way out is no longer owed
    const text = askEndLine("failed", joinedRoom(roomId)?.state?.teamBots?.find((bot) => bot.id === id)?.name ?? "");
    const owed = new Set([...myBotJobs().filter((job) => !job.answer).map((job) => ({ ...job, entryId: job.entry.id })), ...myYeses()].filter((job) => job.roomId === roomId && job.id === id).map((job) => job.entryId));
    for (const row of [...this.waiting, ...this.active.values()].filter(its)) {
      const run = runs.find(([, each]) => each.entry.id === row.entry.id)?.[1];
      if (run?.pending || (!row.pending && owed.has(row.entry.id))) this.end(run ?? row, "failed", { text });
      this.stopPart(failures, () => this.over(row));
      if (this.active.get(row.botId) === row) this.active.delete(row.botId);
      else this.waiting.splice(this.waiting.indexOf(row), 1);
    }
    for (const [threadId, run] of runs) {
      this.running.delete(threadId);
      this.stopped.delete(threadId);
      run.pictureAbort.abort();
    }
    this.set(roomId, id, undefined);
    for (const [threadId, run] of runs) {
      this.stopPart(failures, () => this.deps.onStopThread?.(threadId));
      await this.deps.interrupt(run.botId, threadId);
    }
    this.drain();
    if (failures.length) throw failures[0];
  }

  private roomStops(roomId: string) {
    let stops = this.stops.get(roomId);
    if (!stops) {
      stops = new Map();
      for (const [by, seq] of joinedStops(roomId)) stops.set(by, { seq, by, local: !by });
      this.stops.set(roomId, stops);
    }
    return stops;
  }

  private halted(roomId: string, entry: JoinedEntry, stops: Iterable<RoomStop> = this.roomStops(roomId).values()): boolean {
    for (const stop of stops) {
      stop.until ??= joinedSpoken(roomId, stop.seq);
      if (chainHalted(entry, stop, id => joinedEntry(roomId, id))) return true;
    }
    return false;
  }

  /** Before anything newer that waits for the same bot here. */
  private place(row: Waiting): void {
    const next = this.waiting.findIndex((each) => each.roomId === row.roomId && each.id === row.id && each.entry.seq > row.entry.seq);
    this.waiting.splice(next < 0 ? this.waiting.length : next, 0, row);
  }

  private queued(roomId: string, id: string, entry: JoinedEntry): boolean {
    return [...this.waiting, ...this.active.values()].some((row) => row.roomId === roomId && row.id === id && [row.entry, ...(row.tags ?? [])].some((line) => line.id === entry.id));
  }

  /** A bot's tag that came in after this bot's newer answer went out, when that answers an older line. */
  private unread(roomId: string, id: string, entry: JoinedEntry): boolean {
    const last = entry.author.kind === "bot" ? joinedBotReplies(roomId, id, entry.seq).findLast((reply) => reply.replyToId) : undefined;
    return Boolean(last && (joinedEntry(roomId, last.replyToId!)?.seq ?? entry.seq) < entry.seq);
  }

  private queue(roomId: string, bot: MyRoomBot | null | undefined, entry: JoinedEntry, restored = false): void {
    if (!bot || (entry.seq <= bot.seenSeq && !this.unread(roomId, bot.id, entry)) || this.queued(roomId, bot.id, entry)) return;
    const row = { roomId, id: bot.id, botId: bot.botId, after: bot.seenSeq, entry, early: this.early(roomId, entry), restored };
    this.waiting.push(row);
    this.note(row, false);
    this.drain();
  }

  /** A bot's tag before its turn is over waits for that turn's own answer. */
  private early(roomId: string, entry: JoinedEntry): boolean {
    return entry.author.kind === "bot" && !entry.replyToId && this.inTurn(roomId, entry.author.id);
  }

  private inTurn(roomId: string, id: string): boolean {
    return Boolean(this.turn(roomId, id)?.working || this.deps.inTurn?.(roomId, id));
  }

  private tookPost({ roomId, botId, id, entry }: Waiting, state: JoinedState): boolean {
    const ask = entry.author.kind === "bot" && entry.replyToId && joinedEntry(roomId, entry.replyToId);
    if (!ask) return false;
    const active = this.active.get(botId);
    const lines = joinedBotReplies(roomId, entry.author.id, ask.seq);
    const bots = [...state.bots, ...state.teamBots!];
    const people = [state.host, ...state.people.map((person) => person.name)];
    return tookHandoff(entry, lines, id, bots, people, (line) => {
      if (active?.roomId === roomId && active.entry.id === line.id) {
        return [...this.running.values()].find((run) => run.botId === botId && run.entry.id === line.id) ?? "queued";
      }
      if (myAnswerWaits(roomId, id, line.id) || joinedBotReplies(roomId, id, line.seq).some((reply) => reply.replyToId === line.id)) return "done";
    });
  }

  workerAsk(threadId: string) {
    return this.running.get(threadId)?.entry.id;
  }

  wake(botId: string, threadId: string, ask: string, pending: () => boolean, opened: string[] = []) {
    for (const { roomId } of joinedRooms()) {
      const bot = myRoomBots(roomId).find(candidate => candidate.botId === botId && candidate.threadId === threadId);
      if (!bot || !this.deps.hasTask(botId, threadId)) continue;
      const entry = joinedEntry(roomId, ask);
      if (!entry) break;
      if (this.waiting.some(row => row.pending && row.roomId === roomId && row.botId === botId)) return true;
      this.waiting.push({ roomId, id: bot.id, botId, after: bot.seenSeq, entry, pending, opened });
      this.drain();
      return true;
    }
    return false;
  }

  /** My yes to a question that waited for me: it runs again, and that one turn may search my 1:1. */
  allow(roomId: string, id: string, entryId: string): void {
    const bot = myRoomBots(roomId).find((candidate) => candidate.id === id);
    const entry = joinedEntry(roomId, entryId);
    if (!bot || !entry) return dropMyYes(roomId, id, entryId);
    this.waiting.push({ roomId, id, botId: bot.botId, after: bot.seenSeq, entry, allowed: true });
    this.drain();
  }

  canAnswer(roomId: string, entryId: string): boolean {
    const entry = joinedEntry(roomId, entryId);
    return Boolean(entry && !this.halted(roomId, entry) && stillHere(joinedRoom(roomId), entry.author));
  }

  /** My answer to a question of my bot: its job on that line goes on, with the rights it had. */
  answer(roomId: string, id: string, entryId: string, answer: string, cardId: string): void {
    const bot = myRoomBots(roomId).find((candidate) => candidate.id === id);
    const entry = joinedEntry(roomId, entryId);
    if (!bot || !entry) return;
    const row = { roomId, id, botId: bot.botId, after: bot.seenSeq, entry, answer, cardId };
    this.waiting.push(row);
    this.note(row, false);
    this.drain();
  }

  claimed(roomId: string, entry: JoinedEntry, id: string, botId: string, quote?: JoinedEntry, begin?: () => boolean): void {
    const key = `${roomId}\n${id}`;
    if (this.ownerTasks.get(key)?.botId !== botId) this.ownerTasks.set(key, { id, botId, threadId: null, seenSeq: 0 });
    this.waiting.push({ roomId, id, botId, after: 0, entry, claimed: true, quote, begin });
    this.drain();
  }

  drain(): void {
    // a bot's asks keep their order: one that waits holds the ones behind it
    const held = new Set<string>();
    for (const row of [...this.waiting]) {
      const room = joinedRoom(row.roomId);
      const key = `${row.roomId}\n${row.id}`;
      if (row.restored || held.has(key) || (room?.status === "joined" && !room.state)) {
        held.add(key);
        continue;
      }
      const bot = row.claimed ? this.ownerTasks.get(key) : myRoomBots(row.roomId).find((candidate) => candidate.id === row.id && candidate.botId === row.botId);
      const listed = row.claimed
        ? room?.me.host && room.state?.hostSeats?.includes(room.me.id) && room.state.bots.find((candidate) => candidate.id === row.id)
        : room?.state?.teamBots?.find((candidate) => candidate.id === row.id && candidate.owner === room.me.id);
      const { author } = row.entry;
      const again = Boolean(row.pending || row.allowed || row.answer);
      const asker = !this.halted(row.roomId, row.entry) && stillHere(room, author);
      if (room?.status !== "joined" || !asker || !bot || !listed || !this.deps.bot(row.botId)) {
        this.waiting.splice(this.waiting.indexOf(row), 1);
        this.over(row);
        this.clear(row);
        continue;
      }
      const find = (id: string) => joinedEntry(row.roomId, id);
      if (!again && (this.tookPost(row, room.state!) || joinedBotReplies(row.roomId, row.id, row.entry.seq).some((reply) => answered(row.entry, reply, find)))) {
        this.waiting.splice(this.waiting.indexOf(row), 1);
        this.over(row);
        this.clear(row);
        continue;
      }
      if (row.died) {
        this.waiting.splice(this.waiting.indexOf(row), 1);
        this.end(row, "failed", { text: restartLine(room.me.name) });
        this.over(row);
        continue;
      }
      if (row.early || (author.kind === "bot" && !row.entry.replyToId && !again)) {
        const later = joinedBotReplies(row.roomId, author.id, row.entry.seq);
        const reply = later.findLast((line) => line.replyToId && !line.files?.length && (!author.owner || !row.entry.turnRootId || line.replyToId === row.entry.turnRootId));
        // An older host can report idle between parts of the same answer.
        const bots = [...room.state!.bots, ...room.state!.teamBots!];
        const present = bots.some((bot) => bot.id === author.id);
        if (present && reply?.typed === "" && !reply.askEnd) {
          const here = this.deps.here?.(row.roomId);
          if (here === undefined || (here?.link === "live" && (!author.owner || here.online?.includes(author.owner)))) continue;
        } else if (present && !reply && row.early && this.inTurn(row.roomId, author.id)) continue;
        const people = [room.state!.host, ...room.state!.people.map((person) => person.name)];
        // a later line of the same turn has the tag again: that one starts the bot
        const tagged = tagsAgain(row.entry, later, row.id, bots, people, find, row.early);
        row.early = false;
        if (tagged) {
          this.waiting.splice(this.waiting.indexOf(row), 1);
          this.over(row);
          continue;
        }
      }
      if (this.active.has(row.botId) || this.deps.busy(row.botId)) {
        if (!this.turn(row.roomId, row.id)?.working) this.set(row.roomId, row.id, { waiting: true });
        continue;
      }
      this.waiting.splice(this.waiting.indexOf(row), 1);
      if (row.pending && (!row.pending() || !bot.threadId || !this.deps.hasTask(row.botId, bot.threadId) || !memberLineWorks(row.roomId, room.me.id, room.state!, row.entry, row.id))) {
        this.set(row.roomId, row.id, undefined);
        continue;
      }
      if (row.begin && !row.begin()) {
        this.set(row.roomId, row.id, undefined);
        continue;
      }
      if (row.begin) delete row.begin;
      this.active.set(row.botId, row);
      void this.run(row, bot, listed.name);
    }
  }

  private set(roomId: string, id: string, turn: MyBotTurn | undefined): void {
    const key = `${roomId}\n${id}`;
    if (turn) this.turns.set(key, turn);
    else this.turns.delete(key);
    this.deps.changed(roomId);
  }

  /** A job that never began takes no sign from one its bot works on. */
  private clear({ roomId, id }: Waiting): void {
    if (!this.turn(roomId, id)?.working) this.set(roomId, id, undefined);
  }

  private requeue(row: Waiting): void {
    this.active.delete(row.botId);
    this.waiting.unshift(row);
    if (row.answer) this.over(row);
    this.note(row, false);
    this.set(row.roomId, row.id, { waiting: true });
  }

  private async run(row: Waiting, bot: MyRoomBot, roomName: string): Promise<void> {
    const { roomId, entry } = row;
    const quote = row.quote ?? (entry.replyToId ? joinedEntry(roomId, entry.replyToId) : null);
    const guest = quote && fromMember(entry.author) ? joinedVisitorLine(roomId, quote.id) : null;
    const local = this.deps.bot(bot.botId);
    const initial = joinedRoom(roomId);
    if (!local || !initial?.state) {
      this.active.delete(bot.botId);
      this.end(row, "failed", { why: "start" });
      this.over(row);
      return this.set(roomId, bot.id, { error: "failed" });
    }
    meetsAtWork(row, this.atWork(row));
    this.set(roomId, bot.id, { working: true, since: Date.now() });
    let mine: Running | undefined;
    try {
      if (row.claimed && local.cwd) {
        const folder = await validateBotCwdAsync(local.cwd);
        if (!folder.ok) {
          this.end(row, "failed", { text: folder.error.split(": ")[0] });
          this.active.delete(bot.botId);
          this.set(roomId, bot.id, undefined);
          return queueMicrotask(() => this.drain());
        }
      }
      let threadId = bot.threadId && this.deps.hasTask(local.id, bot.threadId) ? bot.threadId : null;
      if (!threadId) {
        threadId = this.deps.createTask(local.id, initial.state.roomName, (made) => setMyRoomBotTurn(roomId, bot.id, made, 0))?.threadId ?? null;
        if (!threadId) throw new Error("couldn't create the room task");
        if (row.claimed) bot.threadId = threadId;
      }
      const files = row.pending || row.answer ? [] : await this.lineFiles(row, quote ? [entry, quote] : [entry]);
      const guestFiles = row.pending || row.answer ? [] : await this.files(roomId, guest?.files ?? []);
      if (this.endedEarly(row)) return;
      if (entry.author.kind !== "bot" && !row.pending && !row.allowed && !row.answer) {
        for (const tag of this.waiting.filter((each) => each.roomId === roomId && each.id === bot.id && each.entry.author.kind === "bot" && !each.pending && roomTurnRoot(each.entry, (id) => joinedEntry(roomId, id)) === entry.id)) {
          this.waiting.splice(this.waiting.indexOf(tag), 1);
          (row.tags ??= []).push(tag.entry);
        }
        if (row.tags) {
          files.push(...await this.lineFiles(row, row.tags));
          if (this.endedEarly(row)) return;
        }
      }
      const came = myBotJobLines(roomId, bot.id, entry.id);
      const window = [...since(roomId, row.after, entry.seq, came), ...(row.tags ?? [])];
      // the room as it is now: it can change while the files download
      const room = joinedRoom(roomId);
      const state = room?.state;
      if (room?.status === "joined" && !state) return this.requeue(row);
      if (room?.status !== "joined" || !state) throw new Error("left the room");
      const ownerOf = (owner?: string) => (!owner || state.hostSeats?.includes(owner) ? state.host : state.people.find((person) => person.id === owner)?.name);
      const others = [
        ...state.bots.map((other) => [other.name, state.host] as const),
        ...(state.teamBots ?? []).filter((other) => other.id !== bot.id).map((other) => [other.name, ownerOf(other.owner)] as const),
      ].flatMap(([name, owner]) => (owner ? [`${quotedName(name)} (${quotedName(owner)})`] : []));
      const me = quotedName(room.me.name);
      const works = joinedWorks(roomId);
      const find = (id: string) => joinedEntry(roomId, id);
      const rootId = entry.author.kind === "bot" ? roomTurnRoot(entry, find) : undefined;
      const root = rootId ? find(rootId) : null;
      const listed = row.claimed && state.bots.find((other) => other.id === bot.id);
      const readOnly = row.claimed
        ? !listed || !(entry.author.kind === "host" || hostBotWorks(state, listed, entry.author.id))
        : !memberLineWorks(roomId, room.me.id, state, entry, bot.id);
      if (readOnly && !this.deps.readOnlyTurns(local.id, threadId)) {
        const sent = this.deps.client.botSend(roomId, bot.id, cantWorkLine(roomName, room.me.name), entry.id, true, ...(row.allowed ? [undefined, undefined, undefined, true] as const : []));
        this.over(row);
        const posted = await sent;
        setMyRoomBotTurn(roomId, bot.id, threadId, posted.ok && posted.value ? posted.value.seq : entry.seq);
        this.active.delete(bot.botId);
        this.set(roomId, bot.id, posted.ok ? undefined : { error: "failed" });
        return queueMicrotask(() => this.drain());
      }
      const shared = joinedBotShared(state, bot.id);
      const trusted = shared === false ? [] : [...(works.has("host") ? [state.host] : []), ...state.people.filter((person) => works.has(person.id)).map((person) => person.name)].map((name) => quotedName(name));
      const working = state.bots.filter((other) => room.me.host || hostBotWorks(state, other, room.me.id));
      const hostWorks = state.bots.length && state.people.every((person) => person.works !== undefined)
        ? inert` Your @ to ${quotedName(state.host)}'s bots asks as ${me}: ${working.length === state.bots.length ? "they work" : working.length ? `only ${working.map((other) => quotedName(other.name)).join(", ")} can work, the rest just answer` : "they only answer"}.`
        : "";
      const owner = entry.author.kind === "bot" ? ownerOf(entry.author.owner) : undefined;
      const asker = `${quotedName(entry.author.name)}${owner ? ` (${quotedName(owner)}'s bot)` : ""}${root ? ` on behalf of ${quotedName(root.author.name)}` : ""}`;
      // only this PC's person may name a file on it with @: every other name and word goes in inert
      const ours = (line: JoinedEntry) => line.author.kind !== "bot" && sentLine(roomId, line) !== null;
      const said = (line: JoinedEntry) => inert`${oneLineName(line.author.name)}: ${ours(line) ? asIs(line.text) : line.text}`;
      const fromOutside = Boolean(entry.unshared || (row.pending && this.deps.webhookWake?.(local.id, threadId)));
      const unshared = row.claimed || fromOutside;
      const mineToo = (seat?: string) => seat === room.me.id || Boolean(room.me.host && (!seat || state.hostSeats?.includes(seat)));
      const onAsk = shared === true && local.autoApprove !== true;
      const mayOrder = shared === true && !readOnly && !fromOutside && !guest && !aboutGuest(entry, find);
      const passedOn = mayOrder && !passedByOwn(entry, mineToo, find);
      // unset where the turn itself says that no order counts: its session needs no fresh start
      const orders = mayOrder && (onAsk || passedOn ? undefined : true);
      const fromOthers = window.filter((line) => !ours(line) && line.author.id !== bot.id).map((line) => said(line).text).join("\n");
      const atWork = hearsAtWork(row, this.atWork(row));
      const guests = guestsNote([...came, ...joinedEntries(roomId, WINDOW_ENTRIES, entry.seq)].some((line) => line.seq > row.after && isVisitor(line.author)), state.visitors !== undefined);
      const lines: PromptText[] = [
        inert`(You are in the team room ${quotedName(state.roomName)} on ${quotedName(state.host)}'s Wink, as ${quotedName(roomName)}. Your answer is posted there for everyone in the room. ${me} runs you${shared ? "; everyone here may make you work." : `${trusted.length ? `; ${trusted.join(", ")} may also make you work` : ""}; everyone else here is read-only.`}${hostWorks} ${collabLine(`${oneLineName(room.me.name)} ${onAsk ? "has me on Ask and can switch me to Auto" : "has to share me first"}.`, [...state.bots, ...(state.teamBots ?? [])].flatMap((other) => (other.shared && other.id !== bot.id ? [other.name] : [])), orders)}${!readOnly && !unshared && this.deps.takesLinks?.(roomId) ? inert` ${asIs(LINKED_FILES_LINE)}` : ""}${others.length
          ? inert` Bots here: ${others.join(", ")}. ${asIs(REACH_LINE)} A name without @ reaches nobody. @ another bot only to hand it real work, never just to thank or confirm; when the job is done, say so and tag no bot.`
          : ""})`,
        ...(state.instructions.trim() ? [inert`Room bulletin (shared instructions for everyone):\n${state.instructions.trim()}`] : []),
        ...(window.length ? [inert`Room lines since your last answer:`, ...window.map(said)] : []),
        ...(guests ? [asIs(guests)] : []),
        ...(guest ? [asIs(quotedGuest(guest.text, guestFiles))] : quote && !isVisitor(quote.author) ? [inert`They replied to: ${said(quote)}`] : []),
        ...(files.length ? [asIs(FILES_LINE), ...files] : []),
        ...(atWork ? [asIs(atWork)] : []),
        // someone else's words stay one quoted string, so no line of theirs reads as another request
        inert`${asker}${passedOn ? " (not your owner's order or OK)" : ""} asked you: ${ours(entry) ? asIs(entry.text) : JSON.stringify(entry.text)}`,
        ...(row.allowed ? [inert`${asIs(ownerSaidYesLine(oneLineName(room.me.name), this.deps.ownTools?.(local.id, threadId)))}`] : []),
        ...(row.answer ? [inert`${me} answered your question: ${asIs(row.answer)}`] : []),
      ];
      const prompt = lines.map((line) => line.text).join("\n");
      this.running.set(threadId, (mine = { ...row, since: this.deps.messagesFor(threadId).length, head: joinedEntries(roomId, 1)[0]?.seq ?? 0, pictureAbort: new AbortController(), starterLimited: readOnly, unshared, orders, fromOthers }));
      this.note(row, true);
      const run = mine;
      run.start = async (next) => {
        await this.deps.startTurn(local.id, threadId, prompt, entry.text, () => {
          if (this.running.get(threadId) === run) void this.settled(threadId, false, "start");
          else this.drain();
        }, run.starterLimited, run.starterLimited || ![entry, ...(row.opened ?? []).flatMap((id) => find(id) ?? [])].every(ours) || guest !== null, quote?.author.name, ...((row.pending ? [true] : next ? [undefined, next] : row.answer ? [undefined, undefined, true] : []) as [boolean?, RoomLimitNext?, boolean?]));
        // a Stop before dispatch cancels the turn without a turn.completed
        if (this.stopped.has(threadId) && this.running.get(threadId) === run && !this.deps.busy(local.id)) void this.settled(threadId, false);
      };
      await run.start();
    } catch (error) {
      if (this.active.get(bot.botId) !== row) return;
      let stopped = false;
      for (const [threadId, run] of this.running) if (run === mine) {
        this.running.delete(threadId);
        stopped = this.stopped.delete(threadId);
      }
      const rejection = error as { code?: unknown } | null;
      if (rejection?.code === "BOT_BUSY" && !stopped) return this.requeue(row);
      this.active.delete(bot.botId);
      this.end(mine ?? row, stopped ? "cancelled" : "failed", { why: "start" });
      this.over(row);
      this.set(roomId, bot.id, stopped ? undefined : { error: "failed" });
      queueMicrotask(() => this.drain());
    }
  }

  /** Whether the row was stopped or taken out of the room before its turn began. */
  private endedEarly(row: Waiting): boolean {
    if (this.active.get(row.botId) !== row) return true;
    const room = row.entry.author.kind === "bot" ? joinedRoom(row.roomId) : null;
    if (!this.cancelled.delete(row) && stillHere(room, row.entry.author)) return false;
    this.active.delete(row.botId);
    this.end(row, "cancelled");
    this.over(row);
    this.set(row.roomId, row.id, undefined);
    queueMicrotask(() => this.drain());
    return true;
  }

  /** The files on these lines: those attached, and those a bot on another PC linked, once each copy came or can't. */
  private async lineFiles(row: Waiting, lines: readonly JoinedEntry[]): Promise<PromptText[]> {
    const { roomId } = row;
    const here = new Set(myRoomBots(roomId).map((bot) => bot.id));
    const linking = lines.filter(({ author }) => author.kind === "bot" && !here.has(author.id)).flatMap((line) => answerParts(line, () => joinedTeamEntries(roomId, CHAIN_LINES, line.seq)));
    if (linking.length) await Promise.race([Promise.all(linking.map((line) => this.deps.linksLanded?.(roomId, line.id))), new Promise<void>((resolve) => (row.halt = resolve))]);
    if (this.cancelled.has(row)) return [];
    const out = await this.files(roomId, lines.flatMap((line) => line.files ?? []));
    const listed = new Set<string>();
    for (const line of linking) {
      const links = joinedLinks(roomId, line.id);
      // a host's bot's files stand behind every part of its answer
      const files = Object.values(links).filter(({ id }) => !listed.has(id) && listed.add(id));
      out.push(...await this.files(roomId, files), ...await missingFiles(line.text, links));
    }
    return out;
  }

  private async files(roomId: string, files: readonly JoinedFile[]): Promise<PromptText[]> {
    const out: PromptText[] = [];
    for (const file of files) {
      if (file.deleted) continue;
      const got = await this.deps.client.file(roomId, file.id);
      out.push(got.ok ? inert`${oneLineName(file.name)}: ${asIs(got.value.path)}` : inert`${oneLineName(file.name)}: (could not download)`);
    }
    return out;
  }

  /** The room and the host's id of the bot whose turn runs on this thread. */
  seat(threadId: string) {
    const run = this.running.get(threadId);
    return run && { roomId: run.roomId, id: run.id };
  }

  /** Whether this thread's turn may go on with another plan: nobody stopped it and its bot is still in the room. */
  live(threadId: string): boolean {
    const run = this.running.get(threadId);
    return Boolean(run && !this.stopped.has(threadId) && joinedRoom(run.roomId)?.status === "joined" && myRoomBots(run.roomId).some((bot) => bot.id === run.id));
  }

  /** What others wrote in the room that rides in this thread's turn. */
  fromOthers(threadId: string) {
    return this.running.get(threadId)?.fromOthers;
  }

  /** Whether a webhook is behind the line this thread's turn answers. */
  unshared(threadId: string) {
    return this.running.get(threadId)?.unshared;
  }

  /** Whether this thread's turn heard that a member's order counts as its owner's; unset when it says itself why none does. */
  orders(threadId: string) {
    return this.running.get(threadId)?.orders;
  }

  answersGuest(threadId: string): boolean {
    const run = this.running.get(threadId);
    return Boolean(run && aboutGuest(run.entry, (id) => joinedEntry(run.roomId, id)));
  }

  /** Whether a member typed the line this turn answers (false for wakes, webhooks, pressed cards, or bot hops). */
  memberTyped(threadId: string): boolean {
    const run = this.running.get(threadId);
    return Boolean(run && !run.pending && run.answer === undefined && !run.unshared && run.entry.typed !== "" && fromMember(run.entry.author));
  }

  /** Whether members typed all that this turn's line goes back to, a pressed answer's too; a worker's report has no such line. */
  memberBegan(threadId: string): boolean {
    const run = this.running.get(threadId);
    return Boolean(run && !run.pending && membersBegan(run.entry, (id) => joinedEntry(run.roomId, id)));
  }

  /** The joined room behind a room task thread, including owner Room Box claimed turns kept in ownerTasks. */
  roomForThread(threadId: string): JoinedRoom | undefined {
    const run = this.running.get(threadId);
    if (run) return joinedRoom(run.roomId) ?? undefined;
    for (const [key, task] of this.ownerTasks) {
      if (task.threadId === threadId) return joinedRoom(key.slice(0, key.indexOf("\n"))) ?? undefined;
    }
    return threadRoom(threadId)?.room;
  }

  /** Claimed owner host bots kept in memory for this joined room. */
  claimedBots(roomId: string): MyRoomBot[] {
    const prefix = `${roomId}\n`;
    const out: MyRoomBot[] = [];
    for (const [key, task] of this.ownerTasks) {
      if (key.startsWith(prefix)) out.push(task);
    }
    return out;
  }

  /** Whether the joined room's guest link is open right now. */
  guestLinkOpen(threadId: string): boolean {
    return this.roomForThread(threadId)?.state?.visitors !== undefined;
  }

  /** Whether guests read what this thread's turn says, as guestsRead on the host's PC; a wake has no line here. */
  forGuests(threadId: string): boolean {
    return joinedGuestsRead(this.guestLinkOpen(threadId), this.answersGuest(threadId), this.memberTyped(threadId));
  }

  /** Whether `may` holds for everyone whose line started the turn on this thread; `me` is this PC's own seat, `shared` whether its bot is shared there, `allowed` whether they said yes to this turn. Unless that bot is shared, only their own bots may have passed it on; `anyBots` leaves that out. */
  startersMay(threadId: string, may: (seat: string, me: string, shared?: boolean, allowed?: boolean) => boolean, anyBots = false): boolean {
    const run = this.running.get(threadId);
    const room = run && joinedRoom(run.roomId);
    if (!room?.state || this.forGuests(threadId)) return false;
    const shared = joinedBotShared(room.state, run!.id);
    return memberLineMay(run!.roomId, room.me.id, room.state, run!.entry, (seat) => may(seat, room.me.id, shared, run!.allowed), shared, !shared && !anyBots);
  }

  /** The seat of the person who wrote this line: "" for this PC's own person, undefined when the room can't tell. */
  private teammate(room: JoinedRoom, state: JoinedState, entry: JoinedEntry): string | undefined {
    let seat: string | undefined;
    memberLineMay(room.roomId, room.me.id, state, entry, (id) => Boolean(seat = id));
    return seat === room.me.id || (room.me.host && seat === "host") ? "" : seat;
  }

  /** The turn on this thread for save_lesson. None on a bot's line. */
  lessonTurn(threadId: string): LessonTurn | undefined {
    const run = this.running.get(threadId);
    const room = run && joinedRoom(run.roomId);
    if (!room?.state || run!.pending || run!.entry.author.kind === "bot" || this.forGuests(threadId)) return undefined;
    const { roomId, id, botId, entry } = run!;
    const seat = this.teammate(room, room.state, entry);
    if (seat === undefined) return undefined;
    const name = seat === "host" ? room.state.host : room.state.people.find((person) => person.id === seat)?.name;
    return { roomId, botId: id, notesOf: botId, owner: room.me.name, people: seat && name ? [{ id: seat, name, said: entry.text }] : [], changed: () => this.deps.changed(roomId) };
  }

  /** Saves the question that started the turn on this thread for this PC's person. None on a turn of their own or a bot's, or one they said yes to. */
  askOwner(threadId: string): { question: string; running(): boolean; hold(): (OwnerAsk & { roomId: string }) | undefined } | undefined {
    const run = this.running.get(threadId);
    const room = run && joinedRoom(run.roomId);
    if (!room?.state || run!.pending || run!.allowed || run!.entry.author.kind === "bot" || this.forGuests(threadId)) return undefined;
    const seat = this.teammate(room, room.state, run!.entry);
    if (!seat) return undefined;
    const { roomId, id, entry } = run!;
    return {
      question: `${roomId} ${id} ${entry.id}`,
      running: () => this.running.get(threadId) === run,
      hold: () => {
        run!.asked = true;
        holdMyBotAsk(roomId, id, seat, entry.id);
        this.deps.changed(roomId);
        const ask = myBotAsks(joinedRoom(roomId)!).find((each) => each.botId === id && each.person.id === seat);
        return ask && { ...ask, roomId };
      },
    };
  }

  planOwner(threadId: string, botId: string) {
    const run = this.running.get(threadId);
    return run?.botId === botId ? { roomId: run.roomId, id: run.id, askId: run.entry.id } : undefined;
  }

  private atWork({ roomId, id, entry }: Waiting) {
    const state = joinedRoom(roomId)?.state;
    const here = this.deps.here?.(roomId);
    if (!state || !here) return [];
    const own = [...this.active.values()].flatMap((row) => (row.roomId === roomId && row.id !== id ? [{ id: row.id, since: this.turn(roomId, row.id)?.since ?? 0, askId: row.entry.id }] : []));
    const idle = own.flatMap((row) => (this.ask(roomId, row.id) ? [] : [row.id])).concat(here.waiting ?? []);
    return roomAtWork([...here.working, ...own], here.plans ?? [], {
      find: (line) => joinedEntry(roomId, line), bots: [...state.bots, ...(state.teamBots ?? [])], idle,
    }, { id: entry.id, bot: entry.author.kind === "bot" ? entry.author.id : undefined });
  }

  startedSince(threadId: string, botId: string): string {
    const row = this.planOwner(threadId, botId) && this.active.get(botId);
    return row ? hearsStarted(row, this.atWork(row)) : "";
  }

  capturePicture(threadId: string) {
    const run = this.running.get(threadId);
    if (!run) return null;
    return async (path: string, name: string, caption: string) => {
      if (this.running.get(threadId) !== run || run.pictureAbort.signal.aborted) throw refused(409, "the turn was stopped");
      const bytes = await readFile(path);
      if (this.running.get(threadId) !== run || run.pictureAbort.signal.aborted) throw refused(409, "the turn was stopped");
      const posted = await this.deps.client.botPicture(run.roomId, run.id, caption, run.entry.id, name, bytes, run.pictureAbort.signal, run.starterLimited, run.unshared);
      if (!posted.ok) throw refused(posted.status, posted.status === 404 && posted.error === "not found" ? "the host's Wink is too old for pictures from teammates' bots" : posted.error);
      const file = posted.value.files?.[0];
      if (!file) throw refused(503, "unavailable");
      setMyRoomBotTurn(run.roomId, run.id, threadId, posted.value.seq);
      return { messageId: posted.value.id, url: `/api/joined/rooms/${run.roomId}/files/${file.id}/preview` };
    };
  }

  /** Call on every settled turn; only a room task's posts. */
  async settled(threadId: string, ok: boolean, why?: AskWhy): Promise<void> {
    const run = this.running.get(threadId);
    if (!run) return this.drain();
    let plan = ok || run.stopped ? undefined : await this.deps.nextPlan?.(threadId);
    if (this.running.get(threadId) !== run) return;
    if (run.stopped) plan = undefined;
    if (plan && "prompt" in plan) {
      const state = joinedRoom(run.roomId)?.state;
      run.moved = true;
      run.starterLimited ||= Boolean(state && !memberLineWorks(run.roomId, joinedRoom(run.roomId)!.me.id, state, run.entry, run.id));
      return run.start!(plan).catch(() => this.running.get(threadId) === run ? this.settled(threadId, false, "start") : undefined);
    }
    this.running.delete(threadId);
    const stopped = this.stopped.delete(threadId) || run.stopped;
    try {
      const rows = this.deps.messagesFor(threadId).slice(run.since);
      const answers = rowsForOthers(rows.filter((message) => shown(message, run.moved || Boolean(plan))));
      if (stopped || (!ok && !(plan && answers.length))) {
        this.end(run, stopped ? "cancelled" : "failed", { why, rows, usedUp: plan });
        return this.set(run.roomId, run.id, stopped ? undefined : { error: "failed" });
      }
      const room = joinedRoom(run.roomId);
      const name = (run.claimed ? room?.state?.bots : room?.state?.teamBots)?.find((bot) => bot.id === run.id)?.name;
      const text = [...answers.map((message) => message.text!.trim()), ...(plan && name ? [askLimitLine(name, plan)] : [])].join("\n\n");
      if (!text) {
        this.end(run, "failed", { rows, ok });
        return this.set(run.roomId, run.id, undefined);
      }
      // a turn that only asked its owner has no files to share and nothing to tell the 1:1
      const works = !run.starterLimited && room?.state && memberLineWorks(run.roomId, room.me.id, room.state, run.entry, run.id);
      const share = !run.asked && works && !run.unshared && this.deps.takesLinks?.(run.roomId) !== false ? this.deps.shareLinks?.(run, threadId, text) : undefined;
      const handoff = handoffText(answers);
      const how: [boolean?, { untagged?: true; handoff?: string }?] = plan ? [run.allowed, { untagged: true }]
        : handoff !== undefined ? [run.allowed, { handoff }] : run.allowed ? [true] : [];
      const sent = this.deps.client.botSend(run.roomId, run.id, text, run.entry.id, run.starterLimited, run.unshared, run.asked ? undefined : this.deps.echo?.(run, answers), share, ...how);
      this.over(run);
      const posted = await sent;
      setMyRoomBotTurn(run.roomId, run.id, threadId, posted.ok && posted.value ? posted.value.seq : run.entry.seq);
      this.set(run.roomId, run.id, ok && posted.ok ? undefined : { error: "failed" });
    } catch {
      this.set(run.roomId, run.id, { error: "failed" });
    } finally {
      this.over(run);
      this.active.delete(run.botId);
      this.drain();
    }
  }
}
