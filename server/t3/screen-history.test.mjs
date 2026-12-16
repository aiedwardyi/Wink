import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";

import { home, root } from "../testing/node-home.ts";
import { removeTestData } from "../testing/test-home.ts";
import { serverBundleOptions } from "../../scripts/server-bundle-options.mjs";
import { coldTimeline } from "../cold-thread.ts";
import { closeMessageDb, messageDbFile, replaceThread, rowCursor } from "../message-db.ts";
import { Store } from "../store.ts";
import { history } from "./history.ts";
import { screenHistory, visibleEntry } from "./screen-history.mjs";

after(() => { closeMessageDb(); removeTestData(home); });

const row = (id, text = id) => ({ id, text, at: 1, role: "bot", kind: "text" });
const native = id => row(createHash("sha256").update(JSON.stringify(["chat", id])).digest("hex"), id);
const entry = (id, position) => ({ position, item: { messageId: id, text: id, type: "assistant_message" } });

test("a timeline jump shows the same saved cards and pictures as scrolling", async t => {
  const threadId = "timeline";
  const store = new Store(() => ({}));
  const rows = Array.from({ length: 6100 }, (_, i) => ({ ...row("p" + i), parentId: i ? "p" + (i - 1) : null }));
  rows[6000].role = "user";
  const options = card => ({ kind: "options", card: { title: "Choice", ...card } });
  const entries = [
    { kind: "routine.run", routineRun: { status: "completed", routineName: "Morning" } },
    {}, // p6002 is the text immediately after the alarm.
    { kind: "screen", shown: true, image: "view.png" },
    { kind: "activity", tool: { name: "limit", usageLimit: { resetsAt: null } } },
    { kind: "activity", tool: { name: "error: Agentic Mode paused" } },
    options({ askUser: true, answered: "Yes" }),
    options({ requestId: "approved", tool: "schedule_routine", answered: "allow" }),
    { kind: "connector", connector: { status: "connected" } },
    { kind: "secret", secret: { provided: true } },
    { kind: "routine.run", routineRun: { routineName: "Wake", wake: true } },
    { kind: "screen", image: "private.png" },
    { kind: "activity", tool: { name: "Reading" } },
    options({ askUser: true }),
    options({ requestId: "closed", tool: "schedule_routine", answered: "deny", dismissed: true }),
    { kind: "connector", connector: { status: "connected", dismissed: true } },
    { kind: "secret", secret: { dismissed: true } },
    { summarized: true },
    { kind: "activity", tool: { name: "Message to Career" }, comm: { groupId: "pair", withBotId: "b2", withName: "Career", withColor: "", peer: "message" } },
    { kind: "activity", tool: { name: "Message from Pokkey" }, comm: { groupId: "pair", withBotId: "b3", withName: "Pokkey", withColor: "", peer: "from" } },
    { role: "user", quick: { state: "asked" } },
  ];
  entries.forEach((entry, i) => Object.assign(rows[6001 + i], entry));
  replaceThread(threadId, rows, "p6099");
  const chat = history(root, { store, threadId });
  t.after(() => chat.close());
  const recent = await chat.recover(undefined, visibleEntry);
  const saved = screenHistory(threadId, chat.earlier(recent), recent, chat.older());
  const frame = { kind: "snapshot", projection: {}, snapshotSequence: 1 };
  saved.prepend(frame);
  const page = async query => {
    const result = await saved.page(new URLSearchParams({ cursor: frame.historyCursor, ...query }));
    return result.items.map(({ item }) => item.messageId).filter(id => id >= "saved-p6000" && id <= "saved-p6021");
  };
  const scrolled = await page({});
  assert.deepEqual(scrolled, [6000, 6001, 6002, 6003, 6004, 6005, 6006, 6007, 6008, 6009, 6018, 6020, 6021].map(i => "saved-p" + i));
  const jump = async () => assert.deepEqual(await page({ throughEntryId: "saved-p6000" }), scrolled);
  await t.test("before the timeline arrives", jump);
  assert.ok(await coldTimeline(store, threadId, false));
  await t.test("after the timeline arrives", jump);
  await t.test("the bundled timeline reader includes the alarm position", async () => {
    const outfile = join(home, "turn-index-worker.mjs");
    await build({ ...serverBundleOptions, entryPoints: [fileURLToPath(new URL("../turn-index-worker.ts", import.meta.url))], outfile });
    const worker = new Worker(outfile, { workerData: { file: messageDbFile(), threadId, head: "p6099", gzip: false } });
    const [reply] = await once(worker, "message");
    assert.ok(reply.positions.includes(rowCursor(threadId, "p6001")));
    assert.ok(reply.positions.includes(rowCursor(threadId, "p6004")));
    assert.ok(!reply.positions.includes(rowCursor(threadId, "p6012")));
    assert.ok(reply.positions.includes(rowCursor(threadId, "p6018")));
  });
});

