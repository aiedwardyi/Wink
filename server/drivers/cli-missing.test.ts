import * as childProcess from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProviderDriver } from "../contracts.ts";
import { resolveDataDir } from "../data-dir.ts";
import { refreshPathCache, resetPathCacheForTests } from "../env-path.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { setWslGateForTests } from "../wsl-gate.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { createMspDriver } from "./msp/runtime.ts";

vi.mock("node:child_process", async (original) => ({ ...await original<typeof childProcess>() }));
vi.mock("./codex-catalog.ts", async (original) => ({
  ...await original<typeof import("./codex-catalog.ts")>(),
  readCodexModelCatalog: async () => ({ options: [] }),
}));

const MISSING = "wink-missing-engine-cli";
const MuseNativeDriver = createMspDriver({
  driverKind: "museAgent",
  displayName: "Meta Muse",
  models: { default: "muse-spark-1.3", options: [] },
  defaultCli: MISSING,
  nativeSource: "muse.msp",
  loginNote: "sign in",
  isAuthenticated: () => true,
});

describe("missing engine CLI", () => {
  it.each([ClaudeDriver, CodexDriver, GrokAgentDriver, AntigravityDriver, MuseNativeDriver].map((driver) => [driver.driverKind, driver] as const))(
    "%s reads as Not Installed on Usage, not Status unknown",
    async (_kind, driver) => {
      // SAFETY: every listed driver decodes its own config from decodeConfig.
      const typed = driver as ProviderDriver<unknown>;
      const instance = await typed.create({ instanceId: "missing", displayName: "Missing", environment: {}, enabled: true, config: typed.decodeConfig({ cli: MISSING }) });
      try {
        expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
      } finally { await instance.dispose(); }
    },
  );

  it.skipIf(process.platform === "win32").each(BUILT_IN_DRIVERS.filter((driver) => driver.install).map((driver) => [driver.driverKind, driver] as const))(
    "%s finds its CLI installed after Wink started, without a restart",
    async (kind, driver) => {
      for (const dir of [".local", ".grok"]) removeTestData(join(testHome(), dir));
      rmSync(join(resolveDataDir("server/drivers/cli-missing.test.ts"), "path-cache.json"), { force: true });
      resetPathCacheForTests();
      // SAFETY: every built-in CLI driver config carries cli.
      const typed = driver as ProviderDriver<{ cli: string }>;
      // A name no host has installed, so a CLI already on this machine's PATH cannot answer first.
      const config = typed.decodeConfig({ cli: `wink-late-${kind}` });
      const instance = await typed.create({ instanceId: "fresh", displayName: "Fresh", environment: {}, enabled: true, config });
      try {
        expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
        const file = join(testHome(), kind === "grokAgent" ? ".grok" : ".local", "bin", config.cli);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "#!/bin/sh\necho 1.5.15\n");
        chmodSync(file, 0o755);
        await refreshPathCache([config.cli]);
        expect(await instance.snapshot({ refresh: true })).toMatchObject({ state: "available" });
      } finally { await instance.dispose(); }
    },
  );

  it("an agy that is installed but fails --version is unavailable, not Not Installed", async () => {
    const script = join(testHome(), "failing-agy.cjs");
    writeFileSync(script, "process.exit(1);\n");
    const config = AntigravityDriver.decodeConfig({ cli: `"${process.execPath}" "${script}"` });
    const instance = await AntigravityDriver.create({ instanceId: "failing", displayName: "Failing", environment: {}, enabled: true, config });
    try {
      const snapshot = await instance.snapshot();
      expect(snapshot.state).toBe("unavailable");
      expect(snapshot.cliMissing).toBe(false);
    } finally { await instance.dispose(); }
  });

  it.runIf(process.platform === "win32")("keeps a Gemini launcher installed when its version helper is missing", async () => {
    const script = join(testHome(), "agy-missing-helper.cjs");
    writeFileSync(script, 'const { spawnSync } = require("node:child_process");\nprocess.exit(spawnSync(process.env.ComSpec, ["/d", "/c", "wink-missing-version-helper"], { windowsHide: true, stdio: "inherit" }).status);\n');
    const cli = `"${process.execPath}" "${script}"`;
    const config = AntigravityDriver.decodeConfig({ cli });
    const instance = await AntigravityDriver.create({ instanceId: "helper", displayName: "Gemini", environment: {}, enabled: true, config });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: `\`${cli}\` did not answer --version`, cliMissing: false });
    } finally { await instance.dispose(); }
  });

  it.runIf(process.platform === "win32")("finds a missing Codex target under Korean PowerShell", async () => {
    const cli = `powershell.exe -NoProfile -Command "[System.Threading.Thread]::CurrentThread.CurrentUICulture = 'ko-KR'; ${MISSING}"`;
    const config = CodexDriver.decodeConfig({ cli });
    const instance = await CodexDriver.create({ instanceId: "korean", displayName: "Codex", environment: {}, enabled: true, config });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
    } finally { await instance.dispose(); }
  });

  it.runIf(process.platform === "win32")("finds a missing Codex guest behind an absolute WSL launcher", async () => {
    const launcher = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe");
    const cli = `"${launcher}" ${MISSING}`;
    setWslGateForTests({ platform: "win32", env: {}, listRunning: () => "Ubuntu\n" });
    const run = childProcess.execFile;
    let lookupOutput = "wink-cli-target-missing\n";
    const spawn = vi.spyOn(childProcess, "execFile").mockImplementation((file, args, opts, cb) => {
      if (file.toLowerCase() !== launcher.toLowerCase()) return Reflect.apply(run, undefined, [file, args, opts, cb]);
      if (Array.isArray(args) && args[0] === "--exec") cb!(null, lookupOutput, "");
      else cb!(Object.assign(new Error("guest command failed"), { cmd: file, code: 127 }), "", "");
      return {} as childProcess.ChildProcess;
    });
    const wslArgs = () => spawn.mock.calls.filter(([file]) => file.toLowerCase() === launcher.toLowerCase()).map(([, args]) => args);
    const config = CodexDriver.decodeConfig({ cli });
    const instance = await CodexDriver.create({ instanceId: "guest", displayName: "Codex", environment: {}, enabled: true, config });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
      expect(wslArgs()).toEqual([
        [MISSING, "--version"],
        ["--exec", "sh", "-c", expect.stringContaining('command -v -- "$1"'), "sh", MISSING],
      ]);
      lookupOutput = "";
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: false });
      spawn.mockClear();
      setWslGateForTests({ platform: "win32", env: {}, listRunning: () => "" });
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: false });
      expect(wslArgs()).toEqual([]);
    } finally {
      await instance.dispose();
      spawn.mockRestore();
      setWslGateForTests(null);
    }
  });

  it.skipIf(process.platform !== "win32")("reports an unlaunchable agy executable as not answering", async () => {
    const cli = join(testHome(), "unlaunchable-agy.exe");
    writeFileSync(cli, "invalid executable image");
    const config = AntigravityDriver.decodeConfig({ cli });
    const instance = await AntigravityDriver.create({ instanceId: "unlaunchable", displayName: "Unlaunchable", environment: {}, enabled: true, config });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: `\`${cli}\` did not answer --version`, cliMissing: false });
    } finally { await instance.dispose(); }
  });
});
