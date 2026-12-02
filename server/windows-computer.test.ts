import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import { createAppGate, type AppAsk } from "./computer-apps.ts";
import type { ToolResult } from "./cua-guard.ts";
import { shouldMountWindowsHost } from "./local-routing.ts";
import { createComputerBroker, createWindowsHost, type CuaHostMessage, type DriverConnection } from "./windows-computer.ts";
import { createProcessPaths, desktopExe } from "./windows-process.ts";

const NOTEPAD = "C:\\Apps\\notepad.exe";
const PAINT = "C:\\Apps\\paint.exe";
const ok: ToolResult = { content: [{ type: "text", text: "ok" }] };

function broker({ owner = () => true }: { owner?: (botId: string, threadId: string) => boolean } = {}) {
  const log: string[] = [];
  const asks: AppAsk[] = [];
  const gate = createAppGate({ remembered: () => [], remember: () => {}, asked: (ask) => asks.push(ask) });
  let finishStop = () => {};
  const host = {
    ensure: vi.fn(async () => {
      log.push("host:start");
      return { command: "cua-driver.exe", args: ["mcp"], env: {} };
    }),
    stop: vi.fn(() => {
      log.push("stop-ipc");
      return new Promise<void>((resolve) => {
        finishStop = () => {
          log.push("stop-ack");
          resolve();
        };
      });
    }),
  };
  const connections: (DriverConnection & { bot: string })[] = [];
  const hold = new Map<string, () => void>();
  const computer = createComputerBroker({
    host,
    gate,
    processPath: async (pid) => ({ 100: NOTEPAD, 200: PAINT })[pid] ?? null,
    exePath: (path) => path,
    ownerTurn: owner,
    connect: () => {
      let closed = false;
      const waits = new Set<(result: ToolResult) => void>();
      const connection = {
        bot: "",
        closed: () => closed,
        close: () => {
          closed = true;
          log.push("connection:closed");
          for (const wait of waits) wait({ content: [{ type: "text", text: "Cua Driver stopped" }], isError: true });
        },
        call: (name: string, args: Record<string, unknown>) =>
          new Promise<ToolResult>((resolve) => {
            log.push(`driver:${name}`);
            if (args.text !== "slow") return resolve(ok);
            waits.add(resolve);
            hold.set(name, () => resolve(ok));
          }),
      };
      connections.push(connection);
      return connection;
    },
  });
  const url = "http://127.0.0.1:1";
  const token = (botId: string, threadId: string) => `Bearer ${computer.mount(botId, threadId, url).env.OMB_CUA_TOKEN}`;
  const answer = (decision: "allow" | "once" | "deny") => gate.answer(asks.at(-1)!.id, decision);
  return { computer, gate, asks, host, log, connections, token, answer, finishStop: () => finishStop(), hold };
}

const typing = (text = "hi") => ({ name: "type_text", arguments: { pid: 100, window_id: 1, text } });
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true));

