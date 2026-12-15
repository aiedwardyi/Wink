import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserContextOptions, Page, Route, WebSocketRoute } from "playwright";
import type { InstanceInfo, ModelSelection } from "../../../src/state/store-types.ts";
import type { withChat } from "../chat/browser.ts";
import type { openT3 } from "../runtime.mjs";
import { historyScope, nativeHistory } from "./native-history.ts";
import { withShared } from "./shared.ts";

const origin = "http://127.0.0.1:5090";
const threadId = "trial:1";
const path = "/api/orchestration/threads/trial%3A1/history";
const model = { instanceId: "trial-engine", model: "local-1" };
const live: { selection: ModelSelection; instances: InstanceInfo[] } = {
  selection: { ...model, effort: "high" },
  instances: [{
    instanceId: model.instanceId, driverKind: "test", displayName: "Test",
    snapshot: { state: "available" }, models: { default: model.model, options: [{ id: model.model, label: "One" }] },
    capabilities: { effortLevels: ["low", "high"] },
  }],
};
const options = { live, onDelta() {} };
const row = { sourceThreadId: threadId, sourceItemId: "item-1", item: { threadId, text: "Earlier" } };
const last = { snapshotSequence: 9, hasMoreHistory: false, nextCursor: null, items: [row] };

function harness() {
  const toServer: string[] = [];
  const toPage: string[] = [];
  let received: (data: string) => void;
  let http: (route: Route) => Promise<void>;
  let socket: (route: WebSocketRoute) => void;
  const server = {
    readyState: WebSocket.OPEN, close() {}, send: (data: string) => toServer.push(data),
    onmessage: (_event: { data: string }) => {},
  };
  const context = {
    route(_: string, handler: typeof http) { http = handler; },
    routeWebSocket(_: string, handler: typeof socket) { socket = handler; },
    newPage: async () => ({ setDefaultTimeout() {} }),
    closed: false,
    async close() { context.closed = true; },
  };
  const browser = {
    newContext: async (settings: BrowserContextOptions) => {
      assert.equal(settings.serviceWorkers, "block");
      assert.deepEqual(settings.permissions, []);
      assert.equal(settings.acceptDownloads, false);
      return context;
    },
  };
  const wink = { context: () => ({ browser: () => browser }) } as unknown as Page;
  const chat: typeof withChat = async (open, drive, input) => {
    assert.equal(input, options);
    const runtime = await open({ root: "synthetic", onEvent() {} });
    try {
      await drive(async () => wink, async () => {});
    } finally {
      await runtime.close();
    }
  };
  const runtime = {
    send: async () => assert.fail(), stop: async () => assert.fail(),
    closed: false,
    async close() { runtime.closed = true; },
    inner: {
      origin, threadId, rpc: () => server as unknown as WebSocket,
      session: async () => ({ authenticated: true, permissions: ["orchestration:read", "orchestration:operate"],
        nodeOnly: "private" }),
      history: nativeHistory(origin, () => ({ authorization: "synthetic" })),
    },
  };
  const openRuntime: typeof openT3 = async input => {
    assert.equal(input.root, "synthetic");
    assert.equal(input.browser, true);
    return runtime;
  };
  function connect() {
    socket({
      url: () => "ws://127.0.0.1:5090/ws?orchestrationProtocol=2&ackWindow=4",
      onClose() {}, onMessage(handler: typeof received) { received = handler; },
      send: (data: string) => toPage.push(data), close: async () => {},
    } as unknown as WebSocketRoute);
  }
  const send = (id: string, tag: string, payload: object) => received(JSON.stringify({ _tag: "Request", id, tag, payload }));
  async function request(url: string, navigation = false, method = "GET") {
    let result: unknown;
    await http({
      request: () => ({ url: () => url, isNavigationRequest: () => navigation, method: () => method }),
      abort: () => { result = "blocked"; },
      continue: () => { result = "continue"; },
      fulfill: (response: unknown) => { result = response; },
    } as unknown as Route);
    return result;
  }
  return { chat, openRuntime, runtime, request, connect, send, context, server, toPage, toServer };
}

