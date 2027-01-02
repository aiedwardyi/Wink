import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { StatementSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import { steadyNow } from "../shared/steady-time.ts";
import { latestPaneRun, workerRuns } from "../src/lib/worker-runs.ts";
import { DATA_DIR } from "./config.ts";
import { helperJobs } from "./helper-jobs.ts";
import { commitLaunchNote } from "./launch-note.ts";
import { appendMessage, closeMessageDb, insertMessage, messageDatabase, updateMessage, withMessageTransaction } from "./message-db.ts";
import { createPaneOwners, noteAsk, paneAsk, paneAsker, paneLine, paneStopped, stopPaneWakes } from "./pane-owners.ts";
import { requestCredentials } from "./phone-auth.ts";
import { roomWorkerDelivery, roomWorkerWake, stopRoomWorkers, workingHelpers } from "./room-worker.ts";
import { closeRoomsDb, createRoom, roomsDatabase } from "./rooms/db.ts";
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

it("keeps the line a helper was started for, also when its terminal comes back as another", () => {
  const store = newStore();
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  let line: string | undefined = "ask-1";
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot, line: () => line });
  const [first, back] = [randomUUID(), randomUUID()];
  panes.claim({ mode: "pane", botId, paneId: first, caller: "test", opening: true });
  panes.claim({ mode: "pane", botId, paneId: back, recoveredFrom: first, opening: true });
  expect([paneLine(first), paneLine(back)]).toEqual(["ask-1", "ask-1"]);
  line = "ask-2";
  panes.claim({ mode: "pane", botId, paneId: back, caller: "test" });
  expect([paneLine(first), paneLine(back)]).toEqual(["ask-1", "ask-2"]);
});

it("counts a helper as at work only while its terminal is known to run and its turn goes on", async () => {
  const store = newStore();
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot });
  const open = (label = "Job", script = false) => {
    const paneId = randomUUID();
    panes.claim({ mode: "pane", botId, paneId, caller: "test", opening: true });
    store.appendMessage(threadId, { role: "bot", kind: "launch", text: `Launched ${label}\nLabel: ${label}\nSession: ${paneId}`, workerActivity: { state: "working", at: Date.now(), open: true }, ...(script && { workerScript: true }) });
    return paneId;
  };
  const busy = () => [...workingHelpers(store, threadId, panes.runs).keys()];
  open("watch", true);
  expect(busy()).toEqual([]);
  const pane = open();
  expect(busy()).toEqual([botId]);
  await panes.started({ mode: "panes", at: Date.now() + 1, open: [pane], held: [pane] });
  expect(busy()).toEqual([]);
  await panes.started({ mode: "panes", at: Date.now() + 1, open: [pane] });
  expect(busy()).toEqual([botId]);
  panes.activity(botId, pane, { state: "ended", at: Date.now() + 2 });
  expect(busy()).toEqual([]);
  open();
  expect(busy()).toEqual([botId]);
  stopPaneWakes(threadId);
  expect(busy()).toEqual([]);
});

it("keeps a helper counted as working while it waits on a permission prompt", () => {
  const store = newStore();
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot });
  const pane = randomUUID();
  const at = Date.now();
  panes.claim({ mode: "pane", botId, paneId: pane, caller: "test", opening: true });
  store.appendMessage(threadId, { role: "bot", kind: "launch", text: `Launched Review | Claude | high\nLabel: Review | Claude | high\nSession: ${pane}`, workerActivity: { state: "working", at, open: true } });
  const busy = () => workingHelpers(store, threadId, panes.runs).has(botId);
  expect(busy()).toBe(true);
  store.appendMessage(threadId, { role: "bot", kind: "note", workerSessionId: pane, workerPermission: "open", text: `[pane ${pane.slice(0, 8)}] (Review | Claude | high) PERMISSION: run tests` });
  expect(busy()).toBe(true);
  panes.activity(botId, pane, { state: "waiting", at: at + 1, open: true });
  expect(busy()).toBe(true);
  panes.activity(botId, pane, { state: "ended", at: at + 2, open: false });
  expect(busy()).toBe(false);
});

