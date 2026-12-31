// What an engine's last words count for: while its turn goes on, and at the start after a crash.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { endLastWords, lastWordsWatch } from "./last-words.ts";
import { Store, type Message } from "./store.ts";
import { isRecoveringPacket } from "./task-recovery-flush.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { countRows } from "./testing/count-rows.ts";
import { removeTestData } from "./testing/test-home.ts";
import { turnStartedByUser, turnStartsByItself } from "./turn-context.ts";

beforeEach(() => removeTestData(DATA_DIR));
afterEach(() => { vi.restoreAllMocks(); });

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

function chat() {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const line = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Make a list" });
  return { store, bot, threadId: bot.threadId, line };
}

it.each([
  ["a finished reply", true, true, false, false],
  ["a finished reply on a copy without the record", false, true, false, false],
  ["an unfinished reply", true, false, false, true],
  ["an unfinished reply on a copy without the record", false, false, false, true],
  ["a line steered in after the last words", true, true, true, true],
] as const)("a crash after %s", (_, record, finished, steered, open) => {
  const { store, bot, threadId, line } = chat();
  if (record) store.writeTaskPacket(seedTaskResumePacket({ botId: bot.id, threadId, text: line.text!, messageId: line.id, now: line.at, turnsAtWrite: 0 }));
  store.patchBot(bot.id, { busy: true });
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "Eggs", ...(finished && { lastWords: line.id }) });
  if (steered) store.appendMessage(threadId, { role: "user", kind: "text", text: "And milk", steered: true });
  store.flushSaves();
  expect(isRecoveringPacket(fresh().taskPacket(threadId))).toBe(open);
});

it.each(["with its record", "on a copy without the record"] as const)("a crash on a line leaves it open %s, whatever answer to an older one stands below it", (how) => {
  const { store, bot, threadId, line } = chat();
  const next = store.appendMessage(threadId, { role: "user", kind: "text", text: "And for Monday?" });
  if (how === "with its record") store.writeTaskPacket(seedTaskResumePacket({ botId: bot.id, threadId, text: next.text!, messageId: next.id, now: next.at, turnsAtWrite: 0 }));
  store.patchBot(bot.id, { busy: true });
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "Eggs", lastWords: line.id });
  store.flushSaves();
  const packet = fresh().taskPacket(threadId);
  expect([isRecoveringPacket(packet), packet?.instructionId]).toEqual([true, next.id]);
});

it.each([["before the Stop", 1, true], ["in the turn that continued it", -1, false]] as const)("a crash after last words said %s", (_, later, open) => {
  const { store, bot, threadId, line } = chat();
  store.patchBot(bot.id, { busy: true });
  const { at } = store.appendMessage(threadId, { role: "bot", kind: "text", text: "Eggs", lastWords: line.id });
  store.writeTaskPacket({ ...seedTaskResumePacket({ botId: bot.id, threadId, text: line.text!, messageId: line.id, now: at + later, turnsAtWrite: 0 }), flushReason: "stop" });
  store.flushSaves();
  expect(isRecoveringPacket(fresh().taskPacket(threadId))).toBe(open);
});

function group(text: string, council = false) {
  const store = fresh();
  const bots = ["Blue", "Green"].map((name) => store.createBot({ name }, { seedMessages: false }));
  const { threadId } = store.createGroup("Colors", bots.map(({ id }) => id), false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bots[0]!.id } });
  const line = store.appendMessage(threadId, { role: "user", kind: "text", text, ...(council && { council: { seats: bots.map(({ id, name, color }) => ({ botId: id, name, color })) } }) });
  const record = (flushReason: "crash" | "stop", now = line.at, messageId = line.id) => store.writeTaskPacket({ ...seedTaskResumePacket({ botId: bots[0]!.id, threadId, text, messageId, now, turnsAtWrite: 0 }), flushReason });
  const says = (bot: number, words: string, extra: Partial<Message> = {}) => store.appendMessage(threadId, { role: "bot", kind: "text", text: words, from: { botId: bots[bot]!.id, name: bots[bot]!.name, color: bots[bot]!.color }, turnLineId: line.id, ...extra }).id;
  const last = (bot: number, words: string) => says(bot, words, { lastWords: line.id });
  const ends = () => {
    store.flushSaves();
    const opened = fresh();
    endLastWords(opened);
    return opened.messagesFor(threadId).filter((row) => row.turnEnd).map((row) => row.id);
  };
  return { store, threadId, bots, record, says, last, ends };
}