test("history lets other requests run between small batches of saved rows", async () => {
  let read = 0;
  function* older() {
    while (read < 500) yield row(String(++read));
  }
  const history = screenHistory("chat", [row("latest")], undefined, older());
  const done = history.warm();
  assert.ok(read > 0 && read <= 32);
  await done;
  assert.equal(read, 500);
});

test("the oldest mark uses the completed history read with its original ordinals", async () => {
  const past = Array.from({ length: 90 }, (_, i) => row("old" + i));
  const recent = Array.from({ length: 64 }, (_, i) => row("new" + i));
  const older = Object.assign(past.toReversed().values(), {
    end: 1540, position: id => +id.slice(3) * 10 + (id.startsWith("new") ? 901 : 1),
    window() { assert.fail("reopened a completed history"); },
  });
  const history = screenHistory("chat", recent, recent, older);
  const frame = { kind: "snapshot", projection: {}, snapshotSequence: 1 };
  history.prepend(frame);
  await history.warm();
  const first = await history.page(new URLSearchParams({ cursor: frame.historyCursor, throughEntryId: "saved-old0" }));
  assert.equal(first.items.length, 44);
  assert.equal(first.items[0].item.messageId, "saved-old0");
  assert.equal(first.items.at(-1).position, 430);
  assert.equal(first.hasMoreHistory, false);
});

test("receipts and notices stay between their neighbors on a different computer and page back in order", async () => {
  const alarm = { ...row("alarm"), kind: "routine.run", routineRun: { status: "completed", routineName: "Morning" } };
  const failed = { ...alarm, id: "failed", routineRun: { status: "failed", routineName: "Evening" } };
  const limit = { ...row("limit"), kind: "activity", tool: { name: "error: session limit", usageLimit: { resetsAt: null } } };
  const pause = { ...row("pause"), kind: "activity", tool: { name: "error: Agentic Mode paused" } };
  const rows = [row("start"), alarm, failed, limit, pause, { ...alarm, id: "wake", routineRun: { wake: true } },
    ...Array.from({ length: 64 }, (_, i) => row("next" + i))];
  const cards = [];
  const history = screenHistory("chat", rows, rows, undefined, undefined, undefined, card => cards.push(card));
  const frame = { kind: "snapshot", projection: {} };
  history.prepend(frame);
  assert.deepEqual(cards, []);
  const page = await history.page(new URLSearchParams({ cursor: frame.historyCursor }));
  const expected = ["saved-start", "saved-alarm", "saved-failed", "saved-limit", "saved-pause"];
  assert.deepEqual(page.items.map(({ item }) => item.messageId), expected);
  assert.deepEqual(page.messages.map(m => m.id), expected);
  assert.deepEqual(cards, [alarm, failed, limit, pause]);
});

test("local cards follow their turn and waiting requests take no space until answered", () => {
  const request = { ...row("question"), kind: "options", card: { requestId: "decision", tool: "ask_bot" } };
  const alarm = { ...row("alarm"), kind: "routine.run", routineRun: { status: "failed" } };
  const path = [native("one"), request, alarm, native("two")];
  function show() {
    const history = screenHistory("chat", [], path);
    const projection = { visibleTurnItems: [entry("one", 0), entry("two", 1)] };
    history.prepend({ kind: "snapshot", projection });
    return projection.visibleTurnItems.map(({ item }) => item.messageId);
  }
  assert.deepEqual(show(), ["one", "saved-alarm", "two"]);
  request.card.answered = "deny";
  assert.deepEqual(show(), ["one", "saved-question", "saved-alarm", "two"]);
});