it("stops a helper for the person it works for now, not for the one who asked first", () => {
  const store = newStore();
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  let ask: string | undefined = "ask-ben";
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot, ask: () => ask });
  const paneId = randomUUID();
  panes.claim({ mode: "pane", botId, paneId, caller: "test", opening: true });
  ask = undefined;
  panes.claim({ mode: "pane", botId, paneId, caller: "test" });
  store.appendMessage(threadId, noteRow("report", paneId, DONE, { roomWorker: { botId, ask: "ask-ben", asker: null } }));
  const stop = (whose?: string) => stopRoomWorkers(store, threadId, (of) => of === whose);
  const stopped = () => [paneStopped(botId, paneId), store.row(threadId, "report")!.roomWorker!.delivered === true];
  stop("ask-ben");
  expect(stopped()).toEqual([false, false]);
  stop();
  expect(stopped()).toEqual([true, true]);
  ask = "ask-cleo";
  panes.claim({ mode: "pane", botId, paneId, caller: "test" });
  const moved = randomUUID();
  panes.claim({ mode: "pane", botId, paneId: moved, recoveredFrom: paneId });
  stop("ask-cleo");
  expect([paneStopped(botId, paneId), paneStopped(botId, moved), paneAsk(botId, moved)]).toEqual([true, true, "ask-ben"]);
});

