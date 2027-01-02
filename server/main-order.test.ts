import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { orderPrompt } from "./main-order.ts";
import { createMemoryPass, type MemoryPass, type NoteGenerator } from "./memory-pass.ts";
import { quickAsk } from "./side-chat.ts";
import type { Message, StoreChange } from "./store.ts";
import { deleteTaskResumePacket, readTaskResumePacket, taskStateUpdateSchema } from "./task-state.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

const zone = vi.hoisted(() => {
  const saved = process.env.TZ;
  process.env.TZ = "America/New_York";
  return saved;
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const dirs = createTempDirs();
const passes: MemoryPass[] = [];
const minute = 60_000;
const idle = 30_000;
const quote = "plz stay on teh ferry map til its right";
const stands = (n = 1, words = quote, job = "ferry map", job_n = n) => JSON.stringify({ order: "stands", n, quote: words, job_n, job });
const none = '{"order":"none"}';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 1, 9));
});
afterEach(() => {
  for (const pass of passes.splice(0)) pass.dispose();
  vi.useRealTimers();
});
afterAll(() => dirs.remove());

function chat(host = "north", dataDir = dirs.make(join(tmpdir(), "main-order-"))) {
  const dir = join(dataDir, "task-state");
  const file = join(dir, "bay.order.json");
  const record = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  const threads = new Map<string, Message[]>();
  const rows = (threadId: string) => threads.get(threadId) ?? [];
  const listeners = new Set<(change: StoreChange) => void>();
  const emit = (change: StoreChange) => listeners.forEach(listener => listener(change));
  const left = new Set<string>();
  const store = {
    onChange(listener: (change: StoreChange) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    messagesFor: rows,
    activePathBack: (threadId: string) => rows(threadId).filter(row => !left.has(row.id)).reverse(),
    onActivePath: (_thread: string, ids: readonly string[]) => new Set(ids.filter(id => !left.has(id))),
    groupByThread: () => undefined,
    // SAFETY: the pass reads only the bot id.
    botByThread: () => ({ id: "boat" } as never),
    appendMessage(threadId: string, message: Omit<Message, "id" | "at">, imported?: true) {
      const row = { id: host + rows(threadId).length, at: Date.now(), ...message };
      threads.set(threadId, [...rows(threadId), row]);
      emit({ type: "message", threadId, message: row, imported });
      return row;
    },
  };
  const generate = vi.fn<NoteGenerator>().mockResolvedValue(stands());
  let ready = true;
  let enabled = true;
  const start = () => {
    const pass = createMemoryPass({
      store, dataDir, host, enabled: () => enabled, generate: () => ready ? generate : null, busy: () => true,
      ownerChat: (_botId, threadId) => threadId === "bay",
    });
    passes.push(pass);
    return pass;
  };
  let pass = start();
  return {
    generate, record, file, dir, emit, left,
    rows: () => rows("bay"),
    say: (text: string, patch: Partial<Message> & { webhook?: boolean } = {}, thread = "bay") => store.appendMessage(thread, { role: "user", kind: "text", text, ...patch }),
    receive: (row: Message) => store.appendMessage("bay", row, true),
    restart() { pass.dispose(); pass = start(); },
    probing() { ready = false; },
    probed() { ready = true; pass.onProbed(); },
    settle: () => pass.onSettled("boat", "bay"),
    off() { enabled = false; pass.onConfigChanged(); },
    block: () => pass.mainOrder("bay"),
    async tick(ms = idle) { await vi.advanceTimersByTimeAsync(ms); await pass.idle(); },
  };
}

it("looks from the last typing while busy, ready for the very next turn", async () => {
  const c = chat();
  const first = c.say(quote, { steered: true });
  await c.tick(10_000);
  const ask = c.say("also check the tide");
  await c.tick(idle - 1);
  expect(c.generate).not.toHaveBeenCalled();
  c.say("a report", { role: "bot", kind: "note" });
  await c.tick(1);
  expect(c.record()).toEqual({ messageId: first.id, at: first.at, quote, jobMessageId: first.id, job: "ferry map", readTo: ask.id });
  c.settle();
  expect(c.block()).toContain(`"${quote}"`);
  expect(c.block()).not.toContain("The job:");
  c.restart();
  await c.tick();
  expect(c.generate).toHaveBeenCalledTimes(1);
  expect(readTaskResumePacket("bay", { dir: c.dir })).toBeNull();
  const update = { fromBotId: "boat", fromThreadId: "bay", goal: "changed" };
  expect(taskStateUpdateSchema([]).safeParse(update).success).toBe(true);
  expect(taskStateUpdateSchema([]).safeParse({ ...update, order: c.record() }).success).toBe(false);
  deleteTaskResumePacket("bay", { dir: c.dir });
  expect(existsSync(c.file)).toBe(false);
});

it.each([
  ["The ferry map is fine now, stop working on it. Thanks!", none],
  ["ok, now the legend", stands()],
])("puts the stop instruction before continuing on the very turn that says %s", async (typed, answer) => {
  const c = chat();
  c.say(quote);
  await c.tick();
  await c.tick(2 * 86_400_000);
  c.generate.mockResolvedValueOnce(answer);
  c.say(typed);
  const prompt = orderPrompt(["[a note]"], typed, c.block());
  expect(prompt).toContain(quote);
  expect(prompt).toContain("If newer words of the user say this job is done, stopped or parked, this order has ended and you must not go on with it. Otherwise, answer the message below in full, then go on with this order.");
  expect(prompt.endsWith(typed)).toBe(true);
  await c.tick();
  expect(c.block().includes(quote)).toBe(answer !== none);
});

it("keeps a loose order through a small ask, replaces it in Korean, then clears it", async () => {
  const c = chat();
  c.say(quote);
  await c.tick();
  c.say("what time is it?");
  await c.tick();
  expect(c.record()?.quote).toBe(quote);
  const job = c.say("항구 지도를 다시 그려 줘");
  const next = c.say("이제 이걸 최우선으로 해 줘");
  c.generate.mockResolvedValueOnce(stands(4, next.text!, "항구 지도", 3));
  await c.tick();
  expect(c.record()).toMatchObject({ messageId: next.id, jobMessageId: job.id });
  expect(c.block()).toContain(`"${next.text}"\nThe job: "항구 지도"`);
  expect(c.block()).not.toContain(quote);
  c.generate.mockResolvedValueOnce(none);
  const end = c.say("done with that");
  await c.tick();
  expect(c.record()).toEqual({ readTo: end.id });
  expect(c.block()).toBe("");
});

it("rejects invented quotes and drops job words absent from the named line", async () => {
  const c = chat();
  c.say("build the pier");
  await c.tick();
  expect(c.record()?.quote).toBeUndefined();
  c.say(quote);
  c.generate.mockResolvedValueOnce(stands(2, quote.toUpperCase(), "pier", 2));
  await c.tick();
  expect(c.record()?.quote).toBe(quote);
  expect(c.block()).not.toContain("pier");
});

it("keeps the file after failure or unreadable output and ages out at four days", async () => {
  const c = chat();
  c.say(quote);
  await c.tick();
  const saved = c.record();
  expect(saved?.quote).toBe(quote);
  c.generate.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("not json").mockResolvedValueOnce("{}");
  for (const line of ["one", "two", "three"]) {
    c.say(line);
    await c.tick();
    expect(c.record()).toEqual(saved);
  }
  vi.setSystemTime(saved.at + 4 * 86_400_000);
  expect(c.block()).toBe("");
});

it("makes up a look after restart without waiting for the running turn", async () => {
  const c = chat();
  c.say(quote);
  await c.tick(10_000);
  c.restart();
  await c.tick(20_000);
  expect(c.generate).toHaveBeenCalledTimes(1);
  expect(c.block()).toContain(quote);
});

it("checks an overdue synced order when the account becomes available after startup", async () => {
  const c = chat();
  c.receive({ id: "sea", role: "user", kind: "text", at: Date.now(), text: quote });
  vi.setSystemTime(Date.now() + idle);
  c.probing();
  c.restart();
  await c.tick(0);
  expect(c.generate).not.toHaveBeenCalled();
  expect(c.block()).toBe("");
  c.probed();
  c.probed();
  await c.tick(0);
  expect(c.generate).toHaveBeenCalledTimes(1);
  expect(c.block()).toContain(quote);
});

it("keeps the new typing deadline when an account becomes available", async () => {
  const c = chat();
  c.probing();
  c.say(quote);
  await c.tick();
  c.say("check the tide too");
  c.probed();
  await c.tick(idle - 1);
  expect(c.generate).not.toHaveBeenCalled();
  await c.tick(1);
  expect(c.generate).toHaveBeenCalledTimes(1);
});

it("an older answer cannot bring back an order ended while the finder ran", async () => {
  const c = chat();
  let finish!: (answer: string) => void;
  c.generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(none);
  c.say(quote);
  await vi.advanceTimersByTimeAsync(idle);
  expect(c.generate).toHaveBeenCalledTimes(1);
  const end = c.say("done with that");
  await vi.advanceTimersByTimeAsync(idle);
  expect(c.record()).toEqual({ readTo: end.id });
  finish(stands());
  await c.tick(0);
  expect(c.record()).toEqual({ readTo: end.id });
});

it("hides an order ended on another PC before a helper wakes this one", async () => {
  const a = chat();
  const b = chat("south");
  b.receive(a.say(quote));
  await a.tick();
  expect(a.record()?.quote).toBe(quote);
  expect(b.record()?.quote).toBe(quote);
  a.generate.mockResolvedValue(none);
  b.generate.mockResolvedValue(none);
  a.receive(b.say("done with that"));
  a.say("harbor report", { role: "bot", kind: "note" });
  expect(a.block()).toBe("");
  a.restart();
  expect(a.block()).toBe("");
  await a.tick();
  expect(a.generate).toHaveBeenCalledTimes(2);
  expect(a.record()).toEqual(b.record());
  expect(a.block()).toBe("");
});

it("checks a synced order even while local messages keep coming", async () => {
  const a = chat();
  const b = chat("south");
  a.say(quote);
  await a.tick();
  const next = "finish the pier map first";
  const row = a.receive(b.say(next));
  a.emit({ type: "thread", threadId: "bay", activeLeafId: row.id });
  a.generate.mockResolvedValue(stands(2, next, "pier map"));
  await a.tick(idle / 2);
  const last = a.say("also check the tide");
  expect(a.block()).toBe("");
  await a.tick(idle / 2);
  expect(a.record()).toMatchObject({ quote: next, readTo: last.id });
  expect(a.block()).toContain(next);
  expect(a.block()).not.toContain(quote);
});

it("never makes a cancelled send the main order", async () => {
  const c = chat();
  const message = c.say(quote, { queueId: "q1", queued: true });
  Object.assign(message, { queued: undefined, stopped: true });
  c.emit({ type: "message.patch", threadId: "bay", message });
  await c.tick();
  expect(c.generate).not.toHaveBeenCalled();
  expect(c.block()).toBe("");
});

it("takes only private typed words, and Auto Notes off stops both reading and showing", async () => {
  const c = chat();
  c.say("room", {}, "group");
  c.say("guest", { guest: true });
  c.say("webhook", { webhook: true });
  c.say("peer", { from: { botId: "other", name: "Pier", color: "blue" } });
  c.say("scheduled", { origin: "device" });
  c.say("draft", { queued: true });
  c.say("password: example12345");
  c.say("<pasted-text>paste</pasted-text>");
  c.say(quote);
  await c.tick();
  expect(c.generate.mock.calls.map(([text]) => text.split("MESSAGES:\n")[1])).toEqual([`#1 [Dec 1, 9:00] ${quote}`]);
  c.say("changing it");
  c.off();
  await c.tick();
  expect(c.generate).toHaveBeenCalledTimes(1);
  expect(c.block()).toBe("");
});

it("matches the reference system line and window prompt byte for byte", async () => {
  const c = chat();
  for (const line of ["one   thing\nfirst", "이 작업에 집중해 줘", "x".repeat(318) + "\n\n🟢" + "y".repeat(300)]) {
    vi.setSystemTime(Date.now() + minute);
    c.say(line);
  }
  await c.tick();
  expect(c.generate).toHaveBeenCalledTimes(1);
  const [prompt, , , , system] = c.generate.mock.calls[0]!;
  expect(createHash("sha256").update(system + "\n\n" + prompt).digest("hex")).toBe("b68c250236f0fdf9c70c97ae8a8bd806892cf88459454dba072a438409669788");
});

it("keeps the newest 90 lines within four days and the character budget", async () => {
  const c = chat();
  for (let i = 0; i < 95; i++) c.say("line " + i);
  await c.tick();
  const first = c.generate.mock.calls[0]![0].split("MESSAGES:\n")[1]!.split("\n");
  expect(first).toHaveLength(90);
  expect(first[0]).toMatch(/line 5$/);
  expect(first.at(-1)).toMatch(/line 94$/);
  vi.setSystemTime(Date.now() + 4 * 86_400_000);
  c.say("new job");
  await c.tick();
  expect(c.generate.mock.calls[1]![0]).not.toContain("line 94");
  for (let i = 0; i < 40; i++) c.say("a".repeat(300) + "\n\n" + "b".repeat(300));
  await c.tick();
  expect(c.generate.mock.calls[2]![0].split("MESSAGES:\n")[1]!.split("\n")).toHaveLength(35);
});

it("keeps the order out of quick answers beside the running turn", async () => {
  const c = chat("north", DATA_DIR);
  c.say(quote);
  await c.tick();
  expect(c.block()).toContain(quote);
  const instance = await makeFakeDriver().driver.create({ instanceId: "side", displayName: undefined, environment: {}, enabled: true, config: {} });
  const generateText = vi.fn(async (_prompt: string) => "Blue.");
  await quickAsk({ messages: c.rows(), instance: { ...instance, generateText } }, "bay", { text: "what color?" });
  expect(generateText.mock.calls[0]![0]).not.toContain("main order of");
});

it.each(["messageId", "jobMessageId"])("hides a main order when %s leaves the path", async key => {
  const c = chat();
  c.say("build the ferry map");
  c.say("finish this first");
  c.generate.mockResolvedValueOnce(stands(2, "finish this first", "ferry map", 1));
  await c.tick();
  expect(c.block()).toContain("ferry map");
  c.left.add(c.record()[key]);
  expect(c.block()).toBe("");
});

it.each(["back", "edit"])("clears the file when no typing survives a branch change (%s)", async action => {
  const c = chat();
  const first = c.say(quote);
  await c.tick();
  expect(c.record().quote).toBe(quote);
  c.left.add(first.id);
  const message = c.say("> quoted");
  if (action === "back") c.emit({ type: "thread", threadId: "bay", activeLeafId: message.id });
  else c.emit({ type: "message", threadId: "bay", message, branched: true });
  await c.tick();
  expect(c.record()).toBeUndefined();
  expect(c.generate).toHaveBeenCalledTimes(1);
});


it("keeps long dictation up to the window cut and removes marked pastes", async () => {
  const c = chat();
  const text = "the bay ".repeat(53) + quote + " please".repeat(30);
  c.say(text);
  c.say("one\ntwo\nthree\nfour\nfive\nsix\nseven");
  c.say("copied order instead", { pasted: [[0, 12]] });
  c.say("password: example12345 " + text);
  c.say("> " + text);
  c.say("```\n" + text + "\n```");
  await c.tick();
  const lines = c.generate.mock.calls[0]![0].split("MESSAGES:\n")[1]!;
  expect(lines.split("\n").map(line => line.replace(/^.*?\] /, ""))).toEqual([
    text.slice(0, 600) + " [...]", "one two three four five six seven", "instead",
  ]);
  expect(c.block()).toContain(quote);
});


