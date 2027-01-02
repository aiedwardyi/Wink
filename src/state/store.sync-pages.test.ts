import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { initialState, reducer, visibleMessages, type Bot } from "./store";
import { prepareModelContext } from "../../server/context-compaction.ts";
import type { Message } from "../../server/store.ts";
import type { Snapshot } from "../../server/testing/thread-sync-v2-pc.ts";
import { closeTwoPcs, HIGH, isNotice, LOW, twoPc, visible, type TwoPc } from "../../server/testing/two-pcs.ts";
import type { LivePacketBatch } from "../../server/thread-sync-v2-store.ts";

afterEach(closeTwoPcs);

const clientRow = ({ id, at, kind, role, text, parentId }: Message) => ({ id, at, kind, role, text, parentId });

async function waitingPage(home: TwoPc, deleted = false) {
  const peer = twoPc("peer", HIGH);
  for (const pc of [home, peer]) await pc.call("still");
  await home.call("append", { text: "Start" });
  await peer.call("ingest", { batch: await home.call<LivePacketBatch>("packets") });
  const end = await home.call<Message>("append", { role: "bot", text: "Ready" });
  await home.call("live", { value: true });
  let after = 0;
  for (let page = 0; page < 2; page++) {
    const remove = deleted && page === 1;
    await peer.call("repeatHead", { count: remove ? 127 : 128 });
    if (remove) {
      await peer.call("create");
      await peer.call("delete");
    }
    const batch = await peer.call<LivePacketBatch>("packets", { after });
    after = batch.packets.at(-1)!.seq;
    await home.call("ingest", { batch });
  }
  // Start the turn once the first page has landed and the second still waits.
  await home.call("raceHead", { id: end.id, after: 128 });
  await home.call("pull");
  const db = new DatabaseSync(join(home.dataDir, "messages.db"), { readOnly: true });
  try {
    const pages = db.prepare(`SELECT c.cursor > s.cursor AS waiting, count(*) AS n FROM sync_v2_changes c
      JOIN sync_v2_store s ON s.threadId = c.thread WHERE c.thread = 'thread' AND c.kind = 'head'
      AND json_extract(c.json, '$') = ? GROUP BY waiting ORDER BY waiting`).all(end.id);
    expect(pages).toEqual([{ waiting: 0, n: 128 }, { waiting: 1, n: deleted ? 127 : 128 }]);
  } finally {
    db.close();
  }
  return home.snapshot();
}

it("keeps a first turn when an empty end from the old format was waiting", async () => {
  const home = twoPc("home", LOW);
  const peer = twoPc("peer", HIGH);
  for (const pc of [home, peer]) await pc.call("still");
  await peer.call("legacyHead");
  await home.call("live", { value: true });
  await home.call("ingest", { batch: await peer.call<LivePacketBatch>("packets") });
  await home.call("race", { count: 5 });
  await home.call("pull");
  const line = await home.call<Message>("append", { text: "First" });
  await home.call("live", { value: false });
  await home.call("settle");
  const next = await home.call<Message>("append", { text: "Next" });
  expect(next.parentId).toBe(line.id);
});

it("keeps the new turn when the other PC deleted the chat before seeing it", async () => {
  const home = twoPc("home", LOW);
  const before = await waitingPage(home, true);
  const line = await home.call<Message>("append", { text: "Still here" });
  await home.call("live", { value: false });
  await home.call("settle");
  const landed = await home.snapshot();
  expect.soft(landed.events.filter((event) => event.type === "thread" && event.activeLeafId === before.leaf)).toEqual([]);
  expect.soft(visible(landed).map((row) => row.id)).toContain(line.id);
  await home.call("pull");
  const shown = visible(await home.snapshot());
  expect(shown.filter((row) => !isNotice(row)).at(-1)?.id).toBe(line.id);
});

it.each(["idle", "restart", "wake"])("keeps a turn below this PC's own end when the next sync page lands: %s", async (mode) => {
  const home = twoPc("home", LOW);
  const before = await waitingPage(home);
  const turn: Message[] = [];
  for (let i = 0; i < 30; i++) turn.push(await home.call<Message>("append", { role: i || mode === "idle" ? "bot" : "user", text: `Line ${i}` }));
  await home.call("live", { value: false });
  if (mode === "restart") await home.call("restart");
  if (mode === "wake") {
    await home.call("live", { value: true });
    await home.call("settle");
    turn.push(await home.call<Message>("append", { role: "bot", text: "Awake", patch: { kind: "routine.run" } }));
    await home.call("live", { value: false });
  }
  await home.call("settle");
  await home.call("pull");
  const next = await home.call<Message>("append", { text: "Next" });
  const result = await home.snapshot();
  const expected = [...visible(before), ...turn, next].map((row) => row.id);
  expect.soft(result.disk.map((row) => row.id)).toEqual(expected);
  expect.soft(visible(result).filter((row) => turn.some((line) => line.id === row.id))).toHaveLength(turn.length);
  expect.soft(next.parentId).toBe(turn.at(-1)!.id);
  expect.soft(visible(result).map((row) => row.id)).toEqual(expected);

  checkFrames(before, result, expected);
});

