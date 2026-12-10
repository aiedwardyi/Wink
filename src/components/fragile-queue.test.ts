// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, vi } from "vitest";
import { Readable } from "node:stream";

import { deferred, expectBehavior, fragile } from "../../server/testing/fragile.ts";
import { createBotChatRoutes } from "../../server/bot-chat-routes.ts";
import { modelPickPatch } from "../../server/pending-model.ts";
import { SendSequencer } from "../../server/send-idempotency.ts";
import { _resetSteerQueue, drainSteeredMessages } from "../../server/steer-queue.ts";
import { Store } from "../../server/store.ts";
import { failedComposerSends, getDraft, unconfirmedSends } from "@/lib/drafts";
import { StoreProvider, useStore, type Bot } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-q", threadId: "thread-q", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: true, activity: "working",
  modelSelection: { instanceId: "waits", model: "m" },
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  _resetSteerQueue();
});

async function mount(current: Bot, request?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") {
      return Response.json({ bots: [current], groups: [], computerControl: {} });
    }
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "waits", capabilities: {} }] });
    const response = request?.(path, init);
    if (response) return response;
    if (init?.method !== "POST") return Response.json({ error: "not in this test" }, { status: 404 });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    posts.push({ path, body });
    if (path === `/api/bots/${bot.id}/messages`) {
      return Response.json({ ok: true, queued: true, queueId: `q-${body.text}`, threadId: bot.threadId }, { status: 202 });
    }
    if (path === `/api/bots/${bot.id}/interrupt`) return Response.json({ ok: true, returned: [] });
    return Response.json({ ok: true });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Composer, { bot: store.state.bots[0] ?? current });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(1));
  const box = host.querySelector("textarea")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = async (value: string) => {
    await type(value);
    await act(async () =>
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
  };
  const stop = () => act(async () => host.querySelector<HTMLElement>('button[aria-label="Stop this turn"]')!.click());
  const frame = (data: Record<string, unknown>) =>
    act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(data), lastEventId: "" }));
  return { box, host, posts, send, stop, frame, store: () => store };
}


fragile("A2 recovers a queued send when the Stop response is lost", async () => {
  const text = "Please review the estimate";
  const response = deferred<Response>();
  let stopping = false;
  const ui = await mount(bot, (url) => {
    if (!url.endsWith("/interrupt")) return;
    stopping = true;
    return response.promise;
  });
  await ui.send(text);
  await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toHaveLength(1));
  const [send] = ui.store().state.pendingQueued[bot.threadId];
  await ui.stop();
  expect(stopping).toBe(true);
  await ui.frame({ kind: "queue.cancelled", botId: bot.id, sends: [{ threadId: bot.threadId, queueId: send.queueId, sendId: send.sendId, text }] });
  await act(async () => response.reject(new TypeError("Failed to fetch")));

  const id = "bot:" + bot.id + ":" + bot.threadId;
  const draft = [ui.box.value, getDraft(localStorage, id)].includes(text) ? 1 : 0;
  const failed = failedComposerSends(id).filter((item) => item.text === text).length;
  const unconfirmed = unconfirmedSends().filter((entry) => entry.draftId === id && entry.send.text === text).length;
  expect(ui.posts.filter((post) => post.path.endsWith("/messages"))).toHaveLength(1);
  expectBehavior("A2", { copies: draft + failed, unconfirmed, queued: ui.store().state.pendingQueued[bot.threadId]?.length ?? 0 },
    { copies: 1, unconfirmed: 0, queued: 0 }, { copies: 0, unconfirmed: 0, queued: 0 });
});

fragile("B4 keeps Stop available when new work starts after a successful Stop", async () => {
  const ui = await mount(bot);
  await ui.stop();
  expect(ui.posts.filter((post) => post.path.endsWith("/interrupt"))).toHaveLength(1);
  await ui.frame({ kind: "bot", bot: { ...bot, busy: true, activity: "working" } });
  expectBehavior("B4", {
    busy: ui.store().state.bots[0].busy,
    stop: Boolean(ui.host.querySelector('button[aria-label="Stop this turn"]')),
  }, { busy: true, stop: true }, { busy: false, stop: false });
});

fragile("G1 Switch sends all five queued lines once and in order", async () => {
  const old = { instanceId: "muse", model: "muse-1.3" };
  const next = { instanceId: "claude", model: "opus-5.5" };
  const server = new Store(() => old);
  const work = server.createBot();
  const { id, threadId } = work;
  server.setActivity(id, "working");
  const noop = () => {};
  const delivered: string[][] = [];
  const drain = () => drainSteeredMessages(server, (_id, _thread, _prompt, message) => {
    delivered.push([work.modelSelection.model, message!.text!]);
    server.setActivity(id, "working");
  });
  const routes = createBotChatRoutes({
    cfg: {}, store: server,
    registry: { get: () => ({ adapter: { capabilities: { queueing: false }, interruptTurn: async () => {} } }) },
    threadSyncGate: { enabled: false }, sendSequencer: new SendSequencer(), ensureChatLatency: noop, markChatLatency: noop,
    pullSyncedThread: noop, noteTalked: noop, noteSendLocale: noop, resolveReplyTarget: noop,
    botHasActiveTurn: () => Boolean(work.busy), busyResumeThreads: new Set(), drainQueuedSends: drain,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetBot: noop }, broadcast: noop,
    bumpTurnEpoch: () => 1, markThreadInterrupted: noop, flushInterruptedTask: noop,
    releaseInterruptedBot: () => server.setActivity(id, "idle"), closeOpenApprovals: noop,
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  const ui = await mount({ ...bot, id, threadId, modelSelection: old }, (path, init) => {
    if (init?.method !== "POST") return;
    const name = path === `/api/bots/${id}/messages` ? "send" : path === `/api/bots/${id}/interrupt` ? "interrupt" : undefined;
    if (!name) return;
    const req = Readable.from(init.body ? [String(init.body)] : []);
    let status = 0;
    let result = "";
    const res = { writeHead: (code: number) => { status = code; }, end: (raw: string) => { result = raw; } };
    return routes[name](req as never, res as never, ["", id] as never).then(() => new Response(result, {
      status, headers: { "content-type": "application/json" },
    }));
  });
  const lines = ["Check Blackwell", "Wrong model", "One more thing", "Please continue", "This is the next reply"];
  for (const line of lines) await ui.send(line);
  await vi.waitFor(() => expect(ui.store().state.pendingQueued[threadId]).toHaveLength(lines.length));
  server.patchBot(id, modelPickPatch(work, next));
  const switched = deferred<void>();
  await act(async () => ui.store().dispatch({ type: "interrupt", botId: id, switchThreadId: threadId, onSettled: () => switched.resolve() }));
  await switched.promise;
  for (const _line of lines) {
    server.setActivity(id, "idle");
    drain();
  }
  const failed = failedComposerSends(`bot:${id}:${threadId}`).map((send) => send.text);
  expectBehavior("G1", { draft: ui.box.value, failed, delivered },
    { draft: "", failed: [], delivered: lines.map((line) => [next.model, line]) },
    { draft: lines[0], failed: lines.slice(1), delivered: [] });
});
