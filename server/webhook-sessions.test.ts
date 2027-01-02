import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { rootForStart } from "./comms-root.ts";
import type { ProviderAdapter, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import { settleMail, unreadMail } from "./mail.ts";
import { createPaneOwners, webhookPane } from "./pane-owners.ts";
import { Store, type Message } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { webhookSession, WebhookSessions } from "./webhook-sessions.ts";
import { holdOtherNotes, webhookWake } from "./webhook-work.ts";

function harness(botId = "bot", threadId = "chat", room = threadId) {
  const bus = new WebhookSessions(() => {});
  const credentials = webhookSession(botId, threadId, room, { role: "webhook" });
  const header = "Bearer " + credentials.token;
  const sendTurn = vi.fn(async (_input: SendTurnInput) => ({ turnId: "hook" }));
  const respond = vi.fn(async () => "rejected" as const);
  const adapter: ProviderAdapter = {
    provider: "claude", capabilities: { sessionModelSwitch: "unsupported" }, stopAll: async () => {},
    sendTurn, respondToRequest: respond, hasSession: () => false, interruptTurn: vi.fn(),
    onEvent: () => () => {}, hasWebhookBackgroundWork: () => true,
  };
  bus.attach([{
    adapter, instanceId: "fixture", driverKind: "claude", enabled: true, displayName: "fixture",
    models: { default: "test", options: [] }, snapshot: async () => ({ state: "available" }), dispose: async () => {},
  }]);
  const base = { provider: "claude", eventId: "event", threadId: credentials.key, turnId: "hook", createdAt: new Date().toISOString() } as const;
  const input = { threadId: "chat", text: "run", resumeCursor: "owner", approval: "auto" } as const;
  return { bus, credentials, adapter, sendTurn, respond, input, base, header };
}

it("keeps a helper's permissions, replies and credentials separate until its process exits", async () => {
  const { bus, adapter, credentials, sendTurn, respond, input, base, header } = harness();
  const owner = bus.callers.token("bot", "chat");
  const events: RuntimeEvent[] = [];
  bus.subscribe(event => events.push(event));
  bus.backgroundReply = vi.fn();
  bus.backgroundSettled = vi.fn();
  await bus.send(adapter, input, credentials);
  expect(sendTurn.mock.calls[0]![0]).toMatchObject({ threadId: credentials.key, hosted: true, webhook: true, attended: false, resumeCursor: undefined });
  expect(credentials.token).not.toBe(owner);
  turnRegistry.start("hook", { botId: "bot", threadId: "chat", owner: "peer", depth: 1 });
  try {
    bus.publish({ ...base, type: "session.started", sessionId: "helper" });
    bus.publish({ ...base, type: "turn.completed", ok: true });
    turnRegistry.settle("hook");
    turnRegistry.start("owner", { botId: "bot", threadId: "chat", owner: "user", attended: true, depth: 0 });
    expect(bus.callers.resolve(header)).toMatchObject({ webhook: true, backgroundKey: credentials.key });
    expect(turnRegistry.get(credentials.key)?.depth).toBe(1);
    bus.publish({ ...base, type: "request.opened", requestType: "permission", requestId: "late", tool: "Bash", summary: "outside" });
    expect(events.at(-1)).toMatchObject({ threadId: "chat", webhook: true, background: true, unattended: true });
    await adapter.respondToRequest("chat", "late", { behavior: "deny" });
    expect(respond).toHaveBeenCalledWith(credentials.key, "late", { behavior: "deny" });
    bus.publish({ ...base, type: "item.completed", itemType: "assistant_text", text: "done" });
    expect(bus.backgroundReply).toHaveBeenCalledWith("chat", "bot", "done");
    bus.publish({ ...base, type: "session.exited" });
    expect(bus.backgroundSettled).toHaveBeenCalledExactlyOnceWith("chat", credentials.key, true);
    expect(events.map(e => e.type)).toEqual(["turn.completed", "request.opened"]);
    expect(bus.callers.resolve(header)).toBeUndefined();
    expect(turnRegistry.get(credentials.key)).toBeUndefined();
    expect(turnRegistry.current("chat")?.turnId).toBe("owner");
    expect(bus.callers.resolve("Bearer " + owner)).toEqual({ botId: "bot", threadId: "chat" });
  } finally {
    for (const id of ["hook", "owner", credentials.key]) turnRegistry.settle(id);
  }
});

it("runs beside another bot in its own place, acts on the group's chat, and goes on there in the background", async () => {
  const { bus, adapter, credentials, respond, input, base, header } = harness("bot", "beside", "chat");
  const events: RuntimeEvent[] = [];
  bus.subscribe(event => events.push(event));
  bus.backgroundReply = vi.fn();
  bus.backgroundSettled = vi.fn();
  await bus.send(adapter, input, credentials);
  const chat = "Bearer " + credentials.roomToken;
  expect(bus.callers.resolve(header)).toMatchObject({ threadId: "beside", webhook: true });
  expect(bus.callers.resolve(chat)).toMatchObject({ botId: "bot", threadId: "chat", webhook: true });
  bus.publish({ ...base, type: "request.opened", requestType: "permission", requestId: "early", tool: "Bash", summary: "outside" });
  expect(events.at(-1)).toMatchObject({ requestId: "early", threadId: "beside" });
  bus.publish({ ...base, type: "turn.completed", ok: true });
  expect(events.at(-1)).toMatchObject({ type: "turn.completed", threadId: "beside" });
  await adapter.respondToRequest("beside", "early", { behavior: "deny" });
  expect(respond).toHaveBeenCalledWith(credentials.key, "early", { behavior: "deny" });
  expect(bus.callers.resolve(header)).toMatchObject({ threadId: "chat" });
  bus.publish({ ...base, type: "item.completed", itemType: "assistant_text", text: "done" });
  expect(bus.backgroundReply).toHaveBeenCalledExactlyOnceWith("chat", "bot", "done");
  bus.publish({ ...base, type: "request.opened", requestType: "permission", requestId: "late", tool: "Bash", summary: "outside" });
  expect(events.at(-1)).toMatchObject({ threadId: "chat", webhook: true, background: true });
  await adapter.respondToRequest("chat", "late", { behavior: "deny" });
  expect(respond).toHaveBeenCalledWith(credentials.key, "late", { behavior: "deny" });
  bus.publish({ ...base, type: "session.exited" });
  expect(bus.backgroundSettled).toHaveBeenCalledExactlyOnceWith("chat", credentials.key, true);
  for (const token of [header, chat]) expect(bus.callers.resolve(token)).toBeUndefined();
});

it.each([false, true])("refuses bot creation from a webhook at depth zero (background: %s)", async (background) => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const { id: botId, threadId } = store.createBot();
  const { bus, adapter, credentials, input, base, header } = harness(botId, threadId);
  await bus.send(adapter, { ...input, threadId }, credentials);
  turnRegistry.start("hook", { botId, threadId, owner: "user", depth: 0 });
  try {
    if (background) {
      bus.publish({ ...base, type: "turn.completed", ok: true });
      turnRegistry.settle("hook");
      turnRegistry.start("owner", { botId, threadId, owner: "user", attended: true, depth: 0 });
    }
    const deps: Partial<Parameters<typeof createInternalRoutes>[0]> = {
      store, MAX_COMMS_DEPTH: 4, connectorThread: (id, thread) => store.conversationForBot(id, thread),
      resolveCommsCaller: bus.callers.resolve.bind(bus.callers),
      createdBotSelection: selection => ({ ok: true, selection }),
    };
    const routes = createInternalRoutes(deps as Parameters<typeof createInternalRoutes>[0]);
    const count = store.bots.length;
    const req = new IncomingMessage(new Socket());
    req.headers = { authorization: header };
    const res = new ServerResponse(req);
    vi.spyOn(res, "end").mockReturnValue(res);
    const pending = routes.createBot(req, res);
    req.emit("data", JSON.stringify({ name: randomUUID(), role: "Reviewer", instructions: "Check the draft." }));
    req.emit("end");
    await pending;
    expect(res.statusCode).toBe(403);
    expect(store.bots).toHaveLength(count);
  } finally {
    for (const id of ["hook", "owner", credentials.key]) turnRegistry.settle(id);
  }
});

