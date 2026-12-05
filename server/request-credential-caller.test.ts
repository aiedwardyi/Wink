import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { CommsCallers } from "./comms-caller.ts";
import { createInternalRoutes } from "./internal-routes.ts";

const callers = new CommsCallers();
const bots: Record<string, { id: string; threadId: string }> = { "bot-a": { id: "bot-a", threadId: "chat-a" }, "bot-b": { id: "bot-b", threadId: "chat-b" } };

function harness(rows: object[] = []) {
  const appendMessage = vi.fn((_threadId: string, message: object) => ({ id: "msg-1", ...message }));
  const patchRow = vi.fn();
  const routes = createInternalRoutes({
    cfg: { customKeys: { "api.saved.example": { name: "Saved", header: "x-gate-key", prefix: "Key ", key: "test-only-key" } } },
    store: { bot: (id: string) => bots[id], messagesFor: () => rows, appendMessage, patchRow },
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
  return { post, appendMessage, patchRow };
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

  it("keeps the open box when its replacement can't be posted", async () => {
    const h = harness([{ id: "open-box", role: "bot", kind: "secret", secret: { target: "xaiApiKey", label: "xAI API Key", requestKey: "r1" } }]);
    h.appendMessage.mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(h.post("bot-a", { fromBotId: "bot-a", fromThreadId: "chat-a", credentialId: "xaiApiKey", service: undefined, replace: undefined })).rejects.toThrow("disk full");
    expect(h.patchRow).not.toHaveBeenCalled();
  });

  it("retires the open box only once its replacement is posted", async () => {
    const h = harness([{ id: "open-box", role: "bot", kind: "secret", secret: { target: "xaiApiKey", label: "xAI API Key", requestKey: "r1" } }]);
    expect(await h.post("bot-a", { fromBotId: "bot-a", fromThreadId: "chat-a", credentialId: "xaiApiKey", service: undefined, replace: undefined })).toBe(201);
    expect(h.patchRow).toHaveBeenCalledWith("chat-a", "open-box", { secret: expect.objectContaining({ retired: true }) });
    expect(h.appendMessage.mock.invocationCallOrder[0]).toBeLessThan(h.patchRow.mock.invocationCallOrder[0]!);
  });

  it("asks for a never-saved key as a plain card", async () => {
    const h = harness();
    expect(await h.post("bot-a", { fromBotId: "bot-a", fromThreadId: "chat-a", service: { name: "New", host: "api.new.example" } })).toBe(201);
    expect(h.appendMessage.mock.calls[0]![1]).not.toHaveProperty("secret.replace");
  });
});
