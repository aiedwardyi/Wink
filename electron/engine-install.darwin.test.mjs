import { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtIn.ts";

const processes = vi.hoisted(() => ({ calls: [] }));
vi.mock("node:child_process", async (actual) => {
  const real = await actual();
  const { EventEmitter: Emitter } = await import("node:events");
  const child = (file, args, _opts, cb) => {
    processes.calls.push({ file, args, options: _opts });
    const proc = new Emitter();
    proc.pid = 4242;
    proc.stdout = new Emitter();
    proc.stderr = new Emitter();
    proc.unref = () => {};
    proc.kill = () => true;
    queueMicrotask(() => {
      proc.emit("spawn");
      cb?.(null, "");
      queueMicrotask(() => { proc.emit("exit", 0, null); proc.emit("close", 0, null); });
    });
    return proc;
  };
  return { ...real, execFile: vi.fn(child), spawn: vi.fn(child) };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform");
beforeAll(() => { Object.defineProperty(process, "platform", { ...platform, value: "darwin" }); });
afterAll(() => { Object.defineProperty(process, "platform", platform); });

const engines = BUILT_IN_DRIVERS.filter((driver) => driver.install?.command?.darwin)
  .map((driver) => [driver.driverKind, { driverKind: driver.driverKind, command: driver.install.command.darwin, needsNode: Boolean(driver.install.needsNode), signInCommand: driver.install.signInCommand }]);

async function tap(descriptor) {
  const { registerEngineInstall } = await import("./engine-install.mjs");
  let handler;
  registerEngineInstall({ handle: (_channel, fn) => { handler = fn; } }, {
    trusted: () => true,
    server: () => ({ port: 8799, token: "test-token" }),
    copy: vi.fn(),
    fetch: async () => ({ ok: true, json: async () => descriptor }),
  });
  return handler({ sender: new EventEmitter() }, "engine", true);
}

describe("Install on a Mac", () => {
  it("covers every engine with a macOS installer", () => {
    expect(engines.map(([kind]) => kind).sort()).toEqual(["antigravityAgent", "claudeAgent", "codex", "grokAgent", "museAgent"]);
  });

  it.each(engines)("runs the %s installer as a child of Wink and never opens Terminal", async (_kind, descriptor) => {
    processes.calls.length = 0;
    await tap(descriptor);
    const files = processes.calls.map((call) => call.file);
    expect(files).not.toContain("osascript");
    expect(processes.calls).toHaveLength(1);
    expect(processes.calls[0].file).toBe("/bin/bash");
    expect(processes.calls[0].options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
    expect(processes.calls[0].args.at(-1)).toContain("set -o pipefail");
    if (_kind === "codex") expect(processes.calls[0].options.env.CODEX_NON_INTERACTIVE).toBe("1");
    expect(processes.calls[0].args.at(-1)).toContain(descriptor.command);

    expect(processes.calls[0].args.at(-1)).not.toContain(descriptor.signInCommand);
  });
});

it.each([true, false])("hands off one sign-in only after a successful install (success %s)", async (success) => {
  const { registerEngineInstall } = await import("./engine-install.mjs");
  const owner = "0123456789abcdef0123456789abcdef";
  const calls = [];
  const background = vi.fn(async () => { calls.push("install"); return success; });
  let handle;
  registerEngineInstall({ handle: (_, fn) => { handle = fn; } }, {
    trusted: () => true, server: () => ({ port: 8799 }), background,
    fetch: async (_, { method, headers }) => {
      calls.push(method === "POST" ? headers["x-wink-client"] : method);
      return { ok: true, json: async () => ({ command: "fixture", login: true, signInCommand: "fixture login" }) };
    },
  });
  const tap = () => handle({}, "engine", undefined, owner);
  const status = success ? "installed" : "failed";
  expect(await Promise.all([tap(), tap()])).toEqual([status, status]);
  expect(calls).toEqual(success ? ["GET", "install", owner] : ["GET", "install"]);
  expect(background.mock.calls[0][0].signInCommand).toBeUndefined();
});