function checkFrames(before: Snapshot, result: Snapshot, expected: string[]) {
  const bot: Bot = {
    id: "b", threadId: "thread", name: "Bot", title: "", description: "", notifications: false, color: "green",
    unread: false, modelSelection: { instanceId: "test", model: "test" }, messages: before.rows.map(clientRow), activeLeafId: before.leaf,
  };
  let state = { ...initialState, bots: [bot] };
  const phone = { ...before, rows: [...before.rows] };
  let last = visible(before).map((row) => row.id);
  for (const frame of result.events) {
    if (frame.type === "thread") {
      phone.leaf = frame.activeLeafId;
      state = reducer(state, { type: "threadActive", threadId: frame.threadId, activeLeafId: frame.activeLeafId });
    } else if (frame.type === "message") {
      phone.leaf = frame.message.id;
      phone.rows.push(frame.message);
      state = reducer(state, { type: "messageAdded", threadId: frame.threadId, message: clientRow(frame.message), imported: frame.imported });
    } else if (frame.type === "message.patch") {
      phone.rows = phone.rows.map((row) => row.id === frame.message.id ? frame.message : row);
      state = reducer(state, { type: "messagePatched", threadId: frame.threadId, message: clientRow(frame.message) });
    } else continue;
    const shown = visibleMessages(state.bots[0]!).map((row) => row.id);
    expect(visible(phone).map((row) => row.id)).toEqual(shown);
    expect(shown.filter((id) => last.includes(id))).toEqual(last);
    expect(shown.at(-1)).toBe(expected[phone.rows.length - 1]);
    last = shown;
  }
  expect(last).toEqual(expected);
}

it.each(["its rows", "a whole page"])("fills an empty chat on screen with what the other PC wrote: %s", (how) => {
  const rows = ["first", "second"].map((id, i): Message => ({ id, parentId: i ? "first" : null, role: "bot", kind: "text", text: id, at: i + 1 }));
  const bot: Bot = {
    id: "b", threadId: "thread", name: "Bot", title: "", description: "", notifications: false, color: "green",
    unread: false, modelSelection: { instanceId: "test", model: "test" }, messages: [], activeLeafId: null,
  };
  let state = { ...initialState, bots: [bot] };
  if (how === "its rows") for (const row of rows) state = reducer(state, { type: "messageAdded", threadId: "thread", message: clientRow(row), imported: true });
  else state = reducer(state, { type: "botPatched", history: true, bot: { ...bot, messages: rows.map(clientRow), hasMore: false, activeLeafId: "second" } });
  expect(visibleMessages(state.bots[0]!).map((row) => row.id)).toEqual(["first", "second"]);
});

it.each(["none", "current", "earlier"])("brings back a hidden turn on the first look without changing the open end or reusing the old session (repeated ends: %s)", async (repeated) => {
  const home = twoPc("home", LOW);
  await home.call("still");
  const start = await home.call<Message>("append", { text: "Start", at: 1 });
  const earlier = await home.call<LivePacketBatch>("packets");
  await home.call("append", { text: "Question", at: 2 });
  const answer = await home.call<Message>("append", { role: "bot", text: "Answer", at: 3 });
  await home.call("import", { leaf: start.id });
  const notes = repeated === "earlier" ? ["Note"] : [];
  if (notes.length) await home.call("staleNote");
  await home.call("append", { text: "Later", at: 5 });
  if (repeated === "earlier") {
    const db = new DatabaseSync(join(home.dataDir, "messages.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS sync_v2_hidden (thread TEXT NOT NULL, leaf TEXT NOT NULL, PRIMARY KEY(thread, leaf)) WITHOUT ROWID");
      db.prepare("INSERT OR IGNORE INTO sync_v2_hidden VALUES ('thread', ''), ('thread', ?), ('thread', ?)").run(start.id, answer.id);
    } finally {
      db.close();
    }
    await home.call("restart");
  }
  if (repeated !== "none") {
    const peer = twoPc("peer", HIGH);
    await peer.call("still");
    await peer.call("ingest", { batch: repeated === "earlier" ? earlier : await home.call<LivePacketBatch>("packets") });
    await peer.call("repeatHead", { count: 128 });
    await home.call("live", { value: true });
    await home.call("ingest", { batch: await peer.call<LivePacketBatch>("packets") });
    await home.call("live", { value: false });
  }
  await home.call("continuity");
  await home.call("open");
  const before = await home.snapshot();
  expect(before.pending).toBe(0);
  expect(visible(before).map((row) => row.text)).toEqual(["Start", ...notes, "Later"]);
  // The ends that waited through the turn land first, the look needs the whole chat.
  if (repeated === "current") await home.call("poll");
  await home.call("poll");
  const result = await home.snapshot();
  const shown = visible(result);
  expect(shown.filter(isNotice)).toEqual([]);
  expect(shown.map((row) => row.text)).toEqual(["Start", "Question", "Answer", ...notes, "Later"]);
  expect(result.leaf).toBe(before.leaf);
  checkFrames(before, result, shown.map((row) => row.id));
  const task = (snapshot: Snapshot) => snapshot.tasks.find((item) => item.threadId === "thread")!;
  expect(task(before).resumeCursors).toEqual({ test: "cursor" });
  expect(task(result).resumeCursors).toEqual({});
  const replay = await prepareModelContext({ messages: shown, contextWindow: 200_000, taskRecordText: "" });
  if (replay.status !== "ready") throw new Error(replay.status);
  expect(replay.transcript.map((row) => row.text)).toEqual(["Start", "Question", "Answer", ...notes.map((text) => expect.stringContaining(text)), "Later"]);
  await home.call("restart");
  await home.call("poll");
  expect((await home.snapshot()).outbox).toBe(result.outbox);
});
