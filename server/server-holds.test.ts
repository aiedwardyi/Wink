import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { repoNotes, reposIn } from "./ask-prs.ts";
import * as coldThread from "./cold-thread.ts";
import { DATA_DIR } from "./config.ts";
import { createMemoryPass, userTyping, type NoteGenerator } from "./memory-pass.ts";
import { applySyncedRows, closeMessageDb, messageDatabase, messageDbFile, withMessageTransaction } from "./message-db.ts";
import { paneOrigin, stopPaneWakes } from "./pane-owners.ts";
import { workerReportTimes } from "./project-notes.ts";
import { cancelQuickAsks } from "./quick-ask.ts";
import { _resetSteerQueue, foldQueuedSends, queueSteeredMessage } from "./steer-queue.ts";
import { Store, type Message } from "./store.ts";
import { createTempDirs } from "./testing/cleanup.ts";
import { countLooks, countRows } from "./testing/count-rows.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { typedValueLines, typedValuesBlock } from "./typed-values.ts";
import { reportedPrs, reportNotes } from "./unlanded.ts";
import { workerPermissions } from "./worker-permissions.ts";

vi.mock("./memory-pass.ts", async (original) => {
  const real = await original<typeof import("./memory-pass.ts")>();
  return { ...real, userTyping: vi.fn(real.userTyping) };
});

const dirs = createTempDirs();
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => dirs.remove());

const fresh = () => new Store(() => ({ instanceId: "claude", model: "opus" }));

it("sends into an unloaded chat without looking into its old questions", () => {
  const setup = fresh();
  const { threadId } = setup.createBot({}, { seedMessages: false });
  for (let n = 0; n < 300; n++) setup.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "Question", subtitle: `old ${n}`, options: ["Yes"], askUser: true } });
  // older builds seeded this quiz; their chats still hold it
  const quiz = setup.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "What do you mostly want help with?", subtitle: "", options: ["Work"] } });
  setup.flushSaves();
  const store = fresh();
  const seen = countLooks("$.card.askUser");
  store.appendMessage(threadId, { role: "user", kind: "text", text: "hi" });
  expect(store.loaded(threadId)).toBe(false);
  expect(store.row(threadId, quiz.id)?.card?.dismissed).toBe(true);
  expect(seen.looks).toBeLessThan(20);
});

it("looks for the main order after a typed line without reading the bot's steps", async () => {
  vi.useFakeTimers();
  const at = Date.now();
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 6_000 }, (_, i): Message => ({ id: `m${i}`, at: at - 6_000 + i, parentId: i ? `m${i - 1}` : null,
    ...(i % 1_000 ? { role: "bot", kind: "activity", tool: { name: "Read" } } : { role: "user", kind: "text", text: `ask ${i / 1_000}` }) }));
  applySyncedRows(threadId, rows, "m5999");
  const store = fresh();
  const generate = vi.fn<NoteGenerator>().mockResolvedValue('{"order":"none"}');
  const pass = createMemoryPass({ store, dataDir: dirs.make(join(tmpdir(), "server-holds-")), host: "north", enabled: () => true, generate: () => generate, busy: () => true, ownerChat: () => true });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "the newest ask" });
  const count = countRows();
  await vi.advanceTimersByTimeAsync(30_000);
  await pass.idle();
  pass.dispose();
  expect(generate.mock.calls[0]?.[0]).toMatch(/ask 0\n[^]*ask 5\n[^]*the newest ask/);
  expect(store.loaded(threadId)).toBe(false);
  expect(count.rows).toBeLessThan(300);
});

it("keeps the helper status it has read while chat sync saves its own tables", async () => {
  const store = fresh();
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const asks = Array.from({ length: 60 }, () => {
    const pane = randomUUID();
    return store.appendMessage(threadId, { role: "bot", kind: "note", workerSessionId: pane, workerPermission: "open", text: `[pane ${pane.slice(0, 8)}] waiting for permission: Bash` });
  });
  const status = () => workerPermissions(threadId, store.activeLeaf(threadId)).map((row) => row.text);
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => null, enabled: () => true, target: () => null, bots: () => [],
    running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const worker = new DatabaseSync(messageDbFile());
  try {
    expect(status()).toHaveLength(60);
    worker.prepare("INSERT INTO sync_v2_notices VALUES ('another chat', 1)").run();
    const count = countRows();
    expect(status()).toHaveLength(60);
    expect(count.rows).toBeLessThan(10);
    await sync.close();
    worker.prepare("UPDATE messages SET json = ? WHERE thread_id = ? AND id = ?").run(JSON.stringify({ ...asks[0]!, text: `${asks[0]!.text} again` }), threadId, asks[0]!.id);
    expect(status()).toContain(`${asks[0]!.text} again`);
  } finally {
    worker.close();
  }
});

