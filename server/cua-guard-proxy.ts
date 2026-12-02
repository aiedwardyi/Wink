// cua-guard-proxy: the stdio MCP server a Windows turn mounts as "computer".
// It lists Cua's tools without starting anything, then per call: refuse what is
// not background-only, ask the harness for the app, start the daemon on first
// need and forward. stdout is the MCP channel; never console.log here.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import { CUA_TOOLS, CUA_TOOLS_VERSION } from "./cua-tools.ts";
import { appKey, createGuard, refusal, type ToolResult } from "./cua-guard.ts";
import type { CuaMcp } from "./windows-computer.ts";

const BASE = process.env.OMB_CUA_URL ?? "";
const TOKEN = process.env.OMB_CUA_TOKEN ?? "";
const BOT_ID = process.env.OMB_BOT_ID ?? "";
const THREAD_ID = process.env.OMB_THREAD_ID ?? "";

async function harness<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `harness ${response.status}`);
  return data;
}

function connect(mcp: CuaMcp) {
  const child: ChildProcessWithoutNullStreams = spawn(mcp.command, mcp.args, { env: { ...process.env, ...mcp.env }, windowsHide: true });
  const waits = new Map<number, (message: { result?: ToolResult; error?: { message: string } }) => void>();
  let next = 1;
  let closed = false;
  child.on("exit", () => {
    closed = true;
    for (const wait of waits.values()) wait({ error: { message: "Cua Driver stopped" } });
    waits.clear();
  });
  child.on("error", () => child.emit("exit"));
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const message = JSON.parse(line);
      waits.get(message.id)?.(message);
      waits.delete(message.id);
    } catch {}
  });
  const request = (method: string, params: unknown) =>
    new Promise<{ result?: ToolResult; error?: { message: string } }>((resolve) => {
      if (closed) return resolve({ error: { message: "Cua Driver stopped" } });
      const id = next++;
      waits.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const ready = request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wink", version: CUA_TOOLS_VERSION } }).then(() => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  });
  return {
    closed: () => closed,
    close: () => child.stdin.end(),
    async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      await ready;
      const reply = await request("tools/call", { name, arguments: args });
      return reply.result ?? refusal(reply.error?.message ?? "Cua Driver did not answer");
    },
  };
}

let driver: ReturnType<typeof connect> | null = null;

const call = createGuard({
  askApp: async (app, label) => (await harness<{ allowed: boolean }>("/api/internal/computer-app", { botId: BOT_ID, threadId: THREAD_ID, app, label })).allowed === true,
  driver: async () => {
    if (!driver || driver.closed()) driver = connect(await harness<CuaMcp>("/api/internal/computer-host", {}));
    return driver;
  },
  appForPid: async (pid) => {
    const out = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const image = /^"([^"]+)","(\d+)"/m.exec(out.stdout ?? "");
    return image && Number(image[2]) === pid ? appKey(image[1]!) : null;
  },
});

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
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: CUA_TOOLS } });
  if (method === "tools/call") {
    try {
      return send({ jsonrpc: "2.0", id, result: await call(String(params?.name ?? ""), params?.arguments ?? {}) });
    } catch (error) {
      return send({ jsonrpc: "2.0", id, result: refusal(error instanceof Error ? error.message : String(error)) });
    }
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
});
process.stdin.on("end", () => {
  driver?.close();
  process.exit(0);
});
