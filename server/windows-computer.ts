// Windows host control: the harness owns the private Cua daemon and every
// connection to it. A bot's proxy holds only a token, and it works only while
// the hold armed for its owner-driven turn is bound to the registry's live turn;
// the desktop app starts the daemon on first need and stops it when Stop leaves
// no other turn using it.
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
    /** Resolves once the desktop app reports the daemon gone; throws when it cannot say so. */
    async stop(): Promise<void> {
      if (!port) return;
      const state = await send("wink:cua-stop", port);
      if (state.mode !== "stopped") throw new Error(state.reason ?? "the desktop app could not stop Cua Driver");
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

type Hold = {
  id: string;
  botId: string;
  threadId: string;
  /** The turn registry's id for the turn this hold belongs to, once it started. */
  turnId: string | null;
  live: boolean;
  driver: Promise<DriverConnection> | null;
  connection: DriverConnection | null;
  inflight: Set<Promise<unknown>>;
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
};
type Seat = { botId: string; threadId: string; token: string; hold: Hold | null };

const STOPPED = "This turn was stopped, so the computer is closed";
// how long Stop waits for the daemon to answer a bot's running calls while another turn still uses it
const STOP_CONFIRM_MS = 10_000;

/** Start and stop run one at a time, so a Stop never misses a daemon a start is still bringing up. */
function serialHost(host: WindowsHost) {
  let chain: Promise<unknown> = Promise.resolve();
  let up = false;
  const queue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work);
    chain = run.catch(() => {});
    return run;
  };
  return {
    ensure: () =>
      queue(() => {
        up = true;
        return host.ensure();
      }),
    stop: () =>
      queue(async () => {
        if (!up) return;
        await host.stop();
        up = false;
      }),
  };
}

