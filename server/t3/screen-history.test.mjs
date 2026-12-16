import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { screenHistory } from "./screen-history.mjs";

const row = (id, text = id) => ({ id, text, at: 1, role: "bot", kind: "text" });
const native = id => row(createHash("sha256").update(JSON.stringify(["chat", id])).digest("hex"), id);
const entry = (id, position) => ({ position, item: { messageId: id, text: id, type: "assistant_message" } });

test("an earlier page has the call lines and receipts before the window's oldest row", () => {
  const voice = { ...row("old"), call: { id: "one", voice: true, ms: 1234, summary: "Recap" } };
  const sent = { ...native("order"), call: { id: "one", order: true, messageId: "order" } };
  const recent = { ...row("recent"), call: { id: "two" } };
  const history = screenHistory("chat", [voice, recent], [voice, row("typed"), sent, recent]);
  assert.deepEqual(history.calls("recent"), [voice, sent]);
  assert.deepEqual(history.calls("other-branch"), []);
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