test("a distant jump reads one bounded window and can continue on both sides without crossing the gap", async () => {
  const all = Array.from({ length: 50_000 }, (_, n) => row("word" + n));
  const history = screenHistory("chat", all);
  const frame = { kind: "snapshot", projection: {}, snapshotSequence: 4 };
  history.prepend(frame);
  const read = (cursor, target) => history.page(new URLSearchParams({ cursor,
    ...(target && { throughEntryId: "saved-word" + target, detach: "1" }) }));
  const far = await read(frame.historyCursor, 5000);
  assert.ok(far.messages.some(message => message.id === "saved-word5000"));
  assert.equal(far.detached, true);
  assert.ok(far.items.length <= 120);
  const previous = await read(far.nextCursor);
  const index = message => Number(message.id.slice("saved-word".length));
  assert.equal(index(previous.messages.at(-1)) + 1, index(far.messages[0]));
  const next = await history.page(new URLSearchParams({ cursor: frame.historyCursor, after: far.messages.at(-1).id }));
  assert.equal(index(next.messages[0]), index(far.messages.at(-1)));
  assert.equal(index(next.messages[1]), index(far.messages.at(-1)) + 1);
  assert.equal(next.detached, true);
});

test("the first send stays after the saved chat when its live history fits on one page", () => {
  const rows = [row("older"), row("latest")];
  const older = Object.assign([].values(), { end: 5_300_000, position: id => id === "older" ? 5_000_000 : 5_300_000 });
  const history = screenHistory("chat", rows, rows, older);
  const frame = { kind: "snapshot", hasMoreHistory: false, projection: { visibleTurnItems: [] } };
  history.prepend(frame);
  const latest = frame.projection.visibleTurnItems.at(-1).item;
  const send = { type: "user_message", ordinal: 1_000_001 };
  history.prepend({ kind: "event", event: { type: "turn-item.updated", payload: send } });
  assert.ok(send.ordinal > latest.ordinal);

  // On reconnect the page can read the same message from either list.
  const sent = { type: "user_message", ordinal: 1_000_001, messageId: "sent" };
  const projection = { turnItems: [sent], visibleTurnItems: [{ item: { ...sent }, position: 0 }] };
  history.prepend({ kind: "snapshot", hasMoreHistory: false, projection });
  assert.equal(projection.visibleTurnItems.at(-1).item.ordinal, send.ordinal);
  assert.equal(sent.ordinal, send.ordinal);
  const reply = { ordinal: 1_000_002, deferredWork: { lastOrdinal: 1_000_004 } };
  history.prepend({ kind: "event", event: { type: "turn-item.updated", payload: reply } });
  assert.equal(reply.ordinal, send.ordinal + 1);
  assert.equal(reply.deferredWork.lastOrdinal, reply.ordinal + 2);
});

test("a jump can cross from a paged live conversation to the saved prefix in one request", () => {
  const rows = Array.from({ length: 3000 }, (_, i) => row("prior" + i));
  const saved = screenHistory("chat", rows, [...rows, native("recent")]);
  const current = entry("recent", 10);
  current.item.ordinal = 10;
  current.item.deferredWork = { lastOrdinal: 12 };
  const snapshot = { kind: "snapshot", hasMoreHistory: true, historyCursor: "more", snapshotSequence: 40,
    projection: { visibleTurnItems: [current] } };
  saved.prepend(snapshot);
  const update = { ordinal: 10 };
  saved.prepend({ kind: "event", event: { type: "turn-item.updated", payload: update } });
  assert.equal(update.ordinal, current.item.ordinal);
  const read = params => saved.page(new URLSearchParams({ cursor: "more", ...params }));
  assert.equal(read({}), undefined);
  const window = read({ throughEntryId: "saved-prior500" });
  assert.equal(window.detached, true);
  assert.ok(window.messages.some(row => row.id === "saved-prior500"));
  assert.ok(window.items.at(-1).item.ordinal < snapshot.projection.visibleTurnItems[0].item.ordinal);
  const detail = entry("detail", 11);
  detail.item.ordinal = 11;
  const work = saved.extend({ items: [detail], hasMoreHistory: false, nextCursor: null }, true);
  assert.equal(work.items[0].item.ordinal, current.item.ordinal + 1);
  assert.ok(work.items[0].item.ordinal < current.item.deferredWork.lastOrdinal);
  assert.equal(work.nextCursor, null);
  const live = entry("first", 0);
  live.item.ordinal = 0;
  const previous = saved.extend({ items: [live], messages: [row("first")], hasMoreHistory: false, snapshotSequence: 40 });
  const bridge = saved.page(new URLSearchParams({ cursor: previous.nextCursor }));
  assert.equal(bridge.messages.at(-1).id, "saved-prior2999");
  assert.ok(bridge.items.at(-1).item.ordinal < previous.items[0].item.ordinal);
  assert.equal(read({ cursor: "unissued", throughEntryId: "saved-prior500" }), undefined);
});

