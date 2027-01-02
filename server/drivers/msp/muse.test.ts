import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { recordEvents } from "../../testing/events.ts";
import { MspMuseAgentDriver, MSP_MUSE_EFFORT_LEVELS, MSP_MUSE_MODELS, museDirectHost, museNoSandbox, museServeArgs } from "./muse.ts";
import { classifyMuseError, museDefaultCli } from "../acp/muse.ts";
import { setWslGateForTests } from "../../wsl-gate.ts";
import { resetPathCacheForTests } from "../../env-path.ts";
import { ProviderRegistry } from "../../harness/registry.ts";
import * as procs from "../../procs.ts";
import { testHome } from "../../testing/test-home.ts";
import { defaultModelEffort } from "../../../shared/model-effort.ts";
import { fakeMuseInstall, museReleaseInfo } from "../../testing/fake-muse-install.ts";

describe("classifyMuseError MSP turn errors", () => {
  it("maps authRequired to invalid_credentials, leaves the rest generic", () => {
    expect(classifyMuseError({ kind: "authRequired", message: "login expired" })).toBe("invalid_credentials");
    expect(classifyMuseError({ kind: "modelError", message: "boom" })).toBeUndefined();
  });

  it("keeps the ACP envelope behavior unchanged", () => {
    expect(classifyMuseError({ code: "AUTH_REQUIRED" })).toBe("invalid_credentials");
    expect(classifyMuseError({ code: "QUOTA_EXCEEDED" })).toBe("quota_or_region_restriction");
    expect(classifyMuseError({ code: -32601 })).toBeUndefined();
  });
});

it("reports Muse's explicit login expiry to account recovery even with a saved token", async () => {
  const file = join(testHome(), "muse-auth.json");
  writeFileSync(file, JSON.stringify({ providers: { meta: { user_email: "a@example.com", access_token: "expired-test-token" } } }));
  vi.stubEnv("META_API_KEY", undefined);
  vi.stubEnv("MUSE_AUTH_PATH", file);
  vi.stubEnv("FAKE_MSP_MODE", "auth-failure");
  const cli = fileURLToPath(new URL("../../testing/fake-msp-cli.ts", import.meta.url));
  const instance = await MspMuseAgentDriver.create({
    instanceId: "muse", displayName: "Muse", enabled: true,
    config: { cli, fullAuto: false }, environment: { MUSE_AUTH_PATH: file },
  });
  const events = recordEvents(instance.adapter);
  try {
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    await instance.adapter.sendTurn({ threadId: "t-authfail", text: "hi" });
    const error = await events.until(event => event.type === "runtime.error");
    expect(error).toMatchObject({ message: "login expired", signIn: true });
    expect(await events.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "auth_required" });
    const after = await instance.snapshot({ refresh: true });
    expect(error.type === "runtime.error" && (error.signedOut || after.authenticated === false),
      "either the rejection event or a fresh check must reach recovery").toBe(true);
  } finally {
    vi.unstubAllEnvs();
    events.stop();
    await instance.dispose();
  }
});

describe("museServeArgs", () => {
  const trust = ["--trust-workspace"];
  const off = ["-c", "run.reminder_roster.agents=[]"];

  it("trusts the workspace and turns the reminder agents off from 1.4.15 on a native CLI", () => {
    expect(museServeArgs("Muse Code 1.4.15 (1.4.15-R8339.1)", false)).toEqual([...trust, ...off, "--contributor-mode", "off"]);
    expect(museServeArgs("Muse Code 1.5.0 (1.5.0-R1.1)", false)).toEqual([...trust, ...off, "--contributor-mode", "off"]);
    expect(museServeArgs("Muse Code 2.0.1", false)).toEqual([...trust, ...off, "--contributor-mode", "off"]);
  });

  it("still trusts the workspace behind WSL, where only the -c switch is unsafe", () => {
    expect(museServeArgs("Muse Code 1.4.20 (1.4.20-R8619.1)", true)).toEqual([...trust, "--contributor-mode", "off"]);
  });

  it("turns contributor mode off for a model with no contributor build", () => {
    const v = "Muse Code 1.4.20 (1.4.20-R8619.1)";
    expect(museServeArgs(v, false, "muse-ember-1.1")).toEqual([...trust, ...off, "--contributor-mode", "off"]);
    expect(museServeArgs(v, true, "muse-ember-1.1")).toEqual([...trust, "--contributor-mode", "off"]);
    for (const model of ["muse-spark-1.3", "muse-spark-1.3-contributor", "muse-spark-1.2", undefined]) {
      expect(museServeArgs(v, false, model)).toEqual([...trust, ...off, "--contributor-mode", "off"]);
    }
  });

  it("omits workspace flags on older and unknown CLIs", () => {
    expect(museServeArgs("Muse Code 1.4.14 (1.4.14-R7309.1)", false)).toEqual(["--contributor-mode", "off"]);
    expect(museServeArgs("Muse Code 1.3.20", false)).toEqual(["--contributor-mode", "off"]);
    expect(museServeArgs("", false)).toEqual(["--contributor-mode", "off"]);
    expect(museServeArgs(null, false)).toEqual(["--contributor-mode", "off"]);
    expect(museServeArgs("Muse Code 1.4.14 (1.4.14-R7309.1)", true)).toEqual(["--contributor-mode", "off"]);
  });
});