it("walks up the chat once for the helpers left open, not once for each", () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows: Message[] = [];
  let tip: string | null = null;
  const add = (row: Partial<Message>, parentId = tip) => {
    rows.push({ id: `r${rows.length}`, role: "bot", kind: "text", at: rows.length + 1, parentId, ...row });
    return tip = rows.at(-1)!.id;
  };
  const job = (status: string, open: boolean) => {
    const pane = randomUUID();
    add({ kind: "launch", text: `Launched Review\nLabel: Review | Astra | high\nSession: ${pane}`, workerActivity: { state: "ended", at: rows.length + 1, open } });
    return add({ kind: "note", workerSessionId: pane, text: `[pane ${pane.slice(0, 8)}] from Ada (ada): ${status} Review branch=x sha=y dirty=no` });
  };
  for (let i = 0; i < 40; i++) job("FAIL", true);
  for (let i = 0; i < 200; i++) {
    const end = job("DONE", false);
    // an answer the person asked again leaves its first version beside the chat
    add({ text: "first version" });
    tip = end;
  }
  applySyncedRows(threadId, rows, tip);
  const count = countRows();
  const failed = workerPermissions(threadId, tip).filter((row) => row.kind === "note" && row.text?.includes("FAIL"));
  expect(failed).toHaveLength(40);
  expect(count.statements).toBeLessThan(2_000);
});

it.each(["still open", "answered since"])("sends a waiting answer to an old question without reading the bot's steps since: %s", (state) => {
  const setup = fresh();
  const bot = setup.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const card = setup.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "Question", subtitle: "Which one?", options: ["Yes", "No"], askUser: true } });
  const steps = Array.from({ length: 6_000 }, (_, i): Message => ({ id: `s${i}`, at: card.at + 1 + i, parentId: i ? `s${i - 1}` : card.id, role: "bot", kind: "activity", tool: { name: "Read" } }));
  steps[3_000] = { id: "s3000", at: card.at + 3_001, parentId: "s2999", role: "user", kind: "text", text: "Yes", ...(state === "still open" ? {} : { answersCard: card.id }) };
  applySyncedRows(threadId, steps, "s5999");
  setup.flushSaves();
  const store = fresh();
  queueSteeredMessage(bot.id, threadId, "No", { answersCard: card.id }, store);
  const count = countRows();
  try {
    expect(foldQueuedSends(store, bot.id, threadId, 0)).toHaveLength(state === "still open" ? 1 : 0);
    expect(store.loaded(threadId)).toBe(false);
    expect(count.rows).toBeLessThan(300);
  } finally {
    _resetSteerQueue();
  }
});

it("stops without reading the bot's steps since the last typed line", () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 6_000 }, (_, i): Message => ({ id: `q${i}`, at: i + 1, parentId: i ? `q${i - 1}` : null,
    ...(i ? { role: "bot", kind: "activity", tool: { name: "Read" } } : { role: "user", kind: "text", text: "go" }) }));
  applySyncedRows(bot.threadId, rows, "q5999");
  const count = countRows();
  cancelQuickAsks(fresh(), bot.id, [bot.threadId]);
  expect(count.rows).toBeLessThan(300);
});

it("takes notes from a chat that is not loaded without reading it on the server's thread", async () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const rows = Array.from({ length: 6_000 }, (_, i): Message => ({ id: `n${i}`, at: i + 1, parentId: i ? `n${i - 1}` : null, role: "bot", kind: "activity", tool: { name: "Read" } }));
  rows[5_999] = { ...rows[5_999]!, kind: "text", tool: undefined, text: "Tabs or spaces?" };
  applySyncedRows(threadId, rows, "n5999");
  const store = fresh();
  const generate = vi.fn<NoteGenerator>().mockResolvedValue("[]");
  const pass = createMemoryPass({ store, dataDir: dirs.make(join(tmpdir(), "server-holds-")), enabled: () => true, generate: () => generate, busy: () => false });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "always use tabs" });
  const count = countRows();
  pass.onSettled(bot.id, threadId, true);
  await pass.idle();
  pass.dispose();
  expect(generate.mock.calls[0]?.[0]).toMatch(/Tabs or spaces\?[^]*always use tabs/);
  expect(count.rows).toBeLessThan(300);
});