test("a stored turn id selects the matching live entry without requesting intervening pages", () => {
  const turn = native("question");
  const items = () => [{ type: "user_message", threadId: "chat", messageId: "question", id: "entry" }];
  const history = screenHistory("chat", [], [turn], undefined, undefined, items);
  history.prepend({ kind: "snapshot", hasMoreHistory: true, historyCursor: "live", projection: {} });
  const query = new URLSearchParams({ cursor: "live", throughEntryId: "saved-" + turn.id });
  assert.equal(history.page(query), undefined);
  assert.equal(query.get("throughEntryId"), "entry");
});

test("an earlier page has the call lines and receipts before the window's oldest row", () => {
  const voice = { ...row("old"), call: { id: "one", voice: true, ms: 1234, summary: "Recap" } };
  const sent = { ...native("order"), call: { id: "one", order: true, messageId: "order" } };
  const recent = { ...row("recent"), call: { id: "two" } };
  const history = screenHistory("chat", [voice, recent], [voice, row("typed"), sent, recent]);
  assert.deepEqual(history.calls("recent"), [voice, sent]);
  assert.deepEqual(history.calls("other-branch"), []);
});

test("a saved page reads older messages by cursor and searches the whole branch", async () => {
  const all = Array.from({ length: 410 }, (_, i) => row("word" + i));
  const tail = all.slice(-128);
  let reads = 0;
  function* previous() {
    for (const item of all.slice(0, -128).reverse()) {
      reads++;
      yield { ...item, summarized: true };
      yield item;
    }
  }
  const saved = screenHistory("chat", tail, tail, Object.assign(previous(), { end: 900 }));
  const frame = { kind: "snapshot", projection: {} };
  saved.prepend(frame);
  assert.equal(reads, 0);
  const page = cursor => saved.page(new URLSearchParams({ cursor }));
  const older = await page(frame.historyCursor);
  assert.deepEqual(older.messages.map(m => m.text), all.slice(-184, -64).map(m => m.text));
  assert.ok(reads < 64);
  assert.deepEqual((await page(frame.historyCursor)).messages, older.messages);
  const result = { totalMatches: 0 };
  (await saved.find({ query: "word0", index: 0 }))(result);
  assert.equal(result.match.entryId, "saved-word0");
  const next = await page(older.nextCursor);
  const last = await page(next.nextCursor);
  assert.equal(last.hasMoreHistory, false);
  assert.deepEqual([...last.messages, ...next.messages, ...older.messages, ...frame.projection.messages].map(m => m.text),
    all.map(m => m.text));
});

test("a returning page needs a snapshot even at the latest engine sequence when another PC wrote rows", () => {
  const request = { _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "chat", afterSequence: 7 } };
  const subscribe = JSON.stringify(request);
  const send = JSON.stringify({ ...request, tag: "orchestration.dispatchCommand", payload: { text: request.tag } });
  assert.deepEqual(screenHistory("chat", []).requests([subscribe]), [subscribe]);
  const [next, untouched] = screenHistory("chat", [row("peer")]).requests([subscribe, send]);
  assert.deepEqual(JSON.parse(next), { ...request, payload: { threadId: "chat" } });
  assert.equal(untouched, send);
});

test("a reply from another PC stays between the local turns even when the page has newer messages", () => {
  const older = row("older"), peer = row("peer"), tail = row("tail");
  const saved = screenHistory("chat", [older, peer, tail], [older, native("first"), peer, native("second"), tail]);
  const ids = ["first", "second", "newer"];
  const projection = { messages: ids.map(id => row(id)), visibleTurnItems: ids.map(entry) };
  saved.prepend({ kind: "snapshot", projection });
  const expected = ["older", "first", "peer", "second", "tail", "newer"];
  assert.deepEqual(projection.messages.map(m => m.text), expected);
  assert.deepEqual(projection.visibleTurnItems.map(e => e.item.text), expected);
});

