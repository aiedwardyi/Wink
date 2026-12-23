import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderDriver } from "../contracts.ts";
import { resolveDataDir } from "../data-dir.ts";
import { refreshPathCache, resetPathCacheForTests } from "../env-path.ts";
import { resolveCli } from "../procs.ts";
import { fakeMuseInstall } from "../testing/fake-muse-install.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { setWslGateForTests } from "../wsl-gate.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { MspMuseAgentDriver } from "./msp/muse.ts";
import { createMspDriver } from "./msp/runtime.ts";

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
    writeFileSync(script, 'const { spawnSync } = require("node:child_process");\nprocess.exit(spawnSync(process.env.ComSpec, ["/d", "/c", "wink-missing-version-helper"], { stdio: "inherit", windowsHide: true }).status);\n');
    const cli = `"${process.execPath}" "${script}"`;
    const config = AntigravityDriver.decodeConfig({ cli });
    const instance = await AntigravityDriver.create({ instanceId: "helper", displayName: "Gemini", environment: {}, enabled: true, config });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: `\`${cli}\` did not answer --version`, cliMissing: false });
    } finally { await instance.dispose(); }
  });

  it.runIf(process.platform === "win32").each([
    ["cmd.exe /d /c", (target: string): string => `cmd.exe /d /c ${target}`],
    ["Node entry point", (target: string): string => `"${process.execPath}" "${join(testHome(), target + " engine.cjs")}"`],
    ["PowerShell environment assignment", (target: string): string => `powershell.exe -NoProfile -Command "$env:NO_COLOR = 1; ${target}"`],
    ["Korean PowerShell", (target: string): string => `powershell.exe -NoProfile -Command "[System.Threading.Thread]::CurrentThread.CurrentUICulture = 'ko-KR'; ${target}"`],
  ] as const)("keeps Install for a missing Codex target behind %s", async (name, command) => {
    const probe = async (target: string) => {
      const config = CodexDriver.decodeConfig({ cli: command(target) });
      const instance = await CodexDriver.create({ instanceId: "wrapped", displayName: "Codex", environment: {}, enabled: true, config });
      try { return await instance.snapshot(); }
      finally { await instance.dispose(); }
    };
    expect(await probe(MISSING)).toMatchObject({ state: "unavailable", cliMissing: true });
    const script = join(testHome(), "failing engine.cjs");
    writeFileSync(script, "process.exit(1);");
    const present = name === "Node entry point" ? "failing" : name === "cmd.exe /d /c" ? `node.exe "${script}"` : `node.exe '${script}'`;
    expect(await probe(present)).toMatchObject({ state: "unavailable", cliMissing: false });
  });

  it.runIf(process.platform === "win32")("finds a missing Codex guest behind an absolute WSL launcher", async () => {
    const launcher = join(testHome(), "System32", "wsl.exe");
    const cli = `"${launcher}" ${MISSING}`;
    setWslGateForTests({ platform: "win32", env: {}, listRunning: () => "Ubuntu\n" });
    let lookupOutput = "wink-cli-target-missing\n";
    const spawn = vi.spyOn(childProcess, "execFile").mockImplementation((file, args, _opts, cb) => {
      expect(file.toLowerCase()).toBe(launcher.toLowerCase());
      if (Array.isArray(args) && args[0] === "--exec") cb!(null, lookupOutput, "");
      else cb!(Object.assign(new Error("guest command failed"), { cmd: file, code: 127 }), "", "");
      return new childProcess.ChildProcess();
    });
    syncBuiltinESMExports();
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
      syncBuiltinESMExports();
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

describe.runIf(process.platform === "win32")("Install after the Windows target disappears", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(testHome(), "launcher-"));
    vi.stubEnv("LOCALAPPDATA", dir);
    vi.stubEnv("APPDATA", dir);
    vi.stubEnv("PATH", dir);
    vi.stubEnv("OMB_EXTRA_PATH", "");
    resetPathCacheForTests();
    setWslGateForTests({ env: {}, listRunning: () => "" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
    resetPathCacheForTests();
    setWslGateForTests(null);
  });

  it("offers Install when only the native muse.cmd remains", async () => {
    const bin = join(dir, "Programs", "muse");
    mkdirSync(bin, { recursive: true });
    const { cli, exe } = fakeMuseInstall(bin, "unused.js");
    expect(resolveCli("muse").args).toContain(join(bin, ".muse-launcher.ps1"));
    unlinkSync(join(bin, ".muse-launcher.ps1"));
    unlinkSync(exe);
    expect(resolveCli("muse").command.toLowerCase()).toBe(cli.toLowerCase());
    const instance = await MspMuseAgentDriver.create({
      instanceId: "muse", displayName: "Muse", enabled: true, environment: {}, config: MspMuseAgentDriver.defaultConfig(),
    });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
    } finally { await instance.dispose(); }
  });

  it("offers Install for the npm codex.cmd left without its JS entry", async () => {
    const bin = join(dir, "npm");
    const pkg = join(bin, "node_modules", "@openai", "codex", "bin");
    mkdirSync(pkg, { recursive: true });
    const target = join(pkg, "codex.js");
    writeFileSync(join(bin, "codex.cmd"), '@echo off\r\nset dp0=%~dp0\r\nnode "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    writeFileSync(target, 'console.log("1.0.0")');
    expect(resolveCli("codex").args).toContain(target);
    unlinkSync(target);
    expect(resolveCli("codex").command.toLowerCase()).toBe(join(bin, "codex.cmd").toLowerCase());
    const instance = await CodexDriver.create({
      instanceId: "codex", displayName: "Codex", enabled: true, environment: {}, config: CodexDriver.defaultConfig(),
    });
    try {
      expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "unavailable", cliMissing: true });
    } finally { await instance.dispose(); }
  });

  it("offers Install for a deleted cmd /c target in a directory with spaces", async () => {
    const bin = join(dir, "My Tools");
    mkdirSync(bin);
    const target = join(bin, "codex.cmd");
    writeFileSync(target, "@echo 1.0.0\r\n");
    const cli = `"${join(process.env.SystemRoot!, "System32", "cmd.exe")}" /d /c "${target}"`;
    expect(resolveCli(cli).args).toEqual(["/d", "/c", target]);
    const instance = await CodexDriver.create({
      instanceId: "codex", displayName: "Codex", enabled: true, environment: {}, config: CodexDriver.decodeConfig({ cli }),
    });
    try {
      expect((await instance.snapshot()).state).toBe("available");
      unlinkSync(target);
      expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "unavailable", cliMissing: true });
    } finally { await instance.dispose(); }
  });

  it("keeps Install on entering Settings when Muse is absent and the optional WSL launcher has no distribution", async () => {
    const calls: string[][] = [];
    let guestFound = false;
    vi.spyOn(childProcess, "execFile").mockImplementation((file, args, _options, cb) => {
      const wsl = /(?:^|[\\/])wsl(?:\.exe)?$/i.test(file);
      if (wsl && Array.isArray(args)) calls.push([...args]);
      const error = wsl ? Object.assign(new Error("No installed distributions"), { cmd: file, code: 1 })
        : Object.assign(new Error("spawn muse ENOENT"), { cmd: file, code: "ENOENT" });
      cb!(guestFound && wsl && args?.[0] === "--exec" ? null : error, "", "");
      return new childProcess.ChildProcess();
    });
    syncBuiltinESMExports();
    const instance = await MspMuseAgentDriver.create({
      instanceId: "muse", displayName: "Muse", enabled: true, environment: {}, config: MspMuseAgentDriver.defaultConfig(),
    });
    try {
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
      expect(calls).toEqual([]);
      const settings = await instance.snapshot({ rescan: true });
      expect(calls.map(args => args[0])).toEqual(["muse", "bash", "--exec"]);
      expect(settings).toMatchObject({ state: "unavailable", cliMissing: true });
      guestFound = true;
      expect(await instance.snapshot({ rescan: true })).toMatchObject({ state: "unavailable", cliMissing: false });
    } finally { await instance.dispose(); }
  });
});