it.each(["crash", "stop"] as const)("the last words of each bot of a group get the end a crash kept from them, also in a turn continued after a %s", (reason) => {
  const { store, record, says, last, ends } = group("@Blue @Green list what grows");
  record(reason, store.groups[0]!.createdAt - 1);
  says(0, "Let me look");
  const blue = last(0, "Eggs");
  const green = last(1, "Milk");
  expect(ends()).toEqual([blue, green]);
});

it.each([
  ["words the turn went on after", (room: ReturnType<typeof group>) => { room.last(0, "Eggs"); room.says(0, "Wait"); }],
  ["words without the mark", (room: ReturnType<typeof group>) => { room.says(0, "Eggs"); }],
  ["words a line was steered in after", (room: ReturnType<typeof group>) => { room.last(0, "Eggs"); room.store.appendMessage(room.threadId, { role: "user", kind: "text", text: "And milk", steered: true, takenBy: room.bots[0]!.id }); }],
  ["words a Stop came after", (room: ReturnType<typeof group>) => { room.record("stop", room.store.row(room.threadId, room.last(0, "Eggs"))!.at + 1); }],
] as const)("%s in a group get no end at the start", (_, rows) => {
  const room = group("List what grows");
  room.record("crash");
  rows(room);
  expect(room.ends()).toEqual([]);
});

it("last words in a group end the line they name, not a newer one saved above them", () => {
  const { store, threadId, bots, record, last, ends } = group("@Blue list what grows");
  const next = store.appendMessage(threadId, { role: "user", kind: "text", text: "@Blue @Green paint it" });
  record("crash", next.at, next.id);
  const id = last(0, "Eggs");
  expect(ends()).toEqual([id]);
  expect(fresh().groupAnswer(threadId, next.id, bots[0]!.id)).toBeUndefined();
});

it("last words to the older of two lines at work get their end", () => {
  const { store, threadId, bots, last, ends } = group("@Blue list what grows");
  const [blue, green] = bots.map(({ id }) => id);
  const next = store.appendMessage(threadId, { role: "user", kind: "text", text: "@Green paint it" });
  for (const [botId, line] of [[blue!, store.messagesFor(threadId)[0]!], [green!, next]] as const) {
    store.oweTurn(threadId, line.id, botId);
    store.writeTaskPacket(seedTaskResumePacket({ botId, threadId, text: line.text!, messageId: line.id, now: line.at, turnsAtWrite: 0 }));
  }
  const id = last(0, "Eggs");
  expect(ends()).toEqual([id]);
});

it("a line steered into another bot's turn leaves a finished bot's last words their end", () => {
  const { store, threadId, bots, record, last, ends } = group("@Blue @Green list what grows");
  record("crash");
  const id = last(0, "Eggs");
  store.appendMessage(threadId, { role: "user", kind: "text", text: "@Green and milk", steered: true, takenBy: bots[1]!.id });
  expect(ends()).toEqual([id]);
});

it("a long group is read only from its open line on", () => {
  const room = group("List what grows");
  for (let n = 0; n < 400; n++) room.says(0, `Row ${n}`);
  const next = room.store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Paint it" });
  room.record("crash", next.at, next.id);
  const id = room.says(0, "Red", { turnLineId: next.id, lastWords: next.id });
  room.store.flushSaves();
  const opened = fresh();
  const read = countRows();
  endLastWords(opened);
  expect(read.rows).toBeLessThan(40);
  expect(opened.row(room.threadId, id)?.turnEnd).toBe(true);
});

