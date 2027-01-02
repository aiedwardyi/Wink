import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { councilView, hasSeat, type CouncilEnd, type CouncilSeatState, type CouncilVerdict, type CouncilVote, type LiveCouncil } from "../../shared/council.ts";
import { mentionedBots, mentionsAnyone, roomWords, typedText } from "../../shared/room-routing.ts";
import { groupOthers } from "../group-responders.ts";
import { isOrder } from "../quick-route.ts";
import { hasTable, makeTable } from "../lazy-table.ts";
import { messageDatabase } from "../message-db.ts";
import { redactSecretsInText } from "../redact.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { isStatusTurn } from "../task-asks.ts";
import type { TaskResumePacket } from "../task-state.ts";
import { openPicks, readVote } from "./verdict.ts";

export function taggedQuestion(group: GroupRecord, responders: BotRecord[], text: string, picked?: string[], mentionAt?: number[]) {
  const typed = typedText(text);
  return !group.dm && responders.length > 1 && /[?？؟]/.test(typed) &&
    mentionedBots(typed, responders, picked, groupOthers(group), "active", mentionAt).length === responders.length;
}

const CHOICE = /\sor\s|아니면/i;
const ASKS = /[?？]\s*$/;
// orders to look at something, which the busy-chat router lets pass
const DIG = /^(?:(?:please|pls|now|first|then|and|ok|okay|so|can|could|would|will|you|u|we)[\s,]+)*(?:re-?read|read|review|rebuild|investigate|inspect|scan|search|find|debug|verify|analy[sz]e)\b/i;
const FILE = /(?<![\w/])[\w/-]+\.[a-z]\w{0,4}\b/i;
/** What only a look at the project tells: nobody has a view on whether the build is green. */
const FACT = /\b(?:build|tests?|ci|pipeline|deploy(?:ment)?|branch|commits?|prs?|pull requests?|merged?|server|site|login|bugs?|crash(?:es)?|tickets?|issues?|backups?|logs?|readme|migration|status|files?)\b|빌드|테스트|배포|브랜치|커밋|서버|버그|이슈|티켓|백업|상태|파일/i;
const WHO = /^who(?:'s| is| has| owns| does| did| will| takes| can)\b|누가|누구/i;
/** Says how to answer, so it orders no work. */
const HOW = /\b(?:pick|choose) (?:one|a side)\b|^keep it (?:short|brief|simple)\b|^give (?:me |us )?(?:a|one|your|the) (?:\w+ )?(?:reason|answer|opinion|view|pick)\b|골라 ?(?:줘|주세요|봐)/gi;
const VIEW = /\b(?:should|better|best|worth|prefer|favorite|favourite|recommend|opinion)\b|좋을까|나을까|나아|할까|살까|갈까|추천/i;
const OPEN = /^(?:which\b|what do we\b|where for\b|what about\b|how about\b)|어느|어떤|뭐가/i;
const LOOKUP = /^(?:is|are|was|were|do|does|did|has|have|had|can|could|will|when|where|what|how)\b|했어|됐어|인가요|맞아/i;
const PERSONAL = /^(?:buy\b|read a book\b)|(?:할까|살까|갈까)[?？]$/i;

/** A question to several bots, each tagged or with @everyone, that asks for a view: no order and no status question. */
export function councilQuestion(group: GroupRecord, responders: BotRecord[], text: string, picked?: string[], mentionAt?: number[]) {
  if (group.dm || responders.length < 2) return false;
  if (!taggedQuestion(group, responders, text, picked, mentionAt) && !mentionsAnyone(text, [])) return false;
  const lines = typedText(text).split(/\n+/).map((line) => roomWords(line, responders));
  const words = lines.join(" ");
  // words like "morning" and "release" mark a status question, and stand in plenty of others too
  const status = isStatusTurn(words);
  // a dot inside a file name ends no sentence
  const sentences = lines.flatMap((line) => line.split(/(?<=[.!?])\s+|(?<=[。！？؟])/)).map((sentence) => sentence.trim()).filter(Boolean);
  let asks = false;
  for (const sentence of sentences) {
    const rest = sentence.replace(HOW, "").trim();
    if (!rest) continue;
    const choice = ASKS.test(rest) && CHOICE.test(rest);
    const personal = choice && PERSONAL.test(rest) && !/\b(?:and|then|please|you)\b|:|줘|주세요/i.test(rest);
    if (!personal && (isOrder(rest) || DIG.test(rest))) return false;
    if (!ASKS.test(rest)) {
      if (asks && /[\p{L}\p{N}]/u.test(rest)) return false;
      continue;
    }
    if (WHO.test(rest)) return false;
    if (!VIEW.test(rest)) {
      if (status || FACT.test(rest) || FILE.test(rest)) return false;
      if (!OPEN.test(rest) && (!choice || LOOKUP.test(rest))) return false;
    }
    asks = true;
  }
  return asks;
}

// A not-yet-created workspace may still sit under a link to another member's folder.
async function canonical(path: string): Promise<string> {
  const full = resolve(path);
  try {
    return await realpath(full);
  } catch (error) {
    const parent = dirname(full);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === full) throw error;
    return join(await canonical(parent), basename(full));
  }
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function overlap(a: string[], b: string[]) {
  return !a.length || !b.length || a.some(root => b.some(other => contains(root, other) || contains(other, root)));
}

type Snapshot = { messages: Message[]; reference: Message[]; packet: TaskResumePacket | null };
type Row = Omit<Message, "id" | "at">;
type End = "cancelled" | "failed" | "answered" | "empty";
/** A short answer's outcome: its words, why there are none, or that the bot's normal turn answers. */
export type ShortAnswer = { text: string; engine: string; model?: string } | { end: CouncilEnd } | { turn: "asked" | "lookup" | "work"; limit?: true; file?: true };
export type CouncilRun = {
  answer(run: RoomReply): Promise<ShortAnswer>;
  /** inside the answer's own save, so what is kept with it is there or neither is */
  saving?(run: RoomReply, rowId: string): void;
  /** the short answer is saved, or its seat ended without one */
  over(run: RoomReply): void;
  /** an open question's verdict from what the bots said */
  judge(line: Message, answers: { botId: string; text: string }[], signal: AbortSignal): Promise<CouncilVerdict | undefined>;
};

export class RoomReply {
  readonly id = randomUUID();
  readonly slot = "room-reply-" + this.id;
  readonly since = Date.now();
  readonly requests = new Map<string, string>();
  readonly bot: BotRecord;
  readonly threadId: string;
  /** the line this reply answers; a turn no message started has none */
  questionId?: string;
  /** a tagged question to several bots answers from one shared view of the chat */
  readonly snapshot?: Snapshot;
  private readonly question: string;
  readonly groupId: string;
  private readonly store: Store;
  private readonly changed: () => void;
  private readonly rows: string[] = [];
  private text = "";
  /** the words a line cut, until their message goes on or another one begins */
  private half = "";
  private itemId?: string;
  private unsaved = "";
  private engine?: string;
  private failed = false;
  private readonly cwd?: string;
  /** ends the short answer's call with the reply */
  readonly abort = new AbortController();
  /** the bot answers in short words outside its own turn, so no event of that turn belongs here */
  short = false;
  /** a council seat's normal turn carries its vote on its last row; `full` keeps that answer a message of its own */
  voting?: Pick<CouncilVote, "full">;
  end?: End;
  /** the question's other answers: a bot tagged in one of them starts once, after all of them are in */
  round?: { over: Promise<void>; tagged: Set<string> };
  /** a teammate's ask ends on its own row, so this reply's rows never end it */
  ask = false;
  active = false;
  /** its plan was used up before this turn moved on to the next one */
  limited?: true;
  /** the question came with a file, so its turn is told no more than one without a card */
  file?: true;
  instanceId?: string;
  private released?: () => void;

  constructor(store: Store, group: GroupRecord, bot: BotRecord, line: Message | undefined, snapshot: Snapshot | undefined, changed: () => void, threadId = group.threadId) {
    this.store = store;
    this.threadId = threadId;
    this.groupId = group.id;
    this.bot = bot;
    this.cwd = store.bot(bot.id)?.cwd;
    this.questionId = line?.id;
    this.question = line?.text ?? "";
    this.snapshot = snapshot;
    this.changed = changed;
  }

  eligible() {
    const group = this.store.group(this.groupId);
    const bot = this.store.bot(this.bot.id);
    if (!this.snapshot) return Boolean(bot && group?.memberIds.includes(this.bot.id) && this.store.groupTaskByThread(this.groupId, this.threadId));
    return Boolean(group?.threadId === this.threadId && group.memberIds.includes(this.bot.id) && bot && !bot.hidden);
  }

  canStart() {
    if (!this.snapshot) return !this.end && this.eligible();
    return this.eligible() && this.store.bot(this.bot.id)?.cwd === this.cwd;
  }

  /** Without a seat on the question's row there is no vote. */
  get votes() {
    const council = this.voting && this.store.row(this.threadId, this.questionId ?? "")?.council;
    return council && hasSeat(council, this.bot.id) ? this.voting : undefined;
  }

  request(id: string) {
    const key = this.requests.get(id) ?? "room-card-" + randomUUID();
    this.requests.set(id, key);
    return key;
  }

  delta(text: string, engine: string, itemId?: string) {
    if (this.end || this.failed) return;
    this.engine = engine;
    if (this.itemId && itemId && this.itemId !== itemId) this.text = this.half = "";
    this.itemId = itemId ?? this.itemId;
    this.text = (this.text || this.half) + text;
  }

  /** A finished block is saved as its own row, or on purpose not at all. */
  said(beforeLine?: boolean) {
    if (this.snapshot) return;
    this.half = beforeLine ? this.text : "";
    this.text = "";
  }

  private get stamp() {
    const { id: botId, name, color } = this.bot;
    return { from: { botId, name, color }, turnLineId: this.questionId, roomReplyId: this.id };
  }

  draft(): Message | undefined {
    if (!this.unsaved) return;
    return { ...this.stamp, id: this.slot, at: this.since, role: "bot", kind: "text", text: this.unsaved, stopped: true, askEnd: "failed" };
  }

  save(row: Row, also?: (rowId: string) => void): Message | undefined {
    if (this.end || this.failed) return;
    let message: Message;
    try {
      if (also) {
        const id = randomUUID();
        this.store.appendTogether(this.threadId, [{ ...row, ...this.stamp, id }], () => also(id));
        message = this.store.row(this.threadId, id)!;
      } else message = this.store.appendMessage(this.threadId, { ...row, ...this.stamp });
    } catch (error) {
      this.failed = true;
      this.unsaved = redactSecretsInText((row.kind === "text" && row.text) || this.text);
      this.changed();
      throw error;
    }
    if (row.kind === "text") {
      this.rows.push(message.id);
      this.text = "";
    }
    return message;
  }

  notice(row: Row, tied = true) {
    try {
      this.store.appendMessage(this.threadId, { ...row, ...this.stamp, turnLineId: tied ? this.questionId : undefined });
    } catch (error) {
      // A failed diagnostic must not interrupt driver cleanup or replace a saved draft.
      console.error("Could not save room activity", error);
    }
  }

  /** What these texts vote for. */
  read(texts: string[]) {
    return readVote(texts, this.question);
  }

  finish(cut?: "cancelled" | "failed") {
    if (this.end) return;
    this.abort.abort();
    const unfinished = this.text.trim();
    if (unfinished || this.half) cut ??= "failed";
    const { votes } = this;
    const read = votes && !cut && !this.failed ? this.read(this.texts()) : undefined;
    // without a pick the card has nothing to show for it: a turn's work must not stand folded there
    const vote = read && { vote: { ...read, ...(read.pick ? votes : { full: true as const }) } };
    const ended = (end?: "cancelled" | "failed") => ({ turnEnd: this.questionId ? true as const : undefined, askEnd: this.ask ? undefined : end, ...vote });
    if (!this.failed && unfinished) {
      const row = { role: "bot", kind: "text", text: this.text, engine: this.engine, stopped: true } as const;
      try {
        if (this.ask) this.notice({ ...row, text: redactSecretsInText(this.text) }, false);
        else this.save({ ...row, ...ended(cut) });
      } catch {
        // save keeps the failed draft available to reconnecting clients.
      }
    }
    const last = this.rows.at(-1);
    if (last && !this.failed && (this.snapshot || cut) && (vote || !this.store.row(this.threadId, last)?.turnEnd)) {
      try {
        this.store.patchRow(this.threadId, last, ended(cut));
      } catch {
        this.failed = true;
      }
    }
    this.end = this.failed ? "failed" : cut ?? (this.rows.length ? "answered" : "empty");
  }

  // An interrupt ends the answer immediately, but the workspace stays claimed until the driver settles.
  async waitForRelease() {
    if (this.active) await new Promise<void>(resolve => { this.released = resolve; });
  }

  release() {
    this.active = false;
    this.released?.();
  }

  private texts() {
    return this.rows.flatMap(id => this.store.row(this.threadId, id) ?? []).filter(row =>
      row.roomReplyId === this.id && row.turnLineId === this.questionId && row.from?.botId === this.bot.id &&
      !row.stopped && !row.askEnd && !row.summarized && !row.comm && row.replySource !== "commentary" && row.replySource !== "summary" && row.text?.trim())
      .map(row => row.text ?? "");
  }

  answer() {
    if (this.end !== "answered" || !this.eligible()) return;
    const texts = this.texts();
    if (texts.length) return { botId: this.bot.id, texts };
  }
}

export class RoomReplies {
  private readonly runs = new Map<string, RoomReply>();
  private readonly unsaved = new Map<string, Message[]>();
  private readonly waiting = new Set<() => void>();
  private readonly councils = new Map<string, LiveCouncil & { threadId: string }>();
  private readonly asking = openCouncils();
  private readonly store: Store;
  private readonly update: (group: GroupRecord) => void;

  constructor(store: Store, update: (group: GroupRecord) => void) {
    this.store = store;
    this.update = update;
  }

  get(slot: string) {
    return this.runs.get(slot);
  }

  room(slot: string) {
    return this.get(slot)?.threadId ?? slot;
  }

  in(threadId: string) {
    return [...this.runs.values()].filter(run => run.threadId === threadId);
  }

  /** The bots at work on a turn of their own; `short`: also the ones that only answer in short words. */
  active(threadId: string, short = false) {
    return this.in(threadId).filter(run => run.active && (short || !run.short));
  }

  slot(threadId: string, botId: string) {
    return this.active(threadId).find(run => run.bot.id === botId)?.slot ?? threadId;
  }

  /** The questions still being answered, for the windows open now. */
  live(threadId: string): LiveCouncil[] {
    return [...this.councils.values()].filter(council => council.threadId === threadId).map(({ threadId: _, ...live }) => live);
  }

  route(threadId: string, key: string) {
    for (const run of this.in(threadId)) {
      if (run.end || !run.eligible()) continue;
      for (const [requestId, card] of run.requests) {
        if (key === card) return { slot: run.slot, requestId, instanceId: run.instanceId };
      }
    }
  }

  snapshot(threadId: string) {
    return [...this.unsaved.get(threadId) ?? [], ...this.in(threadId).flatMap(run => run.draft() ?? [])];
  }

  forget(threadId: string) {
    this.unsaved.delete(threadId);
    for (const run of this.in(threadId)) run.finish("cancelled");
    this.wake();
  }

  wake() {
    for (const check of this.waiting) check();
  }

  /** A slot for a bot that starts while another holds the main chat. */
  open(group: GroupRecord, threadId: string, bot: BotRecord): RoomReply {
    const run = new RoomReply(this.store, group, bot, undefined, undefined, () => this.changed(group.id, threadId), threadId);
    this.runs.set(run.slot, run);
    return run;
  }

  /** Ends a reply and gives its slot back once the engine let go. */
  async close(run: RoomReply, settled?: (run: RoomReply) => void): Promise<void> {
    run.finish("failed");
    await run.waitForRelease();
    this.runs.delete(run.slot);
    const draft = run.draft();
    if (draft && this.store.group(run.groupId)) {
      this.unsaved.set(run.threadId, [...this.unsaved.get(run.threadId) ?? [], draft]);
      this.changed(run.groupId, run.threadId);
    }
    try {
      settled?.(run);
    } finally {
      run.requests.clear();
    }
  }

  private changed(groupId: string, threadId: string) {
    const current = this.store.group(groupId);
    if (current?.threadId === threadId) this.update(current);
  }

  private wait(ready: () => boolean) {
    return new Promise<void>(resolve => {
      const check = () => {
        if (!ready()) return;
        this.waiting.delete(check);
        resolve();
      };
      this.waiting.add(check);
      check();
    });
  }

  /** Asked for the card, a bot answers with an AI that has no seat there. A card needs two. */
  leaveCouncil(groupId: string, threadId: string, lineId: string, botId: string) {
    const council = this.store.row(threadId, lineId)?.council;
    if (!council || !hasSeat(council, botId)) return;
    delete this.councils.get(lineId)?.seats[botId];
    const seats = council.seats.filter((seat) => seat.botId !== botId);
    if (seats.length > 1) this.store.patchRow(threadId, lineId, { council: { ...council, seats } });
    else this.dissolve(threadId, lineId);
    this.changed(groupId, threadId);
    this.wake();
  }

  /** From here on the answers are normal messages. */
  private dissolve(threadId: string, lineId: string) {
    this.councils.delete(lineId);
    this.store.patchRow(threadId, lineId, { council: undefined });
    this.asking.delete(lineId);
  }

  /** The bot's short answer, saved as its message. False: its normal turn answers. */
  private async short(run: RoomReply, council: CouncilRun, seats: LiveCouncil["seats"]): Promise<boolean> {
    const { id: botId } = run.bot;
    run.short = run.active = true;
    this.runs.set(run.slot, run);
    this.changed(run.groupId, run.threadId);
    const cut = new Promise<ShortAnswer>(resolve => { run.abort.signal.addEventListener("abort", () => resolve({ end: "stopped" }), { once: true }); });
    const answer = await Promise.race([cut, council.answer(run).catch((): ShortAnswer => ({ end: "failed" }))]);
    if (!run.end && !run.eligible()) run.finish("cancelled");
    if (!run.end && "turn" in answer) {
      run.short = run.active = false;
      run.voting = answer.turn === "asked" && !answer.file ? {} : { full: true };
      run.limited = answer.limit;
      run.file = answer.file;
      this.runs.delete(run.slot);
      seats[botId] = answer.turn;
      return false;
    }
    if (!run.end && "text" in answer) {
      const { model, text } = answer;
      try {
        run.save({ role: "bot", kind: "text", text, engine: answer.engine, turnEnd: true, vote: { ...run.read([text]), model } }, (rowId) => council.saving?.(run, rowId));
        run.finish();
      } catch (error) {
        console.error("Room reply failed", error);
      }
    }
    if (run.end !== "answered") seats[botId] = run.end === "cancelled" ? "stopped" : "end" in answer ? answer.end : "failed";
    run.active = false;
    try {
      // before any wait: another answer saved in between would count as this one's
      council.over(run);
    } catch (error) {
      console.error("Room reply failed", error);
    }
    await this.close(run);
    return true;
  }

  async run(
    group: GroupRecord,
    line: Message,
    bots: BotRecord[],
    roots: (id: string) => string[],
    cancelled: () => boolean,
    dispatch: (reply: RoomReply) => Promise<unknown>,
    packet: TaskResumePacket | null = null,
    settled?: (run: RoomReply) => void,
    available: (bot: BotRecord) => boolean = () => true,
    councilRun?: CouncilRun,
    before?: Promise<unknown>,
  ): Promise<void> {
    const threadId = group.threadId;
    const card = this.store.row(threadId, line.id)?.council;
    const sits = ({ id }: BotRecord) => Boolean(card && hasSeat(card, id));
    // with no seat among them the bots answer a normal line
    const council = bots.some(sits) ? councilRun : undefined;
    if (!council) await before;
    const through = (rows: Message[]) => rows.slice(0, rows.findIndex(row => row.id === line.id) + 1);
    const snapshot = { messages: through(this.store.activePath(threadId)), reference: through(this.store.messagesFor(threadId)), packet };
    if (!snapshot.messages.length || !snapshot.reference.length) return;
    const runs = [...new Map(bots.map(bot => [bot.id, bot])).values()].map(bot => new RoomReply(this.store, group, bot, line, snapshot, () => this.changed(group.id, threadId)));
    let over!: () => void;
    const round = { over: new Promise<void>((resolve) => { over = resolve; }), tagged: new Set<string>() };
    for (const run of runs) run.round = round;
    const seats: Record<string, CouncilSeatState> = Object.fromEntries(runs.filter(run => sits(run.bot)).map(run => [run.bot.id, "asked" as const]));
    const live = { id: line.id, threadId, seats };
    if (council) {
      this.councils.set(line.id, live);
      this.asking.add(threadId, line.id);
    }
    const seated = () => this.councils.get(line.id) === live;
    const change = () => {
      // a restart asks only the seats still owed, and those alone never close the card
      const seatCount = this.store.row(threadId, line.id)?.council?.seats.length ?? 0;
      // most were asked to do something: these are normal answers, not votes
      if (seated() && Object.values(seats).filter(state => state === "work").length * 2 > seatCount) this.dissolve(threadId, line.id);
      this.changed(group.id, threadId);
    };
    const short = runs.map(async run => {
      if (!council || !seats[run.bot.id] || cancelled() || !run.eligible()) return false;
      const done = await this.short(run, council, seats);
      change();
      return done;
    });
    const desk = group.pinnedCwd === undefined ? group.cwd : group.pinnedCwd;
    const folders = await Promise.all(runs.map(run => Promise.all((desk ? [desk] : roots(run.bot.id)).map(canonical)).catch(() => [])));
    const pending: Promise<void>[] = [];
    const out = new Set(runs);
    // only a normal turn works in its folder: a look-up never waits for another bot's short answer
    const claimed: { folders: string[]; over: Promise<void> }[] = [];
    for (const [i, run] of runs.entries()) {
      const work = async (prior: Promise<void>[]) => {
        await before;
        await Promise.allSettled(prior);
        const ready = () => cancelled() || !run.canStart() || available(run.bot);
        while (!ready()) await this.wait(ready);
        if (cancelled() || !run.canStart()) return;
        this.runs.set(run.slot, run);
        try {
          await dispatch(run);
        } catch (error) {
          console.error("Room reply failed", error);
        } finally {
          await this.close(run, settled);
          if (seats[run.bot.id] && run.end !== "answered") seats[run.bot.id] = run.end === "cancelled" ? "stopped" : run.limited ? "limit" : "failed";
        }
      };
      pending.push((async () => {
        if (await short[i]) return;
        const over = work(claimed.filter((other) => overlap(folders[i], other.folders)).map((other) => other.over));
        claimed.push({ folders: folders[i], over });
        await over;
      })().finally(() => {
        out.delete(run);
        this.wake();
      }));
    }
    const all = Promise.allSettled(pending).then(over);
    if (council) await this.decide(line, live, group.id, council, Promise.all(short), this.wait(() => ![...out].some(run => seats[run.bot.id])), cancelled);
    await all;
  }

  /** What the answers' own rows cannot say goes on the question once: the seats that ended without one, and an open question's verdict. A Stop settles it right then. */
  private async decide(line: Message, live: LiveCouncil & { threadId: string }, groupId: string, council: CouncilRun, short: Promise<unknown>, all: Promise<unknown>, cancelled: () => boolean) {
    const { threadId } = live;
    const seated = () => this.councils.get(line.id) === live;
    const until = async (done: Promise<unknown>) => {
      let over = false;
      void done.then(() => { over = true; this.wake(); }, () => { over = true; this.wake(); });
      await this.wait(() => over || cancelled());
    };
    const asked = this.store.row(threadId, line.id)?.council;
    const answers = () => this.store.messagesFor(threadId).flatMap((row) => row.vote && row.turnLineId === line.id && row.from && asked && hasSeat(asked, row.from.botId) ? [{ botId: row.from.botId, text: row.text ?? "", vote: row.vote }] : []);
    let read = 0;
    const judge = async () => {
      const given = answers();
      if (!seated() || cancelled() || given.length === read || !openPicks(given.map(({ vote }) => vote), line.text ?? "")) return;
      read = given.length;
      live.judging = true;
      this.changed(groupId, threadId);
      const call = new AbortController();
      let verdict: CouncilVerdict | undefined;
      await until(council.judge(line, given.map(({ botId, text }) => ({ botId, text })), call.signal).then((found) => { verdict = found; }));
      call.abort();
      if (cancelled()) return;
      live.judging = undefined;
      // the count never falls: a second reading that finds fewer changes nothing
      if (verdict && verdict.agree.length >= (live.verdict?.agree.length ?? 0)) live.verdict = verdict;
      this.changed(groupId, threadId);
    };
    await until(short);
    await judge();
    // a look-up still out may take long: what is in stands until then
    await until(all);
    await judge();
    if (!seated()) return;
    this.councils.delete(line.id);
    const saved = this.store.row(threadId, line.id)?.council;
    const answered = new Set(answers().map(({ botId }) => botId));
    const ended = Object.entries(live.seats).map(([botId, state]): [string, CouncilEnd] => [botId, state === "failed" || state === "limit" ? state : "stopped"]);
    const ends = Object.fromEntries([...Object.entries(saved?.ends ?? {}), ...ended].filter(([botId]) => !answered.has(botId)));
    const settled = saved && { ...saved, ends: Object.keys(ends).length ? ends : undefined, ...(live.verdict ? { verdict: live.verdict } : {}) };
    if (settled?.verdict) {
      const { decided, sides } = councilView(line.id, settled, this.store.messagesFor(threadId));
      // later answers can outvote what was written from the first ones
      if (!decided || sides[0]!.key) settled.verdict = undefined;
    }
    if (settled && (settled.verdict || saved!.verdict || saved!.ends || settled.ends)) this.store.patchRow(threadId, line.id, { council: settled });
    this.asking.delete(line.id);
    this.changed(groupId, threadId);
  }

  /** At start: the questions the last run of Wink left open. A seat nobody asks again reads as stopped. */
  closeCut(asked: (lineId: string) => readonly string[]) {
    for (const { threadId, lineId } of this.asking.all()) {
      const council = this.store.row(threadId, lineId)?.council;
      if (council) {
        const answered = new Set(this.store.rowsFrom(threadId, new Set([lineId])).flatMap((row) => row.vote && row.turnLineId === lineId && row.from ? [row.from.botId] : []));
        const cut = council.seats.map(({ botId }) => botId).filter((botId) => !answered.has(botId) && !council.ends?.[botId] && !asked(lineId).includes(botId));
        if (cut.length) this.store.patchRow(threadId, lineId, { council: { ...council, ends: { ...council.ends, ...Object.fromEntries(cut.map((botId): [string, CouncilEnd] => [botId, "stopped"])) } } });
      }
      this.asking.delete(lineId);
    }
  }
}

/** The questions this PC is getting answers to, kept over a restart. Another PC's open question is not in here. */
function openCouncils() {
  const table = () => makeTable(messageDatabase(), "open_councils", "line_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL");
  return {
    add: (threadId: string, lineId: string) => void table().prepare("INSERT OR REPLACE INTO open_councils (line_id, thread_id) VALUES (?, ?)").run(lineId, threadId),
    delete: (lineId: string) => void table().prepare("DELETE FROM open_councils WHERE line_id = ?").run(lineId),
    all: () => hasTable(messageDatabase(), "open_councils")
      ? messageDatabase().prepare("SELECT thread_id, line_id FROM open_councils ORDER BY rowid").all().map((row) => ({ threadId: String(row.thread_id), lineId: String(row.line_id) }))
      : [],
  };
}
