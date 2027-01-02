// The chat list carries worker status for the open chat only when the page asks for the rest itself.
// What the page ends with must be what the whole list gives, and a page that does not ask still gets it all.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { appendMessage, ASK_BATCH, closeMessageDb, messageDatabase, replaceThread, storedHead, updateMessage } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { testHome } from "./testing/test-home.ts";
import { OPEN_CHAT_HEADER, WORKER_STATUS_HEADER } from "./chat-tail.ts";
import { lateWorkerStatus, type LateWorkerStatus } from "./late-worker-status.ts";
import { workerPermissions } from "./worker-permissions.ts";

const root = join(import.meta.dirname, "..");
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const home = testHome();
const spyLog = join(home, "main-sql.jsonl");
const chats = { open: "", long: "", waiting: "" };
const threads = { open: "", long: "", waiting: "", pair: "", room: "" };
let child: ChildProcess;
let stderr = "";

const sessionOf = (i: number) => `${i.toString(16).padStart(8, "0")}-0000-4000-a000-000000000000`;
const launched = (i: number): Partial<Message> => ({ role: "bot", kind: "launch", text: `Launched Job${i}\nSession: ${sessionOf(i)}` });
const reported = (i: number): Partial<Message> => ({ role: "bot", kind: "note", workerSessionId: sessionOf(i),
  text: `[pane ${sessionOf(i).slice(0, 8)}] [Job${i}] DONE Job${i} branch=local sha=12345678 dirty=no\nPlain: Finished.` });
const requested = (i: number): Partial<Message> => ({ role: "bot", kind: "note", workerSessionId: sessionOf(i), workerPermission: "open",
  text: `[pane ${sessionOf(i).slice(0, 8)}] [Job${i}] PERMISSION: Review the request in the worker.` });

function seed(): void {
  mkdirSync(DATA_DIR, { recursive: true });
  const store = new Store(() => ({ instanceId: "claude", model: "claude-fake" }));
  for (const name of ["long", "waiting", "open"] as const) {
    const bot = store.createBot({ name }, { seedMessages: false });
    store.patchBot(bot.id, { notifications: false, composio: false });
    chats[name] = bot.id;
    threads[name] = bot.threadId;
  }
  threads.pair = store.createGroup("Pair", [chats.long, chats.waiting], true).threadId;
  threads.room = store.createGroup("Room", [chats.long, chats.waiting]).threadId;
  store.flushSaves();
  const db = messageDatabase();
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const leaf = db.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)");
  const start = Date.now() - 86_400_000;
  const chat = (threadId: string, size: number, extra: (index: number) => Partial<Message> | undefined) => {
    let parentId: string | null = null;
    for (let index = 0; index < size; index++) {
      const content = extra(index) ?? (index % 3 === 1 ? launched(index) : { role: index % 3 ? "bot" : "user", kind: "text", text: `row ${index}` });
      // SAFETY: every content row above names its role and kind.
      const row = { ...content, id: `${threadId.slice(0, 6)}-${index}`, at: content.at ? start + content.at : start + index, parentId } as Message;
      insert.run(threadId, row.id, row.at, row.role, row.kind, row.text ?? null, JSON.stringify(row));
      parentId = row.id;
    }
    leaf.run(threadId, parentId);
  };
  db.exec("BEGIN");
  // one early report keeps the whole chat in the walk
  chat(threads.long, 60_000, (index) => (index === 5 ? reported(4) : undefined));
  // an open request 300 rows back, far past the chat list's page; on the page, one that waits and one whose close, further up, came later
  chat(threads.waiting, 600, (index) => (index === 299 ? requested(298) : index === 400 ? reported(397)
    : index === 350 ? { ...requested(349), workerPermission: "closed", text: requested(349).text!.replace("PERMISSION: Review the request in the worker.", "PERMISSION CLOSED: The worker has moved on."), at: 900 }
      : index === 590 ? requested(349) : index === 595 ? requested(592) : undefined));
  chat(threads.open, 12, () => undefined);
  chat(threads.pair, 1_000, (index) => ({ role: "bot", kind: "text", text: `row ${index}` }));
  chat(threads.room, 12, (index) => ({ role: index ? "bot" : "user", kind: "text", text: `row ${index}` }));
  db.exec("COMMIT");
  closeMessageDb();
}

type SpyRow = { t: number; tick: true } | Statement;
type Statement = { t: number; sql: string; params: string[]; at: string | null; via?: string[] };
function walkedThreads(from: number, to: number): string[] {
  // SAFETY: main-sql-spy.ts writes one JSON record per line, a statement or a mark.
  return [...new Set(readFileSync(spyLog, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as SpyRow)
    .filter((row): row is Statement => "sql" in row && /\bworker_step(?:s|_rows)\b/.test(row.sql) && row.t >= from && row.t <= to)
    .map((row) => row.params[0]!))];
}

