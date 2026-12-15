// This PC's own bots in rooms it joined. Anyone in the room wakes them by @name
// or a reply to their line, and a room bot by @name; it works here in one hidden
// task per room and its answer goes back through the door under its room name.
import { readFile } from "node:fs/promises";

import { botChain, CHAIN_LINES, handoffTarget, republishWhenLapsed, type ChainLapses } from "../../shared/bot-chain.ts";
import { roomResponders, typedText } from "../../shared/room-routing.ts";
import { asIs, inert, PromptText } from "../replies.ts";
import type { Message } from "../store.ts";
import type { GuestClient } from "./guest-client.ts";
import { finishRequest, joinedBotReplies, joinedEntries, joinedEntry, joinedRoom, joinedWorks, myRoomBots, requestFinished, setMyRoomBotTurn, type JoinedEntry, type JoinedFile, type MyRoomBot } from "./joined.ts";
import { memberLineWorks } from "./member-access.ts";
import { collabLine, REACH_LINE, SHARED_ANSWER_LINE } from "./multiplayer.ts";
import { roomTurnRoot } from "./turn-root.ts";
import { WINDOW_CHARS, WINDOW_ENTRIES } from "./windows.ts";

export type MyBotTurn = { working?: boolean; since?: number; waiting?: boolean; error?: "failed" };

export interface MyRoomBotDeps {
  client: Pick<GuestClient, "botSend" | "botPicture" | "file">;
  bot(botId: string): { id: string; name: string } | null;
  busy(botId: string): boolean;
  /** The bot's task thread still exists. */
  hasTask(botId: string, threadId: string): boolean;
  createTask(botId: string, title: string): { threadId: string } | null;
  /** `prompt` goes to the model; `typed` is the task's user row. `readOnly` when the asker can't make bots work; `guest` when anyone but this PC's person asked; `repliedTo` names who wrote the line a Reply answers; `lane` asks for the busy bot's room lane. */
  startTurn(botId: string, threadId: string, prompt: string, typed: string, failed: () => void, readOnly: boolean, guest: boolean, repliedTo?: string, lane?: boolean): Promise<{ cancelled?: boolean } | void>;
  /** The busy bot's room lane could take a read-only turn now, by the host's lane rules. */
  lane?(botId: string, threadId?: string): boolean;
  /** The bot's engine can run a read-only turn. */
  readOnlyTurns(botId: string, threadId: string): boolean;
  messagesFor(threadId: string): Message[];
  changed(roomId: string): void;
  interrupt(botId: string, threadId: string): Promise<void>;
}

/** `main`: the ask or its engine requires the bot's own turn. */
type Waiting = { roomId: string; id: string; botId: string; after: number; entry: JoinedEntry; main?: boolean };
type Running = Waiting & { since: number; pictureAbort: AbortController; starterLimited: boolean };

const refused = (status: number, error: string) => Object.assign(new Error(error), { status });

const DAY = 24 * 60 * 60 * 1000;

const lineOf = (entry: JoinedEntry) => `${entry.author.name}: ${entry.text}`;
const senderId = (entry: JoinedEntry) => entry.seat ?? entry.author.id;

const shown = (message: Message) =>
  message.role === "bot" && message.kind === "text" && !message.stopped && !message.summarized && !message.queued && !message.quick && !message.comm && Boolean(message.text?.trim());

/** Lines since the bot's last turn, newest kept, under the room window's caps. */
function since(roomId: string, after: number, before: number): JoinedEntry[] {
  const out: JoinedEntry[] = [];
  let chars = 0;
  for (const entry of joinedEntries(roomId, WINDOW_ENTRIES, before).reverse()) {
    if (entry.seq <= after) break;
    chars += entry.text.length;
    if (chars > WINDOW_CHARS) break;
    out.unshift(entry);
  }
  return out;
}