it("a council seat's last words get its vote with the end", () => {
  const { threadId, record, last, ends } = group("@Blue @Green Train or Bus?", true);
  record("crash");
  const id = last(0, "**Train**\nIt arrives early.");
  expect(ends()).toEqual([id]);
  expect(fresh().row(threadId, id)?.vote).toMatchObject({ pick: "train", full: true });
});

function watched() {
  const off: string[] = [];
  const watch = lastWordsWatch((threadId, id) => { off.push(threadId + " " + id); });
  watch.said("slot", "group", "row");
  return { off, see: (type: RuntimeEvent["type"], cut?: "cancelled" | "failed", threadId = "slot") => watch.observe({ type, threadId } as RuntimeEvent, () => cut) };
}

it.each(["turn.started", "turn.stage", "turn.retrying", "content.delta", "item.started", "item.updated", "item.completed", "request.opened", "runtime.error", "session.compacted"] as const)("%s takes the mark off, once", (type) => {
  const { off, see } = watched();
  see("content.delta", undefined, "another slot");
  see("thread.token-usage.updated");
  see("account.rate-limits.updated");
  expect(off).toEqual([]);
  see(type);
  see(type);
  expect(off).toEqual(["group row"]);
});

it.each([[undefined, []], ["cancelled", ["group row"]], ["failed", ["group row"]]] as const)("a turn that ends %s leaves the mark or takes it off: %j", (cut, taken) => {
  const { off, see } = watched();
  see("turn.completed", cut);
  see("turn.started");
  expect(off).toEqual(taken);
});

const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const seedAt = index.indexOf("  const userMessageId = turnStartedByUser(opts)");
const seedOf = new Function("scope", `with (scope) { ${ts.transpile(`${index.slice(seedAt, index.indexOf("    opens: ", seedAt))}});`, { target: ts.ScriptTarget.ES2022 })} return seed; }`);

it.each([
  ["a typed line", {}, "own"],
  ["another bot's ask", { commsDepth: 1 }, "own"],
  ["another bot's ask on a webhook's behalf", { commsDepth: 1, webhook: true }, "own"],
  ["a routine in its own task", { automationSource: "schedule" }, "own"],
  ["a helper's report", { cardContinuation: true, paneNoteWake: true }, undefined],
  ["a helper's report with a line typed meanwhile", { cardContinuation: true, paneNoteWake: true, folded: ["And milk"] }, "typed meanwhile"],
  ["a helper's report that goes on after a limit", { cardContinuation: true, paneNoteWake: true, limitWaitId: "wait" }, undefined],
  ["keep going", { cardContinuation: true, keepGoingWake: true }, undefined],
  ["a thumbs down", { cardContinuation: true, reactionTrigger: "reply" }, undefined],
  ["Continue or a tapped card", { cardContinuation: true }, "open"],
  ["Continue with a line typed meanwhile", { cardContinuation: true, folded: ["And milk"] }, "open"],
  ["a typed line that goes on after a limit", { cardContinuation: true, limitWaitId: "wait", userMessageId: "limited" }, "limited"],
] as const)("whose question the reply to %s answers", (_, { folded = [], ...opts }: Record<string, unknown> & { folded?: readonly string[]; webhook?: boolean }, question) => {
  // a typed line, an ask and a routine's prompt are the record's newest instruction; a webhook's is not recorded
  const instructionId = "cardContinuation" in opts || opts.webhook ? "open" : "own";
  expect(seedOf({
    opts, folded, turnStartedByUser, turnStartsByItself, webhook: Boolean(opts.webhook), lane: false, startOrder: () => undefined, startsOnce: () => false, threadId: "chat", userMessage: { id: "own" },
    store: { activeLeaf: () => "typed meanwhile" }, taskPacketForWrite: () => ({ instructionId }), turnSeeds: { set: (_thread: string, seed: object) => seed },
  }).question).toBe(question);
});
