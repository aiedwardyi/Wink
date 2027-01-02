import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { testHome } from "../testing/test-home.ts";
import { SIGN_IN_ANSWER_MS } from "./auth-status.ts";

const { seenTimeouts, respondAccount, accountDelayMs, accountValue, spawnCount } = vi.hoisted(() => ({
  seenTimeouts: [] as { cli: string; args: string[]; timeout?: number }[],
  respondAccount: { current: null as (() => void) | null },
  accountDelayMs: { current: 0 },
  accountValue: { current: { type: "chatgpt", email: "second@example.com" } as { type: string; email?: string } | null },
  spawnCount: { current: 0 },
}));

vi.mock("../procs.ts", async (original) => ({
  ...await original<typeof import("../procs.ts")>(),
  cliRevision: () => null,
  killCliTree: (child: EventEmitter) => { child.emit("close", 0); },
  execCli: (cli: string, args: string[], opts: { timeout?: number } | undefined, done: (err: Error | null, stdout: string, stderr?: string) => void) => {
    seenTimeouts.push({ cli, args, timeout: opts?.timeout });
    if (args[0] === "--version") return done(null, "1.0.0", "");
    if (args[0] === "login" && args[1] === "--status") return done(null, "Signed in as: user@example.com", "");
    return done(null, "Logged in using ChatGPT", "");
  },
  cliVersion: (cli: string, opts: { timeout?: number } | undefined, done: (version: string | null) => void) => {
    seenTimeouts.push({ cli, args: ["--version"], timeout: opts?.timeout });
    done("1.0.0");
  },
  spawnCli: () => {
    const stdout = new PassThrough();
    let client = "";
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      stdin: new Writable({
        write(chunk, _enc, done) {
          for (const line of String(chunk).split("\n")) {
            if (!line.trim()) continue;
            const req = JSON.parse(line);
            if (req.method === "initialize") client = req.params?.clientInfo?.name ?? "";
            if (req.method === "account/read" && client === "wink_accounts") {
              spawnCount.current += 1;
              const reply = () => stdout.write(`${JSON.stringify({ id: req.id, result: { account: accountValue.current } })}\n`);
              if (accountDelayMs.current > 0) {
                respondAccount.current = reply;
              } else {
                queueMicrotask(reply);
              }
              continue;
            }
            const result = req.method === "model/list" ? { data: [{ id: "gpt-6.1-sol", isDefault: true }], nextCursor: null } : {};
            if (req.id !== undefined) queueMicrotask(() => stdout.write(`${JSON.stringify({ id: req.id, result })}\n`));
          }
          done();
        },
      }),
    });
    return child;
  },
}));

vi.mock("./codex-catalog.ts", async (original) => ({
  ...await original<typeof import("./codex-catalog.ts")>(),
  awaitDyingAppServers: vi.fn(async () => {}),
  retireAppServer: vi.fn((child: EventEmitter) => child.emit("close", 0)),
}));

import { CodexDriver } from "./codex.ts";
import { parseCodexAccount } from "./codex-account.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { antigravityFileStore } from "./antigravity-home.ts";
import { createAcpDriver, type AcpSupport } from "./acp/core.ts";
import { GrokAgentDriver, grokSupport } from "./acp/grok.ts";
import { museIsAuthenticated } from "./acp/muse.ts";
import { MspMuseAgentDriver } from "./msp/muse.ts";

afterEach(() => {
  vi.useRealTimers();
  seenTimeouts.length = 0;
  respondAccount.current = null;
  accountDelayMs.current = 0;
  accountValue.current = { type: "chatgpt", email: "second@example.com" };
  spawnCount.current = 0;
});