test("the shared host serves only its own issued history and deferred work cursors", async t => {
  const h = harness();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    if (input === origin + "/.well-known/t3/environment") {
      return Response.json({ environmentId: "lab", serverVersion: "0.1.16" });
    }
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, origin + path);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "synthetic");
    assert.equal(headers.get("x-t3-orchestration-protocol"), "2");
    assert.ok(!url.searchParams.has("compactIds"));
    calls.push(url.search);
    const cursor = url.searchParams.get("cursor");
    if (cursor === "older") return Response.json({ ...last, hasMoreHistory: true, nextCursor: "oldest" });
    if (cursor === "work") return Response.json({ ...last, hasMoreHistory: true, nextCursor: "more-work" });
    return Response.json(last);
  });
  await withShared({
    chatOptions: options, openRuntime: h.openRuntime,
    async mountInner({ host }) {
      assert.deepEqual(Object.keys(host).sort(), ["environmentId", "origin", "url"]);
      assert.ok(Object.isFrozen(host));
    },
    async drive({ host }) {
      const get = (query: string) => h.request(origin + path + "?" + query);
      const response = (json: object) => ({ json, headers: { "cache-control": "no-store" } });
      assert.equal(await h.request(host.url, true), "continue");
      const session = await h.request(origin + "/api/auth/session");
      assert.deepEqual(JSON.parse(JSON.stringify(session)), response({
        authenticated: true, permissions: ["orchestration:read", "orchestration:operate"],
      }));
      assert.equal(await h.request(origin + "/api/auth/session?extra"), "blocked");
      for (const url of [origin + "/lab/other", origin + "/settings", host.url + "?extra", host.url + "#other",
        origin + "/assets/x.js", origin + path + "?cursor=older", origin + "/api/auth/session"]) {
        assert.equal(await h.request(url, true), "blocked");
      }
      assert.equal(await get("cursor=older"), "blocked");
      h.connect();
      h.send("1", "orchestration.subscribeThread", {
        threadId, acceptCompactIds: true, acceptBoundedSnapshot: true, acceptDeferredWork: true, acceptTextDeltas: true,
      });
      assert.deepEqual(JSON.parse(h.toServer[0]).payload, {
        threadId, acceptCompactIds: false, acceptBoundedSnapshot: true, acceptDeferredWork: true, acceptTextDeltas: true,
      });
      const anchor = { ...row, item: { threadId, deferredWork: { cursor: "work" } } };
      const snapshot = { kind: "snapshot", historyCursor: "older", hasMoreHistory: true,
        projection: { thread: { id: threadId }, visibleTurnItems: [anchor] } };
      h.server.onmessage({ data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [snapshot] }) });
      assert.equal(h.toPage.length, 1);
      for (const query of ["cursor=other", "cursor=older&cursor=older", "cursor=oldest", "cursor=older&compactIds=2",
        "cursor=older&threadId=other", "cursor=older&wsTicket=x", "cursor=work", "cursor=work&view=work&throughEntryId=x"]) {
        assert.equal(await get(query), "blocked");
      }
      for (const url of [origin + path.replace("trial%3A1", "other"), origin + path.replace("%3A", "%253A"),
        "http://127.0.0.1:5091" + path, origin.replace("//", "//x@") + path]) {
        assert.equal(await h.request(url + "?cursor=older"), "blocked");
      }
      assert.equal(await h.request(origin + path + "?cursor=older", false, "POST"), "blocked");
      assert.deepEqual(calls, []);
      const flags = "&dedupeBodies=1&compactIds=1&compactItemBodies=1";
      assert.deepEqual(await get("cursor=older" + flags + "&deferWork=1&deferTurns=1"),
        response({ ...last, hasMoreHistory: true, nextCursor: "oldest" }));
      assert.deepEqual(await get("cursor=oldest"), response(last));
      const work = "&view=work&throughEntryId=item-1" + flags;
      assert.deepEqual(await get("cursor=work" + work), response({ ...last, hasMoreHistory: true, nextCursor: "more-work" }));
      assert.equal(await get("cursor=more-work"), "blocked");
      assert.equal(await get("cursor=more-work&view=work&throughEntryId=other"), "blocked");
      assert.deepEqual(await get("cursor=more-work" + work), response(last));
      assert.equal(calls.length, 4);
      const change = { type: "thread.model-selection.set", commandId: "switch", threadId,
        modelSelection: { ...model, options: [{ id: "effort", value: "low" }] } };
      h.send("2", "orchestration.dispatchCommand", change);
      assert.deepEqual(JSON.parse(h.toServer[1]).payload, change);
      for (const modelSelection of [{ instanceId: "codex", model: "gpt-5.4" }, { ...model, model: "other" },
        { ...model, options: { effort: "max" } }, { ...model, options: { effort: "low", reasoningEffort: "high" } }]) {
        h.send("3", "orchestration.dispatchCommand", { ...change, modelSelection });
        assert.equal(JSON.parse(h.toPage.at(-1)!).exit._tag, "Failure");
      }
      assert.equal(h.toServer.length, 2);
      const message = { type: "message.dispatch", threadId, commandId: "send", messageId: "m", text: "Next",
        modelSelection: { ...model, options: { effort: "high" } }, attachments: [],
        dispatchMode: { type: "start_immediately" } };
      h.send("4", "orchestration.dispatchCommand", message);
      assert.deepEqual(JSON.parse(h.toServer[2]).payload, message);
      h.send("5", "orchestration.dispatchCommand", {
        ...message, modelSelection: { ...model, options: { effort: "medium" } },
      });
      assert.equal(h.toServer.length, 3);
    },
  }, h.chat);
  assert.ok(h.context.closed && h.runtime.closed);
});

