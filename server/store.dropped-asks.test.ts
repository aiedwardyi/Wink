import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { leftOf, withClosed } from "./ask-prs.ts";
import { watchSkippedQuestions } from "./ask-user.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { redactRoomMemory } from "./redact.ts";
import { Store } from "./store.ts";
import { asksBlock, fileLeftovers, isOpenAsk, type TaskAsk } from "./task-asks.ts";
import { readTaskResumePacket, TASK_STATE_MAX_BYTES, type TaskResumePacket } from "./task-state.ts";
import { removeTestData } from "./testing/test-home.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
const PASSWORD = "FixtureOnly9472";

const taskPacket = (botId: string, threadId: string, overrides: Partial<TaskResumePacket> = {}): TaskResumePacket => ({
  v: 1,
  threadId,
  botId,
  goal: "Prepare the weekly report",
  plan: [{ step: "Write the draft", status: "active" }],
  completed: [],
  evidence: [],
  artifacts: [],
  blockers: [],
  nextAction: "Write the draft",
  updatedAt: 100,
  updatedBy: "harness",
  flushReason: "progress",
  turnsAtWrite: 0,
  ...overrides,
});
const ask = (id: number, overrides: Partial<TaskAsk> = {}): TaskAsk => ({ id: `A${id}`, ask: `Ship part ${id} of the release notes`, status: "open", at: 100, changedAt: 100, ...overrides });
const budgeted = (packet: TaskResumePacket) => Buffer.byteLength(JSON.stringify({ ...packet, asks: packet.asks?.filter((item) => !isOpenAsk(item)) }, null, 2), "utf8");

function nearBudget(botId: string, threadId: string, asks: TaskAsk[], headroom: number): TaskResumePacket {
  const filled = taskPacket(botId, threadId, {
    completed: Array.from({ length: 30 }, (_, index) => ({ note: `Step ${index} ${"done ".repeat(57)}`.trim(), at: 100 + index })),
    evidence: Array.from({ length: 15 }, (_, index) => ({ kind: "url" as const, ref: `https://example.com/${index}/${"x".repeat(300)}` })),
    asks,
    lastAskId: asks.length,
    goal: "",
  });
  return { ...filled, goal: "g".repeat(TASK_STATE_MAX_BYTES - headroom - budgeted(filled)) };
}

// the real update_task_state route over the real Store, as a bot calls it
function routeOf(store: Store, botId: string, threadId: string) {
  const routes = createInternalRoutes({ store, readOnlyTurn: () => false, taskPacketForWrite: store.taskPacket.bind(store), persistTaskPacket: store.writeTaskPacket.bind(store) } as unknown as Parameters<typeof createInternalRoutes>[0]);
  return async (asks: object[]): Promise<{ status: number; notice?: string; error?: string }> => {
    const req = new EventEmitter() as IncomingMessage;
    let status = 0;
    let body = "{}";
    const pending = routes.taskState(req, { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end(data?: string) { body = data ?? "{}"; } } as unknown as ServerResponse);
    req.emit("data", JSON.stringify({ fromBotId: botId, fromThreadId: threadId, asks }));
    req.emit("end");
    await pending;
    return { status, ...JSON.parse(body) };
  };
}

const dropLog = (threadId: string) => {
  const file = join(DATA_DIR, "task-state-dropped", `${threadId}.jsonl`);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};