const permissions = readFileSync(join(root, "server", "worker-permissions.ts"), "utf8");
/** Reads of a chat's helpers by the walk that does not pause. */
function wholeWalks(threadId: string, from: number): number {
  const line = permissions.slice(0, permissions.indexOf("steps.next()", permissions.indexOf("function permissionHistory("))).split("\n").length;
  // SAFETY: main-sql-spy.ts writes one JSON record per line, a statement or a mark.
  return readFileSync(spyLog, "utf8").trim().split("\n").map((row) => JSON.parse(row) as SpyRow)
    .filter((row) => "sql" in row && row.t >= from && row.sql.includes("worker_step_rows") && row.params[0] === threadId && row.via?.includes(`worker-permissions.ts:${line}`)).length;
}

type Bots = { bots: Array<{ id: string; threadId: string; messages: Message[]; hasMore?: boolean; workerStatusLater?: boolean; workerPermissions?: Message[] }> };
async function read<T>(path: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await harnessFetch(`${base}${path}`, { headers });
  expect(res.status).toBe(200);
  // SAFETY: the test reads only the fields it names.
  return await res.json() as T;
}

beforeAll(async () => {
  mkdirSync(home, { recursive: true });
  seed();
  child = spawnHarness(process.execPath, ["--import", pathToFileURL(join(root, "server", "testing", "main-sql-spy.ts")).href, join(root, "server", "index.ts")], {
    cwd: root,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: String(port), OMB_USER_DATA: join(home, "user-data"),
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", WINK_SQL_SPY: spyLog,
    },
  });
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  const end = Date.now() + 90_000;
  while ((await harnessFetch(`${base}/api/health`).catch(() => null))?.status !== 200) {
    if (child.exitCode !== null || Date.now() > end) throw new Error(`server start: ${stderr.slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}, 120_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
});

it("gives each room at rest the key Stop needs without reading all of a bots' own room for it", async () => {
  const { groups } = await read<{ groups: Array<{ threadId: string; dispatchKey?: string | null }> }>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.open, [WORKER_STATUS_HEADER]: "later" });
  expect(Object.fromEntries(groups.map((group) => [group.threadId, group.dispatchKey]))).toStrictEqual({ [threads.pair]: null, [threads.room]: `${threads.room.slice(0, 6)}-0` });
  // SAFETY: main-sql-spy.ts writes one JSON record per line, a statement or a mark.
  const looks = readFileSync(spyLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SpyRow)
    .flatMap((row) => "sql" in row && row.sql.startsWith("SELECT id FROM messages WHERE thread_id = ? AND") && row.params[0] === threads.pair ? [row.sql] : []);
  expect(looks).not.toEqual([]);
  for (const sql of looks) {
    const { rows } = messageDatabase().prepare(sql.replace("SELECT id", "SELECT COUNT(*) AS rows").replace(/ AND role = .*/, "")).get(threads.pair)!;
    expect(rows).toBeLessThan(ASK_BATCH);
  }
}, 60_000);

it("lets other requests in while the open chat's helpers are read for the list", async () => {
  const sent = Date.now();
  const list = await read<Bots>("/api/bots?messages=100", { [OPEN_CHAT_HEADER]: chats.waiting, [WORKER_STATUS_HEADER]: "later" });
  const waiting = list.bots.find((bot) => bot.id === chats.waiting)!;
  expect(waiting.workerPermissions!.filter((row) => row.workerPermission === "open")).toHaveLength(2);
  await read<Bots>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.long, [WORKER_STATUS_HEADER]: "later" });
  expect(walkedThreads(sent, Date.now())).toEqual(expect.arrayContaining([threads.long]));
  expect(wholeWalks(threads.long, 0)).toBe(0);
  expect(wholeWalks(threads.waiting, 0)).toBe(0);
}, 60_000);

it("reads the open chat's helpers once for the list while another connection writes", async () => {
  const quiet = await read<Bots>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.long, [WORKER_STATUS_HEADER]: "later" });
  const write = messageDatabase().prepare("UPDATE messages SET at = at + 1 WHERE thread_id = ?");
  const sent = Date.now();
  write.run(threads.room);
  const writer = setInterval(() => write.run(threads.room), 1);
  try {
    const busy = await read<Bots>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.long, [WORKER_STATUS_HEADER]: "later" });
    expect(busy.bots.find((bot) => bot.id === chats.long)).toEqual(quiet.bots.find((bot) => bot.id === chats.long));
    const { bots } = await read<Bots>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.waiting, [WORKER_STATUS_HEADER]: "later" });
    const settled = (row: string) => bots.find((bot) => bot.id === chats.waiting)!.messages.find(({ id }) => id.endsWith(row))!.workerPermissionSettled;
    expect([settled("-590"), settled("-595")]).toEqual([true, undefined]);
  } finally {
    clearInterval(writer);
  }
  // SAFETY: main-sql-spy.ts writes one JSON record per line, a statement or a mark.
  const reads = readFileSync(spyLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SpyRow)
    .flatMap((row) => "sql" in row && row.t >= sent && row.sql.includes("FROM worker_step_rows s") && row.params[0] === threads.long ? [row.params[1]] : []);
  expect(reads).not.toEqual([]);
  expect(reads.length).toBe(new Set(reads).size);
}, 60_000);

describe("late worker status", () => {
  it("answers the first chat list without reading an offscreen chat's helpers, then gives the page what the whole list has", async () => {
    const sent = Date.now();
    const first = await read<Bots>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.open, [WORKER_STATUS_HEADER]: "later" });
    expect(walkedThreads(sent, Date.now())).toEqual([]);
    const { threads: late } = await read<{ threads: Record<string, LateWorkerStatus> }>("/api/bots/worker-status");

    // a 1.0.350 page names its open chat and asks for nothing later
    const whole = await read<Bots>("/api/bots?messages=200", { [OPEN_CHAT_HEADER]: chats.open });
    expect(whole.bots.some((bot) => "workerStatusLater" in bot)).toBe(false);
    for (const name of ["long", "waiting"] as const) {
      const bot = first.bots.find((candidate) => candidate.id === chats[name])!;
      expect(bot.workerStatusLater, name).toBe(true);
      expect(bot.workerPermissions, name).toBeUndefined();
      const { workerStatusLater: _later, ...listed } = bot;
      const { workerPermissions: rows, open } = late[threads[name]]!;
      expect({ ...listed, workerPermissions: rows, messages: listed.messages.map(({ workerPermissionSettled, ...row }) =>
        workerPermissionSettled && !open.includes(row.id) ? { ...row, workerPermissionSettled } : row) }, name)
        .toEqual(whole.bots.find((candidate) => candidate.id === chats[name]));
    }
    const waits = late[threads.waiting]!.workerPermissions.filter((row) => row.workerPermission === "open").map((row) => Number(row.id.split("-").at(-1)));
    expect(waits.sort((a, b) => a - b)).toEqual([299, 595]);
    // until its status lands, a request on the page claims nothing: this one closed further up
    expect(first.bots.find((bot) => bot.id === chats.waiting)!.messages.find((row) => row.id.endsWith("-590"))).toMatchObject({ workerPermission: "open", workerPermissionSettled: true });
  }, 60_000);
});

describe("lateWorkerStatus", () => {
  it("is true for the moment it returns when rows and branches move under the walk", async () => {
    const ids = ["moving-a", "moving-b", "moving-c"];
    const linear = (threadId: string) => {
      const rows: Message[] = [];
      for (let index = 0; index < 900; index++) {
        const content = index === 5 || index === 700 ? requested(index) : index % 3 === 1 ? launched(index) : { role: "user", kind: "text", text: `row ${index}` };
        // SAFETY: every content row above names its role and kind.
        rows.push({ ...content, id: `${threadId}-${index}`, at: 1 + index, parentId: rows.at(-1)?.id ?? null } as Message);
      }
      replaceThread(threadId, rows, rows.at(-1)!.id);
      return rows;
    };
    const rows = ids.map(linear);
    const leafOf = (threadId: string) => storedHead(threadId) ?? null;
    let finished = false;
    const found = lateWorkerStatus(ids, leafOf, 200, 0).finally(() => { finished = true; });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    for (let step = 0; step < 40; step++) await turn();
    // walked already: its old request closes in place. Walking now or next: a request opens at the end, another turns into words.
    updateMessage(ids[0]!, { ...rows[0]![5]!, workerPermission: undefined, text: "Still running" });
    // SAFETY: a request names its role and kind.
    appendMessage(ids[1]!, { ...requested(950), id: "fresh", at: 2_000, parentId: storedHead(ids[1]!)! } as Message);
    updateMessage(ids[2]!, { ...rows[2]![700]!, workerPermission: undefined, text: "Still running" });
    expect(finished).toBe(false);
    const status = await found;
    for (const threadId of ids) expect(status.get(threadId)!.workerPermissions, threadId).toEqual(workerPermissions(threadId, leafOf(threadId)));
    const open = (threadId: string) => status.get(threadId)!.open.sort();
    expect(open(ids[0]!)).toEqual([`${ids[0]}-700`]);
    expect(open(ids[1]!)).toEqual(["fresh", `${ids[1]}-5`, `${ids[1]}-700`]);
    expect(open(ids[2]!)).toEqual([`${ids[2]}-5`]);
  });
});
