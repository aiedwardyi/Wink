import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { captureTranscriptAnchor, restoreTranscriptAnchor } from "../../../src/lib/bottom-follow.ts";
import type { Message } from "../../../src/state/store-types.ts";
import { startBridge, type BridgeOptions } from "./bridge.ts";
import { botId, instance, openChat, threadId } from "./chat.ts";
import { eventFixture } from "./fixture.ts";

const base = "/api/bots/" + botId;
const thread = "/api/threads/" + threadId;
const page = thread + "/messages";
const snapshot = "/api/bots?messages=200";

const profiles = [instance, { ...instance, instanceId: "second" }];
const live = (history: Message[]) => ({
  history, instances: profiles, selection: { instanceId: instance.instanceId, model: instance.models.default },
});

async function setup(t: TestContext, options: BridgeOptions = {}) {
  const fixture = eventFixture();
  const calls: [string, string | undefined][] = [];
  const bridge = await startBridge(fixture.open, new Map(), options, async (open, root, publish, config) => {
    const chat = await openChat(open, root, publish);
    if (!config.live) return chat;
    chat.snapshot().bots[0].messages.push(...config.live.history ?? []);
    return {
      ...chat, profiles: config.live.instances,
      send(body, requester) {
        calls.push(["send", requester]);
        return chat.send(body, requester);
      },
      stop(id, body, queuedOnly, requester) {
        calls.push([queuedOnly ? "cancel" : "stop", requester]);
        return chat.stop(id, body, queuedOnly);
      },
    };
  });
  t.after(() => bridge.close());
  const { origin, token } = bridge;
  const headers = { origin, "x-trial": token, "content-type": "application/json" };
  const get = (path: string, extra: Record<string, string> = {}) =>
    fetch(origin + path, { headers: { ...headers, ...extra } });
  const post = (path: string, body: object, extra: Record<string, string> = {}, method = "POST") =>
    fetch(origin + path, { method, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const send = (sendId: string, extra = {}, body = {}) =>
    post(base + "/messages", { threadId, sendId, text: sendId, ...body }, extra);
  const read = async (path: string) => {
    const response = await get(path);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { origin, headers, fixture, calls, get, post, send, read };
}

test("scrollback excludes its cursor and never substitutes the latest page for a gap", async (t) => {
  const { get, send, fixture } = await setup(t);
  assert.equal((await send("first")).status, 200);
  fixture.event(0, "done", "one");
  assert.equal((await send("second")).status, 200);
  const bot = (await (await get(snapshot)).json()).bots[0];
  const response = await get(page + "?limit=2&before=second");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { messages: bot.messages.slice(0, 2), hasMore: false });
  assert.equal((await get(page + "?before=gone")).status, 404);
});

function transcript(length: number): Message[] {
  const key = (i: number) => "line/" + i + "+?";
  return Array.from({ length }, (_, i) => ({
    id: key(i), parentId: i ? key(i - 1) : null, role: i % 2 ? "bot" : "user",
    kind: "text", text: String(i), at: Math.floor(i / 4),
  }));
}

function viewport(rows: Message[]) {
  const pane = {
    scrollTop: 8,
    getBoundingClientRect: () => ({ top: 0, bottom: 80 }),
    querySelectorAll: () => rows.map(({ id }, i) => ({
      hasAttribute: (name: string) => name === "data-mid",
      getAttribute: () => id,
      children: [],
      getBoundingClientRect: () => ({ top: i * 20 - pane.scrollTop, height: 20, bottom: (i + 1) * 20 - pane.scrollTop }),
    })),
  };
  return pane as unknown as HTMLElement;
}

test("batch prepend preserves the reading anchor and covers the full thread once across a live append", async (t) => {
  const history = transcript(1241);
  const { read, send, post } = await setup(t, { live: live(history) });
  const tail = (await read(snapshot)).bots[0];
  assert.equal(tail.hasMore, true);
  assert.equal(tail.activeLeafId, history.at(-1)!.id);
  assert.deepEqual(tail.messages, history.slice(-200));
  assert.deepEqual(await read(page + "?limit=999"), { messages: tail.messages, hasMore: true });
  assert.equal((await read(page)).messages.length, 50);
  const rows: Message[] = tail.messages;
  const pane = viewport(rows);
  const anchor = captureTranscriptAnchor(pane)!;
  assert.equal(anchor.id, history[1041].id);
  const older = () => page + "?limit=200&before=" + encodeURIComponent(rows[0].id) + "&pages=5";
  const batch = await read(older());
  assert.equal(batch.messages.length, 1000);
  assert.equal(batch.hasMore, true);
  assert.equal((await send("new")).status, 200);
  assert.deepEqual(await read(older()), batch);
  rows.unshift(...batch.messages);
  assert.ok(restoreTranscriptAnchor(pane, anchor));
  assert.deepEqual(captureTranscriptAnchor(pane), anchor);
  const head = await read(older());
  assert.equal(head.hasMore, false);
  rows.unshift(...head.messages);
  assert.deepEqual(rows, history);
  assert.deepEqual(await read(older()), { messages: [], hasMore: false });
  const updated = (await read(snapshot)).bots[0];
  assert.equal(updated.messages.at(-1).id, "new");
  assert.deepEqual((await read(page + "?before=new&limit=1")).messages, history.slice(-1));
  const patch = await post(base, { readAt: 1 }, {}, "PATCH");
  assert.deepEqual((await patch.json()).bot.messages, updated.messages);
  assert.equal((await read(thread + "/turns")).first, rows[0].id);
});

test("around windows include the target at both edges and reject unscoped or ambiguous cursors", async (t) => {
  const history = transcript(220);
  const { read, get } = await setup(t, { live: live(history) });
  const around = (i: number, size: number) => read(page + "?around=" + encodeURIComponent(history[i].id) + "&limit=" + size);
  assert.deepEqual(await around(0, 4), { messages: history.slice(0, 4), hasMore: false });
  assert.deepEqual(await around(70, 4), { messages: history.slice(69, 73), hasMore: true });
  assert.deepEqual(await around(11, 1), { messages: [history[11]], hasMore: true });
  assert.deepEqual(await around(219, 4), { messages: history.slice(-4), hasMore: true });
  assert.deepEqual(await read(page + "?limit=0"), { messages: [], hasMore: true });
  assert.equal((await get(page + "?around=missing")).status, 404);
  assert.equal((await get("/api/threads/other/messages?limit=200")).status, 404);
  for (const query of ["before=x&around=y", "pages=2", "pages=6&before=x", "pages=0", "before=",
    "limit=-1", "limit=1.5", "before=x&before=y", "threadId=other"]) {
    assert.equal((await get(page + "?" + query)).status, 400, query);
  }
});

test("an ambiguous history fails before hydration or paging can repeat a row", async (t) => {
  const history = transcript(201);
  history[200].id = history[0].id;
  const { get } = await setup(t, { live: live(history) });
  for (const path of [snapshot, page, page + "?before=" + encodeURIComponent(history[0].id)]) {
    assert.equal((await get(path)).status, 409);
  }
});

test("live startup without configured profiles closes the adapter", async () => {
  const fixture = eventFixture();
  await assert.rejects(startBridge(fixture.open, new Map(), { live: live([]) }, async (open, root, publish) => ({
    ...await openChat(open, root, publish), profiles: [],
  })), /Live chat is unavailable/);
  assert.ok(fixture.closed);
});

test("the authenticated page owns sends, queued cancellations and stop", async (t) => {
  const { send, post, fixture, calls, read } = await setup(t, { live: live([]) });
  const first = { "x-trial-page": "tab-1" };
  const second = { "x-trial-page": "tab-2" };
  assert.deepEqual((await read("/api/instances?refresh=1")).instances, profiles);
  assert.equal((await send("active", first)).status, 200);
  fixture.send = async () => ({ runId: "fixture-2", delivery: "queued" });
  assert.equal((await send("queued", second, { deliver: "after" })).status, 200);
  fixture.stop = async () => ["queued"];
  assert.equal((await post(base + "/queue/queued", {}, second, "DELETE")).status, 200);
  assert.equal((await post(base + "/interrupt", {}, { ...first, "x-trial-message": "active" })).status, 200);
  assert.deepEqual(calls, [["send", "tab-1"], ["send", "tab-2"], ["cancel", "tab-2"], ["stop", "tab-1"]]);
  assert.equal((await send("bad", first, { requester: "tab-2" })).status, 400);
  assert.equal((await send("bad", { "x-trial-page": "a, b" })).status, 403);
  assert.equal(fixture.calls.length, 2);
});

test("only explicit scoped approval and draft operations reach live handlers", async (t) => {
  const calls: unknown[] = [];
  const handlers: BridgeOptions["handlers"] = {
    async respond(owner, decision) { calls.push([owner, decision]); return { ok: true }; },
    async recover(owner) { calls.push([owner]); return []; },
    async acknowledge(owner, ids) { calls.push([owner, ids]); return { ok: true }; },
  };
  const { get, post } = await setup(t, { live: live([]), handlers });
  const header = { "x-trial-page": "tab" };
  const answer = { behavior: "deny", requestId: "prompt", message: "declined" };
  const drafts = thread + "/drafts";
  const respond = thread + "/respond";
  assert.equal((await get(drafts)).status, 403);
  assert.equal((await get(drafts, { ...header, "x-trial": "invalid" })).status, 403);
  assert.equal((await post(respond, { ...answer, requester: "other" }, header)).status, 400);
  assert.equal((await post(drafts + "/ack", { ids: ["one"], threadId: "other" }, header)).status, 400);
  assert.equal((await post("/api/threads/other/respond", answer, header)).status, 404);
  assert.equal((await post(respond, answer, header)).status, 200);
  assert.equal((await post(base + "/respond", answer, header)).status, 200);
  assert.equal((await get(drafts, header)).status, 200);
  assert.equal((await post(drafts + "/ack", { ids: ["one"] }, header)).status, 200);
  const control = await setup(t, { handlers });
  assert.equal((await control.get(drafts, header)).status, 404);
  assert.equal((await control.post(respond, answer, header)).status, 404);
  assert.deepEqual((await control.read("/api/instances")).instances, [instance]);
  assert.deepEqual(calls, [["tab", answer], ["tab", answer], ["tab"], ["tab", ["one"]]]);
});

test("an aborted stream reloads just the current partial and keeps the same history cursor", { timeout: 5000 }, async (t) => {
  const { origin, headers, send, fixture, read } = await setup(t, { live: live(transcript(230)) });
  const tab = { "x-trial-page": "reader" };
  async function stream() {
    const controller = new AbortController();
    const response = await fetch(origin + "/api/events", { headers: { ...headers, ...tab }, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function next() {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        assert.ok(!done);
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n\n");
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return JSON.parse(frame.split("data: ")[1]);
    }
    return { next, abort: () => controller.abort() };
  }

  assert.equal((await send("active", tab)).status, 200);
  fixture.event(0, "delta", "one");
  const first = await stream();
  assert.equal((await first.next()).kind, "hello");
  assert.equal((await first.next()).event.type, "turn.started");
  assert.equal((await first.next()).event.delta, "one");
  const pending = first.next();
  first.abort();
  await assert.rejects(pending, { name: "AbortError" });
  fixture.event(0, "delta", " two");
  const state = await read(snapshot);
  const cursor = encodeURIComponent(state.bots[0].messages[0].id);
  const previous = await read(page + "?before=" + cursor);
  const second = await stream();
  assert.equal((await second.next()).cursor, state.cursor);
  assert.equal((await second.next()).event.type, "turn.started");
  assert.equal((await second.next()).event.delta, "one two");
  fixture.event(0, "done", "answer");
  assert.equal((await second.next()).message.text, "answer");
  second.abort();
  assert.deepEqual(await read(page + "?before=" + cursor), previous);
  const rows: Message[] = (await read(snapshot)).bots[0].messages;
  assert.deepEqual(rows.slice(-2).map(row => row.text), ["active", "answer"]);
});