test("history keeps tool data and hides links to other helper chats", async () => {
  const output = { threadId: "printed", sourceThreadId: "source", childThreadId: "helper" };
  const page = { ...last, items: [{ ...row, item: { threadId, output: [output] } }],
    subagents: [{ threadId, childThreadId: "helper" }, { threadId, childThreadId: threadId }] };
  const scope = historyScope(threadId, async () => structuredClone(page));
  scope.remember("older", []);
  assert.deepEqual(await scope.page(new URL(path + "?cursor=older", origin)), {
    ...page, items: [{ ...row, item: { threadId, output: [{ ...output, childThreadId: null }] } }],
    subagents: [{ threadId, childThreadId: null }, page.subagents[1]],
  });
});

test("a malformed page or a failed authorization never returns a partial page", async () => {
  const url = new URL(path + "?cursor=older", origin);
  for (const page of [
    { ...last, items: [{ ...row, sourceThreadId: "other" }] },
    { ...last, items: [{ ...row, threadId: "other" }] },
    { ...last, messages: [{ threadId, sourceThreadId: "other" }] },
    { ...last, items: [{ ...row, item: { threadId: "other" } }] },
    { ...last, messages: [{ threadId: "other" }] },
    { ...last, subagents: [{ threadId: "other" }] },
    { ...last, idTable: ["other"] }, { ...last, threads: [{ id: "other" }] },
    { ...last, hasMoreHistory: true, nextCursor: "older" },
  ]) {
    const scope = historyScope(threadId, async () => page);
    scope.remember("older", []);
    await assert.rejects(scope.page(url));
  }
  const closed = historyScope(threadId, nativeHistory(origin, () => { throw new Error("Closed"); }));
  closed.remember("older", []);
  await assert.rejects(closed.page(url), /Closed/);
});

test("a missing live factory, selection or browser grant fails closed", async () => {
  const h = harness();
  const input = { chatOptions: options, async mountInner() {}, async drive() {} };
  await assert.rejects(withShared(input, h.chat), /needs a runtime/);
  const invalid = { ...options, live: { ...live, selection: { ...model, model: "other" } } };
  await assert.rejects(withShared({ ...input, chatOptions: invalid, openRuntime: h.openRuntime }, h.chat), /initial/);
  await assert.rejects(withShared({ ...input, openRuntime: async () => ({ ...h.runtime, inner: undefined }) },
    h.chat), /Missing native thread access/);
  assert.ok(h.runtime.closed);
  h.runtime.closed = false;
  h.runtime.inner.session = async () => ({ authenticated: false, permissions: [], nodeOnly: "private" });
  await assert.rejects(withShared({ ...input, openRuntime: h.openRuntime }, h.chat), /dedicated chat/);
  assert.ok(h.runtime.closed);
});