it.each([
  ["win32", "Muse Code 1.5.5 (1.5.5-R11585.1)", false, true],
  ["win32", "1.6.0-R1.1", false, true],
  ["win32", "Muse Code 2.0.1", false, true],
  ["win32", "Muse Code 1.5.4 (1.5.4-R1.1)", false, false],
  ["win32", null, false, false],
  ["win32", "Muse Code 1.5.5", true, false],
  ["linux", "Muse Code 1.5.5", false, false],
  ["darwin", "Muse Code 1.5.5", false, false],
] as const)("on %s with %s (WSL %s) the sandbox is off: %s", (platform, version, wsl, off) => {
  const mock = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  try {
    expect(museNoSandbox(version, wsl)).toBe(off);
  } finally {
    mock.mockRestore();
  }
});

describe.runIf(process.platform === "win32")("museDirectHost (launcher mirror)", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-muse-launcher-"));
    return { dir, ...fakeMuseInstall(dir, "unused.js") };
  };
  const checkedAt = (dir: string, seconds: number) => writeFileSync(join(dir, ".muse-update-checked-at"), `${seconds}\n`);

  it("names the active exe and hands it the launcher's env", () => {
    const { dir, cli, exe } = setup();
    expect(museDirectHost(cli, { PATH: "p" })).toEqual({
      command: exe,
      version: "1.4.18-R1.1",
      env: { PATH: "p", PSExecutionPolicyPreference: "Bypass", MUSE_RELEASE_INFO: readFileSync(join(dir, ".muse-release-info.json"), "utf8") },
    });
  });

  it("drops release info that names another build, like the launcher", () => {
    const { dir, cli } = setup();
    writeFileSync(join(dir, ".muse-release-info.json"), museReleaseInfo("1.4.17-R1.1"));
    expect(museDirectHost(cli, { MUSE_RELEASE_INFO: "stale" })?.env).not.toHaveProperty("MUSE_RELEASE_INFO");
  });

  it.each<[string, Record<string, string>, (dir: string, exe: string) => void]>([
    ["the exe it names is missing", {}, (_dir, exe) => rmSync(exe)],
    ["a sync update is asked for", { MUSE_SYNC_UPDATE: "1" }, () => {}],
    ["the channel switches", { MUSE_CHANNEL: "muse-canary" }, () => {}],
    ["the channel is unsupported", { MUSE_CHANNEL: "nightly" }, () => {}],
    ["the version is malformed", {}, (dir) => writeFileSync(join(dir, ".muse-version"), "latest\n")],
    ["an install is running", { MUSE_LAUNCHER_INSTALL: "1" }, () => {}],
    ["an internal update is running", { MUSE_INTERNAL_UPDATE: "1" }, () => {}],
  ])("keeps the launcher when %s", (_, env, edit) => {
    const { dir, cli, exe } = setup();
    edit(dir, exe);
    expect(museDirectHost(cli, env)).toBeNull();
  });

  it("runs the active exe directly even when the update stamp is stale or unreadable", () => {
    const { dir, cli, exe } = setup();
    checkedAt(dir, 0);
    expect(museDirectHost(cli, {})?.command).toBe(exe);
    expect(museDirectHost(cli, { MUSE_UPDATE_INTERVAL_SECONDS: "5" })?.command).toBe(exe);
    writeFileSync(join(dir, ".muse-update-checked-at"), "soon\n");
    expect(museDirectHost(cli, {})?.command).toBe(exe);
    expect(museDirectHost(cli, { MUSE_SYNC_UPDATE: "1", MUSE_NO_AUTO_UPDATE: "1" })?.command).toBe(exe);
  });

  it("leaves a CLI that is not the Muse launcher alone", () => {
    expect(museDirectHost(process.execPath, {})).toBeNull();
  });

  it("keeps the launcher for a configured CLI with fixed args", () => {
    const { cli } = setup();
    expect(museDirectHost(`"${cli}" --profile work`, {})).toBeNull();
  });
});

