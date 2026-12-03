import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import { createAppGate, type AppAsk } from "./computer-apps.ts";
import type { ToolResult } from "./cua-guard.ts";
import { shouldMountWindowsHost } from "./local-routing.ts";
import { createComputerBroker, createWindowsHost, type CuaHostMessage, type DriverConnection } from "./windows-computer.ts";
import { createProcessPaths } from "./windows-process.ts";

const NOTEPAD = "C:\\Apps\\notepad.exe";
const PAINT = "C:\\Apps\\paint.exe";
const ok: ToolResult = { content: [{ type: "text", text: "ok" }] };

function broker({ owner = () => true, confirmMs, lateAnswers = false }: { owner?: (botId: string, threadId: string) => boolean; confirmMs?: number; lateAnswers?: boolean } = {}) {
  const log: string[] = [];
  const asks: AppAsk[] = [];
  const gate = createAppGate({ remembered: () => [], remember: () => {}, asked: (ask) => asks.push(ask) });
  let finishStop = () => {};
  const paths: Record<number, string> = { 100: NOTEPAD, 200: PAINT };
  const live = new Map<string, { turnId: string; botId: string }>();
  let started = Promise.resolve();
  const host = {
    ensure: vi.fn(async () => {
      log.push("host:start");
      await started;
      log.push("host:up");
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
    processPath: async (pid) => paths[pid] ?? null,
    windowOwner: async (windowId) => ({ 1: 100, 2: 200 })[windowId] ?? null,
    ownerTurn: owner,
    liveTurn: (threadId) => live.get(threadId),
    confirmMs,
    connect: () => {
      let closed = false;
      const waits = new Set<(result: ToolResult) => void>();
      const connection = {
        bot: "",
        closed: () => closed,
        close: () => {
          closed = true;
          log.push("connection:closed");
          if (!lateAnswers) for (const wait of waits) wait({ content: [{ type: "text", text: "Cua Driver stopped" }], isError: true });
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
  /** What dispatch and the registry do for one turn: arm, register, turn.started. */
  const begin = (botId: string, threadId: string, turnId: string) => {
    const id = computer.arm(botId, threadId, true);
    live.set(threadId, { turnId, botId });
    computer.started(threadId, turnId);
    return id;
  };
  const complete = (threadId: string, turnId: string) => {
    if (live.get(threadId)?.turnId === turnId) live.delete(threadId);
    computer.end(threadId, turnId);
  };
  const slowStart = () => {
    let go = () => {};
    started = new Promise<void>((resolve) => (go = resolve));
    return () => go();
  };
  const drive = () => log.filter((line) => line.startsWith("driver:"));
  return { computer, gate, asks, host, log, connections, token, answer, finishStop: () => finishStop(), hold, live, begin, complete, paths, slowStart, drive };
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
    host.handleMessage({ type: "wink:cua-state", id: sent[1]!.id, connection: { mode: "stopped" } });
    await stop;
    expect(stopped).toBe(true);
    const failed = host.stop();
    host.handleMessage({ type: "wink:cua-state", id: sent[2]!.id, connection: { mode: "unavailable", reason: "Cua Driver did not stop: pipe busy" } });
    await expect(failed).rejects.toThrow("pipe busy");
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

  it("refuses a call with no live turn, the boot token, or another bot's identity", async () => {
    const { computer, token, asks, answer, begin, complete, drive } = broker();
    expect((await computer.call(undefined, typing())).status).toBe(401);
    expect((await computer.call("Bearer boot-token", typing())).status).toBe(401);
    const a = token("bot-a", "t1");
    const b = token("bot-b", "t2");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("No turn") }] });
    begin("bot-a", "t1", "turn-1");
    expect((await computer.call(b, { ...typing(), botId: "bot-a", threadId: "t1" } as never)).body).toMatchObject({ isError: true });
    expect(asks).toEqual([]);
    const allowed = computer.call(a, typing());
    await until(() => asks.length === 1);
    expect(asks[0]).toMatchObject({ botId: "bot-a", threadId: "t1", app: NOTEPAD.toLowerCase() });
    answer("once");
    expect((await allowed).body).toEqual(ok);
    complete("t1", "turn-1");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(drive()).toEqual(["driver:type_text"]);
  });

  it("works only for the registry's live turn: armed-not-started, failed dispatch and a settled turn are all closed", async () => {
    const { computer, token, asks, live, begin, drive } = broker();
    const a = token("bot-a", "t1");
    const armed = computer.arm("bot-a", "t1", true);
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    live.set("t1", { turnId: "turn-1", botId: "bot-a" });
    computer.started("t1", "other-turn");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    computer.cancel(armed);
    computer.started("t1", "turn-1");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    begin("bot-a", "t1", "turn-2");
    live.set("t1", { turnId: "turn-3", botId: "bot-a" });
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    live.set("t1", { turnId: "turn-2", botId: "bot-b" });
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    live.delete("t1");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(asks).toEqual([]);
    expect(drive()).toEqual([]);
  });

  it("a stale completion cannot disarm the newer turn, and its Just once grant does not carry over", async () => {
    const { computer, token, asks, answer, begin, complete, drive } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const first = computer.call(a, typing());
    await until(() => asks.length === 1);
    answer("once");
    await first;
    begin("bot-a", "t1", "turn-2");
    computer.end("t1", "turn-1");
    computer.end("t1", undefined);
    const second = computer.call(a, typing());
    await until(() => asks.length === 2);
    answer("once");
    expect((await second).body).toEqual(ok);
    complete("t1", "turn-2");
    expect(drive()).toEqual(["driver:type_text", "driver:type_text"]);
  });

  it("denies an open ask when its turn ends, so a late Allow drives nothing", async () => {
    const { computer, gate, token, asks, begin, complete, drive } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const waiting = computer.call(a, typing());
    await until(() => asks.length === 1);
    complete("t1", "turn-1");
    expect((await waiting).body).toMatchObject({ isError: true });
    expect(gate.answer(asks[0]!.id, "allow")).toBe(false);
    expect(drive()).toEqual([]);
  });

  it("refuses the app when its pid changed image while the person was deciding", async () => {
    const { computer, token, asks, answer, begin, paths, drive } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const waiting = computer.call(a, typing());
    await until(() => asks.length === 1);
    paths[100] = "C:\\Windows\\System32\\cmd.exe";
    answer("allow");
    expect((await waiting).body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("no longer runs") }] });
    expect(drive()).toEqual([]);
  });

  it("keeps a teammate's room turn off this PC's apps even in a session an owner turn mounted", async () => {
    let guest = false;
    const { computer, token, log, asks, begin } = broker({ owner: () => !guest });
    const a = token("bot-a", "room");
    begin("bot-a", "room", "turn-1");
    guest = true;
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("owner") }] });
    guest = false;
    computer.arm("bot-a", "room", false);
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(asks).toEqual([]);
    expect(log).toEqual([]);
  });

  it("starts one client for racing first calls and closes it when the turn settles", async () => {
    const { computer, token, asks, connections, host, begin, complete, gate } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const first = computer.call(a, typing());
    await until(() => asks.length === 1);
    gate.answer(asks[0]!.id, "once");
    await first;
    await Promise.all([computer.call(a, typing()), computer.call(a, typing()), computer.call(a, typing())]);
    expect(connections).toHaveLength(1);
    expect(host.ensure).toHaveBeenCalledTimes(1);
    complete("t1", "turn-1");
    expect(connections[0]!.closed()).toBe(true);
    begin("bot-a", "t1", "turn-2");
    const next = computer.call(a, typing());
    await until(() => asks.length === 2);
    gate.answer(asks[1]!.id, "once");
    await next;
    expect(connections).toHaveLength(2);
  });

  it("Stop waits for the daemon to be gone, denies the open ask and refuses what comes after", async () => {
    const { computer, token, log, asks, answer, gate, finishStop, begin, drive } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const first = computer.call(a, typing());
    await until(() => asks.length === 1);
    answer("once");
    await first;
    const waiting = computer.call(a, { name: "type_text", arguments: { pid: 200, window_id: 2, text: "x" } });
    await until(() => asks.length === 2);
    let acked = false;
    const stop = computer.stop("t1", "bot-a").then(() => (acked = true));
    expect((await waiting).body).toMatchObject({ isError: true });
    expect(gate.answer(asks[1]!.id, "allow")).toBe(false);
    await until(() => log.includes("stop-ipc"));
    expect(acked).toBe(false);
    finishStop();
    await stop;
    expect(log.slice(-3)).toEqual(["stop-ipc", "stop-ack", "connection:closed"]);
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(drive()).toEqual(["driver:type_text"]);
  });

  it("Stop acks only after in-flight work ended and the daemon is gone", async () => {
    const { computer, token, log, asks, answer, finishStop, begin } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const slow = computer.call(a, typing("slow"));
    await until(() => asks.length === 1);
    answer("once");
    await until(() => log.includes("driver:type_text"));
    const stop = computer.stop("t1", "bot-a").then(() => log.push("acked"));
    await until(() => log.includes("stop-ipc"));
    finishStop();
    await stop;
    expect((await slow).body).toMatchObject({ isError: true, content: [{ text: "Cua Driver stopped" }] });
    expect(log.slice(log.indexOf("driver:type_text"))).toEqual(["driver:type_text", "stop-ipc", "stop-ack", "connection:closed", "acked"]);
  });

  it("Stop does not ack while a call it cut is still unwinding", async () => {
    const { computer, token, log, asks, answer, finishStop, begin, hold } = broker({ lateAnswers: true });
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const slow = computer.call(a, typing("slow"));
    await until(() => asks.length === 1);
    answer("once");
    await until(() => hold.has("type_text"));
    let acked = false;
    const stop = computer.stop("t1", "bot-a").then(() => (acked = true));
    await until(() => log.includes("stop-ipc"));
    finishStop();
    await until(() => log.includes("connection:closed"));
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    expect(acked).toBe(false);
    hold.get("type_text")!();
    await stop;
    expect((await slow).body).toEqual(ok);
  });

  it("a Stop the desktop app cannot confirm reaches the caller, with the turn still closed", async () => {
    const { computer, token, host, begin, asks, answer, drive } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const first = computer.call(a, typing());
    await until(() => asks.length === 1);
    answer("once");
    await first;
    host.stop.mockRejectedValueOnce(new Error("Cua Driver did not stop: pipe busy"));
    await expect(computer.stop("t1", "bot-a")).rejects.toThrow("pipe busy");
    expect((await computer.call(a, typing())).body).toMatchObject({ isError: true });
    expect(drive()).toEqual(["driver:type_text"]);
  });

  it("Stop during a daemon start waits for the start, then stops it", async () => {
    const { computer, token, log, asks, answer, finishStop, begin, slowStart } = broker();
    const a = token("bot-a", "t1");
    begin("bot-a", "t1", "turn-1");
    const go = slowStart();
    const call = computer.call(a, typing());
    await until(() => asks.length === 1);
    answer("once");
    await until(() => log.includes("host:start"));
    const stop = computer.stop("t1", "bot-a");
    go();
    await until(() => log.includes("stop-ipc"));
    finishStop();
    await stop;
    expect(log).toEqual(["host:start", "host:up", "stop-ipc", "stop-ack"]);
    expect((await call).body).toMatchObject({ isError: true });
  });

  it("stopping one bot leaves another bot's computer work running once the daemon answered", async () => {
    const { computer, token, log, asks, answer, connections, begin, hold } = broker();
    const a = token("bot-a", "t1");
    const b = token("bot-b", "t2");
    begin("bot-a", "t1", "turn-a");
    begin("bot-b", "t2", "turn-b");
    for (const caller of [a, b]) {
      const call = computer.call(caller, typing());
      await until(() => asks.length === connections.length + 1);
      answer("once");
      await call;
    }
    const slow = computer.call(a, typing("slow"));
    await until(() => hold.has("type_text"));
    let acked = false;
    const stop = computer.stop("t1", "bot-a").then(() => (acked = true));
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    expect(acked).toBe(false);
    hold.get("type_text")!();
    await stop;
    expect((await slow).body).toEqual(ok);
    expect(log).not.toContain("stop-ipc");
    expect(connections.map((connection) => connection.closed())).toEqual([true, false]);
    expect((await computer.call(b, typing())).body).toEqual(ok);
  });

  it("shuts the daemon down when a stopped bot's call never comes back, even with another bot on it", async () => {
    const { computer, token, log, asks, answer, connections, begin, hold, finishStop } = broker({ confirmMs: 20 });
    const a = token("bot-a", "t1");
    const b = token("bot-b", "t2");
    begin("bot-a", "t1", "turn-a");
    begin("bot-b", "t2", "turn-b");
    for (const caller of [a, b]) {
      const call = computer.call(caller, typing());
      await until(() => asks.length === connections.length + 1);
      answer("once");
      await call;
    }
    const stuck = computer.call(a, typing("slow"));
    await until(() => hold.has("type_text"));
    const stop = computer.stop("t1", "bot-a");
    await until(() => log.includes("stop-ipc"));
    finishStop();
    await stop;
    expect((await stuck).body).toMatchObject({ isError: true });
  });
});

