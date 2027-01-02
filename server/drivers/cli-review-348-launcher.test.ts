import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resetPathCacheForTests } from "../env-path.ts";
import { resolveCli } from "../procs.ts";
import { testHome } from "../testing/test-home.ts";
import { ClaudeDriver } from "./claude.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  resetPathCacheForTests();
});

it.runIf(process.platform === "win32")("offers Install when npm's Claude shim remains but its native executable is gone", async () => {
  const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*
`;
  const root = mkdtempSync(join(testHome(), "missing-claude-"));
  const npm = join(root, "npm");
  const target = join(npm, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  const launcher = join(npm, "claude.cmd");
  for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "SystemRoot"]) vi.stubEnv(key, root);
  vi.stubEnv("OMB_EXTRA_PATH", "");
  vi.stubEnv("PATH", npm);
  vi.stubEnv("PATHEXT", ".EXE;.CMD");
  resetPathCacheForTests();
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(launcher, NPM_SHIM);
  writeFileSync(target, "placeholder for path resolution");
  expect(resolveCli("claude").command.toLowerCase()).toBe(target.toLowerCase());
  unlinkSync(target);
  expect(resolveCli("claude").command.toLowerCase()).toBe(launcher.toLowerCase());
  const instance = await ClaudeDriver.create({
    instanceId: "claude", displayName: "Claude", enabled: true,
    environment: { CLAUDE_CONFIG_DIR: join(root, "claude-config") },
    config: { cli: "claude", permissionMode: "acceptEdits" },
  });
  try {
    expect.soft(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
    expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "unavailable", cliMissing: true });
  } finally { await instance.dispose(); }
});
