import { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtIn.ts";

// Every process main could start: a Terminal (osascript) or the installer itself.
const processes = vi.hoisted(() => ({ calls: [] }));
vi.mock("node:child_process", async (actual) => {
  const real = await actual();
  const { EventEmitter: Emitter } = await import("node:events");
  const child = (file, args) => {
    processes.calls.push({ file, args });
    const proc = new Emitter();
    proc.pid = 4242;
    proc.stdout = new Emitter();
    proc.stderr = new Emitter();
    proc.unref = () => {};
    proc.kill = () => true;
    queueMicrotask(() => {
      proc.emit("spawn");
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
  return handler({ sender: new EventEmitter() }, "engine");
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
    expect(processes.calls[0].args.at(-1)).toContain(descriptor.command);
    // The sign-in is Wink's own, after the install: never a command in the child.
    expect(processes.calls[0].args.at(-1)).not.toContain(descriptor.signInCommand);
  });
});
