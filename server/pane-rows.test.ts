import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { StatementSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { latestPaneRun, workerRuns } from "../src/lib/worker-runs.ts";
import { DATA_DIR } from "./config.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { appendMessage, insertMessage, messageDatabase, updateMessage, withMessageTransaction } from "./message-db.ts";
import { createPaneOwners } from "./pane-owners.ts";
import { requestCredentials } from "./phone-auth.ts";
import { Store, type Message } from "./store.ts";
import { terminalResumeResponse } from "./terminal-resume.ts";
import { openLaunches, paneRows } from "./worker-permissions.ts";

const read = vi.hoisted(() => ({ rows: 0 }));
vi.mock("../src/lib/worker-runs.ts", async (original) => {
  const actual = await original<typeof import("../src/lib/worker-runs.ts")>();
  return { ...actual, workerRuns: (...args: Parameters<typeof actual.workerRuns>) => {
    read.rows += args[0].length;
    return actual.workerRuns(...args);
  } };
});

/** Counts the rows the database hands out and the rows runs are built from. */
function countReads() {
  read.rows = 0;
  const { all, get, iterate } = StatementSync.prototype;
  vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args) {
    const rows = all.apply(this, args);
    read.rows += rows.length;
    return rows;
  });
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...args) {
    read.rows++;
    return get.apply(this, args);
  });
  vi.spyOn(StatementSync.prototype, "iterate").mockImplementation(function (this: StatementSync, ...args) {
    const rows = [...iterate.apply(this, args)];
    read.rows += rows.length;
    return rows.values() as ReturnType<StatementSync["iterate"]>;
  });
}
afterEach(() => vi.restoreAllMocks());

const newStore = () => new Store(() => ({ instanceId: "test", model: "test" }));
const access = { url: "http://bridge.invalid", token: "test" };
const bridge = (sessionId: string) => async () => Response.json({ sessionId, label: "Job", panes: [{ sessionId, main: false }] });

function save(threadId: string, rows: readonly Omit<Message, "at">[], leaf = rows.at(-1)!.id) {
  mkdirSync(DATA_DIR, { recursive: true });
  const db = messageDatabase();
  const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  db.exec("BEGIN");
  rows.forEach((row, at) => insert.run(threadId, row.id, at + 1, row.role, row.kind, row.text ?? null, JSON.stringify({ ...row, at: at + 1 })));
  db.prepare("INSERT OR REPLACE INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?)").run(threadId, leaf);
  db.exec("COMMIT");
}

const launchRow = (id: string, pane: string, name = "Job") => ({ id, role: "bot" as const, kind: "launch" as const, text: `Launched ${name}\nLabel: ${name}\nSession: ${pane}` });
const noteRow = (id: string, pane: string, text: string, fields?: Partial<Message>) =>
  ({ id, role: "bot" as const, kind: "note" as const, workerSessionId: pane, text: `[pane ${pane.slice(0, 8)}] ${text}`, ...fields });
const DONE = "DONE Job branch=x sha=y dirty=no";

/** 10,000 rows of other helpers after one helper's launch and report. */
function busyChat(threadId: string, pane: string) {
  const rows: Array<Omit<Message, "at">> = [launchRow("first", pane), noteRow("report", pane, DONE)];
  for (let i = 0; i < 5_000; i++) {
    const other = randomUUID();
    rows.push(launchRow(`l${i}`, other), noteRow(`n${i}`, other, DONE));
  }
  rows.forEach((row, i) => { row.parentId = rows[i - 1]?.id ?? null; });
  save(threadId, rows);
}

it.each([true, false])("finds a session with padding on its launch line (index filling %s)", (filling) => {
  const pane = randomUUID();
  const { threadId } = newStore().createBot({}, { seedMessages: false });
  save(threadId, [{ ...launchRow("launch", pane), text: `Resumed Job\nSession:  ${pane}  \nSubmitted: 42`, parentId: null }]);
  if (filling) {
    const db = messageDatabase();
    db.prepare("DELETE FROM worker_step_rows WHERE thread_id = ?").run(threadId);
    db.prepare("INSERT INTO worker_steps_unfilled VALUES (?)").run(threadId);
  }
  countReads();
  expect(latestPaneRun(workerRuns(paneRows(threadId, "launch", pane)), pane)?.sessionId).toBe(pane);
  expect(read.rows).toBeLessThan(20);
});

