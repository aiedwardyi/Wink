import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { request } from "node:http";
import test, { type TestContext } from "node:test";
import { startBridge } from "./bridge.ts";
import { eventFixture } from "./fixture.ts";

async function setup(t: TestContext) {
  const fixture = eventFixture();
  const bridge = await startBridge(fixture.open, new Map());
  t.after(() => bridge.close());
  const { origin, token } = bridge;
  const headers = { origin, "x-trial": token, "content-type": "application/json" };
  const get = (path: string) => fetch(origin + path, { headers });
  const post = (path: string, input: object, method = "POST") =>
    fetch(origin + path, { method, headers, body: JSON.stringify(input) });
  const snapshot = async () => (await get("/api/bots?messages=200")).json();
  const bot = async () => (await snapshot()).bots[0];
  const { id, threadId } = await bot();
  const path = "/api/bots/" + id;
  const send = (sendId: string, input: object = {}) =>
    post(path + "/messages", { threadId, sendId, text: sendId, ...input });
  const stop = (messageId: string) => fetch(origin + path + "/interrupt", {
    method: "POST", headers: { ...headers, "x-trial-message": messageId },
  });
  return { ...bridge, fixture, bot, snapshot, path, threadId, get, post, send, stop };
}

test("only an authenticated trial client on this loopback origin can drive the single chat", async (t) => {
  const { origin, token, get, post, path, send, fixture, close } = await setup(t);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(isAbsolute(fixture.root));
  assert.deepEqual(readdirSync(fixture.root), []);
  const url = origin + "/api/bots?messages=200";
  const invalid: HeadersInit[] = [{}, { "x-trial": "wrong" }, { "x-trial": token, origin: "https://example.invalid" }];
  for (const headers of invalid) {
    assert.equal((await fetch(url, { headers })).status, 403);
  }
  const other = await setup(t);
  assert.notEqual(other.fixture.root, fixture.root);
  assert.equal((await fetch(url, { headers: { "x-trial": other.token } })).status, 403);
  const badHost = await new Promise((resolve, reject) => request(url, {
    headers: { host: "localhost", "x-trial": token },
  }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end());
  assert.equal(badHost, 403);
  assert.equal((await fetch(origin + path + "/messages", {
    method: "POST", headers: { "x-trial": token, "content-type": "application/json" }, body: "{}",
  })).status, 403);
  assert.equal((await get("/api/instances")).status, 200);
  assert.equal((await get("/api/runtime")).status, 404);
  assert.equal((await post("/api/bots/other/messages", {})).status, 404);
  for (const input of [{ threadId: "other" }, { deliver: "now" }, { mode: "steer" }, { queueId: "reuse" },
    { engine: "other" }, { text: " " }, { sendId: "" }, { text: "x".repeat(70000) }]) {
    assert.ok((await send("denied", input)).status >= 400);
  }
  assert.equal(fixture.calls.length, 0);
  await close();
  assert.ok(fixture.closed);
  assert.equal(existsSync(fixture.root), false);
  assert.equal((await other.send("independent")).status, 200);
});

test("keeps one receipt across racing POSTs, early events and reload", async (t) => {
  const { send, fixture, bot, threadId } = await setup(t);
  fixture.send = async () => {
    fixture.event(0, "delta", "not final");
    fixture.event(0, "done", "full answer");
    return { runId: "fixture-1", delivery: "started" };
  };
  const [first, repeat] = await Promise.all([send("line_1"), send("line_1")]);
  assert.equal(first.status, 200);
  assert.deepEqual(await repeat.json(), await first.json());
  assert.equal((await send("line_1", { text: "changed" })).status, 409);
  assert.equal((await send("line_1")).status, 200);
  assert.deepEqual(fixture.calls, [{
    threadId, messageId: "line_1", text: "line_1", engine: "codex",
    model: (await bot()).modelSelection.model, mode: "queue",
  }]);
  fixture.event(0, "done", "duplicate");
  const { busy, messages } = await bot();
  assert.equal(busy, false);
  assert.equal(messages.at(-2).id, "line_1");
  assert.equal(messages.at(-1).text, "full answer");
});

test("same run restart changes message ownership before a stale interruption", async (t) => {
  const { send, stop, fixture, bot, threadId } = await setup(t);
  await send("first");
  fixture.event(0, "delta", "old partial");
  fixture.send = async () => ({ runId: "fixture-1", delivery: "restarted" });
  assert.equal((await send("replacement")).status, 200);
  assert.equal(fixture.calls[1].mode, "steer");
  fixture.event(0, "interrupted");
  fixture.event(0, "done", "stale completion");
  fixture.event(1, "error", "wrong run");
  fixture.event(1, "done", "wrong thread", { threadId: "other", runId: "fixture-1" });
  assert.equal((await bot()).busy, true);
  assert.equal((await stop("first")).status, 409);
  assert.deepEqual(fixture.stops, []);
  fixture.event(1, "waiting", "", { runId: "fixture-1" });
  fixture.event(1, "delta", "new", { runId: "fixture-1" });
  fixture.event(1, "done", "new answer", { runId: "fixture-1" });
  const state = await bot();
  assert.equal(state.threadId, threadId);
  assert.equal(state.busy, false);
  assert.deepEqual(state.messages.slice(-4).map((m: { text: string }) => m.text), ["first", "old partial", "replacement", "new answer"]);
});

test("T3 alone drains queued input, including after a snapshot", async (t) => {
  const { fixture, send, bot, snapshot, threadId } = await setup(t);
  await send("live");
  fixture.send = async () => ({ runId: "fixture-2", delivery: "queued" });
  const queued = () => send("next", { deliver: "after" });
  assert.equal((await (await queued()).json()).queued, true);
  assert.equal((await (await queued()).json()).queueId, "next");
  assert.equal(fixture.calls[1].mode, "queue");
  assert.equal((await snapshot()).queued[threadId].length, 1);
  fixture.event(1, "waiting");
  fixture.event(0, "done", "first answer");
  assert.equal((await bot()).busy, true);
  fixture.event(1, "delta", "second");
  fixture.event(1, "done", "second answer");
  assert.equal((await snapshot()).queued[threadId]?.length ?? 0, 0);
  await queued();
  assert.equal(fixture.calls.length, 2);
  assert.equal((await bot()).busy, false);
  assert.deepEqual((await bot()).messages.slice(-4).map((m: { text: string }) => m.text),
    ["live", "first answer", "next", "second answer"]);
});

test("Stop targets the replacement once and ignores late completion", async (t) => {
  const { send, stop, fixture, bot, threadId } = await setup(t);
  await send("old");
  fixture.send = async () => ({ runId: "fixture-1", delivery: "restarted" });
  await send("new");
  fixture.stop = async () => { throw new Error("unavailable"); };
  assert.equal((await stop("new")).status, 502);
  assert.equal((await bot()).busy, true);
  fixture.stop = async () => {};
  assert.equal((await (await stop("new")).json()).stopped, true);
  assert.equal((await stop("new")).status, 409);
  assert.deepEqual(fixture.stops, Array(2).fill({ threadId, runId: "fixture-1", messageId: "new", cancelOnly: false, pending: [] }));
  fixture.event(1, "done", "cancelled", { runId: "fixture-1" });
  assert.equal((await bot()).messages.at(-1).id, "new");
  assert.equal((await bot()).busy, false);
});

test("refusal is explicit and user retry forks once with a fresh ID", async (t) => {
  const { send, fixture, path, post, bot, threadId, get } = await setup(t);
  fixture.send = async () => { throw new Error("unsupported delivery"); };
  assert.equal((await send("declined")).status, 502);
  assert.equal((await bot()).busy, false);
  fixture.send = async () => ({ runId: "fixture-" + fixture.calls.length, delivery: "started" });
  await send("retry");
  fixture.event(1, "error", "Fixture failure");
  assert.equal((await bot()).busy, false);
  const retry = () => post(path + "/messages/retry/edit", { text: "retry" });
  assert.equal((await retry()).status, 200);
  assert.equal((await retry()).status, 409);
  assert.notEqual(fixture.calls[2].messageId, "retry");
  fixture.event(1, "done", "late");
  fixture.event(2, "done", "recovered");
  assert.equal((await retry()).status, 409);
  assert.equal(fixture.calls.length, 3);
  assert.equal((await bot()).messages.at(-1).text, "recovered");
  const index = await get("/api/threads/" + threadId + "/turns");
  assert.equal(index.status, 200);
  assert.deepEqual((await index.json()).ids, [fixture.calls[2].messageId]);
  assert.equal((await get("/api/usage/board?cursor=trial")).status, 200);
  assert.equal((await get("/api/usage/board?cursor=other")).status, 404);
});

test("an interrupted model switch retries only the selected line on the new model", async (t) => {
  const { send, post, path, threadId, bot, fixture, stop } = await setup(t);
  await send("switch");
  const selection = { instanceId: "codex", model: "gpt-5.5" };
  const pick = await post(path, { modelSelection: selection, holdForSwitch: true }, "PATCH");
  assert.equal(pick.status, 200);
  assert.equal((await pick.json()).bot.busy, true);
  assert.equal((await stop("switch")).status, 200);
  assert.deepEqual(fixture.stops, [{ threadId, runId: "fixture-1", messageId: "switch", cancelOnly: false, pending: [] }]);
  const retry = (model: string) => post(path + "/messages/switch/edit", {
    text: "switch", expectedSelection: { ...selection, model },
  });
  assert.equal((await retry("other")).status, 409);
  assert.equal((await retry(selection.model)).status, 200);
  fixture.event(0, "interrupted");
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.calls[1].model, selection.model);
  assert.equal((await bot()).busy, true);
  fixture.event(1, "done", "switched");
  assert.equal((await bot()).messages.at(-1).text, "switched");
});