test("a bounded snapshot and its history page each include just the replies after their own turns", () => {
  const a = row("a"), b = row("b");
  const saved = screenHistory("chat", [a, b], [native("first"), a, native("second"), b]);
  const projection = { messages: [row("second")], visibleTurnItems: [entry("second", 1)] };
  saved.prepend({ kind: "snapshot", hasMoreHistory: true, projection });
  const page = saved.extend({ items: [entry("first", 0)], messages: [row("first")], hasMoreHistory: false });
  assert.deepEqual([...page.items, ...projection.visibleTurnItems].map(e => e.item.text), ["first", "a", "second", "b"]);
  assert.equal(page.hasMoreHistory, false);
});

test("a picture from the old chat stands where it was shown, and a live one is not woven again", () => {
  const older = row("older");
  const picture = { id: "pic", at: 2, role: "bot", kind: "screen", image: "shot.png", shown: true, text: "Hills" };
  const hidden = { id: "hid", at: 3, role: "bot", kind: "screen", image: "nope.png", shown: false, text: "Hidden" };
  const pixels = { id: "raw", at: 4, role: "bot", kind: "screen", png: "AAAA", shown: true };
  const saved = screenHistory("chat", [older, picture, hidden, pixels], [older, native("first"), picture, hidden, pixels]);
  const projection = { messages: [row("first")], visibleTurnItems: [entry("first", 1)] };
  saved.prepend({ kind: "snapshot", projection });
  assert.deepEqual(projection.messages.map(m => m.text), ["older", "first"]);
  assert.deepEqual(projection.visibleTurnItems.map(e => e.item.output?.sentMessage ?? e.item.text), [
    "older", "first", "![Hills](/api/attachments/shot.png)\n\nHills",
  ]);

  const live = { id: "11111111-1111-4111-8111-111111111111", at: 5, role: "bot", kind: "screen", image: "live.png", shown: true, text: "Now" };
  const again = screenHistory("chat", [older], [native("first"), live]);
  const next = { messages: [row("first")], visibleTurnItems: [entry("first", 0)] };
  again.prepend({ kind: "snapshot", projection: next });
  assert.deepEqual(next.visibleTurnItems.map(e => e.item.text), ["first"]);
});

test("messages typed while the bot was busy and its fast answers stay in the saved chat", async () => {
  const typed = { ...row("typed", "and tell me eta"), role: "user", quick: { state: "asked" } };
  const fast = { ...row("fast", "About ten minutes."), quick: { state: "answer", askId: "typed" } };
  const handed = { ...row("handed", "brilliant right"), role: "user", quick: { state: "handoff" } };
  // Its own line joins the chat when the queue reaches it.
  const queued = { ...row("queued", "later"), role: "user", queueId: "q1", quick: { state: "handoff" } };
  const path = [row("before"), typed, fast, handed, queued, row("after")];
  const saved = screenHistory("chat", path, path);
  const frame = { kind: "snapshot", projection: {} };
  saved.prepend(frame);
  assert.deepEqual(frame.projection.messages.map(m => m.text), ["before", "and tell me eta", "About ten minutes.", "brilliant right", "after"]);
  const result = { totalMatches: 0 };
  (await saved.find({ query: "tell me eta", index: 0 }))(result);
  assert.equal(result.match.entryId, "saved-typed");
});

test("questions to other bots and their answers stay in a saved chat, and one from this chat is not shown twice", () => {
  const peer = (id, peer, text, more) => ({ id, at: 10, role: "bot", kind: "activity", text, tool: { name: peer, ok: true },
    comm: { groupId: "pair", withBotId: "b2", withName: "Career", withColor: "", peer, ...more } });
  const path = [row("before"), peer("ask", "message", "Is it ready?"), peer("told", "reply", "Yes.\nAll of it."),
    peer("from", "from", ""), row("middle"), peer("late", "reply", "One more thing", { withBotId: "b3", withName: "Pokkey", taskId: "t1" })];
  const links = [];
  const open = (rows, items) => {
    links.length = 0;
    const saved = screenHistory("chat", rows, rows, undefined, undefined, () => items, undefined, (id, link) => links.push([id, link]));
    const frame = { kind: "snapshot", projection: {} };
    saved.prepend(frame);
    return frame.projection.visibleTurnItems.map(({ item }) => item.output?.sentMessage ?? item.text);
  };
  assert.deepEqual(open(path, []), ["before", "**@Career** Is it ready?\n\n> Yes.\n> All of it.", "middle", "**@Pokkey**\n\n> One more thing"]);
  assert.deepEqual(links, [["saved-ask", { id: "ask", peer: true, reply: "told" }], ["saved-late", { id: "late", peer: true, reply: undefined }]]);

  const call = { type: "dynamic_tool", toolName: "mcp__agents__ask_bot", status: "completed", startedAt: new Date(9).toISOString(),
    input: { bot_id: "b2", message: "Is it ready?" }, output: "Career replied:\nYes.\nAll of it." };
  assert.deepEqual(open(path, [call]), ["before", "middle", "**@Pokkey**\n\n> One more thing"]);
  // The same words from long before that call are an earlier exchange.
  assert.equal(open(path, [{ ...call, startedAt: new Date(9e6).toISOString() }]).length, 4);
});

