// The first send into a long chat that is not in memory reads the rows its prompt needs, and the whole chat loads after the AI has started.
import type { ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, onTestFinished } from "vitest";

import { applySyncedRows, closeMessageDb, messageDatabase, messageDbFile } from "./message-db.ts";
import { loadProfileSyncSettings, saveProfileSyncSettings } from "./profile-sync.ts";
import { savePromptRows } from "./prompt-chat.ts";
import { Store } from "./store.ts";
import { orderPath, writeTaskResumePacket } from "./task-state.ts";
import { harnessFetch as fetch, spawnHarness as spawn, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { madeUpChat, type Start } from "./testing/made-up-chats.ts";
import { startSmallRoom } from "./testing/small-room.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROWS = 6_000;
let child: ChildProcess | undefined;
let home: string | undefined;

afterEach(async () => {
  await stopHarness(child);
  child = undefined;
  if (home) removeTestData(home);
  home = undefined;
});

const log = () => join(home!, "turns.jsonl");
const entries = (): Array<Record<string, any>> => existsSync(log()) ? readFileSync(log(), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const turns = () => entries().filter((entry) => entry.turn === "long");
const settled = () => entries().filter((entry) => entry.settled === "long").length;

const PORT = await freePort();
const HOOKS = [new URL("./testing/clock-hook.ts", import.meta.url), new URL("./testing/cold-prompt-hook.ts", import.meta.url)].flatMap(({ href }) => ["--import", href]);

async function boot({ hold, die }: { hold?: string; die?: string } = {}) {
  await stopHarness(child);
  const base = `http://127.0.0.1:${PORT}`;
  const server = child = spawn(process.execPath, [...HOOKS, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home, USERPROFILE: home, APPDATA: join(home!, "AppData", "Roaming"), LOCALAPPDATA: join(home!, "AppData", "Local"),
      OMB_PORT: String(PORT), CLOCK_FILE: join(home!, "clock"), COLD_PROMPT_LOG: log(), ...(hold && { COLD_PROMPT_HOLD: hold }), ...(die && { COLD_PROMPT_DIE: die }),
    },
  });
  let stderr = "";
  server.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${base}/api/health`).then((res) => res.ok, () => false))) {
    if (Date.now() > deadline || server.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
}

/** A pinned-folder bot whose chat "long" gets its rows between two starts. */
async function longChat() {
  home = createFixtureHome("omb-cold-prompt-");
  const data = join(home, ".orbit");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(home, "shop"));
  writeFileSync(join(data, "bots.json"), JSON.stringify(["long", "short"].map((threadId) => ({
    id: `bot-${threadId}`, name: threadId, threadId, color: "white", createdAt: 1, notifications: false, computer: "off", resumeCursors: {}, cwd: join(home!, "shop"),
    tasks: [{ threadId, title: threadId, createdAt: 1, resumeCursors: {} }],
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5", mode: "pinned" },
  }))));
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: `"${process.execPath}" "${join(SERVER_DIR, "testing", "fake-claude-cli.ts")}"`, permissionMode: "bypassPermissions" } } } }));
  const api = await boot();
  expect((await api("POST", "/api/bots/bot-short/messages", { text: "make the lists" })).status).toBe(202);
  await expect.poll(() => entries().some((entry) => entry.settled === "short"), { timeout: 20_000 }).toBe(true);
  await stopHarness(child);

  const db = new DatabaseSync(join(data, "messages.db"));
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const at = Date.now() - ROWS * 1000;
  let parentId: string | null = null;
  const add = (index: number, row: Record<string, unknown>) => {
    const message = { id: `row-${index}`, at: at + index * 1000, parentId, role: "bot", kind: "text", ...row } as { id: string; at: number; role: string; kind: string; text?: string };
    insert.run("long", message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message));
    parentId = message.id;
  };
  db.exec("BEGIN");
  for (let index = 0; index < ROWS; index++) {
    if (index === ROWS - 20) add(index, { kind: "compaction", compaction: { v: 1, summary: "They run a flower shop in Busan.", coveredThroughId: `row-${ROWS - 40}`, firstKeptId: null, contextWindow: 200_000, estimatedTokensBefore: 1_000, sourceMessageCount: 2 } });
    else add(index, index % 2 ? { text: "The tulips are in the window." } : { role: "user", text: "Please move the tulips to the window." });
  }
  db.prepare("INSERT OR REPLACE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)").run("long", parentId);
  db.exec("COMMIT");
  db.close();
}

/** Changes what is kept for the task "long" between two starts. */
function keep(data: string, kept: Record<string, unknown>) {
  const bots = JSON.parse(readFileSync(join(data, "bots.json"), "utf8"));
  Object.assign(bots.find((bot: any) => bot.threadId === "long").tasks[0], kept);
  writeFileSync(join(data, "bots.json"), JSON.stringify(bots));
}

/** A helper's reply at the chat's end, in the hand of a turn that died with the last server. */
function handReply(data: string) {
  const db = new DatabaseSync(join(data, "messages.db"));
  const parentId = db.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = 'long'").get()!.id;
  const comm = { groupId: "iris", withBotId: "iris", withName: "Iris", withColor: "blue", peer: "reply", mailKey: "roses", read: { state: "handed", turnId: "dead", at: 1, via: "fold" } };
  const reply = { id: "reply", at: Date.now(), parentId, role: "bot", kind: "activity", text: "The roses are watered.", tool: { name: "reply" }, comm };
  db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES ('long', ?, ?, ?, ?, ?, ?)").run(reply.id, reply.at, reply.role, reply.kind, reply.text, JSON.stringify(reply));
  db.prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = 'long'").run(reply.id);
  db.close();
  keep(data, { mailUnread: [reply.id] });
}

type Api = Awaited<ReturnType<typeof boot>>;
const say = async (api: Api, text: string) => expect((await api("POST", "/api/bots/bot-long/messages", { text })).status).toBe(202);

/** The chat's stored lines from row `from` on, each with whether its parent is the row before it. */
function lines(from: number) {
  const db = new DatabaseSync(join(home!, ".orbit", "messages.db"));
  const rows = db.prepare("SELECT json FROM messages WHERE thread_id = 'long' ORDER BY rowid LIMIT -1 OFFSET ?").all(from - 1).map((row) => JSON.parse(String(row.json)) as { id: string; parentId: string; role: string; kind: string; text?: string });
  db.close();
  return rows.slice(1).map((row, index) => ({ line: `${row.role} ${row.text ?? row.kind}`, follows: row.parentId === rows[index]!.id }));
}

it("starts the AI from the rows the prompt needs, and the whole chat loads after that", async () => {
  await longChat();
  const data = join(home!, ".orbit");
  mkdirSync(join(data, "task-state"), { recursive: true });
  writeFileSync(orderPath("long", join(data, "task-state")), JSON.stringify({ messageId: "row-1000", at: Date.now() - 60_000, quote: "move the tulips", jobMessageId: "row-1000", job: "", readTo: "row-1000" }));
  let api = await boot();
  await say(api, "first of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(1);
  await stopHarness(child);
  handReply(data);
  const hold = join(home!, "load");
  api = await boot({ hold });
  await say(api, "second of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(2);
  await say(api, "third of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(3);
  const told = ["They run a flower shop in Busan.", "The user's main order", "first of the day", "The roses are watered.", "second of the day"];
  for (const [index, turn] of turns().slice(1).entries()) {
    expect(told.slice(0, index + 4).filter((words) => !turn.input.text.includes(words))).toEqual([]);
    expect(turn.rows).toBeLessThan(500);
    expect(turn.loaded).toBe(false);
  }
  writeFileSync(hold, "");
  expect(lines(ROWS).filter(({ follows }) => !follows)).toEqual([]);
}, 120_000);

function card(id: string) {
  const db = new DatabaseSync(join(home!, ".orbit", "messages.db"));
  const row = JSON.parse(String(db.prepare("SELECT json FROM messages WHERE thread_id = 'long' AND id = ?").get(id)!.json));
  db.close();
  return row.card;
}

/** A question at the chat's end, stored while no server runs. */
function ask(id: string, subtitle: string) {
  const db = new DatabaseSync(join(home!, ".orbit", "messages.db"));
  const parentId = db.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id = 'long'").get()!.id;
  const row = { id, at: Date.now(), parentId, role: "bot", kind: "options", card: { title: "Question", subtitle, options: ["Red", "White"], askUser: true, staysOpen: true } };
  db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, json) VALUES ('long', ?, ?, ?, ?, ?)").run(id, row.at, row.role, row.kind, JSON.stringify(row));
  db.prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = 'long'").run(id);
  db.close();
}

it("shows an answer on its question before the whole chat has loaded, also where the AI's start waits for it", async () => {
  await longChat();
  ask("roses", "Which roses?");
  const hold = join(home!, "load");
  const api = await boot({ hold });
  const sent = api("POST", "/api/bots/bot-long/messages", { text: "White", cardId: "roses", answered: "White" });
  await expect.poll(() => card("roses").answered, { timeout: 15_000 }).toBe("White");
  expect(turns()).toEqual([]);
  writeFileSync(hold, "");
  expect((await sent).status).toBe(202);
  await expect.poll(settled, { timeout: 30_000 }).toBe(1);
  expect(turns()[0]!.input.text).toContain("White");
}, 120_000);

it("takes an answer to a question and starts the AI before the whole chat has loaded", async () => {
  await longChat();
  let api = await boot();
  await say(api, "first of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(1);
  await stopHarness(child);
  ask("vase", "Which vase?");
  ask("roses", "Which roses?");
  const hold = join(home!, "load");
  api = await boot({ hold });
  const bot = "/api/bots/bot-long";
  const soon = async (method: string, path: string, body: unknown) => {
    let answer: unknown = "waits for the whole chat";
    void api(method, path, body).then((res) => { answer = res; }, () => {});
    await expect.poll(() => typeof answer, { timeout: 15_000 }).toBe("object");
    return answer;
  };
  expect(await soon("POST", `${bot}/messages`, { text: "White", cardId: "roses", answered: "White" })).toMatchObject({ status: 202, body: { message: { text: "White", answersCard: "roses" } } });
  expect(card("roses").answered).toBe("White");
  await expect.poll(settled, { timeout: 30_000 }).toBe(2);
  const turn = turns()[1]!;
  expect({ loaded: turn.loaded, asked: turn.input.text.includes("Which roses?"), answered: turn.input.text.includes("White") }).toEqual({ loaded: false, asked: true, answered: true });
  expect(card("vase").answered).toBeUndefined();
  expect(await soon("PATCH", `${bot}/cards/vase`, { dismissed: true })).toMatchObject({ status: 200 });
  writeFileSync(hold, "");
  expect(await api("POST", `${bot}/messages`, { text: "Red", cardId: "roses", answered: "Red" })).toMatchObject({ status: 409, body: { message: { card: { answered: "White" } } } });
  expect(lines(ROWS).filter(({ follows }) => !follows)).toEqual([]);
}, 120_000);

it("reads the whole chat at once when a change of account began the AI's session", async () => {
  await longChat();
  let api = await boot();
  await say(api, "first of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(1);
  await stopHarness(child);
  const cursor = "after-the-change";
  keep(join(home!, ".orbit"), { resumeCursors: { claude: cursor }, resumeSeed: { instanceId: "claude", cursor, compactionId: null, handoff: true } });
  api = await boot();
  await say(api, "second of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(2);
  expect(turns()[1]).toMatchObject({ loaded: true, part: false });
}, 90_000);

it("ends a turn as always when the rows for the next start cannot be kept", async () => {
  await longChat();
  const db = new DatabaseSync(join(home!, ".orbit", "messages.db"));
  db.exec("CREATE TRIGGER no_room BEFORE INSERT ON prompt_rows BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  db.close();
  const api = await boot();
  await say(api, "first of the day");
  await expect.poll(settled, { timeout: 30_000 }).toBe(1);
  const { bots } = (await api("GET", "/api/bots?messages=20")).body;
  expect(bots.find((bot: any) => bot.id === "bot-long")).toMatchObject({ unread: true, activity: "idle" });
}, 60_000);

const ANSWER = ["bot activity", "bot plain reply"];
for (const [die, saved] of Object.entries({ start: [], step: ["bot activity"], answer: ANSWER }))
  it(`keeps every line once when the server dies at a turn's ${die} while the chat still loads`, async () => {
    await longChat();
    let api = await boot();
    await say(api, "first of the day");
    await expect.poll(settled, { timeout: 30_000 }).toBe(1);
    const hold = join(home!, "load");
    api = await boot({ hold, die });
    await say(api, "second of the day");
    await expect.poll(() => child!.exitCode ?? child!.signalCode, { timeout: 30_000 }).not.toBeNull();
    const died = settled();
    api = await boot({ hold });
    await say(api, "third of the day");
    await expect.poll(settled, { timeout: 30_000 }).toBe(died + 1);
    expect(lines(ROWS)).toEqual(["user first of the day", ...ANSWER, "user second of the day", ...saved, "user third of the day", ...ANSWER].map((line) => ({ line, follows: true })));
    const third = turns()[2]!;
    expect(["first of the day", "second of the day"].filter((words) => !third.input.text.includes(words))).toEqual([]);
    expect(third.loaded).toBe(false);
  }, 120_000);

