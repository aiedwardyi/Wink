import { afterAll, describe, expect, it } from "vitest";
import type { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MuseAgentDriver, STATIC_MUSE_MODELS, classifyMuseError, museDefaultCli, museIsAuthenticated, museSubscription, museSignInCommand, museWslFallbackCli, resolveWslMuseCli, withWslKeySharing } from "./muse.ts";
import { BUILT_IN_DRIVERS } from "../builtIn.ts";
import { augmentedPath, resolveCliSpawn } from "../../env-path.ts";
import { createTempDirs } from "../../testing/cleanup.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

it("requires a subscription email and refuses key overrides", () => {
  const auth = join(temps.make(join(tmpdir(), "omb-muse-login-")), "auth.json");
  const env = { MUSE_AUTH_PATH: auth };
  const login = { access_token: "fixture", user_email: "person@example.test" };
  writeFileSync(auth, JSON.stringify({ providers: { meta: login } }));
  expect(museSubscription(env)).toBe(login.user_email);
  expect(museSubscription({ ...env, META_API_KEY: "fixture" })).toBeUndefined();
  writeFileSync(auth, JSON.stringify({ providers: { meta: { ...login, api_key: "fixture" } } }));
  expect(museSubscription(env)).toBeUndefined();
});

describe("Meta Muse driver catalog", () => {
  it("includes Ember from the recorded CLI model list", () => {
    const { reply } = JSON.parse(readFileSync(new URL("../../../test/fixtures/recorded/muse/model-list.json", import.meta.url), "utf8"));
    const ember = reply.models.find((model: { modelId: string }) => model.modelId === "muse-ember-1.1");
    expect(ember).toBeDefined();
    expect(STATIC_MUSE_MODELS.options).toContainEqual({ id: ember.modelId, label: "Meta Muse Ember 1.1" });
  });
  it("rejects empty credentials and honors MUSE_AUTH_PATH", () => {
    const home = temps.make(join(tmpdir(), "omb-muse-auth-shape-"));
    const auth = join(home, "auth.json");
    const env = { HOME: home, MUSE_AUTH_PATH: auth };
    const platform = { platform: "linux" } as const;
    writeFileSync(auth, "{}");
    expect(museIsAuthenticated(env, undefined, platform)).toBe(false);
    writeFileSync(auth, JSON.stringify({ providers: { meta: { access_token: "test-token" } } }));
    expect(museIsAuthenticated(env, undefined, platform)).toBe(true);
  });

  it("accepts a Keychain login that keeps no token in the file", () => {
    const auth = join(temps.make(join(tmpdir(), "omb-muse-keychain-")), "auth.json");
    const env = { HOME: tmpdir(), MUSE_AUTH_PATH: auth };
    writeFileSync(auth, JSON.stringify({ schema_version: 1, providers: { meta: { storage: "keychain", mechanism: "oauth" } } }));
    expect(museIsAuthenticated(env, undefined, { platform: "darwin" })).toBe(true);
  });

  it("serves exactly the three Meta Muse models with the required labels", () => {
    expect(STATIC_MUSE_MODELS.default).toBe("muse-spark-1.3");
    expect(STATIC_MUSE_MODELS.options).toEqual([
      { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
      { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
      { id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" },
    ]);
  });

  it("registers as the Meta Muse engine on the muse CLI", () => {
    expect(MuseAgentDriver.driverKind).toBe("museAgent");
    expect(MuseAgentDriver.metadata.displayName).toBe("Meta Muse");
    expect(MuseAgentDriver.models).toEqual(STATIC_MUSE_MODELS);
  });

  it("advertises subscription windows and the official installer", () => {
    expect(MuseAgentDriver.install?.command?.linux).toContain("https://dev.meta.ai/install.sh");
    expect(MuseAgentDriver.install?.command?.darwin).toContain("https://dev.meta.ai/install.sh");
    // Native Muse owns the Windows install; WSL remains an explicit fallback.
    expect(museSignInCommand("darwin")).toBe("muse login");
    expect(museSignInCommand("win32")).toBe("muse login");
    expect(MuseAgentDriver.install?.signInCommand).toBe(museSignInCommand());
  });

  it("accepts META_API_KEY without a stored login", () => {
    // Isolated from the real home: an ambient developer login must not leak
    // into (or out of) this assertion. Pinned off-win32 so the `false` cases
    // never reach the real WSL probe, which CI cannot control.
    const platform = { platform: "linux" } as const;
    const home = temps.make(join(tmpdir(), "omb-muse-nologin-home-"));
    const env = { HOME: home, XDG_CONFIG_HOME: temps.make(join(tmpdir(), "omb-muse-nologin-xdg-")) };
    expect(museIsAuthenticated({ ...env, META_API_KEY: "meta-key" }, undefined, platform)).toBe(true);
    expect(museIsAuthenticated(env, undefined, platform)).toBe(false);
    expect(museIsAuthenticated({ ...env, META_API_KEY: "  " }, undefined, platform)).toBe(false);
  });

  it("accepts native Windows login and falls back to the WSL-side login", () => {
    const home = temps.make(join(tmpdir(), "omb-muse-win-home-"));
    const xdg = temps.make(join(tmpdir(), "omb-muse-win-xdg-"));
    mkdirSync(join(xdg, "muse"), { recursive: true });
    writeFileSync(join(xdg, "muse", "auth.json"), JSON.stringify({ providers: { meta: { access_token: "native" } } }));
    const env = { HOME: home, XDG_CONFIG_HOME: xdg };
    expect(museIsAuthenticated(env, undefined, { platform: "win32", probeWslAuth: () => false })).toBe(true);
    const empty = { HOME: home, XDG_CONFIG_HOME: temps.make(join(tmpdir(), "omb-muse-win-empty-")) };
    expect(museIsAuthenticated(empty, undefined, { platform: "win32", probeWslAuth: () => true })).toBe(true);
    expect(museIsAuthenticated(empty, undefined, { platform: "win32", probeWslAuth: () => false })).toBe(false);
    // a probe that throws (no WSL, timeout) reads as logged out, never crashes
    expect(museIsAuthenticated(empty, undefined, {
      platform: "win32",
      probeWslAuth: () => {
        throw new Error("wsl missing");
      },
    })).toBe(false);
  });

  it("hands the WSL fallback probe the augmented PATH, not the bare GUI one", () => {
    let seen: NodeJS.ProcessEnv | undefined;
    const env = { PATH: "/gui/bin", HOME: "/tmp/win-home" };
    expect(
      museIsAuthenticated(env, undefined, {
        platform: "win32",
        probeWslAuth: (probeEnv) => {
          seen = probeEnv;
          return true;
        },
      }),
    ).toBe(true);
    // System32 (and the rest of the augmented PATH) rides along so wsl.exe
    // resolves; the caller's own entries survive underneath it.
    expect(seen?.PATH).toBe(augmentedPath());
    expect(seen?.HOME).toBe("/tmp/win-home");
  });

  it("accepts the native Windows login file and still supports WSL fallback", () => {
    const home = temps.make(join(tmpdir(), "omb-muse-stale-home-"));
    const xdg = temps.make(join(tmpdir(), "omb-muse-stale-xdg-"));
    mkdirSync(join(xdg, "muse"), { recursive: true });
    writeFileSync(join(xdg, "muse", "auth.json"), JSON.stringify({ providers: { meta: { access_token: "stale-windows-copy" } } }));
    const env = { HOME: home, XDG_CONFIG_HOME: xdg };
    // The same file counts off-Windows, where the process reads it directly.
    expect(museIsAuthenticated(env, undefined, { platform: "linux" })).toBe(true);
    // On win32 this is the native login file, so it counts before probing WSL.
    expect(museIsAuthenticated(env, undefined, { platform: "win32", probeWslAuth: () => false })).toBe(true);
    expect(museIsAuthenticated(env, undefined, { platform: "win32", probeWslAuth: () => true })).toBe(true);
    expect(museIsAuthenticated({ ...env, META_API_KEY: "meta-key" }, undefined, { platform: "win32", probeWslAuth: () => false })).toBe(true);
  });

  it("reads the sign-in command for this platform", () => {
    expect(museSignInCommand("win32")).toBe("muse login");
    expect(museSignInCommand("linux")).toBe("muse login");
    expect(museSignInCommand("darwin")).toBe("muse login");
    expect(MuseAgentDriver.install?.signInCommand).toBe(museSignInCommand());
  });

  it("accepts the stored OIDC login at the XDG path", () => {
    const home = temps.make(join(tmpdir(), "omb-muse-home-"));
    const xdg = temps.make(join(tmpdir(), "omb-muse-xdg-"));
    mkdirSync(join(xdg, "muse"), { recursive: true });
    writeFileSync(join(xdg, "muse", "auth.json"), JSON.stringify({ providers: { meta: { access_token: "stored" } } }));
    // Pin off-win32 so the assertion stays independent of the host's login.
    const platform = { platform: "linux" } as const;
    expect(museIsAuthenticated({ HOME: home, XDG_CONFIG_HOME: xdg }, undefined, platform)).toBe(true);
    expect(museIsAuthenticated({ HOME: home, XDG_CONFIG_HOME: temps.make(join(tmpdir(), "omb-muse-empty-")) }, undefined, platform)).toBe(false);
  });

  it("classifies auth failures without coupling to messages", () => {
    expect(classifyMuseError({ code: "AUTH_REQUIRED" })).toBe("invalid_credentials");
    expect(classifyMuseError({ code: "QUOTA_EXCEEDED" })).toBe("quota_or_region_restriction");
    expect(classifyMuseError({ code: -32601 })).toBeUndefined();
  });

  it("reads the provider code inside a -32000 envelope before falling back", () => {
    expect(classifyMuseError({ code: -32000, data: { code: "QUOTA_EXCEEDED" } })).toBe("quota_or_region_restriction");
    expect(classifyMuseError({ code: -32000, data: { error: { code: "REGION_RESTRICTED" } } })).toBe("quota_or_region_restriction");
    expect(classifyMuseError({ code: -32000, data: { error: { code: "SUBSCRIPTION_INACTIVE" } } })).toBe("inactive_subscription");
    expect(classifyMuseError({ code: -32000, data: { code: "AUTH_REQUIRED" } })).toBe("invalid_credentials");
    // no inner code (e.g. the harness auth-required envelope) keeps the old fallback
    expect(classifyMuseError({ code: -32000, message: "Authentication required", data: { providerId: "muse" } })).toBe("invalid_credentials");
    expect(classifyMuseError({ code: -32000 })).toBe("invalid_credentials");
    expect(classifyMuseError({ code: -32000, data: { code: "SOMETHING_NEW" } })).toBe("invalid_credentials");
  });

  it("replaces OpenCode in the built-in fleet", () => {
    const kinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind);
    expect(kinds).toContain("museAgent");
    expect(kinds).not.toContain("opencodeGo");
  });

  it("prefers the native CLI on Windows and other platforms", () => {
    expect(museDefaultCli("win32")).toBe("muse");
    expect(museDefaultCli("linux")).toBe("muse");
    expect(museDefaultCli("darwin")).toBe("muse");
  });

  it("carries an explicit WSL Muse argv without a shell", () => {
    const resolved = resolveCliSpawn("wsl muse", ["serve"]);
    // PATHEXT-aware whichWin can return uppercase `wsl.EXE` on win32, so the
    // match is case-insensitive; Windows executes it either way.
    expect(resolved.command).toMatch(/wsl(\.exe)?$/i);
    expect(resolved.args).toEqual(["muse", "serve"]);
  });

  it("shares META_API_KEY into WSL instead of dropping it at the boundary", () => {
    const env: Record<string, string | undefined> = { META_API_KEY: "meta-key" };
    withWslKeySharing(env);
    expect(env.WSLENV).toBe("META_API_KEY");
    const existing: Record<string, string | undefined> = { META_API_KEY: "meta-key", WSLENV: "FOO/bar" };
    withWslKeySharing(existing);
    expect(existing.WSLENV).toBe("FOO/bar:META_API_KEY");
    const missing: Record<string, string | undefined> = {};
    withWslKeySharing(missing);
    expect(missing.WSLENV).toBeUndefined();
  });

  it("installs the native Windows launcher with PowerShell", () => {
    expect(MuseAgentDriver.install?.command?.win32).toBe('powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://dev.meta.ai/install.ps1 | iex"');
  });

  it("retries a bare CLI override through WSL instead of asking for a filepath", () => {
    expect(museWslFallbackCli("muse")).toBe("wsl muse");
    expect(museWslFallbackCli("  muse  ")).toBe("wsl muse");
    expect(museWslFallbackCli("C:\\tools\\muse.exe")).toBe("wsl C:\\tools\\muse.exe");
    // already wrapped: nothing to fall back to
    expect(museWslFallbackCli("wsl muse")).toBeNull();
    expect(museWslFallbackCli("wsl.exe muse")).toBeNull();
    expect(museWslFallbackCli("WSL muse")).toBeNull();
  });

  describe("resolveWslMuseCli", () => {
    const runFor = (stdout: string | null, err: Error | null = null) => {
      const seen: Array<{ command: string; args: string[] }> = [];
      const run = ((command: string, args: string[], _options: unknown, cb: (e: Error | null, out: string) => void) => {
        seen.push({ command, args });
        queueMicrotask(() => cb(err, stdout ?? ""));
      }) as unknown as typeof execFile;
      return { seen, run };
    };

    it("resolves bare muse through a login shell to an absolute WSL path", async () => {
      const { seen, run } = runFor("/home/ed/.local/bin/muse\n");
      await expect(resolveWslMuseCli("wsl muse", {}, run)).resolves.toBe("wsl /home/ed/.local/bin/muse");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.command).toMatch(/wsl(\.exe)?$/i);
      expect(seen[0]?.args).toEqual(["bash", "-lc", "command -v muse"]);
    });

    it("resolves a bare override the same way, so turns and probe share the winner", async () => {
      const { run } = runFor("/home/ed/.local/bin/muse\n");
      await expect(resolveWslMuseCli("muse", {}, run)).resolves.toBe("wsl /home/ed/.local/bin/muse");
    });

    it("ignores profile echoes and takes the single absolute line", async () => {
      const { run } = runFor("motd noise\n/home/ed/.local/bin/muse\n");
      await expect(resolveWslMuseCli("wsl muse", {}, run)).resolves.toBe("wsl /home/ed/.local/bin/muse");
    });

    it("fails closed on exec errors, empty output, and ambiguous paths", async () => {
      const failing = runFor(null, new Error("wsl missing"));
      await expect(resolveWslMuseCli("wsl muse", {}, failing.run)).resolves.toBeNull();
      expect(failing.seen).toHaveLength(1);
      const empty = runFor("\n");
      await expect(resolveWslMuseCli("wsl muse", {}, empty.run)).resolves.toBeNull();
      const relative = runFor("muse\n");
      await expect(resolveWslMuseCli("wsl muse", {}, relative.run)).resolves.toBeNull();
      const ambiguous = runFor("/opt/muse\n/home/ed/.local/bin/muse\n");
      await expect(resolveWslMuseCli("wsl muse", {}, ambiguous.run)).resolves.toBeNull();
    });

    it("leaves custom spellings alone instead of reinterpreting them", async () => {
      const { seen, run } = runFor("/home/ed/.local/bin/muse\n");
      await expect(resolveWslMuseCli("C:\\tools\\muse.exe", {}, run)).resolves.toBeNull();
      await expect(resolveWslMuseCli("wsl /opt/bin/muse", {}, run)).resolves.toBeNull();
      await expect(resolveWslMuseCli("wsl muse --flag", {}, run)).resolves.toBeNull();
      expect(seen).toEqual([]);
    });
  });
});