describe("Windows process paths", () => {
  function fakeShell(paths: Record<number, string>, owners: Record<number, number> = {}, answer?: (line: string) => string) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(), unref: vi.fn() });
    child.stdin.on("data", (chunk: Buffer) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const [kind, arg] = line.split(" ");
        const out = kind === "p" ? (paths[Number(arg)] ?? "") : String(owners[Number(arg)] ?? "");
        child.stdout.write(`${answer ? answer(line) : `${line}\t${out}`}\n`);
      }
    });
    return child as unknown as ChildProcessWithoutNullStreams & { kill: ReturnType<typeof vi.fn> };
  }

  it("answers each pid and window in order from one shell", async () => {
    const shells: ReturnType<typeof fakeShell>[] = [];
    const paths = createProcessPaths(() => {
      shells.push(fakeShell({ 10: NOTEPAD, 20: PAINT }, { 7: 10 }));
      return shells.at(-1)!;
    });
    expect(await Promise.all([paths.path(10), paths.windowOwner(7), paths.path(20), paths.windowOwner(8), paths.path(30)])).toEqual([NOTEPAD, 10, PAINT, null, null]);
    expect(shells).toHaveLength(1);
  });

  it("fails closed when an answer does not match what was asked", async () => {
    const shell = fakeShell({}, {}, () => `p 99\t${NOTEPAD}`);
    const paths = createProcessPaths(() => shell);
    expect(await paths.path(10)).toBeNull();
    expect(shell.kill).toHaveBeenCalled();
    const owners = createProcessPaths(() => fakeShell({}, {}, () => "p 7\t10"));
    expect(await owners.windowOwner(7)).toBeNull();
  });

  it.runIf(process.platform === "win32")("reads a real process's image path and a real window's owner", async () => {
    // a never-shown form: a real window handle owned by a known pid, with nothing on the desktop
    const host = spawn("powershell.exe", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form; [Console]::Out.WriteLine(\"$PID $($f.Handle)\"); [Console]::In.ReadLine()"], { windowsHide: true });
    const paths = createProcessPaths();
    try {
      const [pid, handle] = await new Promise<number[]>((resolve) => createInterface({ input: host.stdout }).once("line", (line) => resolve(line.trim().split(" ").map(Number))));
      expect((await paths.path(process.pid))?.toLowerCase()).toBe(process.execPath.toLowerCase());
      expect(await paths.path(2 ** 30)).toBeNull();
      expect(await paths.windowOwner(handle!)).toBe(pid);
      expect(await paths.windowOwner(0)).toBeNull();
      expect(await paths.windowOwner(2 ** 30 + 2)).toBeNull();
    } finally {
      paths.close();
      host.kill();
    }
  }, 60_000);
});