it("leaves a helper to the second person it serves, also after its report came back", () => {
  const store = newStore();
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = store.createGroup("Desk", [bot.id])!;
  let turn: { ask?: string; line?: string } = {};
  const panes = createPaneOwners({ store, caller: () => ({ botId: bot.id, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot, ask: () => turn.ask, line: () => turn.line });
  const paneId = randomUUID();
  const send = (next: typeof turn, opening = false) => {
    turn = next;
    panes.claim({ mode: "pane", botId: bot.id, paneId, caller: "test", opening });
  };
  send({ ask: "ask-ben", line: "line-ben" }, true);
  send({ ask: "ask-cleo", line: "line-cleo" });
  expect(noteAsk(bot.id, { workerSessionId: paneId })).toBe("ask-cleo");
  store.appendMessage(threadId, noteRow("report", paneId, "BLOCKED Job which folder?", { roomWorker: { botId: bot.id, ask: paneAsk(bot.id, paneId), asker: paneAsker(bot.id, paneId), line: paneLine(paneId) } }));
  const wake = roomWorkerWake(store, bot.id, threadId)!;
  send({ ask: wake.chainAsk, line: wake.line });
  stopRoomWorkers(store, threadId, (of) => of === "ask-ben");
  expect(paneStopped(bot.id, paneId)).toBe(false);
  stopRoomWorkers(store, threadId, (of) => of === "ask-cleo");
  expect(paneStopped(bot.id, paneId)).toBe(true);
});

it("reads nothing of the helpers that reported, however many terminals stay open", () => {
  const { id: botId, threadId } = newStore().createBot({}, { seedMessages: false });
  const store = newStore();
  const open = (id: string, pane: string, text?: string) => ({ ...launchRow(id, pane), ...(text && { text }), workerActivity: { state: "working" as const, at: 1, open: true } });
  const panes = Array.from({ length: 300 }, () => randomUUID());
  const rows: Array<Omit<Message, "at">> = panes.flatMap((pane, i) => [open(`l${i}`, pane), noteRow(`n${i}`, pane, DONE)]);
  const busy = () => [...workingHelpers(store, threadId, () => true)];
  const add = (row: Omit<Message, "at">) => store.appendMessage(threadId, { ...row, at: steadyNow() });
  rows.forEach((row, i) => { row.parentId = rows[i - 1]?.id ?? null; });
  save(threadId, rows);
  countReads();
  expect(busy()).toEqual([]);
  expect(read.rows).toBeLessThan(panes.length + 10);
  vi.restoreAllMocks();
  add(open("again", panes[7]!, `Resumed Job\nLabel: Job\nSession: ${panes[7]}`));
  expect(busy().map(([id]) => id)).toEqual([botId]);
  // sent before the new job, delivered after it
  add(noteRow("late", panes[7]!, DONE, { queuedReport: { sentAt: 1 } }));
  expect(busy()).toHaveLength(1);
  add(noteRow("words", panes[7]!, "Half way, DONE with the first part."));
  expect(busy()).toHaveLength(1);
  add(noteRow("end", panes[7]!, DONE));
  expect(busy()).toEqual([]);
});

it("gives each line its own turn for the reports that came together, and a typed turn all of them", () => {
  const store = newStore();
  const bot = store.createBot({}, { seedMessages: false });
  const group = store.createGroup("Desk", [bot.id])!;
  const { threadId } = group;
  for (const [i, line] of ["one", "two", "one"].entries()) store.appendMessage(threadId, noteRow(`r${i}`, randomUUID(), `${DONE}\n${line} ${i}`, { roomWorker: { botId: bot.id, line } }));
  const take = (wake?: { line?: string }) => roomWorkerDelivery(store, threadId, store.activePath(threadId), bot.id, undefined, false, false, wake);
  expect(take().text).toHaveLength(3);
  const turns: Array<[string | undefined, number, boolean]> = [];
  for (let wake; (wake = roomWorkerWake(store, bot.id, threadId));) {
    const workers = take(wake);
    turns.push([wake.line, workers.text.length, workers.delivered()]);
  }
  expect(turns).toEqual([["one", 2, true], ["two", 1, false]]);
});

it("folds waiting reports for the same ask into a typed turn, while leaving another ask's report for its own wake", () => {
  const store = newStore();
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = store.createGroup("Desk", [bot.id])!;
  const add = (id: string, fields: object) => store.appendMessage(threadId, noteRow(id, randomUUID(), `${DONE}\n${id}`, { roomWorker: { botId: bot.id, ...fields } }));
  add("first", { line: "one" });
  add("refused", { line: "one", skipped: true });
  add("same", { line: "two" });
  add("theirs", { ask: "ask-ben", line: "three" });
  const typed = roomWorkerDelivery(store, threadId, store.activePath(threadId), bot.id, undefined, false, false);
  expect(typed.text.join()).toMatch(/first[^]*refused[^]*same/);
  expect(typed.text.join()).not.toContain("theirs");
  expect(typed.delivered()).toBe(true);
  expect(roomWorkerWake(store, bot.id, threadId)).toMatchObject({ chainAsk: "ask-ben", line: "three" });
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

it("looks up pane_lines by line through an index, also in an existing database", () => {
  closeMessageDb();
  const existing = messageDatabase();
  existing.exec("DROP INDEX IF EXISTS pane_lines_by_line; CREATE TABLE IF NOT EXISTS pane_lines (pane TEXT PRIMARY KEY, line TEXT NOT NULL)");
  existing.prepare("INSERT OR REPLACE INTO pane_lines VALUES (?, ?)").run(randomUUID(), "old-line");
  closeMessageDb();

  const store = newStore();
  const { id: botId, threadId } = store.createBot({}, { seedMessages: false });
  const panes = createPaneOwners({ store, caller: () => ({ botId, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot, line: () => "line-1" });
  panes.claim({ mode: "pane", botId, paneId: randomUUID(), caller: "test", opening: true });

  const plan = messageDatabase()
    .prepare("EXPLAIN QUERY PLAN SELECT ask FROM pane_lines JOIN pane_askers USING (pane) WHERE line = ?")
    .all("line-1") as Array<{ detail: string }>;
  const details = plan.map((row) => row.detail).join(" | ");
  expect(details).toMatch(/SEARCH pane_lines USING .*INDEX/);
  expect(details).not.toMatch(/SCAN pane_lines\b/);
});

it("ends only the stopped ask's helper, launch row, and helper_jobs receipt on Stop", () => {
  try {
    const store = newStore();
    const bot = store.createBot({}, { seedMessages: false });
    const room = createRoom("Team");
    const group = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: room.id });
    const { threadId } = group;
    const jobs = helperJobs(roomsDatabase(), { member: () => true, owns: () => true });
    const seat = { roomId: room.id, personId: "host", botId: bot.id };
    let ask = "ask-ben";
    const panes = createPaneOwners({ store, caller: () => ({ botId: bot.id, threadId }), resolve: () => ({ instanceId: "test", driverKind: "test" }), ask: () => ask, room: (slot) => slot });
    const start = (id: string, who: string) => {
      const pane = randomUUID();
      ask = who;
      panes.claim({ mode: "pane", botId: bot.id, paneId: pane, caller: "test", opening: true });
      jobs.reserve(seat, id, "Ada-PC", undefined, id);
      jobs.take(seat, id, `run-${id}`);
      jobs.receipt(bot.id, pane, `run-${id}`, "start");
      const row = store.appendMessage(threadId, { role: "bot", kind: "launch", from: { botId: bot.id, name: bot.name, color: bot.color }, helperId: id, text: `Launched ${id}\nLabel: ${id}\nSession: ${pane}`, workerActivity: { state: "working", at: Date.now(), open: true } });
      return { pane, row };
    };
    const ben = start("job-ben", "ask-ben");
    const cam = start("job-cam", "ask-cam");
    const closed: Array<[string, string]> = [];
    stopRoomWorkers(store, threadId, (a) => a === "ask-ben", (b, p) => closed.push([b, p]));

    expect(closed).toEqual([[bot.id, ben.pane]]);
    expect(store.row(threadId, ben.row.id)?.workerActivity).toMatchObject({ state: "ended", open: false });
    expect(store.row(threadId, cam.row.id)?.workerActivity).toMatchObject({ state: "working", open: true });
    const after = jobs.read({ roomId: room.id, personId: "host" }, undefined, true);
    expect(after.find((j) => j.id === "job-ben")?.state).toBe("cancelled");
    expect(after.find((j) => j.id === "job-cam")?.state).toBe("working");
  } finally {
    closeRoomsDb();
  }
});
