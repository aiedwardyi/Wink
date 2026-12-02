// Windows host control: the harness owns the private Cua daemon and every
// connection to it. A bot's proxy holds only a token that works while its own
// owner-driven turn runs; the desktop app starts the daemon on first need and
// stops it when Stop leaves no other turn using it.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

import type { createAppGate } from "./computer-apps.ts";
import { scrubbedEnv } from "./config.ts";
import { createGuard, refusal, type CuaDriver, type ToolResult } from "./cua-guard.ts";
export { COMPUTER_CALL_ROUTE } from "./cua-guard.ts";
import { CUA_TOOLS_VERSION } from "./cua-tools.ts";
import type { LocalComputerConnection } from "./local-computer.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

export type CuaHostMessage = { type: "wink:cua-start" | "wink:cua-stop"; id: string };
type CuaState = { mode: string; reason?: string; mcpCommand?: string; mcpArgs?: string[]; mcpEnv?: Record<string, string> };
export type CuaMcp = { command: string; args: string[]; env: Record<string, string> };

const HOST_TIMEOUT_MS = 30_000;

export function createWindowsHost(port: { postMessage(message: CuaHostMessage): void } | undefined) {
  const waits = new Map<string, (state: CuaState) => void>();
  function send(type: CuaHostMessage["type"], post: { postMessage(message: CuaHostMessage): void }): Promise<CuaState> {
    const id = randomUUID();
    return new Promise<CuaState>((resolve) => {
      const timer = setTimeout(() => {
        waits.delete(id);
        resolve({ mode: "unavailable", reason: "the desktop app did not answer about Cua Driver in time" });
      }, HOST_TIMEOUT_MS);
      waits.set(id, (next) => {
        clearTimeout(timer);
        resolve(next);
      });
      post.postMessage({ type, id });
    });
  }
  return {
    attached: port !== undefined,
    handleMessage(message: unknown): boolean {
      const reply = message as { type?: unknown; id?: unknown; connection?: CuaState } | null;
      if (reply?.type !== "wink:cua-state" || typeof reply.id !== "string") return false;
      waits.get(reply.id)?.(reply.connection ?? { mode: "unavailable" });
      waits.delete(reply.id);
      return true;
    },
    async ensure(): Promise<CuaMcp> {
      if (!port) throw new Error("Computer use on Windows needs the Wink desktop app");
      const state = await send("wink:cua-start", port);
      if (state.mode !== "embedded" || !state.mcpCommand) throw new Error(state.reason ?? "Cua Driver is not available");
      return { command: state.mcpCommand, args: state.mcpArgs ?? [], env: state.mcpEnv ?? {} };
    },
    /** Resolves once the desktop app reports the daemon gone. */
    async stop(): Promise<void> {
      if (port) await send("wink:cua-stop", port);
    },
  };
}

export type WindowsHost = Pick<ReturnType<typeof createWindowsHost>, "ensure" | "stop">;
export type DriverConnection = CuaDriver & { closed: () => boolean; close: () => void };

/** One MCP client to the daemon; close kills it, so calls still waiting on it end. */
export function connectDriver(mcp: CuaMcp, start: (mcp: CuaMcp) => ChildProcessWithoutNullStreams = (next) => spawn(next.command, next.args, { env: scrubbedEnv({ ...process.env, ...next.env }), windowsHide: true })): DriverConnection {
  const child = start(mcp);
  const waits = new Map<number, (message: { result?: ToolResult; error?: { message: string } }) => void>();
  let next = 1;
  let closed = false;
  const end = () => {
    closed = true;
    for (const wait of waits.values()) wait({ error: { message: "Cua Driver stopped" } });
    waits.clear();
  };
  child.on("exit", end);
  child.on("error", end);
  child.stdin.on("error", end);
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
    if (!closed) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  });
  return {
    closed: () => closed,
    close: () => {
      end();
      child.kill();
    },
    async call(name, args) {
      await ready;
      const reply = await request("tools/call", { name, arguments: args });
      return reply.result ?? refusal(reply.error?.message ?? "Cua Driver did not answer");
    },
  };
}

type Grant = {
  botId: string;
  threadId: string;
  token: string;
  armed: boolean;
  driver: DriverConnection | null;
  inflight: Set<Promise<unknown>>;
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
};