it("never acts for the owner's running turn from a webhook's background call", async () => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const { id: botId, threadId } = store.createBot();
  const { bus, adapter, credentials, input, base, header } = harness(botId, threadId);
  await bus.send(adapter, { ...input, threadId }, credentials);
  turnRegistry.start("hook", { botId, threadId, owner: "user", depth: 0 });
  try {
    bus.publish({ ...base, type: "turn.completed", ok: true });
    turnRegistry.settle("hook");
    turnRegistry.start("owner", { botId, threadId, owner: "user", attended: true, depth: 0, asOwner: true, typed: true });
    const create = vi.fn(() => ({ id: "wake", nextRunAt: Date.now() + 120_000 }));
    // SAFETY: a wake only creates its routine.
    const routines = { create, listRoutines: () => [] } as unknown as Parameters<typeof createInternalRoutes>[0]["routines"];
    const deps: Partial<Parameters<typeof createInternalRoutes>[0]> = {
      store, routines, readOnlyTurn: () => false, connectorThread: (id, thread) => store.conversationForBot(id, thread),
      resolveCommsCaller: bus.callers.resolve.bind(bus.callers),
    };
    const routes = createInternalRoutes(deps as Parameters<typeof createInternalRoutes>[0]);
    const call = async (route: "showImage" | "wake", authorization: string, body: object) => {
      const req = new IncomingMessage(new Socket());
      req.headers = { authorization };
      const res = new ServerResponse(req);
      vi.spyOn(res, "end").mockReturnValue(res);
      const pending = routes[route](req, res);
      req.emit("data", JSON.stringify({ fromBotId: botId, fromThreadId: threadId, ...body }));
      req.emit("end");
      await pending;
      return res.statusCode;
    };
    const picture = { path: join(import.meta.dirname, "..", "build", "icon.iconset", "icon_16x16.png") };
    const owner = "Bearer " + bus.callers.token(botId, threadId);
    expect(await call("showImage", owner, picture)).toBe(201);
    expect.soft(await call("showImage", header, picture)).toBe(403);
    const wake = { at: new Date(Date.now() + 120_000).toISOString(), note: "look again" };
    for (const [authorization, asOwner] of [[owner, true], [header, undefined]] as const) {
      expect(await call("wake", authorization, wake)).toBe(200);
      expect.soft(create).toHaveBeenLastCalledWith(expect.anything(), undefined, expect.objectContaining({ asOwner }));
    }
  } finally {
    for (const id of ["hook", "owner", credentials.key]) turnRegistry.settle(id);
  }
});

