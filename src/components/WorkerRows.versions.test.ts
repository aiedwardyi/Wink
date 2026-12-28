// The workers list of two PCs while one of them still runs 1.0.355, whose launch rows don't say whether their pane is open.
import { randomUUID } from "node:crypto";
import { StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../../server/config.ts";
import { messageDatabase } from "../../server/message-db.ts";
import { createPaneOwners } from "../../server/pane-owners.ts";
import { Store, type Message as Row } from "../../server/store.ts";
import { workerRows } from "../../server/thread-sync.ts";
import { workerPage, workerPermissions } from "../../server/worker-permissions.ts";
import { shownWorkers, workerRuns } from "@/lib/worker-runs";
import { initialState, reducer, type Bot, type Message } from "@/state/store";
import { listedFor } from "./WorkerRows";

vi.hoisted(() => vi.stubGlobal("window", {}));
afterEach(() => vi.restoreAllMocks());

const STALLED = "STALLED: no screen change for 2 min and no report.";

/** One chat store, written by the PC "desk" and shown on both. */
function pcs() {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { id: botId, threadId } = store.createBot({ name: "Coach" }, { seedMessages: false });
  let turn = threadId;
  const panes = createPaneOwners({
    store, caller: () => ({ botId, threadId: turn }), resolve: () => ({ instanceId: "test", driverKind: "test" }), room: (slot) => slot,
    launchedHere: () => (row) => row.origin === "desk",
  });
  let at = Date.now() - 100_000;
  const append = (chat: string, row: Partial<Row>) => store.appendMessage(chat, { role: "bot", kind: "text", origin: "desk", at: at += 10, ...row } as Parameters<Store["appendMessage"]>[1]);
  const show = (device: string, open: readonly string[] = [], chat = threadId, limit = 50) => {
    const project = workerRows(chat, (row) => row, device, DATA_DIR);
    const leaf = store.activeLeaf(chat);
    const messages = workerPage(store.activePath(chat).slice(-limit), chat, leaf).map(project) as Message[];
    const older = workerPermissions(chat, leaf).map(project) as Message[];
    const livePanes = new Set(device === "desk" ? open : []);
    return { messages, older, list: listedFor({ name: "Coach", runs: shownWorkers(workerRuns(messages, older), livePanes), livePanes }).map(({ run, state }) => `${run.nick} ${state}`) };
  };
  return {
    store, panes, botId, threadId, append, show,
    /** `open` is what 1.0.356 adds to the row. */
    launch(name: string, open?: boolean, chat = threadId, paneId: string = randomUUID()) {
      panes.settled(turn);
      turn = chat;
      panes.claim({ mode: "pane", botId, paneId, caller: "test", opening: true });
      const row = append(chat, { kind: "launch", text: `Launched ${name}\nLabel: ${name}\nSession: ${paneId}`, workerActivity: { state: "working", at, ...(open !== undefined && { open }) } });
      return { paneId, row };
    },
    note: (paneId: string, name: string, text: string) => append(threadId, { kind: "note", workerSessionId: paneId, text: `[pane ${paneId.slice(0, 8)}] [${name}] ${text}` }),
    talk: (lines: number) => { for (let i = 0; i < lines; i++) append(threadId, { text: `Line ${i}` }); },
    started: (...open: string[]) => panes.started({ mode: "panes", at: Date.now(), open }),
  };
}

it.each([["1.0.355", undefined], ["this version", true]])("a helper of a PC on %s waits on the other PC with its launch above the page, until its own PC ends it", (_, open) => {
  const { store, panes, botId, threadId, launch, note, talk, show } = pcs();
  const { paneId, row } = launch("Job", open);
  talk(55);
  note(paneId, "Job", STALLED);
  const { messages, older, list } = show("laptop");
  expect(list).toEqual(["Job waiting"]);
  expect(show("laptop", [], threadId, 100).list).toEqual(list);

  // the same change, as the window that already shows the page gets it
  panes.activity(botId, paneId, { state: "ended", at: Date.now(), open: false });
  const patched = workerRows(threadId, (it) => it, "laptop", DATA_DIR)(store.messagesFor(threadId).find((it) => it.id === row.id)!) as Message;
  const bot = { id: botId, threadId, messages, workerPermissions: older } as unknown as Bot;
  const next = reducer({ ...initialState, bots: [bot] }, { type: "messagePatched", threadId, message: patched }).bots[0]!;
  expect(listedFor({ name: "Coach", runs: shownWorkers(workerRuns(next.messages, next.workerPermissions), new Set()), livePanes: new Set() })).toEqual([]);
  expect(show("laptop").list).toEqual([]);
});

it("a note reads one row to find its helper's launch, however often the helper was sent work", () => {
  const { threadId, launch, note, show, append } = pcs();
  const { paneId } = launch("Job");
  for (let i = 0; i < 300; i++) launch("Job", undefined, threadId, paneId);
  const row = note(paneId, "Job", STALLED);
  expect(show("laptop").list).toEqual(["Job waiting"]);
  const project = workerRows(threadId, (it) => it, "laptop", DATA_DIR);
  const prepare = vi.spyOn(messageDatabase(), "prepare");
  const get = vi.spyOn(StatementSync.prototype, "get");
  const all = vi.spyOn(StatementSync.prototype, "all");
  expect(project(row)).toMatchObject({ workerLaunch: { kind: "launch", remoteWorker: true } });
  const query = prepare.mock.calls[0]![0];
  const reads = [get.mock.calls.length, all.mock.calls.length];
  const plan = messageDatabase().prepare(`EXPLAIN QUERY PLAN ${query}`).all();
  expect(JSON.stringify(plan)).toContain("worker_step_rows_pane");
  expect(JSON.stringify(plan)).not.toContain("TEMP B-TREE");
  expect(reads).toEqual([1, 0]);

  const resumed = append(threadId, { kind: "launch", text: `Resumed Job\nSession:  ${paneId}  \nSubmitted: 42` });
  launch("Other", true, threadId, paneId + "-other");
  expect(project(row)).toMatchObject({ workerLaunch: { id: resumed.id } });
});

/** What this version finds on its first start: rows, and no word yet on which of them are open. */
const firstStart = () => messageDatabase().exec("DROP TABLE IF EXISTS unmarked_chats; DELETE FROM unmarked_launches");

it("an update with helpers at work shows them on both PCs, also the one that had reported", async () => {
  const { store, threadId, launch, note, show, started } = pcs();
  const { paneId: already, row } = launch("Already");
  const { at } = note(already, "Already", "DONE Already branch=x sha=y dirty=no");
  store.patchRow(threadId, row.id, { workerActivity: { state: "working", at: at + 1, recorded: true } });
  const still = launch("Still").paneId;
  launch("Gone");
  firstStart();
  await started(already, still);
  expect(show("desk", [already, still]).list).toEqual(["Already working", "Still working"]);
  expect(show("laptop").list).toEqual(["Already working", "Still working"]);
});

it.each([["1.0.355", undefined], ["this version", true]])("a helper sent more work from a second chat on %s leaves every chat when it closes", async (_, open) => {
  const { store, panes, botId, threadId, launch, show, started } = pcs();
  const second = store.createBot({ name: "Second" }, { seedMessages: false }).threadId;
  const { paneId } = launch("Job", open);
  launch("Job", open, second, paneId);
  await started(paneId);
  expect([threadId, second].map((chat) => show("laptop", [], chat).list)).toEqual([["Job working"], ["Job working"]]);
  panes.activity(botId, paneId, { state: "ended", at: Date.now(), open: false });
  expect([threadId, second].map((chat) => show("laptop", [], chat).list)).toEqual([[], []]);
});

it("a helper that closes while the first start still reads the chats stays closed", async () => {
  const { store, panes, botId, launch, show, started } = pcs();
  const second = store.createBot({ name: "Second" }, { seedMessages: false }).threadId;
  const { paneId } = launch("Job");
  launch("Job", undefined, second, paneId);
  firstStart();
  const start = started(paneId);
  panes.activity(botId, paneId, { state: "ended", at: Date.now(), open: false });
  await start;
  expect(show("laptop", [], second).list).toEqual([]);
});

it("back on 1.0.355 and then on this version again: gone helpers end, running ones stay, and no chat is read again", async () => {
  const { store, threadId, launch, note, show, started, talk } = pcs();
  for (let i = 0; i < 300; i++) launch("Old");
  const kept = launch("Kept", true);
  firstStart();
  await started(kept.paneId);

  // 1.0.355 replaces the row's activity, the open mark with it
  store.patchRow(threadId, kept.row.id, { workerActivity: { state: "waiting", at: Date.now() } });
  const gone = launch("Gone").paneId;
  note(gone, "Gone", STALLED);
  const live = launch("Live").paneId;
  const away = randomUUID();
  store.appendMessage(threadId, { role: "bot", kind: "launch", origin: "tower", text: `Launched Away\nLabel: Away\nSession: ${away}` });
  talk(5);
  expect(show("laptop").list).toContain("Gone waiting");

  let rows = 0;
  const all = StatementSync.prototype.all;
  vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...args) {
    const found = all.apply(this, args);
    rows += found.length;
    return found;
  });
  await started(kept.paneId, live);
  expect(rows).toBeLessThan(100);
  vi.restoreAllMocks();
  const marks = new Map(store.messagesFor(threadId).filter((row) => row.kind === "launch").map((row) => [/^Launched (.+)/.exec(row.text!)![1], row.workerActivity?.open]));
  expect(Object.fromEntries(marks)).toEqual({ Old: false, Kept: true, Gone: false, Live: true, Away: undefined });
  expect(show("desk", [kept.paneId, live]).list).toEqual(expect.arrayContaining(["Kept waiting", "Live working"]));
  expect(show("laptop").list).not.toContain("Gone waiting");
});