describe("FL-015: slow sign-in and version checks never misreport signed-in engines as signed out", () => {
  it("keeps a slow added Codex account checking past 8 s, lands signed-in via onSignInChanged, and stays usable during a slow refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const home = join(testHome(), "codex-second");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: "x." + Buffer.from(JSON.stringify({ email: "second@example.com" })).toString("base64url") + ".x" },
    }));
    const identity = parseCodexAccount({ account: accountValue.current }).identity!;
    const account = { id: "acct_second", of: "codex", home, generation: 1, identity };
    accountDelayMs.current = 12_000;

    const live = await CodexDriver.create({
      instanceId: account.id,
      displayName: "Codex",
      enabled: true,
      config: { cli: "stub-codex", fullAuto: false },
      environment: {},
      account,
      deferCatalog: Promise.resolve(),
    });
    try {
      const late = vi.fn();
      live.onSignInChanged?.(late);

      const first = live.snapshot({ refresh: true });
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await first).toMatchObject({ state: "available", authenticated: undefined, signInPending: true });

      // Past the old 8 s cutoff (12 s): the real answer arrives and confirms sign-in.
      await vi.advanceTimersByTimeAsync(9_000);
      respondAccount.current?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toHaveBeenCalledWith(expect.objectContaining({ authenticated: true, account: "second@example.com" }));
      expect(live.matchesLogin?.()).toBe(true);

      // A later slow refresh keeps the confirmed account usable while pending.
      respondAccount.current = null;
      const slow = live.snapshot({ refresh: true });
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await slow).toMatchObject({ state: "available", authenticated: undefined, signInPending: true });
      expect(live.matchesLogin?.()).toBe(true);
    } finally {
      await live.dispose();
    }
  });

  it("uses SIGN_IN_ANSWER_MS (30 s) for --version and status checks in Antigravity, Grok (ACP), and Muse (MSP)", async () => {
    const agy = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: "Gemini (Antigravity)",
      enabled: true,
      config: { cli: "stub-agy", fullAuto: false },
      environment: {},
    });
    await agy.snapshot();
    await agy.dispose();

    const agyHome = join(testHome(), "agy-home");
    mkdirSync(agyHome, { recursive: true });
    await antigravityFileStore(agyHome).status("stub-agy", {});

    const grok = await GrokAgentDriver.create({
      instanceId: "grok",
      displayName: "Grok",
      enabled: true,
      config: { cli: "stub-grok", fullAuto: false },
      environment: {},
    });
    await grok.snapshot();
    await grok.dispose();

    const muse = await MspMuseAgentDriver.create({
      instanceId: "muse",
      displayName: "Meta Muse",
      enabled: true,
      config: { cli: "stub-muse", fullAuto: false },
      environment: {},
    });
    await muse.snapshot();
    await muse.dispose();

    const byCli = (cli: string) => seenTimeouts.filter((row) => row.cli === cli);
    expect(byCli("stub-agy").every((row) => (row.timeout ?? 0) >= SIGN_IN_ANSWER_MS)).toBe(true);
    expect(byCli("stub-grok").every((row) => (row.timeout ?? 0) >= SIGN_IN_ANSWER_MS)).toBe(true);
    expect(byCli("stub-muse").every((row) => (row.timeout ?? 0) >= SIGN_IN_ANSWER_MS)).toBe(true);
  });

  it("keeps Muse sign-in unknown instead of signed out when a WSL auth probe is inconclusive", async () => {
    const empty = { HOME: join(testHome(), "muse-empty"), USERPROFILE: join(testHome(), "muse-empty") };
    expect(await museIsAuthenticated(empty, undefined, { platform: "win32", probeWslAuth: async () => undefined })).toBeUndefined();
    expect(museIsAuthenticated(empty, undefined, { platform: "win32", probeWslAuth: () => undefined })).toBeUndefined();
  });

  it("never calls an unconfirmed added Codex account signed out while its first check is slow, and coalesces overlapping checks", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const home = join(testHome(), "codex-first-slow");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: "x." + Buffer.from(JSON.stringify({ email: "second@example.com" })).toString("base64url") + ".x" },
    }));
    const identity = parseCodexAccount({ account: accountValue.current }).identity!;
    const account = { id: "acct_slow", of: "codex", home, generation: 1, identity };
    accountDelayMs.current = 12_000;

    const live = await CodexDriver.create({
      instanceId: account.id,
      displayName: "Codex",
      enabled: true,
      config: { cli: "stub-codex", fullAuto: false },
      environment: {},
      account,
      deferCatalog: Promise.resolve(),
    });
    try {
      const first = live.snapshot({ refresh: true });
      await vi.advanceTimersByTimeAsync(1_000);
      // While still checking, matchesLogin must be undefined (not confirmed), never false (signed out).
      expect(live.matchesLogin?.()).toBeUndefined();
      // A concurrent refresh joins the same in-flight check instead of spawning another app-server.
      const second = live.snapshot({ refresh: true });
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await first).toMatchObject({ state: "available", authenticated: undefined, signInPending: true });
      expect(await second).toMatchObject({ state: "available", authenticated: undefined, signInPending: true });
      expect(spawnCount.current).toBe(1);
      // Late positive completion confirms sign-in; only a real "no" makes matchesLogin false.
      respondAccount.current?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(live.matchesLogin?.()).toBe(true);
      accountValue.current = null;
      accountDelayMs.current = 0;
      const no = await live.snapshot({ refresh: true });
      expect(no.authenticated).toBe(false);
      expect(live.matchesLogin?.()).toBe(false);
    } finally {
      await live.dispose();
    }
  });

  it("keeps an added Grok/ACP account usable during a slow check and delivers late sign-in via onSignInChanged", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const home = join(testHome(), "grok-slow");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({ xai: { refresh_token: "tok", email: "grok@example.com" } }));
    const identity = grokSupport.accountIdentity!({ GROK_HOME: home })!;
    const account = { id: "acct_grok", of: "grok", home, generation: 1, identity };
    let resolveAuth!: (value: boolean | undefined) => void;
    const slowSupport: AcpSupport = {
      ...grokSupport,
      isAuthenticated: () => new Promise<boolean | undefined>((resolve) => { resolveAuth = resolve; }),
    };
    const driver = createAcpDriver(slowSupport);
    const live = await driver.create({
      instanceId: account.id,
      displayName: "Grok",
      enabled: true,
      config: { cli: "stub-grok", fullAuto: false },
      environment: {},
      account,
    });
    try {
      const late = vi.fn();
      live.onSignInChanged?.(late);
      const pending = live.snapshot({ refresh: true });
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await pending).toMatchObject({ state: "available", authenticated: undefined, signInPending: true });
      expect(live.matchesLogin?.()).toBe(true);
      resolveAuth(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toHaveBeenCalledWith(expect.objectContaining({ authenticated: true, account: "grok@example.com", accountIdentity: identity }));
      // Only a real "no" makes it signed out.
      const next = live.snapshot({ refresh: true });
      await vi.advanceTimersByTimeAsync(3_100);
      await next;
      resolveAuth(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toHaveBeenLastCalledWith(expect.objectContaining({ authenticated: false }));
    } finally {
      await live.dispose();
    }
  });
});
