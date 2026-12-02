import { describe, expect, it } from "vitest";

import { shouldMountWindowsHost } from "./local-routing.ts";
import { createWindowsHost, windowsComputerMcp, type CuaHostMessage } from "./windows-computer.ts";

describe("Windows host control wiring", () => {
  it("starts the daemon only through the desktop app, and Stop ends it", async () => {
    const sent: CuaHostMessage[] = [];
    const host = createWindowsHost({ postMessage: (message) => sent.push(message) });
    expect(sent).toEqual([]);
    const ready = host.ensure();
    expect(sent).toEqual([{ type: "wink:cua-start", id: expect.any(String) }]);
    host.handleMessage({ type: "wink:cua-state", id: sent[0]!.id, connection: { mode: "embedded", mcpCommand: "cua-driver.exe", mcpArgs: ["mcp"], mcpEnv: {} } });
    expect(await ready).toEqual({ command: "cua-driver.exe", args: ["mcp"], env: {} });
    host.stop();
    expect(sent[1]).toEqual({ type: "wink:cua-stop", id: expect.any(String) });
  });

  it("fails a computer call cleanly without the desktop app", async () => {
    await expect(createWindowsHost(undefined).ensure()).rejects.toThrow("desktop app");
  });

  it("mounts the guard proxy, never the driver, on Auto and Local", () => {
    const mount = windowsComputerMcp({ url: "http://127.0.0.1:1", token: "t", botId: "b", threadId: "th" });
    expect(mount.args[0]).toMatch(/cua-guard-proxy\.(ts|js)$/);
    expect(mount.scope).toBe("local-computer");
    expect(mount.env).toMatchObject({ OMB_BOT_ID: "b", OMB_THREAD_ID: "th" });
    expect(shouldMountWindowsHost({ requested: undefined, hostPlatform: "win32", providerSupportsLocal: true })).toBe(true);
    expect(shouldMountWindowsHost({ requested: "local", hostPlatform: "win32", providerSupportsLocal: true })).toBe(true);
    for (const requested of ["off", "vm", "cloud"] as const) {
      expect(shouldMountWindowsHost({ requested, hostPlatform: "win32", providerSupportsLocal: true })).toBe(false);
    }
    expect(shouldMountWindowsHost({ requested: undefined, hostPlatform: "win32", providerSupportsLocal: false })).toBe(false);
    expect(shouldMountWindowsHost({ requested: "local", hostPlatform: "darwin", providerSupportsLocal: true })).toBe(false);
  });
});
