import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

import type { ProviderAdapter, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { createPaneOwners, webhookPane } from "./pane-owners.ts";
import { Store, type Message } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";
import { webhookSession, WebhookSessions } from "./webhook-sessions.ts";
import { holdOtherNotes, webhookWake } from "./webhook-work.ts";

function harness() {
  const bus = new WebhookSessions(() => {});
  const credentials = webhookSession("bot", "chat");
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
    expect(events.map(e => e.type)).toEqual(["turn.completed", "request.opened"]);
    expect(bus.callers.resolve(header)).toBeUndefined();
    expect(turnRegistry.get(credentials.key)).toBeUndefined();
    expect(turnRegistry.current("chat")?.turnId).toBe("owner");
    expect(bus.callers.resolve("Bearer " + owner)).toEqual({ botId: "bot", threadId: "chat" });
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
  expect(webhookWake(rows)).toBe(false);
  const skip = new Set<string>();
  const held = holdOtherNotes(rows, {}, skip, false);
  expect(held).toEqual([saved.id]);
  expect(skip.has(latest.id)).toBe(false);
  expect(webhookWake(rows, { paneNotesDeliveredId: latest.id, paneNotesPendingIds: held })).toBe(true);
});