it("reads a helper's report without reading every note of its chat on the server's thread", async () => {
  const bot = fresh().createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const rows = Array.from({ length: 6_000 }, (_, i): Message => ({ id: `o${i}`, at: i + 1, parentId: i ? `o${i - 1}` : null, role: "bot", kind: "note", text: `[pane p${i}] from Ann (north): still at src/a.ts # ${i}` }));
  rows[5_500]!.text = "[pane p5500] from Ann (north): next is me/app#7";
  for (const i of [10, 5_000]) rows[i]!.text = `[pane 1234abcd] [CARD] from Ann (bot-1): DONE CARD branch=fix/b${i} sha=abc1234 dirty=no\nhttps://github.com/me/site/pull/${i}`;
  applySyncedRows(threadId, rows, "o5999");
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const between = (from: string, to: string) => index.slice(index.indexOf(from) + from.length, index.indexOf(to, index.indexOf(from)));
  const wired = (store: Store) => new Function("store", "scope", `with (scope) return {
    reportsBack: ${between("\n  reportsBack: ", ",\n")},
    reportTimes: ${between("\n  reportTimes: ", ",\n});")},
    cited: async (bot, boot) => { const reports = ${between("\n  const reports = ", ";\n  return reposIn(")}; return reports; },
  }`)(store, { ...coldThread, repoNotes, reportNotes, workerReportTimes });
  const read = async (store: Store) => {
    const { reportsBack, reportTimes, cited } = wired(store);
    return { prs: reportedPrs(await reportsBack(threadId)), times: await reportTimes(bot.id), cited: reposIn(await cited(bot)) };
  };
  const store = fresh();
  const count = countRows();
  const found = await read(store);
  expect(store.loaded(threadId)).toBe(false);
  expect(count.rows).toBeLessThan(300);
  expect(found).toMatchObject({ prs: [{ number: 5_000 }, { number: 10 }], times: [5_001, 11], cited: ["me/app", "me/site"] });
  expect((await coldThread.coldReports(store, threadId))?.map((row) => row.id)).toEqual(["o5000", "o10"]);
  expect((await coldThread.coldReports(store, threadId, true))?.map((row) => row.id)).toEqual(["o5500", "o5000", "o10"]);
  store.messagesFor(threadId);
  expect(await read(store)).toEqual(found);
});

it("checks a summary's copied values in a chat just loaded without reading every typed line again", async () => {
  const { threadId } = fresh().createBot({}, { seedMessages: false });
  const rows = Array.from({ length: 600 }, (_, i): Message => ({ id: `v${i}`, at: i + 1, parentId: i ? `v${i - 1}` : null, role: "user", kind: "text", text: `Hello there. The budget for item ${i} is ${40_000 + i}.` }));
  // an edit took this line off the path, so its value leaves the summary
  const away: Message = { ...rows[300]!, id: "away", text: "Hello there. The budget for the boat is 77,123." };
  const block = typedValuesBlock(typedValueLines([rows[10]!, away]), Infinity);
  const summary: Message = { id: "summary", at: 700, parentId: "v599", role: "bot", kind: "compaction", compaction: { v: 1, summary: `Project Mercury.\n\n${block}`, coveredThroughId: "v599", firstKeptId: null, contextWindow: 128_000, estimatedTokensBefore: 1_000, sourceMessageCount: 600 } };
  applySyncedRows(threadId, [...rows, away, summary], "summary");
  const store = fresh();
  await coldThread.coldLoad(store, threadId);
  expect(store.loaded(threadId)).toBe(true);
  vi.mocked(userTyping).mockClear();
  const kept = JSON.stringify(store.activePath(threadId).at(-1)!.compaction);
  expect(vi.mocked(userTyping).mock.calls.length).toBeLessThan(10);
  expect(kept).toContain("40010");
  expect(kept).not.toContain("77,123");
});

it("makes the tables of the helpers' panes once per open database", () => {
  closeMessageDb();
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  const made = () => exec.mock.calls.filter(([sql]) => sql.includes("pane_origins")).length;
  expect(() => withMessageTransaction(() => {
    paneOrigin("bot", "pane");
    throw new Error("undone");
  })).toThrow("undone");
  expect(paneOrigin("bot", "pane")).toBeUndefined();
  const once = made();
  for (let n = 0; n < 20; n++) paneOrigin("bot", "pane");
  expect(made()).toBe(once);
  messageDatabase().exec("DROP TABLE pane_origins");
  closeMessageDb();
  stopPaneWakes("thread");
  expect(paneOrigin("bot", "pane")).toBeUndefined();
});