describe("Windows host control wiring", () => {
  it("starts the daemon only through the desktop app, and Stop waits for it to be gone", async () => {
    const sent: CuaHostMessage[] = [];
    const host = createWindowsHost({ postMessage: (message) => sent.push(message) });
    expect(sent).toEqual([]);
    const ready = host.ensure();
    expect(sent).toEqual([{ type: "wink:cua-start", id: expect.any(String) }]);
    host.handleMessage({ type: "wink:cua-state", id: sent[0]!.id, connection: { mode: "embedded", mcpCommand: "cua-driver.exe", mcpArgs: ["mcp"], mcpEnv: {} } });
    expect(await ready).toEqual({ command: "cua-driver.exe", args: ["mcp"], env: {} });
    let stopped = false;
    const stop = host.stop().then(() => (stopped = true));
    expect(sent[1]).toEqual({ type: "wink:cua-stop", id: expect.any(String) });
    await Promise.resolve();
    expect(stopped).toBe(false);
    host.handleMessage({ type: "wink:cua-state", id: sent[1]!.id, connection: { mode: "unavailable", reason: "stopped" } });
    await stop;
    expect(stopped).toBe(true);
  });

  it("fails a computer call cleanly without the desktop app", async () => {
    await expect(createWindowsHost(undefined).ensure()).rejects.toThrow("desktop app");
    await expect(createWindowsHost(undefined).stop()).resolves.toBeUndefined();
  });

  it("mounts the guard proxy with a mount token only, and only for the owner's turns", () => {
    const { computer } = broker();
    const mount = computer.mount("b", "th", "http://127.0.0.1:1");
    expect(mount.args[0]).toMatch(/cua-guard-proxy\.(ts|js)$/);
    expect(mount.scope).toBe("local-computer");
    expect(Object.keys(mount.env).sort()).toEqual(["ELECTRON_RUN_AS_NODE", "OMB_CUA_TOKEN", "OMB_CUA_URL"]);
    expect(computer.mount("b", "th", "x").env.OMB_CUA_TOKEN).toBe(mount.env.OMB_CUA_TOKEN);
    expect(computer.mount("b2", "th", "x").env.OMB_CUA_TOKEN).not.toBe(mount.env.OMB_CUA_TOKEN);
    expect(shouldMountWindowsHost({ requested: undefined, hostPlatform: "win32", providerSupportsLocal: true, guest: false, desktopApp: true })).toBe(true);
    expect(shouldMountWindowsHost({ requested: "local", hostPlatform: "win32", providerSupportsLocal: true, guest: false, desktopApp: true })).toBe(true);
    for (const requested of [undefined, "local"] as const) {
      expect(shouldMountWindowsHost({ requested, hostPlatform: "win32", providerSupportsLocal: true, guest: true, desktopApp: true })).toBe(false);
    }
    for (const requested of ["off", "vm", "cloud"] as const) {
      expect(shouldMountWindowsHost({ requested, hostPlatform: "win32", providerSupportsLocal: true, guest: false, desktopApp: true })).toBe(false);
    }
    expect(shouldMountWindowsHost({ requested: undefined, hostPlatform: "win32", providerSupportsLocal: false, guest: false, desktopApp: true })).toBe(false);
    expect(shouldMountWindowsHost({ requested: "local", hostPlatform: "darwin", providerSupportsLocal: true, guest: false, desktopApp: true })).toBe(false);
    expect(shouldMountWindowsHost({ requested: "local", hostPlatform: "win32", providerSupportsLocal: true, guest: false, desktopApp: false })).toBe(false);
  });

  it("refuses a call with no active turn, the boot token, or another bot's identity", async () => {
    const { computer, token, log, asks, answer } = broker();
    expect((await computer.call(undefined, typing())).status).toBe(401);
    expect((await computer.call("Bearer boot-token", typing())).status).toBe(401);
    const a = token("bot-a", "t1");
    const b = token("bot-b", "t2");
    const idle = await computer.call(a, typing());
    expect(idle.body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("No turn") }] });
    computer.arm("bot-a", "t1", true);
    expect((await computer.call(b, { ...typing(), botId: "bot-a", threadId: "t1" } as never)).body).toMatchObject({ isError: true });
    expect(asks).toEqual([]);
    const allowed = computer.call(a, typing());
    await until(() => asks.length === 1);
    expect(asks[0]).toMatchObject({ botId: "bot-a", threadId: "t1", app: NOTEPAD.toLowerCase() });
    answer("once");
    expect((await allowed).body).toEqual(ok);
    computer.end("t1");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(log.filter((line) => line.startsWith("driver:"))).toEqual(["driver:type_text"]);
  });

  it("keeps a teammate's room turn off this PC's apps even in a session an owner turn mounted", async () => {
    let guest = false;
    const { computer, token, log, asks } = broker({ owner: () => !guest });
    const a = token("bot-a", "room");
    computer.arm("bot-a", "room", true);
    guest = true;
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("owner") }] });
    guest = false;
    computer.arm("bot-a", "room", false);
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(asks).toEqual([]);
    expect(log).toEqual([]);
  });

  it("Stop after a completion during the interrupt still stops the daemon, and a late answer is refused", async () => {
    const { computer, token, log, asks, answer, gate, finishStop } = broker();
    const a = token("bot-a", "t1");
    computer.arm("bot-a", "t1", true);
    const first = computer.call(a, typing());
    await until(() => asks.length === 1);
    answer("once");
    await first;
    const waiting = computer.call(a, { name: "type_text", arguments: { pid: 200, window_id: 2, text: "x" } });
    await until(() => asks.length === 2);
    computer.end("t1");
    let acked = false;
    const stop = computer.stop("t1", "bot-a").then(() => (acked = true));
    await until(() => log.includes("stop-ipc"));
    expect(acked).toBe(false);
    finishStop();
    await stop;
    expect(log.slice(-2)).toEqual(["stop-ipc", "stop-ack"]);
    expect((await waiting).body).toMatchObject({ isError: true });
    expect(gate.answer(asks[1]!.id, "allow")).toBe(false);
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(log.filter((line) => line.startsWith("driver:"))).toEqual(["driver:type_text"]);
  });

  it("Stop cuts in-flight work and acks only after it ended and the daemon is gone", async () => {
    const { computer, token, log, asks, answer, finishStop } = broker();
    const a = token("bot-a", "t1");
    computer.arm("bot-a", "t1", true);
    const slow = computer.call(a, typing("slow"));
    await until(() => asks.length === 1);
    answer("once");
    await until(() => log.includes("driver:type_text"));
    const stop = computer.stop("t1", "bot-a").then(() => log.push("acked"));
    await until(() => log.includes("stop-ipc"));
    finishStop();
    await stop;
    expect((await slow).body).toMatchObject({ isError: true, content: [{ text: "Cua Driver stopped" }] });
    expect(log.slice(log.indexOf("driver:type_text"))).toEqual(["driver:type_text", "connection:closed", "stop-ipc", "stop-ack", "acked"]);
  });

  it("stopping one bot leaves another bot's computer work running", async () => {
    const { computer, token, log, asks, answer, connections } = broker();
    const a = token("bot-a", "t1");
    const b = token("bot-b", "t2");
    computer.arm("bot-a", "t1", true);
    computer.arm("bot-b", "t2", true);
    for (const caller of [a, b]) {
      const call = computer.call(caller, typing());
      await until(() => asks.length === connections.length + 1);
      answer("once");
      await call;
    }
    await computer.stop("t1", "bot-a");
    expect(log).not.toContain("stop-ipc");
    expect(connections.map((connection) => connection.closed())).toEqual([true, false]);
    expect((await computer.call(b, typing())).body).toEqual(ok);
  });
});