// The store's own row for a question or an answer, and the engine's item for the call it came from.
const peerRowAt = (id, at, peer, text, comm) => ({ id, at, role: "bot", kind: "activity", text, tool: { name: peer },
  comm: { groupId: "pair", withBotId: "career-1234", withName: "Career", withColor: "", peer, ...(peer === "reply" && { taskId: id, mailKey: id + ":reply:chat" }), ...comm } });
const askItem = (from, to, message, more) => ({ type: "dynamic_tool", toolName: "mcp__agents__ask_bot", status: to ? "completed" : "running",
  startedAt: new Date(from).toISOString(), completedAt: to ? new Date(to).toISOString() : null,
  input: { bot_id: "career-1234", message }, ...(to && { outputOmitted: true }), ...more });
const long = "Read this.\r\n" + "word ".repeat(4000);
const cut = { input: { summary: JSON.stringify({ bot_id: "career-1234", message: long }).slice(0, 159) + "…", truncated: true } };
function woven(path, items) {
  const frame = { kind: "snapshot", projection: {} };
  screenHistory("chat", path, path, undefined, undefined, () => items).prepend(frame);
  return frame.projection.visibleTurnItems.map(({ item }) => item.output?.sentMessage ?? item.text);
}

test("a bot's answer already in the chat is not shown again after it is opened", () => {
  const exchange = (text, answer) => [row("before"), peerRowAt("ask", 11, "message", text.trim()), peerRowAt("told", 19, "reply", answer), row("after")];
  for (const [name, path, item] of [
    ["left out", exchange("Ready?", "Yes."), askItem(10, 20, "Ready?")],
    ["Windows lines", exchange("Ready?", "Yes.\r\nAll of it."), askItem(10, 20, "Ready?", { output: "Career replied:\nYes.\r\nAll of it." })],
    ["cut question", exchange(long, "Yes."), askItem(10, 20, long, cut)],
    ["short bot id", exchange("Ready?", "Yes."), askItem(10, 20, "Ready?", { input: { bot_id: "career-1", message: " Ready? " } })],
    ["still running", exchange("Ready?", "Yes."), askItem(10, 0, "Ready?")],
  ]) assert.deepEqual(woven(path, [item]), ["before", "after"], name);
  // A hand-off the engine cut stays a tool row, so its saved question is the only copy.
  assert.equal(woven(exchange(long, "Yes."), [askItem(10, 20, long, { ...cut, toolName: "mcp__agents__delegate_bot" })]).length, 4);
});