test("steering can finish on the original run, with no duplicate answer", async (t) => {
  const { send, fixture, bot } = await setup(t);
  await send("one");
  fixture.send = async () => ({ runId: "fixture-1", delivery: "steered" });
  assert.equal((await send("two")).status, 200);
  const row = (await bot()).messages.at(-1);
  assert.equal(row.trialContinuesStream, true);
  assert.equal(row.steered, undefined);
  fixture.event(0, "done", "both");
  fixture.event(1, "done", "repeat", { runId: "fixture-1" });
  assert.equal((await bot()).busy, false);
  assert.equal((await bot()).messages.at(-1).text, "both");
});

test("a replay cannot revive a cancelled queue entry or stop a different turn", async (t) => {
  const { send, stop, post, path, fixture, bot, threadId, snapshot } = await setup(t);
  await send("active");
  fixture.send = async () => ({ runId: "fixture-2", delivery: "queued" });
  await send("later", { deliver: "after" });
  assert.equal((await stop("later")).status, 409);
  fixture.stop = async () => ["later"];
  const dropped = await post(path + "/queue/later", {}, "DELETE");
  assert.equal((await dropped.json()).cancelled, true);
  assert.deepEqual(fixture.stops, [{ threadId, runId: "fixture-2", messageId: "later", cancelOnly: true,
    pending: [{ runId: "fixture-2", messageId: "later" }] }]);
  fixture.event(1, "done", "late queued result");
  const repeated = await send("later", { deliver: "after" });
  assert.equal((await repeated.json()).cancelled, true);
  assert.equal((await snapshot()).queued[threadId]?.length ?? 0, 0);
  assert.equal(fixture.calls.length, 2);
  assert.equal((await bot()).busy, true);
  fixture.event(0, "done", "only the active answer");
  assert.equal((await bot()).busy, false);
});