describe("Store drop log", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });

  it("logs the ask a close drops from a packet 105 B under budget", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const saved = store.writeTaskPacket(nearBudget(bot.id, bot.threadId, [ask(1), ask(2)], 105))!;
    expect(budgeted(saved)).toBe(TASK_STATE_MAX_BYTES - 105);
    const closed = ask(1, { status: "done", changedAt: 200 });

    const after = store.writeTaskPacket({ ...saved, asks: [closed, ask(2)] });

    expect(after?.asks).toEqual([ask(2)]);
    expect(dropLog(bot.threadId)).toEqual([{ at: expect.any(Number), botId: bot.id, threadId: bot.threadId, ask: closed }]);
  });

  it("logs the final state of the asks a task-state update closes past the kept cap", async () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: Array.from({ length: 145 }, (_, index) => ask(index + 1)), lastAskId: 145 }));
    const route = routeOf(store, bot.id, bot.threadId);
    const update = async (asks: object[]) => (await route(asks)).status;

    expect(await Promise.all([update([{ id: "A1", status: "done", ref: "PR 12" }]), update([{ id: "A2", status: "declined", ref: "Not this release" }])])).toEqual([200, 200]);
    expect(await update([{ ask: "Archive the notes", status: "open" }, { ask: "Archive the notes", status: "done", ref: "PR 13" }])).toBe(200);

    expect(store.taskPacket(bot.threadId)).toMatchObject({ lastAskId: 146, asks: Array.from({ length: 143 }, (_, index) => ask(index + 3)) });
    expect(dropLog(bot.threadId).map((line) => line.ask)).toEqual([
      { ...ask(1), status: "done", ref: "PR 12", changedAt: expect.any(Number) },
      { ...ask(2), status: "declined", ref: "Not this release", changedAt: expect.any(Number) },
      { id: "A146", ask: "Archive the notes", status: "done", ref: "PR 13", at: expect.any(Number), changedAt: expect.any(Number) },
    ]);
  });

  it("logs the ask an owner repair drops", () => {
    const store = new Store(selection);
    const owner = store.createBot();
    const replacement = store.createBot();
    const room = store.createGroup("Release", [owner.id, replacement.id]);
    const closed = ask(1, { status: "done", changedAt: 200 });
    // an older build saved closed asks past today's budget, so the repair's write is the first to bound them
    mkdirSync(join(DATA_DIR, "task-state"), { recursive: true });
    writeFileSync(join(DATA_DIR, "task-state", `${room.threadId}.json`), JSON.stringify({ ...nearBudget(owner.id, room.threadId, [ask(2)], 100), asks: [closed, ask(2)], lastAskId: 2 }, null, 2));

    new Store(selection).patchGroup(room.id, { memberIds: [replacement.id] });

    expect(readTaskResumePacket(room.threadId)).toMatchObject({ botId: replacement.id, asks: [ask(2)] });
    expect(dropLog(room.threadId)).toEqual([{ at: expect.any(Number), botId: replacement.id, threadId: room.threadId, ask: closed }]);
  });

  it("writes every task packet through savePacket", () => {
    const server = dirname(fileURLToPath(import.meta.url));
    const source = (file: string) => readFileSync(join(server, file), "utf8").replace(/\r\n/g, "\n");
    // a task-state.ts function that writes a file, itself or through another one, writes the packet
    const functions = [...source("task-state.ts").matchAll(/^(export )?function (\w+)\([\s\S]*?\n\}\n/gm)];
    const writes = new Set(["writeFileAtomic", "writeFileSync"]);
    for (let known = 0; known < writes.size;) {
      known = writes.size;
      const writing = new RegExp(`\\b(${[...writes].join("|")})\\(`);
      for (const [body, , name] of functions) if (writing.test(body)) writes.add(name);
    }
    const packetWriters = functions.filter(([, exported, name]) => exported && writes.has(name)).map(([, , name]) => name);
    const call = new RegExp(`\\b(${packetWriters.join("|")})\\(`);
    const writers = readdirSync(server, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "task-state.ts")
      .filter((file) => call.test(file === "store.ts" ? source(file).replace(/\n {2}private savePacket\([\s\S]*?\n {2}\}\n/, "\n") : source(file)))
      .map((file) => file.replaceAll("\\", "/"));
    expect(writers, `save task packets with Store.writeTaskPacket or settleTaskPacket, never ${packetWriters.join(", ")}: only savePacket may call them, so it logs every ask a write drops`).toEqual([]);
  });

  it("settles a staged save's exact bytes and logs its drop once", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const file = join(DATA_DIR, "task-state", `${bot.threadId}.json`);
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(1), ask(2)], lastAskId: 2 }));
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(2)], lastAskId: 2 }), { staged: true });
    const staged = readFileSync(`${file}.staged`, "utf8");

    store.settleTaskPacket(bot.threadId);

    expect(readFileSync(file, "utf8")).toBe(staged.slice(staged.indexOf("\n") + 1));
    expect(dropLog(bot.threadId)).toEqual([{ at: expect.any(Number), botId: bot.id, threadId: bot.threadId, ask: ask(1) }]);
  });

  it("redacts secrets in dropped asks the input and seen hold", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const closed = ask(1, { ask: `Rotate the leaked key ${KEY}`, status: "done", changedAt: 200 });
    const queued = ask(3, { ask: "Call the bank back", ref: `card token ${KEY}` });

    store.writeTaskPacket({ ...nearBudget(bot.id, bot.threadId, [ask(2)], 100), asks: [closed, ask(2)], lastAskId: 3 }, {}, [queued]);

    const lines = dropLog(bot.threadId);
    expect(lines.map((line) => line.ask)).toEqual([
      { ...queued, ref: redactRoomMemory(queued.ref!) },
      { ...closed, ask: redactRoomMemory(closed.ask) },
    ]);
    expect(JSON.stringify(lines)).not.toContain(KEY);
  });

  it("masks a prose password in an ask a later save evicts", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const wifi = ask(1, { ask: `The WiFi password is ${PASSWORD}`, status: "done", changedAt: 200 });
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [wifi, ask(2)], lastAskId: 2 }));

    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(2)], lastAskId: 2 }));

    expect(dropLog(bot.threadId)).toEqual([{ at: expect.any(Number), botId: bot.id, threadId: bot.threadId, ask: { ...wifi, ask: redactRoomMemory(wifi.ask) } }]);
    expect(JSON.stringify(dropLog(bot.threadId))).not.toContain(PASSWORD);
  });

  it("masks a prose password in a dropped ask's parts", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    const queued = ask(3, { ask: "Wifi setup + router notes", parts: [
      { ask: `The WiFi password is ${PASSWORD}`, status: "open", changedAt: 100 },
      { ask: "router notes", status: "done", ref: `The WiFi password is ${PASSWORD}`, changedAt: 100 },
    ] });

    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(2)], lastAskId: 3 }), {}, [queued]);

    expect(dropLog(bot.threadId).map((line) => line.ask.parts)).toEqual([[
      { ...queued.parts![0], ask: redactRoomMemory(queued.parts![0]!.ask) },
      { ...queued.parts![1], ref: redactRoomMemory(queued.parts![1]!.ref!) },
    ]]);
    expect(JSON.stringify(dropLog(bot.threadId))).not.toContain(PASSWORD);
  });

  it("saves the packet and reports it when the drop log cannot be written", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(1), ask(2)], lastAskId: 2 }));
    writeFileSync(join(DATA_DIR, "task-state-dropped"), "");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const saved = store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(2)], lastAskId: 2 }));

    expect(saved?.asks).toEqual([ask(2)]);
    expect(readTaskResumePacket(bot.threadId)).toEqual(saved);
    expect(store.taskPacket(bot.threadId)).toEqual(saved);
    expect(error).toHaveBeenCalledWith("task state: drop log failed", expect.any(Error));
    error.mockRestore();
  });

  it("reads the saved packet on a cache miss, so an ask only the disk held is logged", () => {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(1), ask(2)], lastAskId: 2 }));

    new Store(selection).writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks: [ask(2)], lastAskId: 2 }));

    expect(dropLog(bot.threadId)).toEqual([{ at: expect.any(Number), botId: bot.id, threadId: bot.threadId, ask: ask(1) }]);
  });

  it("hands the asks of a queued record a later one replaced to the store as seen", () => {
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const body = (name: string) => index.slice(index.indexOf(`function ${name}(`), index.indexOf("\n}\n", index.indexOf(`function ${name}(`)));
    expect(body("queueTaskPacket")).toContain("pending.seen = [...(pending.seen ?? []), ...(pending.packet.asks ?? [])];");
    expect(body("persistTaskPacket")).toContain("const replaced = [...(pending?.seen ?? []), ...(pending?.packet.asks ?? []), ...seen];");
    expect(body("persistTaskPacket")).toContain("store.writeTaskPacket(packet, { staged: opts?.staged }, replaced)");
    // a failed save keeps a packet that was waiting, with what it replaced
    expect(body("persistTaskPacket")).toContain("if (pending || opts?.staged || opts?.retain) queueTaskPacket(packet, replaced);");
  });
});