describe("Windows process paths", () => {
  function fakeShell(paths: Record<number, string>, answer = (pid: number) => `${pid}\t${paths[pid] ?? ""}`) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(), unref: vi.fn() });
    child.stdin.on("data", (chunk: Buffer) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) child.stdout.write(`${answer(Number(line))}\n`);
    });
    return child as unknown as ChildProcessWithoutNullStreams & { kill: ReturnType<typeof vi.fn> };
  }

  it("answers each pid in order from one shell", async () => {
    const shells: ReturnType<typeof fakeShell>[] = [];
    const paths = createProcessPaths(() => {
      shells.push(fakeShell({ 10: NOTEPAD, 20: PAINT }));
      return shells.at(-1)!;
    });
    expect(await Promise.all([paths.path(10), paths.path(20), paths.path(30)])).toEqual([NOTEPAD, PAINT, null]);
    expect(shells).toHaveLength(1);
  });

  it("fails closed when an answer does not match the pid asked", async () => {
    const shell = fakeShell({}, () => `99\t${NOTEPAD}`);
    const paths = createProcessPaths(() => shell);
    expect(await paths.path(10)).toBeNull();
    expect(shell.kill).toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("reads a real process's full image path", async () => {
    const paths = createProcessPaths();
    try {
      expect((await paths.path(process.pid))?.toLowerCase()).toBe(process.execPath.toLowerCase());
      expect(await paths.path(2 ** 30)).toBeNull();
    } finally {
      paths.close();
    }
  });

  it("launches only desktop executables by full path", () => {
    expect(desktopExe("notepad.exe")).toBeNull();
    expect(desktopExe("C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\notepad.exe")).toBeNull();
    if (process.platform === "win32") expect(desktopExe(process.execPath)?.toLowerCase()).toBe(process.execPath.toLowerCase());
  });
});
