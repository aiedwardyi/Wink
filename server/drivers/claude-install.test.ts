import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.restoreAllMocks(); });

it.each([
  ["21.6.0", false],
  ["22.0.0", true],
] as const)("checks Claude install support on Darwin %s", async (version, supported) => {
  vi.resetModules();
  vi.spyOn(os, "platform").mockReturnValue("darwin");
  vi.spyOn(os, "release").mockReturnValue(version);
  const { ClaudeDriver } = await import("./claude.ts");
  const commands = ClaudeDriver.install!.command!;
  expect(Boolean(commands.darwin)).toBe(supported);
  expect(commands.linux).toBeTruthy();
  expect(commands.win32).toBeTruthy();
});