export function createComputerBroker({
  host,
  gate,
  processPath,
  windowOwner,
  ownerTurn,
  liveTurn,
  connect = connectDriver,
  confirmMs = STOP_CONFIRM_MS,
}: {
  host: WindowsHost;
  gate: Pick<ReturnType<typeof createAppGate>, "ask" | "endTurn">;
  processPath: (pid: number) => Promise<string | null>;
  windowOwner: (windowId: number) => Promise<number | null>;
  /** False for a turn anyone but this PC's person asked for. */
  ownerTurn: (botId: string, threadId: string) => boolean;
  /** The turn registry's live turn on a thread. */
  liveTurn: (threadId: string) => { turnId: string; botId: string } | undefined;
  connect?: (mcp: CuaMcp) => DriverConnection;
  confirmMs?: number;
}) {
  const seats = new Map<string, Seat>();
  const byToken = new Map<string, Seat>();
  const holds = new Map<string, Hold>();
  const daemon = serialHost(host);

  function seatFor(botId: string, threadId: string): Seat {
    const key = `${botId}\0${threadId}`;
    let seat = seats.get(key);
    if (!seat) {
      seat = { botId, threadId, token: randomBytes(24).toString("hex"), hold: null };
      seats.set(key, seat);
      byToken.set(seat.token, seat);
    }
    return seat;
  }

  /** Every operation and every wait re-checks this: the hold is current and bound to the registry's live turn. */
  function alive(seat: Seat, hold: Hold): boolean {
    if (!hold.live || seat.hold !== hold) return false;
    const live = liveTurn(hold.threadId);
    return live?.turnId === hold.turnId && live.botId === hold.botId && ownerTurn(hold.botId, hold.threadId);
  }

  /** One client per hold, started once however many calls race for it. */
  function driverFor(hold: Hold): Promise<DriverConnection> {
    if (hold.connection?.closed()) {
      hold.connection = null;
      hold.driver = null;
    }
    if (hold.driver) return hold.driver;
    const pending = daemon.ensure().then((mcp) => {
      if (!hold.live) throw new Error(STOPPED);
      hold.connection = connect(mcp);
      return hold.connection;
    });
    hold.driver = pending;
    pending.catch(() => {
      if (hold.driver === pending) hold.driver = null;
    });
    return pending;
  }

  function hold(seat: Seat): Hold {
    const next: Hold = { id: randomUUID(), botId: seat.botId, threadId: seat.threadId, turnId: null, live: true, driver: null, connection: null, inflight: new Set(), call: async () => refusal("") };
    next.call = createGuard({
      askApp: (app) => (alive(seat, next) ? gate.ask({ botId: seat.botId, threadId: seat.threadId, app, label: app }, next.id) : Promise.resolve(false)),
      driver: () => driverFor(next),
      processPath,
      windowOwner,
      live: () => alive(seat, next),
    });
    holds.set(next.id, next);
    return next;
  }

  /** No new call, ask or client for this hold; open asks are denied. */
  function retire(target: Hold): void {
    if (!target.live) return;
    target.live = false;
    holds.delete(target.id);
    const seat = seats.get(`${target.botId}\0${target.threadId}`);
    if (seat?.hold === target) seat.hold = null;
    gate.endTurn(target.id);
  }

  function release(target: Hold): void {
    retire(target);
    target.connection?.close();
    target.connection = null;
    target.driver = null;
  }

  async function answered(running: Promise<unknown>[]): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), confirmMs);
    });
    try {
      return await Promise.race([Promise.allSettled(running).then(() => true), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /** The computer mount a Windows turn gets: the guard proxy and a token, never the daemon. */
    mount(botId: string, threadId: string, url: string): LocalComputerConnection {
      return windowsComputerMcp({ url, token: seatFor(botId, threadId).token });
    },
    /** A turn is about to dispatch. Whatever the seat held ends; only an owner's turn gets a new hold, which works once `started` binds it. */
    arm(botId: string, threadId: string, on: boolean): string | null {
      const seat = on ? seatFor(botId, threadId) : seats.get(`${botId}\0${threadId}`);
      if (seat?.hold) release(seat.hold);
      if (!on || !seat) return null;
      seat.hold = hold(seat);
      return seat.hold.id;
    },
    /** The registry's turn.started: the bot's fresh hold on that thread belongs to this turn and no other. */
    started(threadId: string, turnId: string): void {
      const live = liveTurn(threadId);
      if (live?.turnId !== turnId) return;
      const pending = seats.get(`${live.botId}\0${threadId}`)?.hold;
      if (pending?.live && !pending.turnId) pending.turnId = turnId;
    },
    /** A turn completed: only its own hold ends, so a late completion cannot close a newer turn. */
    end(threadId: string, turnId: string | undefined): void {
      for (const target of [...holds.values()]) if (target.threadId === threadId && target.turnId !== null && target.turnId === turnId) release(target);
    },
    /** A dispatch that failed: the hold it armed ends. */
    cancel(id: string | null): void {
      const target = id ? holds.get(id) : undefined;
      if (target) release(target);
    },
    /**
     * Stop: refuse new calls and deny open asks at once, then resolve only once nothing of this work can still act.
     * With no other turn on the daemon it is shut down; otherwise each running call must be answered by it, and
     * a daemon that does not answer is shut down too. Throws when the desktop app cannot confirm the shutdown.
     */
    async stop(threadId: string, botId?: string): Promise<void> {
      const stopped = [...holds.values()].filter((target) => target.threadId === threadId && (botId === undefined || target.botId === botId));
      for (const target of stopped) retire(target);
      const running = stopped.flatMap((target) => [...target.inflight]);
      try {
        if (holds.size === 0 || !(await answered(running))) await daemon.stop();
      } finally {
        for (const target of stopped) release(target);
      }
      await Promise.allSettled(running);
    },
    /** The proxy's tools/call. Only a mount token opens it; the boot token does not. */
    async call(authorization: string | string[] | undefined, body: { name?: unknown; arguments?: unknown }): Promise<{ status: number; body: ToolResult | { error: string } }> {
      const seat = typeof authorization === "string" && authorization.startsWith("Bearer ") ? byToken.get(authorization.slice(7)) : undefined;
      if (!seat) return { status: 401, body: { error: "unauthorized" } };
      const current = seat.hold;
      if (current?.live && !ownerTurn(seat.botId, seat.threadId)) return { status: 200, body: refusal("Only this PC's owner can have a bot use its apps") };
      if (!current || !alive(seat, current)) return { status: 200, body: refusal("No turn of yours is running, so this computer is closed") };
      const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? (body.arguments as Record<string, unknown>) : {};
      const work = current.call(String(body.name ?? ""), args).catch((error: unknown) => refusal(error instanceof Error ? error.message : String(error)));
      current.inflight.add(work);
      try {
        return { status: 200, body: await work };
      } finally {
        current.inflight.delete(work);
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