describe("ask parts through the task-state route and the Store", () => {
  beforeEach(() => {
    removeTestData(DATA_DIR);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function ledger(asks: TaskAsk[] = []) {
    const store = new Store(selection);
    const bot = store.createBot();
    store.writeTaskPacket(taskPacket(bot.id, bot.threadId, { asks, lastAskId: asks.length }));
    // what index.ts saveHarnessAsks does with a change Wink makes outside a bot's call
    const harness = (change: (packet: TaskResumePacket) => Partial<TaskResumePacket> | null) => {
      const current = store.taskPacket(bot.threadId)!;
      const next = change(current);
      if (next) store.writeTaskPacket({ ...current, ...next });
    };
    return { store, bot, harness, update: routeOf(store, bot.id, bot.threadId), saved: () => store.taskPacket(bot.threadId)?.asks ?? [] };
  }

  it("keeps a captured bundle's parts when the bot takes it by id, so the release PR alone cannot close it", async () => {
    const question = "Can you fix tall cards + smooth release?";
    for (const capture of ["now", "before parts were stored"]) {
      const { bot, harness, update, saved } = ledger();
      if (capture === "now") harness((packet) => fileLeftovers(packet, [{ ask: question }], Date.now()));
      else harness(() => ({ asks: [ask(1, { ask: question, shown: 0, key: "a".repeat(64) })], lastAskId: 1 }));

      expect((await update([{ id: "A1", status: "building", ref: "PR 2394" }])).status, capture).toBe(200);

      const [taken] = saved();
      expect(taken, capture).toMatchObject({ status: "building", ref: "PR 2394", parts: [{ ask: "Can you fix tall cards", status: "open" }, { ask: "smooth release?", status: "open" }] });
      expect(readTaskResumePacket(bot.threadId)?.asks?.[0]?.parts, capture).toHaveLength(2);
      expect(await update([{ id: "A1", status: "done", ref: "PR 2394" }]), capture).toMatchObject({ status: 400, error: expect.stringContaining("A1.1 Can you fix tall cards") });
      expect((await update([{ id: "A1", ask: "smooth release", status: "done", ref: "PR 2394" }])).status, capture).toBe(400);
      // the PR watcher and dreaming read the same row: neither selects it nor closes it
      expect(leftOf(taken!, Date.now()), capture).toContain("A1.1 Can you fix tall cards");
      expect(withClosed([taken!], ["A1"], Date.now()), capture).toEqual([taken]);
      expect(saved(), capture).toEqual([taken]);
    }
    // a building row an earlier build saved with no parts is still held by its words
    const legacy = ask(1, { ask: question, status: "building", ref: "PR 2394", key: "a".repeat(64) });
    expect(leftOf(legacy, Date.now())).toContain("A1.2 smooth release?");
    expect(withClosed([legacy], ["A1"], Date.now())).toEqual([legacy]);
  });

  it("splits a bundle with a one-word part and closes a shortcut title in one call", async () => {
    const { update, saved } = ledger();
    expect((await update([{ ask: "Ship dark mode + documentation", status: "building", ref: "PR 31" }])).status).toBe(200);
    expect(saved()[0]!.parts?.map((part) => part.ask)).toEqual(["Ship dark mode", "documentation"]);
    expect((await update([{ id: "A1.1", status: "done", ref: "PR 31" }, { id: "A1", status: "done", ref: "PR 31" }])).status).toBe(400);
    expect(withClosed(saved(), ["A1"], Date.now())[0]!.status).toBe("building");
    expect(leftOf(saved()[0]!, Date.now())).toBe("A1.1 Ship dark mode; A1.2 documentation");

    expect((await update([{ ask: "Fix Ctrl + Enter shortcut", status: "building", ref: "PR 32" }])).status).toBe(200);
    expect(saved()[1]).not.toHaveProperty("parts");
    expect(leftOf(saved()[1]!, Date.now())).toBe("");
    expect(withClosed(saved(), ["A2"], Date.now())[1]!.status).toBe("done");
    expect(await update([{ id: "A2", status: "done", ref: "PR 32" }])).toMatchObject({ status: 200, notice: expect.stringContaining("Asks saved; 1 open.") });
    expect(saved()[1]).toMatchObject({ id: "A2", status: "done", ref: "PR 32" });
  });

  it("keeps each part of a bundle cut to fit, and closes a shortcut ask cut to fit in one call", async () => {
    const { update, saved } = ledger();
    const long = "Fix the tall cards on the board view and the list view + smooth the release animation + update the changelog";
    expect(await update([{ ask: long, status: "building", ref: "PR 33" }])).toMatchObject({ status: 200, notice: expect.stringContaining(`Clipped to fit: asks.0.ask (${long.length} > 80).`) });
    expect(saved()[0]!.ask).toBe("Fix the tall cards on the board view and the list view + smooth the release…");
    expect(saved()[0]!.parts?.map((part) => part.ask)).toEqual(["Fix the tall cards on the board view and the list view", "smooth the release animation", "update the changelog"]);
    expect(leftOf(saved()[0]!, Date.now())).toContain("A1.3 update the changelog");

    const chord = "Check why the composer on the board and in the list view ignores Ctrl + Enter when I type fast";
    expect((await update([{ ask: chord, status: "building", ref: "PR 34" }])).status).toBe(200);
    expect(saved()[1]).toMatchObject({ ask: "Check why the composer on the board and in the list view ignores Ctrl + Enter…" });
    expect(saved()[1]).not.toHaveProperty("parts");
    expect(await update([{ id: "A2", status: "done", ref: "PR 34" }])).toMatchObject({ status: 200 });
    expect(saved()[1]).toMatchObject({ status: "done", ref: "PR 34" });
  });

  it("keeps the work a bot filed onto a question card when the card is answered", async () => {
    const { store, bot, harness, update, saved } = ledger();
    watchSkippedQuestions(store, (threadId, change) => threadId === bot.threadId && harness(change));
    const question = "Should I fix tall cards + smooth release?";
    const card = store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: question, options: ["Yes", "No"], askUser: true } });
    store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "Which branch?", options: ["main", "dev"], askUser: true } });
    expect(saved()).toMatchObject([{ id: "A1", kind: "question" }]);
    expect(await update([{ ask: question, status: "building", ref: "PR 2394" }])).toMatchObject({ status: 200, notice: expect.stringContaining("merged into A1") });

    store.patchMessage(bot.threadId, card.id, { card: { ...card.card!, answered: "Yes" } });

    const [work] = saved();
    expect(work).toMatchObject({ id: "A1", status: "building", ref: "PR 2394", parts: [{ ask: "Should I fix tall cards" }, { ask: "smooth release?" }] });
    expect(work).not.toHaveProperty("kind");
    expect(dropLog(bot.threadId)).toEqual([]);
    expect((await update([{ id: "A1", status: "done", ref: "PR 2394" }])).status).toBe(400);
  });

  it("keeps a question open whose answer is taken back before its turn began", () => {
    const { store, bot, harness, saved } = ledger();
    watchSkippedQuestions(store, (threadId, change) => threadId === bot.threadId && harness(change));
    for (const subtitle of ["Which day?", "Which city?"]) store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle, options: [], askUser: true, staysOpen: true } });
    const line = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Re: “Which day?”\nFriday", sendId: "s1" });
    expect(saved()).toEqual([]);
    store.oweTurn(bot.threadId, line.id, bot.id);
    store.writeTaskPacket({ ...store.taskPacket(bot.threadId)!, instructionId: line.id });

    store.withdrawOwedTurn(bot.id, "s1");

    expect(store.taskPacket(bot.threadId)).toMatchObject({ settledInstructionId: line.id, asks: [{ ask: "Which day?", status: "open", kind: "question" }] });
    expect(saved()).toMatchObject([{ ask: "Which day?", status: "open" }]);
  });

  it("brings a bundle back on the date its part moves to, and parks it when its last owed part is parked again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 2, 12));
    const { update, saved } = ledger();
    await update([{ ask: "Fix tall cards + smooth release", status: "building" }]);
    expect((await update([{ id: "A1", status: "parked", until: "2026-12-09" }])).status).toBe(200);
    expect((await update([{ id: "A1.1", status: "parked", until: "2026-12-03" }, { id: "A1.2", status: "done", ref: "PR 2394" }])).status).toBe(200);

    vi.setSystemTime(new Date(2026, 11, 3, 9));
    expect(asksBlock(saved(), Date.now(), true).split("\n")).toEqual([
      expect.stringMatching(/^\[Wink asks list - 1 open\./),
      "- A1 open: Fix tall cards + smooth release",
      "- A1.1 open: Fix tall cards",
      "- A1.2 done: smooth release (PR 2394)",
    ]);

    expect((await update([{ id: "A1.1", status: "parked", until: "2026-12-10" }])).status).toBe(200);
    expect(saved()[0]).toMatchObject({ status: "open", until: new Date(2026, 11, 10).getTime() });
    expect(asksBlock(saved(), Date.now(), true).split("\n")[1]).toBe("- A1 parked back 12-10: Fix tall cards + smooth release");
  });

  it("drops a trimmed bundle's parts from the parts file in the save that trims it", async () => {
    const invite = "room code K7QXM2PD";
    const wifi = `The WiFi password is ${PASSWORD}`;
    const bundle = ask(1, { ask: "Wifi setup + guest invite", parts: [{ ask: wifi, status: "open", changedAt: 100 }, { ask: "guest invite", status: "open", changedAt: 100 }] });
    const { bot, update } = ledger([bundle, ...Array.from({ length: 40 }, (_, index) => ask(index + 2))]);
    const parts = join(DATA_DIR, "task-state", `${bot.threadId}.parts.json`);
    expect(readFileSync(parts, "utf8")).toContain(PASSWORD);

    expect(await update([{ id: "A1.1", status: "done", ref: "Router set" }, { id: "A1.2", status: "done", ref: `Sent ${invite}` }, { id: "A1", status: "done" }])).toMatchObject({ status: 200 });

    expect(readTaskResumePacket(bot.threadId)?.asks?.map((item) => item.id)).not.toContain("A1");
    expect(dropLog(bot.threadId).map((line) => line.ask.parts)).toEqual([[
      { ask: redactRoomMemory(wifi), status: "done", ref: "Router set", changedAt: expect.any(Number) },
      { ask: "guest invite", status: "done", ref: redactRoomMemory(`Sent ${invite}`), changedAt: expect.any(Number) },
    ]]);
    expect(existsSync(parts) ? readFileSync(parts, "utf8") : "").not.toMatch(/FixtureOnly9472|K7QXM2PD/);
  });
});