it("skips a launch above a replaced parent while the step index fills", () => {
  const pane = randomUUID();
  const { threadId } = newStore().createBot({}, { seedMessages: false });
  const parent = { id: "parent", role: "bot" as const, kind: "text" as const, text: "ok" };
  save(threadId, [{ ...launchRow("launch", pane), parentId: null }, { ...parent, parentId: "launch" }, { ...parent, id: "tip", parentId: "parent" }]);
  const db = messageDatabase();
  db.prepare("DELETE FROM worker_step_rows WHERE thread_id = ?").run(threadId);
  db.prepare("INSERT INTO worker_steps_unfilled VALUES (?)").run(threadId);
  insertMessage(threadId, { ...parent, at: 2, parentId: null });
  expect(paneRows(threadId, "tip", pane).filter(row => row.kind === "launch")).toEqual([]);
});

it("reads just the pane on the selected branch while its step index is still filling", () => {
  const pane = randomUUID();
  const { threadId } = newStore().createBot({}, { seedMessages: false });
  const rows: Array<Omit<Message, "at">> = [launchRow("launch", pane), noteRow("report", pane, DONE)];
  for (let i = 0; i < 500; i++) rows.push({ id: `r${i}`, role: "bot", kind: "text", text: "older" });
  rows.push(noteRow("other", pane, DONE));
  rows.forEach((row, i) => { row.parentId = rows[i - 1]?.id ?? null; });
  rows.push({ ...noteRow("latest", pane, DONE), parentId: "r499" });
  save(threadId, rows);
  const db = messageDatabase();
  db.prepare("DELETE FROM worker_step_rows WHERE thread_id = ?").run(threadId);
  db.prepare("INSERT INTO worker_steps_unfilled VALUES (?)").run(threadId);
  countReads();
  const found = paneRows(threadId, "latest", pane);
  // one count a stretch besides the pane's own rows
  expect(read.rows).toBeLessThan(40);
  expect(found.map(row => row.id)).toEqual(["launch", "report", "latest"]);
});

it("reads only one helper's rows for a line sent to it, in a chat of 10,000 rows of other helpers", async () => {
  const pane = randomUUID();
  const { id, threadId } = newStore().createBot({}, { seedMessages: false });
  busyChat(threadId, pane);
  const store = newStore();
  const context = { store, access, credentials: requestCredentials(false, false, true, undefined) };
  countReads();
  expect((await terminalResumeResponse(context, id, { sessionId: pane }, bridge(pane))).status).toBe(201);
  expect(read.rows).toBeLessThan(200);
  store.activePath(threadId);
  store.appendMessage(threadId, noteRow("again", pane, DONE, { at: steadyNow() }));
  read.rows = 0;
  expect((await terminalResumeResponse(context, id, { sessionId: pane }, bridge(pane))).status).toBe(201);
  expect(read.rows).toBeLessThan(200);
});

it("never walks the chat's notes for a line sent to a helper, and looks once for those of a helper from before their keys were kept", async () => {
  const [old, late] = [randomUUID(), randomUUID()];
  const { id: botId, threadId } = newStore().createBot({}, { seedMessages: false });
  busyChat(threadId, old);
  messageDatabase().exec(`DELETE FROM row_keys; INSERT INTO row_keys_since VALUES (${Date.now()})`);
  const store = newStore();
  createPaneOwners({ store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot })
    .claim({ mode: "pane", botId, paneId: late, caller: "test", opening: true });
  store.appendMessage(threadId, launchRow("late", late));
  const db = messageDatabase();
  const prepare = db.prepare.bind(db);
  const asked = new Set<string>();
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    asked.add(sql);
    return prepare(sql);
  });
  for (const [turn, pane] of [old, late, old].entries()) {
    store.appendMessage(threadId, noteRow(`again${turn}`, pane, DONE, { at: steadyNow() }));
    expect(await terminalResumeResponse({ store, access, credentials: requestCredentials(false, false, true, undefined) }, botId, { sessionId: pane }, bridge(pane))).toMatchObject({ status: 201 });
    const mine = store.activePath(threadId).filter((row) => row.text?.includes(pane.slice(0, 8)));
    expect(paneRows(threadId, store.activeLeaf(threadId)!, pane).map((row) => row.id)).toEqual(mine.map((row) => row.id));
  }
  const plans = [...asked].filter((sql) => sql.startsWith("SELECT")).flatMap((sql) => prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(({ detail }) => String(detail)));
  expect(plans.filter((plan) => /INDEX messages_note \(thread_id=\?( AND rowid[<>]\?)?\)/.test(plan))).toEqual([]);
  expect(db.prepare("SELECT key FROM row_keys WHERE position = 0").all()).toEqual([{ key: `[pane ${old.slice(0, 8)}]` }]);
});

