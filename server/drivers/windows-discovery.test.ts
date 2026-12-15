import * as child from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshPathCache, resetPathCache, resetPathCacheForTests, resolveCliSpawn } from "../env-path.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { clearVersionCache, execCli } from "../procs.ts";
import { fakeMuseInstall } from "../testing/fake-muse-install.ts";
import { testHome } from "../testing/test-home.ts";
import { setWslGateForTests } from "../wsl-gate.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";

vi.mock("node:child_process", async (original) => ({ ...await original<typeof child>() }));

const engines = [
  ["muse", "museAgent", "AppData/Local/Programs/muse"],
  ["claude", "claudeAgent", ".local/bin"],
  ["codex", "codex", "AppData/Local/Programs/OpenAI/Codex/bin"],
  ["agy", "antigravityAgent", "AppData/Local/agy/bin"],
  ["grok", "grokAgent", ".grok/bin"],
] as const;

describe.runIf(process.platform === "win32").each(engines)("%s on Windows", (name, kind, folder) => {
  const driver = BUILT_IN_DRIVERS.find((item) => item.driverKind === kind)!;
  const dir = join(testHome(), folder);
  const script = join(dir, name === "muse" ? ".muse-launcher.ps1" : name + ".ps1");
  let failure: "timeout" | "policy" | "empty" | undefined;
  let guest: boolean;

  function install(legacy = false) {
    mkdirSync(dir, { recursive: true });
    if (name === "muse" && !legacy) fakeMuseInstall(dir, join(dir, "version.cjs"));
    else {
      writeFileSync(script, "Write-Output '1.2.3'\r\n");
      const prefix = legacy ? "%dp0%\\" : "%~dp0";
      const setup = legacy ? 'set "dp0=%~dp0"\r\n' : "";
      writeFileSync(join(dir, name + ".cmd"), setup + 'powershell.exe -File "' + prefix + basename(script) + '" %*\r\n');
    }
  }

  async function check(cli: string = name, rescan = false) {
    const instance = await driver.create({
      instanceId: name, displayName: name, enabled: true, environment: {},
      config: driver.decodeConfig({ cli, auth: "key" }),
    });
    try {
      if (!rescan && guest) await instance.refreshModels?.();
      return await instance.snapshot({ rescan });
    } finally { await instance.dispose(); }
  }

  beforeEach(() => {
    failure = undefined;
    guest = false;
    vi.stubEnv("PATH", join(testHome(), "empty"));
    vi.stubEnv("OMB_EXTRA_PATH", "");
    vi.stubEnv("PATHEXT", ".EXE;.CMD");
    setWslGateForTests({ platform: "win32", env: {}, listRunning: () => "" });
    resetPathCache();
    clearVersionCache();
    vi.spyOn(child, "spawn").mockImplementation(() => { throw new Error("No model discovery"); });
    vi.spyOn(child, "execFileSync").mockImplementation(() => { throw new Error("No guest login"); });
    vi.spyOn(child, "execFile").mockImplementation((file, args, _opts, cb) => {
      const argv = Array.isArray(args) ? args : [];
      const fail = (code: string | number, stderr = "", killed = false) =>
        cb!(Object.assign(new Error("probe failed"), { code, killed, cmd: file }), "", stderr);
      if (!argv.includes("--version")) fail(1);
      else if (/^wsl(\.exe)?$/i.test(basename(file)) && guest && argv[0] === name) cb!(null, "1.2.3", "");
      else if (!/powershell\.exe$/i.test(file) || !argv.includes(script)) fail("ENOENT");
      else if (failure === "timeout") fail("ETIMEDOUT", "", true);
      else if (failure === "policy") fail(1, "보안 오류: PSSecurityException\nFullyQualifiedErrorId : UnauthorizedAccess");
      else cb!(null, failure === "empty" ? "" : "1.2.3", "");
      return {} as child.ChildProcess;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setWslGateForTests(null);
    resetPathCacheForTests();
    rmSync(join(dir, name + ".cmd"), { force: true });
  });

  it.each(["running", "disk"] as const)("rechecks a %s scan made before installation", async (cache) => {
    const cacheDir = mkdtempSync(join(testHome(), "probes-"));
    const config = { [name]: { driver: kind, config: { cli: name, auth: "key" } } };
    let registry = new ProviderRegistry([driver], { cacheDir });
    try {
      await registry.load(config);
      expect((await registry.describe())[0].snapshot.state).toBe("unavailable");
      install();
      if (cache === "disk") {
        await registry.disposeAll();
        resetPathCacheForTests();
        registry = new ProviderRegistry([driver], { cacheDir });
        await registry.load(config);
      }
      expect(resolveCliSpawn(name, []).command).toBe(name);
      expect((await registry.describeKnown())[0].snapshot.state).toBe("unavailable");
      resetPathCache();
      expect((await registry.describe({ refresh: true }))[0].snapshot).toMatchObject({ state: "available", version: "1.2.3" });
    } finally { await registry.disposeAll(); }
  });

  it.each([
    ["timeout", /timed out/i],
    ["policy", /script.*policy|policy.*script/i],
    ["empty", /did not answer/i],
  ] as const)("explains a native %s even when the guest is asleep", async (mode, reason) => {
    install();
    failure = mode;
    const expected = { state: "unavailable", cliMissing: false, reason: expect.stringMatching(reason) };
    expect.soft(await check()).toMatchObject(expected);
    expect(await check(name, true)).toMatchObject(expected);
  });

  it("keeps a sleeping guest unavailable and finds it on rescan", async () => {
    guest = true;
    const cli = name === "muse" ? name : "wsl " + name;
    expect.soft(await check(cli)).toMatchObject({ state: "unavailable", cliMissing: false, reason: expect.stringMatching(/WSL/) });
    expect.soft(vi.mocked(child.execFile).mock.calls.some(([file]) => /^wsl(\.exe)?$/i.test(basename(file)))).toBe(false);
    expect.soft(child.spawn).not.toHaveBeenCalled();
    expect(await check(cli, true)).toMatchObject({ state: "available", version: "1.2.3" });
  });

  it("reads the launcher through a Korean profile path", async () => {
    const npm = join(testHome(), "한 글", "AppData", "Roaming", "npm");
    vi.stubEnv("APPDATA", join(npm, ".."));
    mkdirSync(npm, { recursive: true });
    const js = join(npm, name + ".js");
    writeFileSync(js, "console.log('1.2.3')");
    writeFileSync(join(npm, name + ".cmd"), '"%dp0%\\node.exe" "%dp0%\\' + name + '.js" %*');
    await refreshPathCache([name]);
    expect(resolveCliSpawn(name, ["--version"]).args).toEqual([js, "--version"]);
    vi.mocked(child.execFile).mockRestore();
    const answer = await new Promise<string>((resolve, reject) =>
      execCli(name, ["--version"], {}, (err, stdout) => err ? reject(err) : resolve(stdout.trim())));
    expect(answer).toBe("1.2.3");
  });

  it("reads the older launcher with a saved directory variable", async () => {
    install(true);
    expect(await check()).toMatchObject({ state: "available", version: "1.2.3" });
  });
});