const ENGINES = [
  { instanceId: "claude", model: "claude-sonnet-5", driver: "claudeAgent", cli: "fake-claude-cli.ts" },
  { instanceId: "codex", model: "gpt-5.5", driver: "codex", cli: "fake-codex-app-server.ts" },
  { instanceId: "gemini", model: "gemini-3-pro", driver: "antigravityAgent", cli: "fake-agy-cli.ts" },
  { instanceId: "grok", model: "grok-4.6", driver: "grokAgent", cli: "fake-acp-cli.ts", environment: { FAKE_ACP_MODE: "happy" } },
  { instanceId: "muse", model: "muse-spark-1.3", driver: "museAgent", cli: "fake-msp-cli.ts", environment: { META_API_KEY: "fixture-meta-key" } },
  // a model of 16,384 tokens, with fewer tools of its own
  { instanceId: "glimmer", model: "glimmer-1.5", driver: "glimmerAgent", cli: "fake-claude-cli.ts", environment: { OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" } },
];
const STARTS: Start[] = ["typed", "quoted", "typed", "resume", "typed", "wake", "typed", "quoted", "resume", "wake"];
const CHATS = 300;

/** A home with one bot for each made-up chat, its rows and the rows kept for its next start. */
function madeUpHome(now: number, smallModel: string) {
  home = createFixtureHome("omb-cold-prompt-");
  const data = join(home, ".orbit");
  for (const dir of [data, join(home, "shop"), join(home, ".grok")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "clock"), `=${now}`);
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  const { deviceId } = saveProfileSyncSettings(data, loadProfileSyncSettings(data));
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const chats = Array.from({ length: CHATS }, (_, seed) => {
    const start = STARTS[seed % STARTS.length]!;
    const engine = ENGINES[Math.floor(seed / STARTS.length) % ENGINES.length]!;
    const threadId = `chat-${seed}`;
    const chat = madeUpChat(seed, start, now - 2 * 24 * 60 * 60_000, engine, deviceId);
    applySyncedRows(threadId, chat.rows.filter(({ id }) => id !== chat.last), chat.path.at(-1)!.id);
    savePromptRows(threadId, store.activePath(threadId), store.messagesFor(threadId));
    applySyncedRows(threadId, chat.rows.filter(({ id }) => id === chat.last));
    if (start === "resume" || seed % 3) writeTaskResumePacket({
      v: 1, threadId, botId: `bot-${threadId}`, goal: "Move the tulips", plan: [{ step: "Count the lilies", status: "active" }], completed: [], evidence: [], artifacts: [], blockers: [],
      nextAction: "Count the lilies", instructionId: chat.typedId, ...(seed % 2 && { settledInstructionId: chat.settledId }),
      updatedAt: now, updatedBy: "harness", flushReason: start === "resume" ? "stop" : "turn-end", turnsAtWrite: 1,
    }, { dir: join(data, "task-state") });
    return { seed, start, engine, threadId, cut: messageDatabase().prepare("SELECT cut FROM prompt_rows WHERE thread_id = ?").get(threadId)?.cut, ...chat };
  });
  closeMessageDb();
  copyFileSync(messageDbFile(), join(data, "messages.db"));
  writeFileSync(join(data, "bots.json"), JSON.stringify(chats.map(({ threadId, start, engine: { instanceId, model }, task }) => ({
    id: `bot-${threadId}`, name: threadId, threadId, color: "white", createdAt: 1, notifications: false, computer: "off", resumeCursors: {}, cwd: join(home!, "shop"),
    ...(start !== "wake" && { paneWakePaused: true }),
    tasks: [{ threadId, title: threadId, createdAt: 1, resumeCursors: {}, ...task }], modelSelection: { instanceId, model, mode: "pinned" },
  }))));
  writeFileSync(join(data, "routines.json"), JSON.stringify({ version: 1, routines: [], runs: chats.flatMap(({ runs }) => runs) }));
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: Object.fromEntries(ENGINES.map(({ instanceId, driver, cli, environment }) => [instanceId, {
    driver, environment: { GLIMMER_BASE_URL: smallModel, ...environment }, config: { cli: `"${process.execPath}" "${join(SERVER_DIR, "testing", cli)}"`, ...(cli === "fake-claude-cli.ts" ? { permissionMode: "bypassPermissions" } : { fullAuto: true }) },
  }])) }));
  return { data, chats };
}