it("settles an inline answer with the background helper while the owner is still working", async () => {
  const store = new Store(() => ({ instanceId: "claude", model: "fake" }));
  const { id: botId, threadId } = store.createBot();
  const target = store.createBot();
  const { bus, adapter, credentials, input, base, header } = harness(botId, threadId);
  bus.backgroundSettled = (thread, turn, ok) => settleMail(store, thread, turn, ok);
  await bus.send(adapter, { ...input, threadId }, credentials);
  const rootId = rootForStart(threadId, { kind: "scheduled", fireKey: credentials.key });
  turnRegistry.start("hook", { botId, threadId, owner: "user", depth: 0, rootId });
  try {
    bus.publish({ ...base, type: "turn.completed", ok: true });
    turnRegistry.settle("hook");
    turnRegistry.start("owner", { botId, threadId, owner: "user", attended: true, depth: 0 });
    const commsBus = { store, broadcast: vi.fn() };
    const deps: Partial<Parameters<typeof createInternalRoutes>[0]> = {
      store, commsBus, approvalBus: commsBus, MAX_COMMS_DEPTH: 1, readOnlyTurn: () => false,
      connectorThread: (id, thread) => store.conversationForBot(id, thread),
      resolveCommsCaller: bus.callers.resolve.bind(bus.callers),
      askBotAndWait: async () => ({ replied: true, text: "answer" }),
    };
    // SAFETY: the inline ask uses only the supplied route dependencies.
    const routes = createInternalRoutes(deps as Parameters<typeof createInternalRoutes>[0]);
    const req = new IncomingMessage(new Socket());
    req.headers = { authorization: header };
    const res = new ServerResponse(req);
    const end = vi.spyOn(res, "end").mockReturnValue(res);
    const pending = routes.askBot(req, res);
    req.emit("data", JSON.stringify({ toBotId: target.id, message: "work" }));
    req.emit("end");
    await pending;
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ text: "answer", replied: true });
    const answer = () => store.messagesFor(threadId).find(row => row.comm?.peer === "reply");
    expect.soft(answer()?.comm?.read).toMatchObject({ state: "handed", turnId: credentials.key });
    adapter.hasWebhookBackgroundWork = () => false;
    bus.publish({ ...base, type: "turn.completed", ok: true });
    expect(unreadMail(store, threadId)).toEqual([]);
    expect(answer()?.comm?.read).toMatchObject({ state: "read", turnId: credentials.key });
    expect(turnRegistry.current(threadId)?.turnId).toBe("owner");
  } finally {
    for (const id of ["hook", "owner", credentials.key]) turnRegistry.settle(id);
  }
});