it("puts 20 helpers a restart opened again in the chat without reading the other helpers' rows", async () => {
  const { id: botId, threadId } = newStore().createBot({}, { seedMessages: false });
  busyChat(threadId, randomUUID());
  const store = newStore();
  const panes = createPaneOwners({
    store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot,
    launched: (bot, thread, pane) => commitLaunchNote({
      access, botId: bot, threadId: thread, activeLeaf: (id) => store.activeLeaf(id),
      appendMessage: (id, text) => store.appendMessage(id, { role: "bot", kind: "launch", text }),
    }, pane, true, bridge(pane)),
  });
  messageDatabase().exec("CREATE TABLE IF NOT EXISTS unmarked_chats (thread); DELETE FROM unmarked_chats; DELETE FROM unmarked_launches");
  const open = Array.from({ length: 20 }, () => {
    const [old, paneId] = [randomUUID(), randomUUID()];
    panes.claim({ mode: "pane", botId, paneId: old, caller: "test", opening: true });
    panes.claim({ mode: "pane", botId, paneId, recoveredFrom: old, opening: true });
    return paneId;
  });
  countReads();
  await panes.started({ mode: "panes", at: Date.now(), open });
  expect(read.rows).toBeLessThan(20 * 50);
  vi.restoreAllMocks();
  expect(store.activePath(threadId).slice(-20).map((row) => /Session: (.+)/.exec(row.text!)![1])).toEqual(open);
});

it("finds the same last run in a pane's own rows as in the whole path, on every branch", () => {
  let seed = 7;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const uuid = (start: string) => `${start}-${String(pick(9999)).padStart(4, "0")}-4000-a000-000000000000`;
  // two of them share their first eight characters
  const sessions = ["aaaaaaaa", "aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd"].map(uuid);
  const kinds = new Set<string>();
  for (let chat = 0; chat < 40; chat++) {
    const threadId = `same${chat}`;
    const rows: Array<Omit<Message, "at">> = [];
    for (let i = 0; i < 120; i++) {
      const pane = sessions[pick(sessions.length)]!;
      const id = `r${i}`;
      const from = chat % 2 ? { from: { botId: `bot${pick(2)}`, name: "Bot", color: "blue" } } : {};
      const row: Omit<Message, "at"> = [
        () => ({ ...launchRow(id, pane, `Job${pick(3)}`), ...from }),
        () => ({ ...launchRow(id, pane), text: `Resumed Job\nLabel: Job\nSession: ${pane}\nSubmitted: ${pick(i + 1)}`, ...from }),
        () => noteRow(id, pane, pick(2) ? DONE : DONE.replace("DONE Job", "FAIL Other"), from),
        () => noteRow(id, pane, DONE, { ...from, queuedReport: { sentAt: pick(i + 1) } }),
        () => noteRow(id, pane, "PERMISSION: Review", { ...from, workerPermission: "open" }),
        () => noteRow(id, pane, "PERMISSION CLOSED: Done", { ...from, workerPermission: "closed" }),
        () => noteRow(id, pane, "STALLED: no screen change for 2 min and no report."),
        () => ({ ...noteRow(id, pane, "Half way."), workerSessionId: undefined }),
        () => ({ id, role: "user" as const, kind: "text" as const, text: `line ${i}` }),
      ][pick(9)]!();
      // most follow the row before them, some start a branch higher up, old ones name no parent
      if (chat % 4 !== 3 || i > 30) row.parentId = i === 0 ? null : pick(12) ? rows[i - 1]!.id : rows[pick(i)]!.id;
      rows.push(row);
    }
    // a synced row can be stored before its parent
    if (chat % 5 === 4) rows.splice(60, 0, ...rows.splice(80, 10));
    const leaves = [rows.at(-1)!.id, rows[pick(120)]!.id, rows[pick(120)]!.id];
    save(threadId, rows);
    for (const leaf of leaves) {
      messageDatabase().prepare("UPDATE thread_state SET active_leaf_id = ? WHERE thread_id = ?").run(leaf, threadId);
      const path = newStore().activePath(threadId);
      for (const pane of sessions) {
        const run = (messages: Message[]) => {
          const found = latestPaneRun(workerRuns(messages, undefined, { submittedAt: 60 }), pane);
          return found && { ...found, latest: found.latest.at };
        };
        const whole = run(path);
        kinds.add(whole?.state ?? "none");
        expect(run(paneRows(threadId, leaf, pane)), `${threadId} ${leaf} ${pane}`).toEqual(whole);
      }
    }
  }
  expect([...kinds].sort()).toEqual(expect.arrayContaining(["done", "failed", "none", "waiting", "working"]));
});