test("a saved answer or question is hidden only by the one call it came from", () => {
  const pokkey = { withBotId: "pokkey-5678", withName: "Pokkey" }, later = 3_600_000;
  const asked = [peerRowAt("ask", 11, "message", "Finished?"), peerRowAt("told", 19, "reply", "Done.")];
  const done = { output: "Career replied:\nDone." };
  const other = { input: { bot_id: "pokkey-5678", message: "Finished?" } };
  const quote = name => "**@" + name + "**\n\n> Done.";
  for (const [name, path, items, shown] of [
    ["another bot's later answer", [...asked, peerRowAt("x", later, "reply", "Done.", pokkey)], [askItem(10, 20, "Finished?", done)], [quote("Pokkey")]],
    ["the same bot's later answer", [...asked, peerRowAt("x", later, "reply", "Done.")], [askItem(10, 20, "Finished?", done)], [quote("Career")]],
    ["the same question to another bot", [...asked, peerRowAt("x", later, "message", "Finished?", pokkey)], [askItem(10, 20, "Finished?", done)], ["**@Pokkey** Finished?"]],
    ["a question after a refused one", [peerRowAt("x", later, "message", "Finished?")], [askItem(10, 12, "Finished?", { output: "Couldn't reach that bot: denied by user" })], ["**@Career** Finished?"]],
    ["an answer after a stopped call", [asked[0], peerRowAt("x", later, "reply", "Done.")], [askItem(10, 20, "Finished?", { status: "interrupted" })], [quote("Career")]],
    ["an answer the stopped call never got", asked, [askItem(10, 5000, "Finished?", { status: "interrupted", outputOmitted: undefined })], [quote("Career")]],
    ["a long question whose call was stopped", [peerRowAt("ask", 11, "message", "Read this.")], [askItem(10, 20, long, { ...cut, status: "interrupted" })], ["**@Career** Read this."]],
    ["an answer the call gave up on", [peerRowAt("ask", 11, "message", "Finished?", { taskId: "x" }), peerRowAt("x", 20, "reply", "Done.")], [askItem(10, 20, "Finished?")], [quote("Career")]],
    ["two bots asked at once", [asked[0], peerRowAt("b", 12, "message", "Finished?", pokkey), peerRowAt("c", 29, "reply", "Fine.", pokkey), peerRowAt("d", 99, "reply", "Done.")],
      [askItem(10, 100, "Finished?"), askItem(10, 30, "Finished?", other)], []],
    ["handed off first, then asked", asked, [askItem(5, 6, "Finished?", { toolName: "mcp__agents__delegate_bot" }), askItem(10, 20, "Finished?")], []],
    ["asked twice in a minute", [...asked, peerRowAt("b", 31, "message", "Finished?"), peerRowAt("c", 39, "reply", "Done.")],
      [askItem(10, 20, "Finished?"), askItem(30, 40, "Finished?")], []],
  ]) assert.deepEqual(woven([row("before"), ...path], items), ["before", ...shown], name);
});

test("a reply after Resume stays visible when the page adds another turn", () => {
  const peer = row("peer");
  const path = [row("resumed-local-row"), peer];
  const saved = screenHistory("chat", [peer], path);
  function snapshot(ids) {
    const projection = { messages: ids.map(id => row(id)), visibleTurnItems: ids.map(entry) };
    saved.prepend({ kind: "snapshot", projection });
    assert.deepEqual(projection.messages.map(m => m.text), projection.visibleTurnItems.map(e => e.item.text));
    return projection.messages.map(m => m.text);
  }
  assert.deepEqual(snapshot(["continued"]), ["continued", "peer"]);
  path.push(native("newer"));
  assert.deepEqual(snapshot(["continued", "newer"]), ["continued", "peer", "newer"]);
});

test("find includes imported replies before and after local turns and at the tail", () => {
  const imported = [row("before"), row("after"), row("tail")];
  const path = [row("local"), imported[0], native("first"), imported[1], row("other"), imported[2]];
  const saved = screenHistory("chat", imported, path);
  for (const { id } of imported) {
    const result = { totalMatches: 0, navigation: [] };
    saved.find({ query: id, index: 0 })?.(result);
    assert.equal(result.match?.entryId, "saved-" + id);
  }
});

function search(history, ids, move) {
  const input = { query: "find", ...move };
  const merge = history.find(input);
  const at = Math.max(0, ids.indexOf(input.start?.entryId));
  const activeIndex = input.index ?? (at + (input.offset ?? 0) + ids.length) % ids.length;
  const entries = ids.map((entryId, startIndex) => ({ entryId, runId: "run-" + entryId, startIndex, count: 1 }));
  const navigation = ids.length <= 17 ? entries : Array.from({ length: 17 }, (_, i) =>
    entries[(activeIndex + i - 8 + ids.length) % ids.length]);
  const result = { totalMatches: ids.length, activeIndex, navigation };
  merge(result);
  return result;
}