test("a queue cancellation without a matching receipt never claims success or restores text", async (t) => {
  const { send, stop, fixture, path, post, snapshot, threadId } = await setup(t);
  fixture.send = async () => ({ runId: "fixture-1", delivery: "queued" });
  await send("pending", { deliver: "after" });
  for (const response of [await post(path + "/queue/pending", {}, "DELETE"), await stop("pending")]) {
    assert.equal(response.status, 409);
  }
  assert.equal((await snapshot()).queued[threadId]?.length, 1);
  assert.ok(fixture.stops.every(item => item.cancelOnly === true));
});

test("queued receipts are restored at most once and in queue order", async (t) => {
  const { send, stop, fixture, bot, snapshot, threadId } = await setup(t);
  await send("active");
  fixture.send = async () => ({ runId: "fixture-" + fixture.calls.length, delivery: "queued" });
  await send("first", { deliver: "after" });
  await send("second", { deliver: "after" });
  fixture.stop = async () => ["second", "first", "first", "foreign"];
  const response = await (await stop("active")).json();
  assert.deepEqual(response.returned.map((row: { sendId: string }) => row.sendId), ["first", "second"]);
  assert.equal((await snapshot()).queued[threadId]?.length ?? 0, 0);
  assert.equal((await stop("active")).status, 409);
  assert.equal((await bot()).busy, false);
});