export function createComputerBroker({
  host,
  gate,
  processPath,
  exePath,
  ownerTurn,
  connect = connectDriver,
}: {
  host: WindowsHost;
  gate: Pick<ReturnType<typeof createAppGate>, "ask" | "endTurn">;
  processPath: (pid: number) => Promise<string | null>;
  exePath: (path: string) => string | null;
  /** False for a turn anyone but this PC's person asked for. */
  ownerTurn: (botId: string, threadId: string) => boolean;
  connect?: (mcp: CuaMcp) => DriverConnection;
}) {
  const byToken = new Map<string, Grant>();
  const byTurn = new Map<string, Grant>();
  let hostUp = false;

  function grantFor(botId: string, threadId: string): Grant {
    const key = `${botId}\0${threadId}`;
    const existing = byTurn.get(key);
    if (existing) return existing;
    const grant: Grant = { botId, threadId, token: randomBytes(24).toString("hex"), armed: false, driver: null, inflight: new Set(), call: async () => refusal("") };
    grant.call = createGuard({
      askApp: (app) => gate.ask({ botId, threadId, app, label: app }),
      driver: async () => {
        if (grant.driver && !grant.driver.closed()) return grant.driver;
        const mcp = await host.ensure();
        hostUp = true;
        if (!grant.armed) throw new Error("This turn was stopped, so the computer is closed");
        grant.driver = connect(mcp);
        return grant.driver;
      },
      processPath,
      exePath,
      live: () => grant.armed,
    });
    byTurn.set(key, grant);
    byToken.set(grant.token, grant);
    return grant;
  }

  return {
    /** The computer mount a Windows turn gets: the guard proxy and a token, never the daemon. */
    mount(botId: string, threadId: string, url: string): LocalComputerConnection {
      return windowsComputerMcp({ url, token: grantFor(botId, threadId).token });
    },
    /** A turn starts: its bot may use the computer only when this PC's person asked for it. */
    arm(botId: string, threadId: string, on: boolean): void {
      const grant = on ? grantFor(botId, threadId) : byTurn.get(`${botId}\0${threadId}`);
      if (grant) grant.armed = on;
    },
    /** A turn ended on its own: nothing more runs until the next owner turn. */
    end(threadId: string): void {
      for (const grant of byTurn.values()) {
        if (grant.threadId !== threadId) continue;
        grant.armed = false;
        gate.endTurn(grant.botId, threadId);
      }
    },
    /** Stop: refuse new calls, deny open asks, cut the connection, stop the daemon unless another turn holds it, then wait for what was running. */
    async stop(threadId: string, botId?: string): Promise<void> {
      const stopped = [...byTurn.values()].filter((grant) => grant.threadId === threadId && (botId === undefined || grant.botId === botId));
      const running = stopped.flatMap((grant) => [...grant.inflight]);
      for (const grant of stopped) {
        grant.armed = false;
        gate.endTurn(grant.botId, threadId);
        grant.driver?.close();
        grant.driver = null;
      }
      if (hostUp && ![...byTurn.values()].some((grant) => grant.armed)) {
        hostUp = false;
        await host.stop();
      }
      await Promise.allSettled(running);
    },
    /** The proxy's tools/call. Only a mount token opens it; the boot token does not. */
    async call(authorization: string | string[] | undefined, body: { name?: unknown; arguments?: unknown }): Promise<{ status: number; body: ToolResult | { error: string } }> {
      const grant = typeof authorization === "string" && authorization.startsWith("Bearer ") ? byToken.get(authorization.slice(7)) : undefined;
      if (!grant) return { status: 401, body: { error: "unauthorized" } };
      if (!grant.armed) return { status: 200, body: refusal("No turn of yours is running, so this computer is closed") };
      if (!ownerTurn(grant.botId, grant.threadId)) return { status: 200, body: refusal("Only this PC's owner can have a bot use its apps") };
      const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? (body.arguments as Record<string, unknown>) : {};
      const work = grant.call(String(body.name ?? ""), args).catch((error: unknown) => refusal(error instanceof Error ? error.message : String(error)));
      grant.inflight.add(work);
      try {
        return { status: 200, body: await work };
      } finally {
        grant.inflight.delete(work);
      }
    },
    caller(authorization: string | string[] | undefined): boolean {
      return typeof authorization === "string" && authorization.startsWith("Bearer ") && byToken.has(authorization.slice(7));
    },
  };
}

export function windowsComputerMcp({ url, token }: { url: string; token: string }): LocalComputerConnection {
  return {
    command: process.execPath,
    args: [SPAWNED_PROXIES.cuaGuard],
    env: { ELECTRON_RUN_AS_NODE: "1", OMB_CUA_URL: url, OMB_CUA_TOKEN: token },
    platform: "win32",
    scope: "local-computer",
  };
}