describe.runIf(process.platform === "win32")("Windows Muse discovery", () => {
  beforeEach(() => {
    vi.stubEnv("LOCALAPPDATA", mkdtempSync(join(testHome(), "local-")));
    vi.stubEnv("PATH", testHome());
    vi.stubEnv("OMB_EXTRA_PATH", "");
    vi.stubEnv("META_API_KEY", "");
    resetPathCacheForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetPathCacheForTests();
    setWslGateForTests(null);
  });

  it("finds a cold native install on the next picker refresh without a PATH change", async () => {
    const dir = join(process.env.LOCALAPPDATA!, "Programs", "muse");
    setWslGateForTests({ env: { ORBIT_NO_WSL: "1" } });
    const registry = new ProviderRegistry([MspMuseAgentDriver], { cacheDir: testHome() });
    const exec = vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, cb) => cb(Object.assign(new Error("ENOENT"), { code: "ENOENT" }), ""));
    try {
      await registry.load({ muse: { driver: "museAgent" } });
      expect((await registry.describe())[0].snapshot).toMatchObject({ state: "unavailable", cliMissing: true });
      mkdirSync(dir, { recursive: true });
      fakeMuseInstall(dir, "unused.js", "1.5.1-R11278.1");
      exec.mockClear().mockImplementation((_cli, _args, opts, cb) => {
        // Simulate a 20 s cold start without sleeping or launching PowerShell.
        if (Number(opts.timeout) < 20_000) cb(Object.assign(new Error("timeout"), { killed: true }), "");
        else cb(null, "Muse Code 1.5.1 (1.5.1-R11278.1)");
      });
      const [row] = await registry.describe({ refresh: true });
      expect(row.cliCandidates?.[0]?.toLowerCase()).toBe(join(dir, "muse.cmd").toLowerCase());
      expect(row.snapshot).toMatchObject({ state: "available", authenticated: false, version: expect.stringContaining("1.5.1") });
      expect(row.models.options).toEqual(MSP_MUSE_MODELS.options);
      expect(exec).not.toHaveBeenCalled();

      const listRunning = vi.fn(() => "");
      setWslGateForTests({ env: {}, listRunning });
      await registry.get("muse")!.snapshot();
      expect(listRunning).not.toHaveBeenCalled();
    } finally {
      await registry.disposeAll();
    }
  });

  it.each(["muse", "wsl muse"])("only describes an explicit WSL install as asleep for %s", async (cli) => {
    setWslGateForTests({ env: {}, listRunning: () => "" });
    vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, cb) => cb(Object.assign(new Error("ENOENT"), { code: "ENOENT" }), ""));
    const instance = await MspMuseAgentDriver.create({
      instanceId: "muse", displayName: "Muse", enabled: true, environment: {}, config: { cli, fullAuto: false },
    });
    try {
      const snapshot = await instance.snapshot();
      if (cli === "muse") expect(snapshot).toMatchObject({ state: "unavailable", cliMissing: true });
      else expect(snapshot.reason).toBe("WSL isn't running");
    } finally {
      await instance.dispose();
    }
  });
});

