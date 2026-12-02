// cua-guard-proxy: the stdio MCP server a Windows turn mounts as "computer".
// It lists Cua's tools without starting anything and hands each call to the
// harness, which owns the daemon. stdout is the MCP channel; never console.log here.
import { createInterface } from "node:readline";

import { CUA_TOOLS_VERSION } from "./cua-tools.ts";
import { COMPUTER_CALL_ROUTE, COMPUTER_TOOLS, refusal, type ToolResult } from "./cua-guard.ts";

const BASE = process.env.OMB_CUA_URL ?? "";
const TOKEN = process.env.OMB_CUA_TOKEN ?? "";

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await fetch(`${BASE}${COMPUTER_CALL_ROUTE}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name, arguments: args }),
  });
  const data = (await response.json().catch(() => ({}))) as ToolResult & { error?: string };
  return response.ok ? data : refusal(data.error ?? `harness ${response.status}`);
}

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string } };
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "wink-computer", version: CUA_TOOLS_VERSION } } });
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: COMPUTER_TOOLS } });
  if (method === "tools/call") {
    try {
      return send({ jsonrpc: "2.0", id, result: await call(String(params?.name ?? ""), params?.arguments ?? {}) });
    } catch (error) {
      return send({ jsonrpc: "2.0", id, result: refusal(error instanceof Error ? error.message : String(error)) });
    }
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
});
process.stdin.on("end", () => process.exit(0));