test("a failed session close reports the error but discards its own trial root", async () => {
  const fixture = eventFixture();
  const bridge = await startBridge(async options => ({
    ...await fixture.open(options),
    async close() { throw new Error("close failed"); },
  }), new Map());
  assert.ok(existsSync(fixture.root));
  await assert.rejects(bridge.close(), /close failed/);
  await assert.rejects(bridge.close(), /close failed/);
  assert.equal(existsSync(fixture.root), false);
});

test("an uncertain send cannot become a steer of another turn when replayed", async (t) => {
  const { send, fixture, bot } = await setup(t);
  fixture.send = async () => { throw new Error("receipt missing"); };
  assert.equal((await send("lost")).status, 502);
  fixture.send = async () => ({ runId: "fixture-2", delivery: "started" });
  assert.equal((await send("other")).status, 200);
  assert.equal((await send("lost")).status, 409);
  assert.deepEqual(fixture.calls.map(item => item.mode), ["queue", "queue"]);
  assert.equal((await bot()).messages.at(-1).text, "other");
});

test("an explicit replay in the same context owns the original receipt and later events", async (t) => {
  const { send, fixture, bot } = await setup(t);
  fixture.send = async () => { throw new Error("lost acknowledgement"); };
  assert.equal((await send("lost")).status, 502);
  assert.equal(fixture.calls.length, 1);
  fixture.send = async () => ({ runId: "fixture-1", delivery: "started" });
  assert.equal((await send("lost")).status, 200);
  assert.deepEqual(fixture.calls[0], fixture.calls[1]);
  fixture.event(0, "done", "Only once");
  assert.deepEqual((await bot()).messages.map((row: { text: string }) => row.text), ["lost", "Only once"]);
});

test("a refused cancellation replays the provider pickup and never returns its draft", async (t) => {
  const { send, fixture, path, post, bot, snapshot, threadId } = await setup(t);
  await send("active");
  fixture.send = async () => ({ runId: "fixture-2", delivery: "queued" });
  await send("later", { deliver: "after" });
  fixture.stop = async () => {
    fixture.event(1, "delta", "Answer in flight");
    return [];
  };
  assert.equal((await post(path + "/queue/later", {}, "DELETE")).status, 409);
  assert.equal((await snapshot()).queued[threadId]?.length ?? 0, 0);
  assert.equal((await bot()).messages.at(-1).text, "later");
  fixture.event(1, "done", "Answer in flight.");
  assert.equal((await bot()).messages.at(-1).text, "Answer in flight.");
});

test("a fast queue completion returns the final user row to a repeat POST", async (t) => {
  const { send, fixture, bot } = await setup(t);
  fixture.send = async () => {
    fixture.event(0, "done", "fast");
    return { runId: "fixture-1", delivery: "queued" };
  };
  await send("instant");
  const repeated = await (await send("instant")).json();
  assert.equal(repeated.message?.id, "instant");
  assert.ok(!repeated.queued);
  assert.equal(fixture.calls.length, 1);
  assert.equal((await bot()).messages.at(-1).text, "fast");
});

test("a waiting event keeps the attempt open until the matching interruption", async (t) => {
  const { send, fixture, bot } = await setup(t);
  await send("pending");
  fixture.event(0, "waiting", "Waiting for input");
  assert.equal((await bot()).busy, true);
  assert.equal((await bot()).activity, "waiting-on-you");
  fixture.event(0, "delta", "resumed");
  assert.equal((await bot()).activity, "working");
  fixture.event(0, "interrupted");
  assert.equal((await bot()).busy, false);
  fixture.event(0, "done", "ignored");
  const partial = (await bot()).messages.at(-1);
  assert.equal(partial.text, "resumed");
  assert.equal(partial.stopped, true);
});

test("no delivery fallback when a runtime returns an invalid receipt", async (t) => {
  const { send, fixture, bot } = await setup(t);
  fixture.send = async () => ({ runId: "fixture-1", delivery: "other" as never });
  assert.equal((await send("invalid")).status, 502);
  assert.equal(fixture.calls.length, 1);
  assert.equal((await bot()).busy, false);
});