describe("MSP Muse driver", () => {
  it("offers sign-in and frees a signed-out thread before completion", async () => {
    setWslGateForTests({ env: { ORBIT_NO_WSL: "1" } });
    const home = mkdtempSync(join(tmpdir(), "omb-muse-signed-out-"));
    const instance = await MspMuseAgentDriver.create({
      instanceId: "muse-signed-out",
      displayName: "Muse",
      enabled: true,
      environment: {
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
        MUSE_AUTH_PATH: join(home, "auth.json"), META_API_KEY: "", ORBIT_NO_WSL: "1",
      },
      config: { cli: "missing-muse-cli", fullAuto: false },
    });
    const errors: unknown[] = [];
    const busyAtCompletion: boolean[] = [];
    instance.adapter.onEvent((event) => {
      if (event.type === "runtime.error") errors.push(event);
      if (event.type === "turn.completed") busyAtCompletion.push(instance.adapter.hasSession("signed-out"));
    });
    try {
      await instance.adapter.sendTurn({ threadId: "signed-out", text: "say hi", cwd: home });
      expect(busyAtCompletion).toEqual([false]);
      expect(errors).toContainEqual(expect.objectContaining({ signIn: true, message: expect.stringContaining("muse login") }));
      await instance.adapter.sendTurn({ threadId: "signed-out", text: "say hi again", cwd: home });
      expect(busyAtCompletion).toEqual([false, false]);
    } finally {
      await instance.dispose();
      setWslGateForTests(null);
    }
  });

  it("offers only Ember and selects it by default", () => {
    expect(MSP_MUSE_MODELS.default).toBe("muse-ember-1.1");
    expect(MSP_MUSE_MODELS.options.map((o) => o.id)).toEqual([
      "muse-ember-1.1",
    ]);
    expect(MspMuseAgentDriver.models).toEqual(MSP_MUSE_MODELS);
  });

  it("offers Ember's recorded CLI effort variants", () => {
    const { reply } = JSON.parse(readFileSync(new URL("../../../test/fixtures/recorded/muse/model-list.json", import.meta.url), "utf8"));
    const ember = reply.models.find((model: { modelId: string }) => model.modelId === "muse-ember-1.1");
    expect(ember.variants).toEqual([...MSP_MUSE_EFFORT_LEVELS]);
  });

  it("registers behind the same museAgent kind the fleet keys on", () => {
    expect(MspMuseAgentDriver.driverKind).toBe("museAgent");
    expect(MspMuseAgentDriver.metadata.displayName).toBe("Meta Muse");
  });

  it("decodes the shared instance config with the platform CLI default", () => {
    expect(MspMuseAgentDriver.decodeConfig({}).cli).toBe(museDefaultCli());
    expect(MspMuseAgentDriver.decodeConfig({ cli: "custom-muse", fullAuto: true })).toMatchObject({
      cli: "custom-muse",
      fullAuto: true,
    });
    expect(MspMuseAgentDriver.defaultConfig().cli).toBe(museDefaultCli());
  });

  it("advertises the six CLI /effort tiers", async () => {
    expect([...MSP_MUSE_EFFORT_LEVELS]).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    const instance = await MspMuseAgentDriver.create({
      instanceId: "msp-effort-caps",
      displayName: "MSP Effort",
      environment: {},
      enabled: true,
      config: { cli: "missing-muse-cli", fullAuto: false },
    });
    try {
      expect(instance.adapter.capabilities.effortLevels).toEqual([...MSP_MUSE_EFFORT_LEVELS]);
    } finally {
      await instance.dispose();
    }
  });

  it("leaves the Muse default unset so the CLI keeps its own (high)", () => {
    for (const model of ["muse-spark-1.3", "muse-spark-1.3-contributor", "muse-spark-1.2"]) {
      expect(defaultModelEffort("museAgent", model, [...MSP_MUSE_EFFORT_LEVELS])).toBeUndefined();
    }
    expect(defaultModelEffort("claudeAgent", "claude-sonnet-5-6", ["low", "medium", "high", "xhigh", "max"])).toBe(
      "high",
    );
  });

  it("gates turns on the ambient login, not a stored-file probe alone", async () => {
    const offline = await MspMuseAgentDriver.create({
      instanceId: "msp-auth-off",
      displayName: "MSP Auth",
      environment: {},
      enabled: true,
      config: { cli: "missing-muse-cli", fullAuto: false },
    });
    expect(await offline.snapshot()).toMatchObject({ state: "unavailable" });
    await offline.dispose();
  });
});
