import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { createInternalRoutes } from "./internal-routes.ts";
import { Store } from "./store.ts";
import { turnRegistry } from "./turn-registry.ts";

afterEach(() => {
  turnRegistry.settle("sender");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("creates a teammate with just a name from an ordinary owner turn", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "sample" }));
  const bot = store.createBot({ name: "Alice", autoApprove: true }, { seedMessages: false });
  store.setActivity(bot.id, "working", bot.threadId);
  turnRegistry.start("sender", { botId: bot.id, threadId: bot.threadId, owner: "user", typed: true, depth: 0 });
  const deps = {
    store, MAX_COMMS_DEPTH: 4, readOnlyTurn: () => false,
    connectorThread: store.conversationForBot.bind(store),
    createdBotSelection: () => ({ ok: true, selection: bot.modelSelection }),
  };
  const route = createInternalRoutes(deps as unknown as Parameters<typeof createInternalRoutes>[0]).createBot;
  const direct = async (args: object) => {
    const body = { fromBotId: bot.id, fromThreadId: bot.threadId, ...args };
    const req = Readable.from([JSON.stringify(body)]) as IncomingMessage;
    let status = 0, text = "";
    const res = { writeHead(code: number) { status = code; }, end(value: string) { text = value; } } as unknown as ServerResponse;
    await route(req, res);
    return { status, data: JSON.parse(text) };
  };
  vi.stubEnv("OMB_BOT_ID", bot.id);
  vi.stubEnv("OMB_THREAD_ID", bot.threadId);
  vi.stubEnv("OMB_COMMS_TOKEN", "fixture");
  vi.stubEnv("OMB_HARNESS_URL", "https://fake.invalid");
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    const { data, status } = await direct(JSON.parse(String(init.body)));
    return Response.json(data, { status });
  });
  const { handle } = await import("./drivers/agents-proxy.ts");
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await handle({ id: 1, method: "tools/call", params: { name: "create_bot", arguments: { name: "Maple" } } });
  const result = JSON.parse(String(out.mock.calls[0]![0])).result;
  out.mockRestore();
  const empty = await direct({ name: "Cedar" });
  expect((await direct({ name: "Pine", role: "Editor", instructions: "Edit drafts" })).status).toBe(201);
  expect({ result, empty }).toMatchObject({ result: { isError: false }, empty: { status: 201 } });
});
