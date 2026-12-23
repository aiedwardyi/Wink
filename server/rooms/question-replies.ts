import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { mentionedBots, typedText } from "../../shared/room-routing.ts";
import { groupOthers } from "../group-responders.ts";
import { redactSecretsInText } from "../redact.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import type { TaskResumePacket } from "../task-state.ts";
import { Ballot } from "./verdict.ts";

export function taggedQuestion(group: GroupRecord, responders: BotRecord[], text: string, picked?: string[]) {
  const typed = typedText(text);
  return !group.dm && responders.length > 1 && /[?？؟]/.test(typed) &&
    mentionedBots(typed, responders, picked, groupOthers(group)).length === responders.length;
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
  readonly groupId: string;
  private readonly store: Store;
  private readonly changed: () => void;
  private readonly rows: string[] = [];
  private text = "";
  private unsaved = "";
  private engine?: string;
  private failed = false;
  private readonly cwd?: string;
  private readonly desk?: string | null;
  end?: End;
  /** the question's other answers: a bot tagged in one of them starts once, after all of them are in */
  round?: { over: Promise<void>; tagged: Set<string> };
  /** a teammate's ask ends on its own row, so this reply's rows never end it */
  ask = false;
  active = false;
  instanceId?: string;
  private released?: () => void;

  constructor(store: Store, group: GroupRecord, bot: BotRecord, line: Message | undefined, snapshot: Snapshot | undefined, changed: () => void, threadId = group.threadId) {
    this.store = store;
    this.threadId = threadId;
    this.groupId = group.id;
    this.bot = bot;
    this.cwd = store.bot(bot.id)?.cwd;
    this.desk = group.pinnedCwd === undefined ? group.cwd ?? null : group.pinnedCwd;
    this.questionId = line?.id;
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
    const group = this.store.group(this.groupId);
    const desk = group?.pinnedCwd === undefined ? group?.cwd ?? null : group.pinnedCwd;
    return this.eligible() && desk === this.desk && this.store.bot(this.bot.id)?.cwd === this.cwd;
  }

  request(id: string) {
    const key = this.requests.get(id) ?? "room-card-" + randomUUID();
    this.requests.set(id, key);
    return key;
  }

  delta(text: string, engine: string) {
    if (this.end || this.failed) return;
    this.engine = engine;
    this.text += text;
  }

  /** A finished block is saved as its own row, or on purpose not at all. */
  said() {
    if (!this.snapshot) this.text = "";
  }

  private get stamp() {
    const { id: botId, name, color } = this.bot;
    return { from: { botId, name, color }, turnLineId: this.questionId, roomReplyId: this.id };
  }

  draft(): Message | undefined {
    if (!this.unsaved) return;
    return { ...this.stamp, id: this.slot, at: this.since, role: "bot", kind: "text", text: this.unsaved, stopped: true, askEnd: "failed" };
  }

  save(row: Row): Message | undefined {
    if (this.end || this.failed) return;
    let message: Message;
    try {
      message = this.store.appendMessage(this.threadId, { ...row, ...this.stamp });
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

  finish(cut?: "cancelled" | "failed") {
    if (this.end) return;
    const ended = (end?: "cancelled" | "failed") => ({ turnEnd: this.questionId ? true as const : undefined, askEnd: this.ask ? undefined : end });
    if (!this.failed && this.text.trim()) {
      cut ??= "failed";
      const row = { role: "bot", kind: "text", text: this.text, engine: this.engine, stopped: true } as const;
      try {
        if (this.ask) this.notice({ ...row, text: redactSecretsInText(this.text) }, false);
        else this.save({ ...row, ...ended(cut) });
      } catch {
        // save keeps the failed draft available to reconnecting clients.
      }
    }
    const last = this.rows.at(-1);
    if (last && !this.failed && (this.snapshot || cut) && !this.store.row(this.threadId, last)?.turnEnd) {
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

  answer() {
    if (this.end !== "answered" || !this.eligible()) return;
    const rows = this.rows.flatMap(id => this.store.row(this.threadId, id) ?? []).filter(row =>
      row.roomReplyId === this.id && row.turnLineId === this.questionId && row.from?.botId === this.bot.id &&
      !row.stopped && !row.askEnd && !row.summarized && !row.comm && row.replySource !== "commentary" && row.replySource !== "summary" && row.text?.trim());
    if (rows.length) return { botId: this.bot.id, messageIds: rows.map(row => row.id), texts: rows.map(row => row.text ?? "") };
  }
}

export class RoomReplies {
  private readonly runs = new Map<string, RoomReply>();
  private readonly unsaved = new Map<string, Message[]>();
  private readonly waiting = new Set<() => void>();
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

  active(threadId: string) {
    return this.in(threadId).filter(run => run.active);
  }

  slot(threadId: string, botId: string) {
    return this.active(threadId).find(run => run.bot.id === botId)?.slot ?? threadId;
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
  ): Promise<void> {
    const threadId = group.threadId;
    const through = (rows: Message[]) => rows.slice(0, rows.findIndex(row => row.id === line.id) + 1);
    const snapshot = { messages: through(this.store.activePath(threadId)), reference: through(this.store.messagesFor(threadId)), packet };
    if (!snapshot.messages.length || !snapshot.reference.length) return;
    const runs = [...new Map(bots.map(bot => [bot.id, bot])).values()].map(bot => new RoomReply(this.store, group, bot, line, snapshot, () => this.changed(group.id, threadId)));
    let over!: () => void;
    const round = { over: new Promise<void>((resolve) => { over = resolve; }), tagged: new Set<string>() };
    for (const run of runs) run.round = round;
    const desk = group.pinnedCwd === undefined ? group.cwd : group.pinnedCwd;
    const folders = await Promise.all(runs.map(run => Promise.all((desk ? [desk] : roots(run.bot.id)).map(canonical)).catch(() => [])));
    const pending: Promise<void>[] = [];
    for (const [i, run] of runs.entries()) {
      const prior = pending.filter((_, j) => overlap(folders[i], folders[j]));
      pending.push((async () => {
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
        }
      })());
    }
    await Promise.allSettled(pending);
    over();
    if (cancelled()) return;
    const answers = runs.flatMap(run => run.answer() ?? []);
    if (answers.length < 2) return;
    const ballot = new Ballot(answers.map(answer => answer.botId), line.text ?? "");
    for (const answer of answers) ballot.record(answer.botId, answer.texts);
    const verdict = ballot.result();
    if (!verdict) return;
    const ids = new Set(answers.flatMap(answer => answer.messageIds));
    const last = this.store.findLastOnPath(threadId, row => ids.has(row.id));
    if (last) this.store.patchRow(threadId, last.id, { verdict });
  }
}
