import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resetPathCacheForTests } from "../../env-path.ts";
import * as procs from "../../procs.ts";
import { fakeMuseInstall } from "../../testing/fake-muse-install.ts";
import { testHome } from "../../testing/test-home.ts";
import { setWslGateForTests } from "../../wsl-gate.ts";
import { MspMuseAgentDriver } from "./muse.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetPathCacheForTests();
  setWslGateForTests(null);
});

it.runIf(process.platform === "win32")("does not offer Muse sign-in for a zero-byte Windows executable", async () => {
  const local = mkdtempSync(join(testHome(), "empty-muse-"));
  const dir = join(local, "Programs", "muse");
  mkdirSync(dir, { recursive: true });
  const { exe } = fakeMuseInstall(dir, "unused.js", "1.5.1-R11278.1");
  writeFileSync(exe, "");
  expect(statSync(exe).size).toBe(0);
  vi.stubEnv("LOCALAPPDATA", local);
  vi.stubEnv("PATH", testHome());
  vi.stubEnv("OMB_EXTRA_PATH", "");
  vi.stubEnv("META_API_KEY", "");
  resetPathCacheForTests();
  setWslGateForTests({ env: { ORBIT_NO_WSL: "1" } });
  // No executable is launched. Even an unlimited wait cannot start this file.
  vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, cb) =>
    cb(Object.assign(new Error("ERROR_BAD_EXE_FORMAT"), { code: 193 }), ""));
  const instance = await MspMuseAgentDriver.create({
    instanceId: "muse", displayName: "Muse", enabled: true,
    environment: { MUSE_AUTH_PATH: join(dir, "absent.json") }, config: { cli: "muse", fullAuto: false },
  });
  try {
    const snapshot = await instance.snapshot({ rescan: true });
    expect(snapshot.state, JSON.stringify(snapshot)).toBe("unavailable");
  } finally {
    await instance.dispose();
  }
});
