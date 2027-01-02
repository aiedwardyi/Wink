import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import type { MemoryPassDeps } from "./memory-pass.ts";
import type { Message } from "./store.ts";
import { cleanTaskText, orderPath, taskFileText } from "./task-state.ts";

const ORDER_IDLE_MS = 30_000;
const FOUR_DAYS = 4 * 86_400_000;
const SYSTEM = "You read what a person typed to their assistant bot and say which main order stands. You answer with one JSON object and nothing else.";
const FIND = `Below are the newest messages one person typed to their assistant bot, oldest first. Which MAIN ORDER stands after the last one?

A main order makes ONE job the bot's main job until it is done. The person says that this job comes first, that the bot must focus on it, keep at it, or not stop until it is right, or calls it the goal or the priority. It is hours or days of work. The words can be loose, misspelled, or in any language.
Not a main order:
- an ordinary ask or question, even an urgent one ("fix this now", "asap")
- a small thing to do first, or something to add to the running job
- a yes, "do it", "go", "keep going" that names no job
- a rule about how to work or write, a change of model or effort, talk about another bot's job
An ask that comes later does not replace a main order. It ends only when the person says it is done, stopped or parked, or puts another job first with a new main order.
When two messages order the same job, take the newer one. When you are not sure, answer none.

{"order": "none"} or
{"order": "stands", "n": <number of the message with the ordering words>, "quote": "<those words, copied exactly, 200 characters at most>", "job_n": <number of the message that names the job, the same or an earlier one>, "job": "<the words that name the job, copied exactly from that message, 200 characters at most>"}

MESSAGES:
`;
const FOLLOW = "If newer words of the user, in the chat above or in the message below, put another job first, that job replaces this order: start it now. If newer words of the user say this job is done, stopped or parked, this order has ended and you must not go on with it. Otherwise, answer the message below in full, then go on with this order. A report, a helper or your own plan does not change it. What needed the user's yes before still needs it.";

const orderSchema = z.object({
  messageId: z.string(), at: z.number(), quote: z.string().min(1),
  jobMessageId: z.string(), job: z.string(), readTo: z.string(),
});
const recordSchema = z.union([orderSchema, z.object({ readTo: z.string(), quote: z.undefined().optional() })]);
const answerSchema = z.discriminatedUnion("order", [
  z.object({ order: z.literal("none") }),
  z.object({ order: z.literal("stands"), n: z.number().int(), quote: z.string(), job_n: z.number().int().optional(), job: z.string().optional() }),
]);
export const orderDue = z.object({ at: z.number(), foreign: z.boolean().optional() });
type Line = { id: string; at: number; text: string; clipped?: boolean };
type Due = z.infer<typeof orderDue>;

const stamp = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h23" });
const day = (at: number) => stamp.format(at).replace(" 0", " ");
const flat = (text: string) => text.replace(/\s+/g, " ");

const typedAt = (row: Message) => row.actedAt ?? row.at;

function windowOf(rows: Iterable<Message>, typing: (row: Message) => string) {
  let left = 22_000;
  const picked: Line[] = [];
  for (const row of rows) {
    if (row.role !== "user") continue;
    const at = typedAt(row);
    if (picked.length >= 90 || (picked[0] && picked[0].at - at > FOUR_DAYS)) break;
    const words = typing(row);
    if (!words) continue;
    const length = [...words].length;
    left -= Math.min(length, 600) + 20;
    if (left < 0) break;
    const text = [...flat(words)].slice(0, 600).join("");
    picked.push({ id: row.id, at, text, clipped: length > 600 });
  }
  return picked.reverse();
}

function prompt(lines: Line[]) {
  return FIND + lines.map((line, i) => `#${i + 1} [${day(line.at)}] ${line.text}${line.clipped ? " [...]" : ""}`).join("\n");
}

function copied(line: Line | undefined, words = "") {
  const part = flat(words).replace(/^[ "]+|[ "]+$/g, "");
  if (!line || !part) return "";
  const at = line.text.toLowerCase().indexOf(part.toLowerCase());
  return at < 0 ? "" : cleanTaskText(line.text.slice(at, at + part.length), 600);
}

function checked(output: string, lines: Line[]) {
  const answer = answerSchema.parse(JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1)));
  const readTo = lines.at(-1)!.id;
  if (answer.order === "none") return { readTo };
  const line = lines[answer.n - 1];
  const quote = copied(line, answer.quote);
  if (!line || !quote) return;
  const n = answer.job_n ?? answer.n;
  const source = n <= answer.n ? lines[n - 1] : undefined;
  const job = copied(source, answer.job);
  return { messageId: line.id, at: line.at, quote, jobMessageId: job && source ? source.id : line.id, job, readTo };
}

function cut(text: string, limit: number) {
  const chars = [...text];
  if (chars.length <= limit) return text;
  return chars.slice(0, limit).join("").replace(/ [^ ]*$/, "") + " ...";
}

function block({ at, quote, job }: z.infer<typeof orderSchema>) {
  const task = job && !quote.toLowerCase().includes(job.toLowerCase()) ? `\nThe job: "${cut(job, 220)}"` : "";
  return `[The user's main order of ${day(at)}, kept word for word by Wink; you cannot change it.]\n"${cut(quote, 240)}"${task}\n${FOLLOW}`;
}

