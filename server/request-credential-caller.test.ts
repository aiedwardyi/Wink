import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { CommsCallers } from "./comms-caller.ts";
import { createInternalRoutes } from "./internal-routes.ts";

const callers = new CommsCallers();
const bots: Record<string, { id: string; threadId: string }> = { "bot-a": { id: "bot-a", threadId: "chat-a" }, "bot-b": { id: "bot-b", threadId: "chat-b" } };

function harness() {
  const appendMessage = vi.fn((_threadId: string, message: object) => ({ id: "msg-1", ...message }));
  const routes = createInternalRoutes({
    cfg: { customKeys: { "api.saved.example": { name: "Saved", header: "x-gate-key", prefix: "Key ", key: "test-only-key" } } },
    store: { bot: (id: string) => bots[id], messagesFor: () => [], appendMessage },
    connectorThread: (botId: string, threadId: string) => (bots[botId]?.threadId === threadId ? {} : undefined),
    resolveCommsCaller: (header: string | string[] | undefined) => callers.resolve(header),
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  const post = async (botId: string, body: object) => {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = { authorization: `Bearer ${callers.token(botId, bots[botId]!.threadId)}` };
    let status = 0;
    const res = { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end() {} } as unknown as ServerResponse;
    const pending = routes.requestCredential(req, res);
    req.emit("data", JSON.stringify({ credentialId: "custom", service: { name: "Saved", host: "api.saved.example" }, replace: true, ...body }));
    req.emit("end");
    await pending;
    return status;
  };
  return { post, appendMessage };
}

describe("request_credential caller", () => {
  it("posts a card only in the token's own chat", async () => {
    const h = harness();
    expect(await h.post("bot-a", { fromBotId: "bot-b", fromThreadId: "chat-b" })).toBe(403);
    expect(h.appendMessage).not.toHaveBeenCalled();
    expect(await h.post("bot-a", { fromBotId: "bot-a", fromThreadId: "chat-a" })).toBe(201);
    expect(h.appendMessage).toHaveBeenCalledWith("chat-a", expect.anything());
  });

  it("keeps the saved name, header and prefix when replacing a custom key", async () => {
    const h = harness();
    expect(await h.post("bot-a", { fromBotId: "bot-a", fromThreadId: "chat-a" })).toBe(201);
    expect(h.appendMessage.mock.calls[0]![1]).toMatchObject({
      secret: { replace: true, service: { name: "Saved", host: "api.saved.example", header: "x-gate-key", prefix: "Key " } },
    });
  });

  it("asks for a never-saved key as a plain card", async () => {
    const h = harness();
    expect(await h.post("bot-a", { fromBotId: "bot-a", fromThreadId: "chat-a", service: { name: "New", host: "api.new.example" } })).toBe(201);
    expect(h.appendMessage.mock.calls[0]![1]).not.toHaveProperty("secret.replace");
  });
});
