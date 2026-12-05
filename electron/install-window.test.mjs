import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";

import { focusInstallWindow, installMarker } from "./install-window.mjs";

describe("install window reuse", () => {
  const focus = (text, isAlive = () => true) => {
    const run = vi.fn();
    const read = vi.fn(() => { if (text instanceof Error) throw text; return text; });
    return { result: focusInstallWindow("marker.txt", { read, isAlive, run }), run };
  };

  it("keeps one marker per engine in the given folder", () => {
    expect(installMarker("C:\\Temp", "claudeAgent")).toBe(join("C:\\Temp", "wink-install-claudeAgent.txt"));
  });

  it("brings a running window forward by its process, then its title", () => {
    const { result, run } = focus("4242\r\nWink: Claude Code\r\n");
    expect(result).toBe(true);
    const [file, args, options] = run.mock.calls[0];
    expect(file).toBe("powershell.exe");
    expect(args.at(-1)).toBe("$shell = New-Object -ComObject WScript.Shell; if (-not $shell.AppActivate([int]$env:WINK_PID)) { [void]$shell.AppActivate($env:WINK_TITLE) }");
    expect(options).toMatchObject({ windowsHide: true, env: { WINK_PID: "4242", WINK_TITLE: "Wink: Claude Code" } });
  });

  it.each([
    ["no window was opened", Object.assign(new Error("missing"), { code: "ENOENT" })],
    ["the marker is not a process id", "4242; calc\nWink"],
    ["the marker is empty", ""],
  ])("opens a new window when %s", (_, text) => {
    const { result, run } = focus(text);
    expect(result).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("opens a new window when the old one was closed", () => {
    const isAlive = vi.fn(() => false);
    const { result, run } = focus("4242\nWink: Claude Code", isAlive);
    expect(result).toBe(false);
    expect(isAlive).toHaveBeenCalledWith(4242);
    expect(run).not.toHaveBeenCalled();
  });
});
