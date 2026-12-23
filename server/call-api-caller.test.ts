import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CommsCallers } from "./comms-caller.ts";
import { createInternalRoutes } from "./internal-routes.ts";

const callers = new CommsCallers();
const bots: Record<string, { id: string; threadId: string }> = { "bot-a": { id: "bot-a", threadId: "chat-a" }, "bot-b": { id: "bot-b", threadId: "chat-b" } };

function harness(readOnly = false, roots: string[] = []) {
  const fetchSpy = vi.fn<typeof fetch>(async () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }));
  vi.stubGlobal("fetch", fetchSpy);
  const routes = createInternalRoutes({
    cfg: { xai: { key: "test-key" } },
    store: { bot: (id: string) => bots[id] },
    connectorThread: (botId: string, threadId: string) => (bots[botId]?.threadId === threadId ? {} : undefined),
    botOutputRoots: () => roots,
    readOnlyTurn: () => readOnly,
    resolveCommsCaller: (header: string | string[] | undefined) => callers.resolve(header),
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  const post = async (authorization: string | undefined, body: object) => {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = authorization ? { authorization } : {};
    let status = 0;
    let out = "";
    const res = { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end(value: string) { out = value; } } as unknown as ServerResponse;
    const pending = routes.callKeyApi(req, res);
    req.emit("data", JSON.stringify({ credentialId: "xaiApiKey", method: "GET", url: "https://api.x.ai/v1/models", ...body }));
    req.emit("end");
    await pending;
    return { status, body: JSON.parse(out) as { error?: string; status?: number } };
  };
  return { post, fetchSpy };
}

const tokenOf = (botId: string) => `Bearer ${callers.token(botId, bots[botId]!.threadId)}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("call_api caller", () => {
  it("passes the file through only inside the caller's output folders", async () => {
    const input = { fromBotId: "bot-a", fromThreadId: "chat-a", method: "POST", file: { path: import.meta.filename } };
    const denied = harness();
    expect((await denied.post(tokenOf("bot-a"), input)).status).toBe(403);
    expect(denied.fetchSpy).not.toHaveBeenCalled();
    const allowed = harness(false, [import.meta.dirname]);
    expect((await allowed.post(tokenOf("bot-a"), input)).status).toBe(200);
    expect(allowed.fetchSpy.mock.calls[0]![1]!.body).toBeInstanceOf(Blob);
  });

  it("explains invalid file requests before sending", async () => {
    const h = harness();
    const input = { fromBotId: "bot-a", fromThreadId: "chat-a", file: { path: "code.zip" } };
    for (const [extra, message] of [[{}, "GET"], [{ file: {} }, "path"], [{ form: {} }, "only one"]] as const) {
      const result = await h.post(tokenOf("bot-a"), { ...input, ...extra });
      expect(result.status).toBe(400);
      expect(result.body.error).toContain(message);
    }
    expect(h.fetchSpy).not.toHaveBeenCalled();
  });

  it("spends the key for the bot its token belongs to", async () => {
    const h = harness();
    const result = await h.post(tokenOf("bot-a"), { fromBotId: "bot-a", fromThreadId: "chat-a" });
    expect(result).toMatchObject({ status: 200, body: { status: 200 } });
    expect(h.fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses a token naming another bot or thread", async () => {
    const h = harness();
    expect((await h.post(tokenOf("bot-a"), { fromBotId: "bot-b", fromThreadId: "chat-b" })).status).toBe(403);
    expect((await h.post(tokenOf("bot-a"), { fromBotId: "bot-a", fromThreadId: "chat-b" })).status).toBe(403);
    expect(h.fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a request without a bot token", async () => {
    const h = harness();
    expect((await h.post(undefined, { fromBotId: "bot-a", fromThreadId: "chat-a" })).status).toBe(403);
    expect((await h.post("Bearer not-a-bot-token", { fromBotId: "bot-a", fromThreadId: "chat-a" })).status).toBe(403);
    expect(h.fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a read-only turn", async () => {
    const h = harness(true);
    const result = await h.post(tokenOf("bot-a"), { fromBotId: "bot-a", fromThreadId: "chat-a" });
    expect(result.status).toBe(403);
    expect(result.body.error).toContain("your owner has to share you with everyone here first, or, if you are shared, switch you from Ask to Auto.");
    expect(h.fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a URL outside the credential's own hosts", async () => {
    const h = harness();
    const result = await h.post(tokenOf("bot-a"), { fromBotId: "bot-a", fromThreadId: "chat-a", url: "https://example.com/v1" });
    expect(result.status).toBe(403);
    expect(h.fetchSpy).not.toHaveBeenCalled();
  });
});