it("clears old rows a few at a time, so the app can answer in between", async () => {
  const { threadId } = newStore().createBot({}, { seedMessages: false });
  const gone = randomUUID();
  busyChat(threadId, randomUUID());
  const store = newStore();
  store.appendMessage(threadId, launchRow("gone", gone));
  const panes = createPaneOwners({ store, caller: () => undefined, resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot, launchedHere: () => () => true });
  messageDatabase().exec("DROP TABLE IF EXISTS unmarked_chats");
  messageDatabase().prepare("CREATE TABLE unmarked_chats (thread)").run();
  messageDatabase().prepare("INSERT INTO unmarked_chats VALUES (?)").run(threadId);
  countReads();
  let most = 0;
  let clearing = true;
  const started = panes.started({ mode: "panes", at: Date.now() + 1, open: [] }).finally(() => { clearing = false; });
  for (let before = 0; clearing; before = read.rows) {
    await setImmediate();
    most = Math.max(most, read.rows - before);
  }
  await started;
  expect(read.rows).toBeGreaterThan(10_000);
  expect(most).toBeLessThan(1_000);
  vi.restoreAllMocks();
  const row = store.activePath(threadId).find((message) => message.text?.includes(gone));
  expect(row?.workerActivity).toMatchObject({ state: "ended", open: false });
});

it("reads nothing of a chat without an open pane, and follows a pane that opens, closes or is undone", () => {
  const open = (id: string): Omit<Message, "at"> => ({ ...launchRow(id, randomUUID()), workerActivity: { state: "working", at: 1, open: true } });
  const chats = Array.from({ length: 50 }, () => randomUUID());
  for (const chat of chats) save(chat, [launchRow("old", randomUUID())]);
  save(chats[7]!, [open("live")]);
  expect(openLaunches(chats[7]).map(({ message }) => message.id)).toEqual(["live"]);
  const reads = vi.spyOn(StatementSync.prototype, "all");
  for (const chat of chats) if (chat !== chats[7]) expect(openLaunches(chat)).toEqual([]);
  expect(reads).not.toHaveBeenCalled();

  expect(() => withMessageTransaction(() => {
    appendMessage(chats[3]!, { ...open("undone"), at: 9 });
    expect(openLaunches(chats[3])).toHaveLength(1);
    throw new Error("undone");
  })).toThrow("undone");
  expect(openLaunches(chats[3])).toEqual([]);
  appendMessage(chats[3]!, { ...open("late"), at: 9 });
  expect(openLaunches(chats[3])).toHaveLength(1);
  updateMessage(chats[3]!, { ...open("late"), at: 9, workerActivity: { state: "ended", at: 2, open: false } });
  expect(openLaunches(chats[3])).toEqual([]);
});
