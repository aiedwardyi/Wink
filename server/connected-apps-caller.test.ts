import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

import { CommsCallers } from "./comms-caller.ts";
import * as composio from "./composio.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import type { Message } from "./store.ts";

const callers = new CommsCallers();
const bots: Record<string, { id: string; threadId: string; composio?: boolean }> = {
  on: { id: "on", threadId: "chat-on" },
  off: { id: "off", threadId: "chat-off", composio: false },
};

async function call(authorization: string, readOnly = false) {
  vi.spyOn(composio, "configured").mockReturnValue(true);
  const relay = vi.spyOn(composio, "relayMcp").mockResolvedValue({
    status: 200, contentType: "application/json", bytes: new TextEncoder().encode("{}"),
  } as Awaited<ReturnType<typeof composio.relayMcp>>);
  relay.mockClear();
  const routes = createInternalRoutes({
    cfg: {},
    store: { bot: (id: string) => bots[id] },
    connectorThread: (botId: string, threadId: string) => bots[botId]?.threadId === threadId ? { bot: bots[botId] } : undefined,
    readOnlyTurn: () => readOnly,
    resolveCommsCaller: (header: string | string[] | undefined) => callers.resolve(header),
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  const req = new EventEmitter() as IncomingMessage;
  req.headers = { authorization };
  let status = 0;
  const res = { writeHead(code: number) { status = code; }, getHeader() {}, setHeader() {}, end() {} } as unknown as ServerResponse;
  const pending = routes.connectorMcp(req, res);
  req.emit("data", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  req.emit("end");
  await pending;
  return { status, relayed: relay.mock.calls.length };
}
const tokenOf = (id: string) => `Bearer ${callers.token(id, bots[id]!.threadId)}`;

afterEach(() => { vi.restoreAllMocks(); });

it("reaches connected apps only for a bot that has them on, and never in a read-only turn", async () => {
  expect(await call(tokenOf("on"))).toEqual({ status: 200, relayed: 1 });
  expect(await call(tokenOf("off"))).toEqual({ status: 409, relayed: 0 });
  expect(await call(tokenOf("on"), true)).toEqual({ status: 403, relayed: 0 });
  expect(await call(`Bearer ${callers.token("on", "another-chat")}`)).toEqual({ status: 403, relayed: 0 });
});

it("keeps on an app card that a guest's turn asked for it", async () => {
  vi.spyOn(composio, "configured").mockReturnValue(true);
  vi.spyOn(composio, "connectionStatus").mockResolvedValue({});
  vi.spyOn(composio, "toolkitCard").mockResolvedValue({ label: "Gmail", blurb: "" } as Awaited<ReturnType<typeof composio.toolkitCard>>);
  const rows: Message[] = [];
  const routes = createInternalRoutes({
    cfg: {},
    CONNECTOR_SLUG: /^[a-z]+$/,
    maybeResumeConnectors: () => false,
    store: { messagesFor: () => rows, appendMessage: (_thread: string, row: Message) => { rows.push(row); return row; } },
    connectorThread: () => ({ bot: bots.on }),
    resolveCommsCaller: (header: string | string[] | undefined) => callers.resolve(header),
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  for (const role of ["guest", "webhookGuest", "member", "owner"] as const) {
    const req = new EventEmitter() as IncomingMessage;
    req.headers = { authorization: `Bearer ${callers.token("on", "chat-on", { role, room: "chat-on" })}` };
    const pending = routes.connectorRequest(req, { writeHead() {}, getHeader() {}, setHeader() {}, end() {} } as unknown as ServerResponse);
    req.emit("data", JSON.stringify({ botId: "on", threadId: "chat-on", resumeKey: `resume-${role}`, slugs: ["gmail"] }));
    req.emit("end");
    await pending;
  }
  expect(rows.map((row) => row.guestJob)).toEqual([true, true, undefined, undefined]);
});