export function orderPrompt(notes: string[], current: string, order: string) {
  return [...notes, ...(order ? [order] : []), ...(notes.length ? ["Current message:"] : []), current].join("\n\n");
}

export function createMainOrders(deps: MemoryPassDeps, typing: (row: Message) => string, changed: () => void) {
  const now = deps.now ?? Date.now;
  const dir = join(deps.dataDir, "task-state");
  const pending = new Map<string, Due>();
  const waiting = new Map<string, Due>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const read = (threadId: string) => {
    try {
      const text = taskFileText(orderPath(threadId, dir));
      return text ? recordSchema.parse(JSON.parse(text)) : null;
    } catch {
      return null;
    }
  };
  const owner = (threadId: string) => {
    const bot = deps.store.botByThread(threadId);
    return bot && deps.enabled(bot.id) && !deps.store.groupByThread(threadId) && deps.ownerChat?.(bot.id, threadId) ? bot.id : undefined;
  };

  const pathBack = (threadId: string) => {
    if (deps.store.activePathBack) return deps.store.activePathBack(threadId, {});
    const rows = deps.store.messagesFor(threadId).filter(row => row.role === "user");
    const live = deps.store.onActivePath(threadId, rows.map(row => row.id));
    return rows.filter(row => live.has(row.id)).reverse();
  };
  const look = async (threadId: string, due: Due, signal: AbortSignal) => {
    const botId = owner(threadId);
    if (!botId) return true;
    const picked = windowOf(pathBack(threadId), typing);
    const last = picked.at(-1);
    if (!last) {
      rmSync(orderPath(threadId, dir), { force: true });
      return true;
    }
    if (last.id === read(threadId)?.readTo || now() - last.at >= FOUR_DAYS) return true;
    if (!due.at && last.at + ORDER_IDLE_MS > now()) {
      arm(threadId, { ...due, at: last.at });
      return false;
    }
    const generate = deps.generate(botId);
    if (!generate) {
      waiting.set(threadId, due);
      return false;
    }
    const output = await generate(prompt(picked), signal, undefined, undefined, SYSTEM);
    if (signal.aborted || running.get(threadId)?.controller.signal !== signal || owner(threadId) !== botId) return false;
    const record = checked(output, picked);
    if (!record) return false;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(orderPath(threadId, dir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  };

  const run = (threadId: string, due: Due) => {
    timers.delete(threadId);
    waiting.delete(threadId);
    const pass = { controller: new AbortController(), done: Promise.resolve() };
    running.set(threadId, pass);
    pass.done = look(threadId, due, pass.controller.signal).then((read) => {
      if (read && pending.get(threadId) === due) {
        pending.delete(threadId);
        changed();
      }
    }).catch(() => {}).finally(() => {
      if (running.get(threadId) === pass) running.delete(threadId);
    });
  };

  const arm = (threadId: string, due: Due) => {
    // A pending sync check reads the latest path, so more typing needn't postpone it.
    if (timers.has(threadId) && pending.get(threadId)?.foreign) return;
    clearTimeout(timers.get(threadId));
    waiting.delete(threadId);
    due.at = Math.min(due.at, now());
    pending.set(threadId, due);
    const timer = setTimeout(() => run(threadId, due), Math.max(0, due.at + ORDER_IDLE_MS - now()));
    timer.unref?.();
    timers.set(threadId, timer);
  };

  const forget = (threadId: string) => {
    waiting.delete(threadId);
    clearTimeout(timers.get(threadId));
    timers.delete(threadId);
    running.get(threadId)?.controller.abort();
    if (pending.delete(threadId)) changed();
  };

  return {
    pending,
    forget,
    restore: arm,
    onProbed() {
      for (const [threadId, due] of [...waiting]) run(threadId, due);
    },
    async idle() {
      while (running.size) await Promise.all([...running.values()].map(pass => pass.done));
    },
    recheck(threadId: string) {
      if (!owner(threadId)) return;
      arm(threadId, { at: now(), foreign: true });
      changed();
    },
    typed(threadId: string, row: Message, foreign = false) {
      if (!owner(threadId) || !typing(row)) return;
      const prior = pending.get(threadId);
      arm(threadId, { at: Math.max(prior?.at ?? 0, typedAt(row)), foreign: foreign || prior?.foreign });
      changed();
    },
    block(threadId: string) {
      if (!owner(threadId) || pending.get(threadId)?.foreign) return "";
      try {
        const order = read(threadId);
        if (!order?.quote || now() - order.at >= FOUR_DAYS) return "";
        const live = deps.store.onActivePath(threadId, [order.messageId, order.jobMessageId]);
        return live.has(order.messageId) && live.has(order.jobMessageId) ? block(order) : "";
      } catch {
        return "";
      }
    },
    dispose() {
      waiting.clear();
      for (const timer of timers.values()) clearTimeout(timer);
      for (const pass of running.values()) pass.controller.abort();
    },
  };
}