/** Ids and keys a run makes for itself, numbered as they come. */
function level(input: unknown): string {
  const made = new Map<string, string>();
  return JSON.stringify(input, null, 1).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{32,}\b/gi, (id) => made.get(id) ?? (made.set(id, `<${made.size}>`), made.get(id)!));
}

it(`tells the AI the same from those rows as from the whole chat, in ${CHATS} made-up chats`, async () => {
  const room = await startSmallRoom();
  onTestFinished(room.close);
  const { data, chats } = madeUpHome(Date.parse("2026-12-26T09:00:00Z"), room.url);
  cpSync(data, join(home!, "seeded"), { recursive: true });
  const start = async () => {
    const api = await boot();
    for (const { threadId, start, quoted } of chats) {
      if (start === "wake") continue;
      const bot = `/api/bots/bot-${threadId}`;
      const sent = start === "resume" ? await api("POST", `${bot}/tasks/${threadId}/resume`, {}) : await api("POST", `${bot}/messages`, { text: "Water the ferns.", ...(start === "quoted" && { replyToId: quoted }) });
      expect(sent.status, `${threadId} ${JSON.stringify(sent.body)}`).toBe(202);
    }
    await expect.poll(() => new Set(entries().map((entry) => entry.settled)).size, { timeout: 120_000, interval: 500 }).toBeGreaterThan(CHATS);
    const first = new Map(entries().toReversed().flatMap((entry) => entry.turn ? [[entry.turn as string, entry]] : []));
    await stopHarness(child);
    rmSync(log());
    return first;
  };
  const part = await start();
  removeTestData(data);
  cpSync(join(home!, "seeded"), data, { recursive: true });
  const db = new DatabaseSync(join(data, "messages.db"));
  db.exec("DELETE FROM prompt_rows");
  db.close();
  const whole = await start();

  const differs = chats.flatMap(({ threadId, start, engine }) => {
    const [now, then] = [part, whole].map((run) => level(run.get(threadId)?.input).split(/\n|\\n/));
    const at = now!.findIndex((line, index) => line !== then![index]);
    return at < 0 && now!.length === then!.length ? [] : [{ threadId, start, engine: engine.instanceId, part: now![at], whole: then![at] }];
  });
  expect(differs).toEqual([]);

  // every kind of line stands above and below the newest summary's place in a chat that started from the rows kept; a waiting note is always the last
  const fromPart = chats.filter(({ threadId }) => !part.get(threadId)!.loaded);
  const met = new Set(fromPart.flatMap(({ did, path, cut }) => {
    const places = new Map(path.map((row, index) => [row.id, index]));
    return did.flatMap(({ act, id }) => places.has(id) ? `${act} ${places.get(id)! > places.get(cut as string)! ? "after" : "before"}` : `${act} beside`);
  }));
  expect([...new Set(chats.flatMap(({ did }) => did.map(({ act }) => act)))].flatMap((act) => [`${act} before`, `${act} after`]).filter((place) => !met.has(place))).toEqual(["waiting note before"]);
  expect(new Set(fromPart.map(({ start, engine }) => `${start} ${engine.instanceId}`)).size).toBe(new Set(STARTS).size * ENGINES.length);
  expect(fromPart.length).toBeGreaterThan(CHATS / 3);
  expect(fromPart.filter(({ threadId, runs }) => runs.some(({ prompt }) => part.get(threadId)!.input.text.includes(prompt))).length, "refused alarms told").toBeGreaterThan(5);
}, 600_000);