// A queued question can precede the answer in the log. A later question's window starts after it.
function lastAnswer(row: Waiting, bot: MyRoomBot, window: JoinedEntry[]): PromptText[] {
  if (!bot.seenSeq || row.entry.author.kind === "bot") return [];
  const [answer] = joinedEntries(row.roomId, 1, bot.seenSeq + 1);
  if (answer?.seq !== bot.seenSeq || answer.author.kind !== "bot" || answer.author.id !== bot.id ||
      !answer.replyToId || answer.askEnd || !answer.text.trim()) return [];
  const question = joinedEntry(row.roomId, answer.replyToId);
  if (!question || question.author.kind === "bot" || senderId(question) === senderId(row.entry)) return [];
  return [
    ...(row.entry.replyToId === question.id || window.some((line) => line.id === question.id) ? [] : [inert`Earlier request: ${JSON.stringify(lineOf(question))}`]),
    ...(row.entry.replyToId === answer.id ? [] : [inert`Your last posted answer: ${JSON.stringify(answer.text)}`]),
    asIs(SHARED_ANSWER_LINE),
  ];
}

/** The row never comes back. A failed write must not hold the bot's other requests. */
function finished(row: Pick<Waiting, "roomId" | "id" | "entry">): void {
  try {
    finishRequest(row.roomId, row.id, row.entry.id);
  } catch (error) {
    console.warn(`[rooms] finished request: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export class MyRoomBotTurns {
  private readonly turns = new Map<string, MyBotTurn>();
  private readonly running = new Map<string, Running>();
  private readonly waiting: Waiting[] = [];
  private readonly active = new Map<string, Waiting>();
  /** Head seq at the host's last Stop, per room. */
  private readonly stops = new Map<string, number>();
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
    const hits = roomResponders(typedText(entry.typed ?? entry.text), [...state.bots, ...state.teamBots], { kind: "mentions" }, quote, undefined, [state.host, ...state.people.map((person) => person.name)]);
    for (const hit of hits) {
      if (state.teamBots.some((bot) => bot.id === hit.id && bot.owner === room.me.id)) this.queue(roomId, myRoomBots(roomId).find((bot) => bot.id === hit.id), entry);
    }
  }

  /** A live line from someone else: a member's wakes this PC's bot like its owner's; a bot's wakes the bot it @'s when that bot is this PC's. */
  heard(roomId: string, entry: JoinedEntry): void {
    const room = joinedRoom(roomId);
    const state = room?.state;
    if (Date.now() - entry.at > DAY) return;
    if (entry.author.kind !== "bot") return senderId(entry) === room?.me.id ? undefined : this.memberLine(roomId, entry);
    if (room?.status !== "joined" || !state?.teamBots) return;
    const halted = this.halted(roomId, entry.seq);
    const hit = handoffTarget(entry, [...state.bots, ...state.teamBots], [state.host, ...state.people.map((person) => person.name)]);
    const own = hit && state.teamBots.some((bot) => bot.id === hit.id && bot.owner === room.me.id);
    const bot = own ? myRoomBots(roomId).find((candidate) => candidate.id === hit.id) : undefined;
    if (!halted) this.queue(roomId, bot, entry);
    else if (bot) finished({ roomId, id: bot.id, entry });
  }

  /** Room Stop: bot lines wake no bot here until a person or the host speaks. */
  stop(roomId: string): void {
    this.stops.set(roomId, joinedEntries(roomId, 1)[0]?.seq ?? 0);
    this.drain();
    this.deps.changed(roomId);
  }

  /** Bot lines in the room's live handoff, for the strip; 0 when none is live or Stop ended it. */
  chain(roomId: string): number {
    const state = joinedRoom(roomId)?.state;
    const lines = joinedEntries(roomId, CHAIN_LINES);
    const last = lines.at(-1);
    if (!state || !last || this.halted(roomId, last.seq)) return 0;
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
  async stopMine(roomId: string): Promise<void> {
    for (const row of this.waiting.filter((each) => each.roomId === roomId)) {
      this.drop(row);
      this.set(roomId, row.id, undefined);
    }
    this.stop(roomId);
    for (const row of this.active.values()) {
      if (row.roomId === roomId && ![...this.running.values()].some((run) => run.botId === row.botId)) this.cancelled.add(row);
    }
    const runs = [...this.running].filter(([, run]) => run.roomId === roomId);
    for (const [threadId, run] of runs) {
      this.stopped.add(threadId);
      run.pictureAbort.abort();
    }
    for (const [threadId, run] of runs) {
      if (this.running.get(threadId) === run) await this.deps.interrupt(run.botId, threadId);
    }
  }

  private halted(roomId: string, seq: number): boolean {
    const stop = this.stops.get(roomId);
    if (stop === undefined) return false;
    if (!joinedEntries(roomId, Math.max(seq - stop - 1, 0), seq).some((entry) => entry.author.kind !== "bot")) return true;
    this.stops.delete(roomId);
    return false;
  }

  // An answer can overtake a question, so a line's place in the room never says it was handled.
  private queue(roomId: string, bot: MyRoomBot | null | undefined, entry: JoinedEntry): void {
    if (!bot || requestFinished(roomId, bot.id, entry.id)) return;
    const sameTurn = (row: Waiting) => row.roomId === roomId && row.entry.id === entry.id && row.id === bot.id;
    if (this.waiting.some(sameTurn) || [...this.active.values()].some(sameTurn)) return;
    this.waiting.push({ roomId, id: bot.id, botId: bot.botId, after: bot.seenSeq, entry });
    this.drain();
  }

  drain(): void {
    // a bot's asks keep their order: one that waits holds the ones behind it
    const held = new Set<string>();
    for (const row of [...this.waiting]) {
      const room = joinedRoom(row.roomId);
      const bot = myRoomBots(row.roomId).find((candidate) => candidate.id === row.id && candidate.botId === row.botId);
      const listed = room?.state?.teamBots?.find((candidate) => candidate.id === row.id && candidate.owner === room.me.id);
      const { author } = row.entry;
      const asker = author.kind === "bot" ? !this.halted(row.roomId, row.entry.seq) : author.kind === "host" || author.id === room?.me.id || Boolean(room?.state?.people.some((person) => person.id === author.id));
      if (room?.status !== "joined" || !asker || !bot || !listed || !this.deps.bot(row.botId)) {
        this.drop(row);
        this.set(row.roomId, row.id, undefined);
        continue;
      }
      const find = (id: string) => joinedEntry(row.roomId, id);
      const root = roomTurnRoot(row.entry, find);
      if (root && joinedBotReplies(row.roomId, row.id, find(root)?.seq ?? 0).some((reply) => roomTurnRoot(reply, find) === root)) {
        this.drop(row);
        if (!this.turn(row.roomId, row.id)?.working) this.set(row.roomId, row.id, undefined);
        continue;
      }
      const busy = this.active.has(row.botId) || this.deps.busy(row.botId);
      // a bot busy with its own turn answers a read-only ask on its room lane, as the host's bots do
      const lane = busy && !this.active.has(row.botId) && !held.has(row.botId) && !row.main &&
        this.deps.lane?.(row.botId, bot.threadId ?? undefined) === true && !memberLineWorks(row.roomId, room.me.id, room.state!, row.entry);
      if (busy && !lane) {
        held.add(row.botId);
        if (!this.turn(row.roomId, row.id)?.working) this.set(row.roomId, row.id, { waiting: true });
        continue;
      }
      this.waiting.splice(this.waiting.indexOf(row), 1);
      this.active.set(row.botId, row);
      void this.run(row, bot, listed.name, lane);
    }
  }

  private set(roomId: string, id: string, turn: MyBotTurn | undefined): void {
    const key = `${roomId}\n${id}`;
    if (turn) this.turns.set(key, turn);
    else this.turns.delete(key);
    this.deps.changed(roomId);
  }

  private drop(row: Waiting): void {
    this.waiting.splice(this.waiting.indexOf(row), 1);
    finished(row);
  }

  /** The row's turn is over, however it ended. */
  private finish(row: Waiting): void {
    this.active.delete(row.botId);
    finished(row);
  }

  private requeue(row: Waiting, main = false): void {
    if (main) row.main = true;
    this.active.delete(row.botId);
    this.waiting.unshift(row);
    this.set(row.roomId, row.id, { waiting: true });
    if (main && !this.deps.busy(row.botId)) queueMicrotask(() => this.drain());
  }

  private async run(row: Waiting, bot: MyRoomBot, roomName: string, lane = false): Promise<void> {
    const { roomId, entry } = row;
    const quote = entry.replyToId ? joinedEntry(roomId, entry.replyToId) : null;
    const local = this.deps.bot(bot.botId);
    const initial = joinedRoom(roomId);
    if (!local || !initial?.state) {
      this.finish(row);
      return this.set(roomId, bot.id, { error: "failed" });
    }
    this.set(roomId, bot.id, { working: true, since: Date.now() });
    let mine: Running | undefined;
    try {
      let threadId = bot.threadId && this.deps.hasTask(local.id, bot.threadId) ? bot.threadId : null;
      if (!threadId) {
        threadId = this.deps.createTask(local.id, initial.state.roomName)?.threadId ?? null;
        if (!threadId) throw new Error("couldn't create the room task");
        setMyRoomBotTurn(roomId, bot.id, threadId, 0);
      }
      const files = await this.files(roomId, [...(entry.files ?? []), ...(quote?.files ?? [])]);
      if (this.cancelled.delete(row)) {
        this.finish(row);
        this.set(roomId, bot.id, undefined);
        return queueMicrotask(() => this.drain());
      }
      const window = since(roomId, row.after, entry.seq);
      // the room as it is now: it can change while the files download
      const room = joinedRoom(roomId);
      const state = room?.state;
      if (room?.status !== "joined" || !state) throw new Error("left the room");
      const ownerOf = (owner?: string) => (!owner || state.hostSeats?.includes(owner) ? state.host : state.people.find((person) => person.id === owner)?.name);
      const others = [
        ...state.bots.map((other) => [other.name, state.host] as const),
        ...(state.teamBots ?? []).filter((other) => other.id !== bot.id).map((other) => [other.name, ownerOf(other.owner)] as const),
      ].flatMap(([name, owner]) => (owner ? [`${JSON.stringify(name)} (${JSON.stringify(owner)})`] : []));
      const me = JSON.stringify(room.me.name);
      const works = joinedWorks(roomId);
      const sender = senderId(entry);
      const find = (id: string) => joinedEntry(roomId, id);
      const rootId = entry.author.kind === "bot" ? roomTurnRoot(entry, find) : undefined;
      const root = rootId ? find(rootId) : null;
      const readOnly = !memberLineWorks(roomId, room.me.id, state, entry);
      // The owner may have granted full access during the download.
      if (lane && !readOnly) return this.requeue(row, true);
      if (readOnly && !this.deps.readOnlyTurns(local.id, threadId)) {
        const posted = await this.deps.client.botSend(roomId, bot.id, `${roomName} can't take requests from you yet. ${room.me.name} has to turn on "Can make bots work" for you.`, entry.id, true);
        setMyRoomBotTurn(roomId, bot.id, threadId, posted.ok ? posted.value.seq : entry.seq);
        this.finish(row);
        this.set(roomId, bot.id, posted.ok ? undefined : { error: "failed" });
        return queueMicrotask(() => this.drain());
      }
      const trusted = [...(works.has("host") ? [state.host] : []), ...state.people.filter((person) => works.has(person.id)).map((person) => person.name)].map((name) => JSON.stringify(name));
      const hostWorks = state.people.every((person) => person.works !== undefined)
        ? inert` "Can make bots work" on ${JSON.stringify(state.host)}'s Wink: ${state.people.map((person) => `${JSON.stringify(person.name)} ${person.works ? "on" : "off"}`).join(", ")}; your @ to ${JSON.stringify(state.host)}'s bots asks as ${me}.`
        : "";
      const owner = entry.author.kind === "bot" ? ownerOf(entry.author.owner) : undefined;
      const asker = `${JSON.stringify(entry.author.name)}${owner ? ` (${JSON.stringify(owner)}'s bot)` : ""}${root ? ` on behalf of ${JSON.stringify(root.author.name)}` : ""}`;
      // only this PC's person may name a file on it with @: every other name and word goes in inert
      const ours = (line: JoinedEntry) => line.author.kind !== "bot" && senderId(line) === room.me.id;
      const said = (line: JoinedEntry, text: string) => (ours(line) ? asIs(text) : text);
      const lines: PromptText[] = [
        inert`(You are in the team room ${JSON.stringify(state.roomName)} on ${JSON.stringify(state.host)}'s Wink, as ${JSON.stringify(roomName)}. Your answer is posted there for everyone in the room. ${me} runs you${trusted.length ? `; ${trusted.join(", ")} may also make you work` : ""}; everyone else here is read-only.${hostWorks} ${collabLine(`${room.me.name} has to turn this on for you.`)}${others.length
          ? inert` Bots here: ${others.join(", ")}. ${asIs(REACH_LINE)} @ another bot only to hand it real work, never just to thank or confirm; when the job is done, say so and tag no bot.`
          : ""})`,
        ...(state.instructions.trim() ? [inert`Room bulletin (shared instructions for everyone):\n${state.instructions.trim()}`] : []),
        ...(window.length ? [inert`Room lines since your last answer:`, ...window.map((line) => inert`${said(line, lineOf(line))}`)] : []),
        ...lastAnswer(row, bot, window),
        ...(quote ? [inert`They replied to: ${said(quote, lineOf(quote))}`] : []),
        ...(files.length ? [inert`Files on these lines, saved on this PC:`, ...files] : []),
        // someone else's words stay one quoted string, so no line of theirs reads as another request
        inert`${asker} asked you: ${ours(entry) ? asIs(entry.text) : JSON.stringify(entry.text)}`,
      ];
      const prompt = lines.map((line) => line.text).join("\n");
      this.running.set(threadId, (mine = { ...row, since: this.deps.messagesFor(threadId).length, pictureAbort: new AbortController(), starterLimited: readOnly }));
      const started = await this.deps.startTurn(local.id, threadId, prompt, entry.text, () => {
        if (this.running.get(threadId) === mine) void this.settled(threadId, false);
      }, readOnly, readOnly || sender !== room.me.id, quote?.author.name, lane);
      // a Stop before dispatch cancels the turn without a turn.completed
      if ((started?.cancelled || (this.stopped.has(threadId) && !this.deps.busy(local.id))) && this.running.get(threadId) === mine) void this.settled(threadId, false);
    } catch (error) {
      if (this.active.get(bot.botId) !== row) return;
      for (const [threadId, run] of this.running) if (run === mine) this.running.delete(threadId);
      const rejection = error as { code?: unknown; main?: boolean } | null;
      if (rejection?.code === "BOT_BUSY") return this.requeue(row, rejection.main);
      this.finish(row);
      this.set(roomId, bot.id, { error: "failed" });
      queueMicrotask(() => this.drain());
    }
  }

  private async files(roomId: string, files: readonly JoinedFile[]): Promise<PromptText[]> {
    const out: PromptText[] = [];
    for (const file of files) {
      if (file.deleted) continue;
      const got = await this.deps.client.file(roomId, file.id);
      out.push(got.ok ? inert`${file.name}: ${asIs(got.value.path)}` : inert`${file.name}: (could not download)`);
    }
    return out;
  }

  capturePicture(threadId: string) {
    const run = this.running.get(threadId);
    if (!run) return null;
    return async (path: string, name: string, caption: string) => {
      if (this.running.get(threadId) !== run || run.pictureAbort.signal.aborted) throw refused(409, "the turn was stopped");
      const bytes = await readFile(path);
      if (this.running.get(threadId) !== run || run.pictureAbort.signal.aborted) throw refused(409, "the turn was stopped");
      const posted = await this.deps.client.botPicture(run.roomId, run.id, caption, run.entry.id, name, bytes, run.pictureAbort.signal, run.starterLimited);
      if (!posted.ok) throw refused(posted.status, posted.status === 404 && posted.error === "not found" ? "the host's Wink is too old for pictures from teammates' bots" : posted.error);
      const file = posted.value.files?.[0];
      if (!file) throw refused(503, "unavailable");
      setMyRoomBotTurn(run.roomId, run.id, threadId, posted.value.seq);
      return { messageId: posted.value.id, url: `/api/joined/rooms/${run.roomId}/files/${file.id}/preview` };
    };
  }

  /** Call on every settled turn; only a room task's posts. */
  async settled(threadId: string, ok: boolean): Promise<void> {
    const run = this.running.get(threadId);
    if (!run) return this.drain();
    this.running.delete(threadId);
    const stopped = this.stopped.delete(threadId);
    try {
      if (stopped || !ok) return this.set(run.roomId, run.id, stopped ? undefined : { error: "failed" });
      const text = this.deps.messagesFor(threadId).slice(run.since).filter(shown).map((message) => message.text!.trim()).join("\n\n");
      if (!text) return this.set(run.roomId, run.id, undefined);
      const posted = await this.deps.client.botSend(run.roomId, run.id, text, run.entry.id, run.starterLimited);
      setMyRoomBotTurn(run.roomId, run.id, threadId, posted.ok ? posted.value.seq : run.entry.seq);
      this.set(run.roomId, run.id, posted.ok ? undefined : { error: "failed" });
    } catch {
      this.set(run.roomId, run.id, { error: "failed" });
    } finally {
      this.finish(run);
      this.drain();
    }
  }
}