it("drops a failed launch's credential", async () => {
  const { bus, adapter, credentials, sendTurn, input, header } = harness();
  sendTurn.mockRejectedValueOnce(new Error("failed to start"));
  await expect(bus.send(adapter, input, credentials)).rejects.toThrow("failed to start");
  expect(bus.callers.resolve(header)).toBeUndefined();
});

it("recovers pane ownership and delivers mixed notes in separate wakes", () => {
  const selection = () => ({ instanceId: "claude", model: "fixture" });
  const store = new Store(selection);
  const { id: botId, threadId } = store.createBot();
  const owners = createPaneOwners({
    caller: token => ({ botId, threadId, webhook: token === "hook" ? true : undefined }),
    resolve: () => ({ instanceId: "claude", driverKind: "claude" }),
    room: id => id,
  });
  const paneId = randomUUID();
  owners.claim({ mode: "pane", caller: "hook", opening: true, botId, paneId });
  owners.settled(threadId);
  const recovered = randomUUID();
  owners.claim({ mode: "pane", recoveredFrom: paneId, botId, paneId: recovered });
  const own = randomUUID();
  owners.claim({ mode: "pane", caller: "owner", opening: true, botId, paneId: own });
  expect(webhookPane(botId, recovered)).toBe(true);
  expect(webhookPane(botId, own)).toBe(false);
  const note = (pane: string): Message => store.appendMessage(threadId, {
    role: "bot", kind: "note", workerSessionId: pane, text: "done", ...(webhookPane(botId, pane) && { webhook: true }),
  });
  const saved = note(recovered);
  const latest = note(own);
  const rows = new Store(selection).activePath(threadId);
  expect(webhookWake(rows.toReversed())).toBe(false);
  const skip = new Set<string>();
  const held = holdOtherNotes(rows, {}, skip, false);
  expect(held).toEqual([saved.id]);
  expect(skip.has(latest.id)).toBe(false);
  expect(webhookWake(rows.toReversed(), { paneNotesDeliveredId: latest.id, paneNotesPendingIds: held })).toBe(true);
});