test("Find keeps real words and jump targets across private starts and saved replies", () => {
  const marker = "[wink:11111111-1111-4111-8111-111111111111]";
  const imported = [row("empty", marker), row("older", "wink: before " + marker)];
  const messages = [marker, marker, "wink: after " + marker].map((text, ordinal) => ({
    type: ordinal === 2 ? "assistant_message" : "user_message", text, ordinal,
    messageId: "m" + ordinal, runId: "r" + ordinal,
  }));
  const history = screenHistory("chat", imported, imported, undefined, undefined, () => messages.values());
  const snapshot = { kind: "snapshot", projection: {} };
  history.prepend(snapshot);
  assert.deepEqual(snapshot.projection.messages.map(m => m.text), ["wink: before "]);
  assert.deepEqual(snapshot.projection.visibleTurnItems.map(r => r.item.text), ["wink: before "]);
  const questions = { read: id => id === "m1" ? "wink: once, wink: twice" : undefined };
  const find = move => {
    const result = { totalMatches: 5 };
    history.find({ query: "wink:", ...move }, questions)(result);
    assert.equal(result.totalMatches, 4);
    assert.deepEqual(result.navigation.map(r => r.entryId), ["saved-older", "m1", "m2"]);
    return result.match;
  };
  const second = find({ index: 2 });
  assert.deepEqual(second, { entryId: "m1", runId: "r1", occurrence: 1 });
  const last = find({ start: second, offset: 1 });
  assert.equal(last.entryId, "m2");
  assert.equal(find({ start: last, offset: 1 }).entryId, "saved-older");
});

test("Find follows the visible order through a synced reply in both directions", () => {
  const peer = row("peer", "find Find");
  const ids = ["find A", "find C"];
  const history = screenHistory("chat", [peer], [native(ids[0]), peer, native(ids[1])]);
  const first = search(history, ids, {});
  assert.deepEqual(first.navigation.map(item => [item.entryId, item.startIndex]),
    [["find A", 0], ["saved-peer", 1], ["find C", 3]]);
  assert.equal(first.match.entryId, "find A");
  const next = search(history, ids, { start: first.match, offset: 1 });
  assert.equal(next.match.entryId, "saved-peer");
  assert.equal(next.match.occurrence, 0);
  const last = search(history, ids, { index: 3 });
  assert.equal(last.match.entryId, "find C");
  const back = search(history, ids, { start: last.match, offset: -1 });
  assert.deepEqual(back.match, { entryId: "saved-peer", runId: "saved-run-peer", occurrence: 1 });
  assert.deepEqual(search(history, ids, { start: back.match, offset: 1 }).match, last.match);
  assert.deepEqual(search(history, ids, { start: last.match, offset: 1 }).match, first.match);
});

test("Find can step out of a synced match beyond the first navigation window", () => {
  const peer = row("peer", "find");
  const ids = Array.from({ length: 50 }, (_, i) => "find " + i);
  const path = ids.map(native);
  path.splice(26, 0, native("unmatched"), peer);
  const history = screenHistory("chat", [peer], path);
  const start = { entryId: "saved-peer", occurrence: 0 };
  const next = search(history, ids, { start, offset: 1 });
  assert.equal(next.totalMatches, 51);
  assert.equal(next.activeIndex, 27);
  assert.equal(next.match.entryId, ids[26]);
  assert.equal(next.navigation.length, 17);
  assert.equal(search(history, ids, { start, offset: -1 }).match.entryId, ids[25]);
});

test("saved turns follow the full reply on their own path, including earlier wakes and helper reports", () => {
  const prompt = { ...row("ask", "Check"), role: "user" };
  const first = row("old-id", "Same");
  const wake = row("wake-id", "Same");
  const report = row("report-id", "First\n\nLast");
  const remote = row("other-pc", "Same");
  const saved = screenHistory("chat", [remote], [prompt, first, remote, wake, report]);
  const reply = (runId, messageId, text) => ({ type: "assistant_message", runId, messageId, text, status: "completed" });
  const receipts = new Map([["one", { messageId: "input", winkId: "ask" }], ["two", { messageId: "hidden", winkId: "wake" }],
    ["three", { messageId: "report", winkId: "report" }]]);
  const links = saved.links([
    { ...reply("one", "other-thread", "Same"), threadId: "elsewhere" },
    reply("one", "part-a", "Same"), reply("two", "part-b", "Same"),
    reply("three", "part-c", "First"), { ...reply("three", "comment", "Progress"), phase: "commentary" },
    reply("three", "part-d", "Last"), reply("foreign", "other", "Same"),
  ], receipts);
  assert.deepEqual([...links].map(([key, value]) => [key, value.id]), [
    ["input", "ask"], ["part-a", "old-id"], ["part-b", "wake-id"], ["part-c", "report-id"], ["part-d", "report-id"],
  ]);
  assert.deepEqual(saved.links([reply("one", "other", "Different")], receipts).get("other"), undefined);
});
