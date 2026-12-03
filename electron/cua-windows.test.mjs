import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WINDOWS_POLICY, answerCuaMessage, createWindowsCuaHost } from "./cua-windows.mjs";

function fakeSdk() {
  const daemons = [];
  const sdk = {
    EmbeddedPermissionMode: { Standard: 0 },
    EmbeddedDriverHostOptions: { create: (options) => options },
    EmbeddedCuaDriverHost: {
      withOptions: (options) => {
        const daemon = {
          options,
          alive: false,
          policy: null,
          start: vi.fn(async () => {
            daemon.alive = true;
            daemon.policy = process.env.CUA_DRIVER_POLICY_FILE;
            return { pid: 77, socketPath: "\\\\.\\pipe\\cua-test", mcp: { command: "cua-driver.exe", args: ["mcp", "--embedded", "--socket", "\\\\.\\pipe\\cua-test"], environment: [] } };
          }),
          stop: vi.fn(async () => {
            daemon.alive = false;
          }),
          uniffiDestroy: vi.fn(),
        };
        daemons.push(daemon);
        return daemon;
      },
    },
  };
  return { sdk, daemons };
}

describe("Windows Cua host", () => {
  const userData = () => fs.mkdtempSync(path.join(os.tmpdir(), "cua-win-"));

  it("starts nothing until asked, then one daemon for concurrent callers", async () => {
    const { sdk, daemons } = fakeSdk();
    const host = createWindowsCuaHost({ loadSdk: async () => sdk, binary: "cua-driver.exe", userData: userData() });
    expect(daemons).toHaveLength(0);
    const [a, b] = await Promise.all([host.ensure(), host.ensure()]);
    expect(daemons).toHaveLength(1);
    expect(a).toEqual(b);
    expect(a.mcpArgs).toContain("--embedded");
    expect(daemons[0].options).toMatchObject({ noOverlay: true, permissionMode: 0, dangerouslyBypassApprovals: false });
  });

  it("stop kills the daemon, and the next call starts a fresh one", async () => {
    const { sdk, daemons } = fakeSdk();
    const host = createWindowsCuaHost({ loadSdk: async () => sdk, binary: "cua-driver.exe", userData: userData() });
    await host.ensure();
    await host.stop();
    expect(daemons[0].stop).toHaveBeenCalled();
    expect(daemons[0].alive).toBe(false);
    expect(host.running()).toBe(false);
    await host.ensure();
    expect(daemons).toHaveLength(2);
    expect(daemons[1].alive).toBe(true);
  });

  it("gives the daemon a background-only policy without leaking it to other children", async () => {
    const { sdk, daemons } = fakeSdk();
    const dir = userData();
    const host = createWindowsCuaHost({ loadSdk: async () => sdk, binary: "cua-driver.exe", userData: dir });
    await host.ensure();
    expect(daemons[0].policy).toBe(path.join(dir, "cua-policy.yaml"));
    expect(process.env.CUA_DRIVER_POLICY_FILE).toBeUndefined();
    expect(fs.readFileSync(daemons[0].policy, "utf8")).toBe(WINDOWS_POLICY);
    expect(WINDOWS_POLICY).toContain("delivery_mode: { optional: true, allowed: [background] }");
    expect(WINDOWS_POLICY).toMatch(/deny:\n  tools:\n    - bring_to_front/);
  });

  it("lets the daemon launch nothing", () => {
    const [allow, deny] = WINDOWS_POLICY.split("deny:\n");
    expect(allow).not.toContain("launch_app");
    expect(deny.split("\n").filter((line) => line.startsWith("    - ")).map((line) => line.slice(6))).toEqual(["bring_to_front", "run_script", "launch_app"]);
  });

  it("answers stopped only once the daemon is gone, and reports a failed stop", async () => {
    const { sdk, daemons } = fakeSdk();
    const host = createWindowsCuaHost({ loadSdk: async () => sdk, binary: "cua-driver.exe", userData: userData() });
    expect(await answerCuaMessage({ type: "wink:cua-stop" }, () => null)).toEqual({ mode: "stopped" });
    await answerCuaMessage({ type: "wink:cua-start" }, () => host);
    daemons[0].stop.mockRejectedValueOnce(new Error("pipe busy"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await answerCuaMessage({ type: "wink:cua-stop" }, () => host)).toEqual({ mode: "unavailable", reason: "Cua Driver did not stop: pipe busy" });
    error.mockRestore();
    await host.ensure();
    expect(await answerCuaMessage({ type: "wink:cua-stop" }, () => host)).toEqual({ mode: "stopped" });
    expect(daemons.at(-1).alive).toBe(false);
  });
});
