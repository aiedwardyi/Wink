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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  _resetSteerQueue();
});

async function mount(current: Bot, request?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const requests: Array<{ path: string; method: string; body?: BodyInit | null }> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    requests.push({ path, method: init?.method ?? "GET", body: init?.body });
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
  return { box, host, posts, requests, type, send, stop, frame, store: () => store };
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

async function switchWithWaitingLines(idOfCase: string, typed = "") {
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
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, broadcast: noop,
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
  if (typed) await ui.type(typed);
  server.patchBot(id, modelPickPatch(work, next));
  const switched = deferred<void>();
  await act(async () => ui.store().dispatch({ type: "interrupt", botId: id, switchThreadId: threadId, onSettled: () => switched.resolve() }));
  await switched.promise;
  for (const _line of lines) {
    server.setActivity(id, "idle");
    drain();
  }
  const failed = failedComposerSends(`bot:${id}:${threadId}`).map((send) => send.text);
  expectBehavior(idOfCase, { draft: ui.box.value, failed, delivered },
    { draft: [...lines, ...(typed ? [typed] : [])].join("\n\n"), failed: [], delivered: [] },
    { draft: typed ? `${lines[0]}\n\n${typed}` : lines[0], failed: lines.slice(1), delivered: [] });
}

fragile("G1 Switch puts all five waiting lines back in the box", async () => {
  await switchWithWaitingLines("G1");
});

fragile("G1b Switch puts the typed line after all five waiting lines", async () => {
  await switchWithWaitingLines("G1b", "I am still typing");
});

fragile("K13a Stop interrupts immediately while the first Send is posting", async () => {
  const receipt = deferred<Response>();
  const ui = await mount({ ...bot, busy: false, activity: "idle" }, (path) => {
    if (path.endsWith("/messages")) return receipt.promise;
    if (path.includes("/queue/")) return Response.json({ cancelled: true });
  });
  await ui.send("First send");
  await ui.stop();
  expect(ui.requests.filter(({ path }) => path.endsWith("/interrupt"))).toEqual([
    expect.objectContaining({ path: `/api/bots/${bot.id}/interrupt`, method: "POST" }),
  ]);
  await act(async () => receipt.resolve(Response.json({ ok: true, cancelled: true, threadId: bot.threadId })));
  expect(ui.store().state.error).toBeNull();
});

fragile("K13b approval Cancel posts Stop without a reply target", async () => {
  const ui = await mount({ ...bot, messages: [{
    id: "approval", role: "bot", kind: "options", at: 1,
    card: { title: "Approval needed", subtitle: "Run the build", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash" },
  }] });
  const actions = ui.host.querySelector<HTMLElement>("[data-pending-approval]")!;
  const cancel = [...actions.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Cancel turn")!;
  expect(cancel).toBeDefined();
  await act(async () => cancel.click());
  expect(ui.requests.filter(({ path }) => path.endsWith("/interrupt"))).toEqual([
    { path: `/api/bots/${bot.id}/interrupt`, method: "POST", body: undefined },
  ]);
});

fragile("K14a plain Stop restores the first line ahead of typing and lists the rest", async () => {
  const lines = ["First line", "Second line", "Third line"];
  const ui = await mount(bot, (path) => {
    if (!path.endsWith("/interrupt")) return;
    return Response.json({ ok: true, returned: ui.posts.map(({ body }) => ({
      threadId: bot.threadId, queueId: `q-${body.text}`, sendId: body.sendId, text: body.text,
    })) });
  });
  for (const line of lines) await ui.send(line);
  await vi.waitFor(() => expect(ui.store().state.pendingQueued[bot.threadId]).toHaveLength(lines.length));
  await ui.type("  Still typing");
  await ui.stop();
  expect(ui.box.value).toBe("First line\n\n  Still typing");
  expect(failedComposerSends(`bot:${bot.id}:${bot.threadId}`).map(({ text }) => text)).toEqual(lines.slice(1));
  for (const line of lines.slice(1)) expect(ui.host.textContent).toContain(`Not sent: “${line}”`);
  expect(ui.store().state.pendingQueued[bot.threadId]).toBeUndefined();
});

fragile("K20 Stop releases its hold after ten seconds without an end frame", async () => {
  const ui = await mount(bot);
  vi.useFakeTimers();
  await ui.stop();
  await ui.frame({ kind: "bot", bot });
  await act(async () => vi.advanceTimersByTimeAsync(9_999));
  expect(ui.store().state.stoppingBots[bot.id]).toBeDefined();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(ui.store().state.stoppingBots[bot.id]).toBeUndefined();
  expect(ui.host.querySelector('button[aria-label="Stop this turn"]')).not.toBeNull();
});

fragile("K24a ordinary Send makes just one request", async () => {
  const ui = await mount({ ...bot, busy: false, activity: "idle" }, (path, init) => {
    if (!path.endsWith("/messages")) return;
    const { text, sendId } = JSON.parse(String(init?.body));
    return Response.json({ ok: true, threadId: bot.threadId, message: { id: "sent", role: "user", kind: "text", text, sendId, at: 1 } }, { status: 202 });
  });
  const from = ui.requests.length;
  await ui.send("Ordinary send");
  expect(ui.requests.slice(from).map(({ path, method }) => [method, path])).toEqual([["POST", `/api/bots/${bot.id}/messages`]]);
  expect(ui.store().state.bots[0].messages).toContainEqual(expect.objectContaining({ text: "Ordinary send" }));
});