it("ignores call notices and spoken summaries but keeps a tapped choice", async () => {
  const c = chat();
  c.say("call started", { call: { id: "call", notice: true } });
  c.say("a paraphrase", { call: { id: "call", order: true } });
  await c.tick();
  expect(c.generate).not.toHaveBeenCalled();
  c.say(quote, { answersCard: "pick" });
  await c.tick();
  expect(c.generate.mock.calls[0]![0].split("MESSAGES:\n")[1]).toMatch(/^#1 \[.+\] plz stay/);
  expect(c.block()).toContain(quote);
});


it("dates both the finder and the order in local time", async () => {
  vi.setSystemTime(Date.UTC(2026, 11, 25, 2));
  const c = chat();
  c.say(quote);
  await c.tick();
  expect(c.generate.mock.calls[0]![0]).toContain("[Dec 24, 21:00]");
  expect(c.block()).toContain("order of Dec 24, 21:00");
});


it.each(["{", "{}"])("replaces a broken order file (%s) on the next look", async text => {
  const c = chat();
  c.say(quote);
  await c.tick();
  writeFileSync(c.file, text);
  expect(c.block()).toBe("");
  c.generate.mockResolvedValueOnce(none);
  const end = c.say("finished");
  await c.tick();
  expect(c.generate).toHaveBeenCalledTimes(2);
  expect(c.record()).toEqual({ readTo: end.id });
});


it.each([-10, 10])("follows chat order with a second clock %i minutes ahead", async minutes => {
  const c = chat();
  const other = chat("south");
  c.say(quote);
  await c.tick();
  const end = other.say("finished", { at: Date.now() + minutes * minute });
  c.generate.mockResolvedValueOnce(none);
  c.receive(end);
  expect(c.block()).toBe("");
  await c.tick();
  expect(c.record()).toEqual({ readTo: end.id });
  expect(c.generate.mock.calls[1]![0]).toMatch(/#2 \[.+\] finished$/);
});
