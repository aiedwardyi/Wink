import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountService } from "../accounts.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { signedOutLogin } from "../limit-handoff.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import * as auth from "./antigravity-auth.ts";
import { ANTIGRAVITY_KEYRINGS, antigravityKeyringSignOut, antigravitySignIn, forgetAntigravitySignIn, probeAntigravitySignIn, readAntigravityAccount, readAntigravityLogSignIn, readAntigravitySignedInAt, signedOutMarkFile } from "./antigravity-auth.ts";

// Spied on below: a mark another process holds open cannot be removed.
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));

const execFile = vi.fn();
const [legacy, unified] = ANTIGRAVITY_KEYRINGS;

it("checks a background run without listing logs on the server thread", async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-logs-"));
  try {
    const env = { HOME: home };
    const hold = auth.antigravitySignInHold(join(home, "held"), () => env, () => true, async () => []);
    const reads = vi.spyOn(fs, "readdirSync");
    const run = await hold.watch(env);
    await run.failed();
    expect(reads).toHaveBeenCalledTimes(0);
  } finally {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  }
});

describe("Antigravity keyring sign-in", () => {
  it.each([
    ["Target: LegacyGeneric:target=gemini:antigravity\nUser: antigravity", true],
    ["Target: LegacyGeneric:target=gemini:other\nUser: antigravity", false],
    ["Target: LegacyGeneric:target=gemini:antigravity-other", false],
    ["Target: LegacyGeneric:target=gemini:antigravity-unified\r\nUser: antigravity-unified", true],
    ["Target: LegacyGeneric:target=gemini:antigravity-unified-x", false],
    ["Target: OtherLegacyGeneric:target=gemini:antigravity-unified", false],
    ["", false],
  ])("checks only the exact Windows entry: %s", async (stdout, expected) => {
    execFile.mockImplementation((_file, _args, _opts, done) => done(null, stdout));
    expect(await probeAntigravitySignIn("win32", execFile)).toBe(expected);
    expect(execFile).toHaveBeenLastCalledWith("cmdkey.exe", ["/list"], expect.objectContaining({ windowsHide: true, timeout: 3000 }), expect.any(Function));
  });

  it.each([null, { code: 44 }, { killed: true, code: "ETIMEDOUT" }])("checks macOS without reading the password: %j", async (error) => {
    execFile.mockClear();
    execFile.mockImplementation((_file, _args, _opts, done) => done(error, ""));
    expect(await probeAntigravitySignIn("darwin", execFile)).toBe(error === null ? true : error.code === 44 ? false : undefined);
    expect(execFile).toHaveBeenCalledTimes(ANTIGRAVITY_KEYRINGS.length);
    for (const target of ANTIGRAVITY_KEYRINGS) {
      expect(execFile).toHaveBeenCalledWith("security", ["find-generic-password", "-s", "gemini", "-a", target.split(":")[1]], expect.objectContaining({ timeout: 3000 }), expect.any(Function));
    }
  });

  it.each([
    [44, 0, true],
    [1, 0, true],
    [0, 1, true],
    [44, 1, undefined],
    [1, 44, undefined],
  ] as const)("combines macOS account results %i and %i", async (oldCode, unifiedCode, expected) => {
    execFile.mockImplementation((_file, args, _opts, done) => {
      const code = args.at(-1) === "antigravity-unified" ? unifiedCode : oldCode;
      done(code === 0 ? null : { code }, "");
    });
    expect(await probeAntigravitySignIn("darwin", execFile)).toBe(expected);
  });

  it("keeps a refusal over a saved unified login", async () => {
    execFile.mockImplementation((_file, _args, _opts, done) => done(null, "LegacyGeneric:target=" + unified));
    const signIn = antigravitySignIn(() => probeAntigravitySignIn("win32", execFile));
    expect(await signIn.check()).toBe(true);
    signIn.refuse();
    expect(await signIn.check(true)).toBe(false);
  });

  it("leaves Windows timeouts and unsupported Linux unknown", async () => {
    execFile.mockImplementation((_file, _args, _opts, done) => done({ killed: true }, ""));
    expect(await probeAntigravitySignIn("win32", execFile)).toBeUndefined();
    execFile.mockClear();
    expect(await probeAntigravitySignIn("linux", execFile)).toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(ANTIGRAVITY_KEYRINGS)("deletes %s on Windows and macOS only", async (target) => {
    execFile.mockImplementation((_file, _args, _opts, done) => done(null, ""));
    expect(await forgetAntigravitySignIn(target, "win32", execFile)).toBe(true);
    expect(execFile).toHaveBeenLastCalledWith("cmdkey.exe", ["/delete:" + target], expect.objectContaining({ windowsHide: true, timeout: 5000 }), expect.any(Function));
    expect(await forgetAntigravitySignIn(target, "darwin", execFile)).toBe(true);
    expect(execFile).toHaveBeenLastCalledWith("security", ["delete-generic-password", "-s", "gemini", "-a", target.split(":")[1]], expect.objectContaining({ timeout: 5000 }), expect.any(Function));
    execFile.mockImplementation((_file, _args, _opts, done) => done({ code: 1 }, ""));
    expect(await forgetAntigravitySignIn(target, "win32", execFile)).toBe(false);
    execFile.mockClear();
    expect(await forgetAntigravitySignIn(target, "linux", execFile)).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(["win32", "darwin"] as const)("refuses to delete unrelated entries (%s)", async (platform) => {
    execFile.mockImplementation((_file, _args, _opts, done) => done(null, ""));
    execFile.mockClear();
    const others = [
      "omb-test-0b5e3c1e-5d1a-4c55-9d43-3f0c6f1f8d10:antigravity", "gemini:other", "other:antigravity", "Gemini:antigravity",
      "gemini:antigravity-other", "gemini:antigravity-unified-x", "gemini", ":antigravity", "gemini:", "",
      ...ANTIGRAVITY_KEYRINGS.flatMap(target => [target + " ", target + "\n"]),
    ];
    for (const target of others) {
      // SAFETY: a JavaScript caller can pass any string; the literal type is the compile-time half of this guard.
      expect(await forgetAntigravitySignIn(target as typeof ANTIGRAVITY_KEYRINGS[number], platform, execFile)).toBe(false);
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("lets newer turn evidence beat a cached check in both directions", async () => {
    const probe = vi.fn(async () => true);
    const auth = antigravitySignIn(probe);
    expect(await auth.check()).toBe(true);
    auth.record(false);
    expect(await auth.check()).toBe(false);
    auth.record(true);
    expect(await auth.check()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    probe.mockResolvedValue(false);
    expect(await auth.check(true)).toBe(false);
    probe.mockResolvedValue(true);
    expect(await auth.check()).toBe(true);
  });

  it("keeps agy's refusal over a sign-in that is still saved, until agy signs in after it", async () => {
    let signedInAt: number | undefined = 900;
    const probe = vi.fn(async () => true);
    const auth = antigravitySignIn(probe, () => undefined, () => signedInAt, () => 1_000);
    expect(await auth.check()).toBe(true);
    auth.refuse();
    expect(await auth.check()).toBe(false);
    // The refused run's own startup sign-in is older than the refusal.
    expect(await auth.check(true)).toBe(false);
    signedInAt = 1_000;
    expect(await auth.check(true)).toBe(false);
    signedInAt = undefined;
    expect(await auth.check(true)).toBe(false);
    signedInAt = 1_001;
    expect(await auth.check()).toBe(true);
  });

  it("ends a refusal on a turn that went through, and reads nothing saved as signed out either way", async () => {
    const probe = vi.fn<() => Promise<boolean | undefined>>(async () => true);
    const auth = antigravitySignIn(probe, () => undefined, () => undefined);
    auth.refuse();
    expect(await auth.check(true)).toBe(false);
    auth.record(true);
    expect(await auth.check(true)).toBe(true);
    auth.refuse();
    probe.mockResolvedValue(undefined);
    expect(await auth.check(true)).toBe(false);
    auth.record(true);
    probe.mockResolvedValue(false);
    expect(await auth.check(true)).toBe(false);
  });

  it("keeps agy's refusal across a restart, until a turn goes through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-refused-"));
    try {
      const mark = () => signedOutMarkFile(join(dir, "gemini-sign-in-refused"));
      const open = () => antigravitySignIn(async () => true, () => undefined, () => 900, () => 1_000, mark());
      open().refuse();
      const reopened = open();
      expect(await reopened.check(true)).toBe(false);
      reopened.record(true);
      expect(existsSync(join(dir, "gemini-sign-in-refused"))).toBe(false);
      expect(await open().check(true)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function stoppedLogin(dir: string, signIn: ReturnType<typeof antigravitySignIn>) {
    const bases = { gemini: { driver: "antigravityAgent", config: {} } };
    const accounts = new AccountService(dir, () => bases);
    const { driver } = makeFakeDriver({ kind: "antigravityAgent" });
    const create = driver.create;
    driver.create = async (input) => ({
      ...await create(input),
      canRecoverSignOut: signIn.canRecoverSignOut,
      snapshot: async () => ({ state: "available", authenticated: await signIn.check(true) }),
    });
    const registry = new ProviderRegistry([driver]);
    try {
      await registry.load(bases);
      await registry.describe({ refresh: true });
      return signedOutLogin("gemini", registry, accounts);
    } finally {
      await registry.disposeAll();
    }
  }

  it("keeps a confirmed sign-out recoverable across a restart", async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-refused-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const open = (now: number) => antigravitySignIn(async () => false, undefined, undefined, () => now,
      signedOutMarkFile(join(dir, "gemini-sign-in-refused")));
    const first = open(10_000);
    first.refuse(true);
    expect(first.canRecoverSignOut()).toBe(true);
    expect(await stoppedLogin(dir, first)).toBeDefined();
    const restarted = open(70_000);
    expect(restarted.canRecoverSignOut()).toBe(true);
    expect(await stoppedLogin(dir, restarted)).toBeDefined();
  });

  it("allows recovery when the user signs out after an unconfirmed refusal", async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-refused-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    let saved = true;
    const signIn = antigravitySignIn(async () => saved, undefined, undefined, () => 20_000,
      signedOutMarkFile(join(dir, "gemini-sign-in-refused")));
    signIn.refuse(false);
    expect(signIn.canRecoverSignOut()).toBe(false);
    saved = false;
    signIn.record(false);
    expect(signIn.canRecoverSignOut()).toBe(true);
    expect(await signIn.check()).toBe(false);
    expect(await stoppedLogin(dir, signIn)).toBeDefined();
  });

  it("treats a refusal saved with only a timestamp as unconfirmed", async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-refused-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "gemini-sign-in-refused");
    writeFileSync(path, `${new Date(10_000).toISOString()}\n`);
    const signIn = antigravitySignIn(async () => true, undefined, undefined, Date.now, signedOutMarkFile(path));
    expect(await signIn.check()).toBe(false);
    expect(signIn.canRecoverSignOut()).toBe(false);
  });

  it("tells listeners when a turn's answer changes what it reads, and only then", async () => {
    const auth = antigravitySignIn(async () => true);
    expect(await auth.check()).toBe(true);
    const seen: (boolean | undefined)[] = [];
    auth.onChange((authenticated) => seen.push(authenticated));
    auth.record(true);
    auth.refuse();
    auth.refuse();
    auth.record(true);
    auth.record(true);
    auth.record(false);
    expect(seen).toEqual([false, true, false]);
  });

  it("falls back to the log only when the keyring cannot be probed", async () => {
    const unprobed = vi.fn<() => boolean | undefined>(() => true);
    const auth = antigravitySignIn(async () => undefined, unprobed);
    expect(await auth.check()).toBe(true);
    unprobed.mockReturnValue(false);
    expect(await auth.check(true)).toBe(false);
    auth.record(true);
    unprobed.mockReturnValue(undefined);
    expect(await auth.check(true)).toBe(true);
    const probed = antigravitySignIn(async () => false, () => true);
    expect(await probed.check()).toBe(false);
  });

  it("ignores checks started before newer evidence and preserves evidence on timeout", async () => {
    let finish!: (value: boolean | undefined) => void;
    const auth = antigravitySignIn(() => new Promise((resolve) => { finish = resolve; }));
    const pending = auth.check();
    auth.record(false);
    finish(true);
    expect(await pending).toBe(false);
    const refresh = auth.check(true);
    auth.record(true);
    finish(undefined);
    expect(await refresh).toBe(true);
  });
});

describe("Antigravity keyring sign-out", () => {
  const deferred = () => {
    let resolve!: (ok: boolean) => void;
    return { promise: new Promise<boolean>((done) => { resolve = done; }), resolve: (ok: boolean) => resolve(ok) };
  };

  it("deletes at once when no turn runs", async () => {
    const forget = vi.fn(async () => true);
    const signedOut = vi.fn();
    const keyring = antigravityKeyringSignOut(forget);
    keyring.onSignedOut(signedOut);
    expect(await keyring.signOut()).toBe(true);
    expect(forget).toHaveBeenCalledTimes(1);
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(keyring.pending).toBeUndefined();
  });

  it("waits for every running turn, then reports the one delete", async () => {
    const forget = vi.fn(async () => true);
    const keyring = antigravityKeyringSignOut(forget);
    keyring.turnStarted("a");
    keyring.turnStarted("b");
    const out = keyring.signOut();
    expect(keyring.pending).toBeDefined();
    keyring.turnEnded("a");
    keyring.turnEnded("never-started");
    expect(forget).not.toHaveBeenCalled();
    keyring.turnEnded("b");
    expect(await out).toBe(true);
    expect(keyring.pending).toBeUndefined();
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("shares the pending result until the delete answers", async () => {
    const pending = deferred();
    const keyring = antigravityKeyringSignOut(() => pending.promise);
    const out = keyring.signOut();
    expect(keyring.pending).toBeDefined();
    pending.resolve(false);
    expect(await out).toBe(false);
    expect(keyring.pending).toBeUndefined();
  });

  it("drops a waiting delete once a sign-in succeeds, and holds it off while the sign-in runs", async () => {
    const forget = vi.fn(async () => true);
    const keyring = antigravityKeyringSignOut(forget);
    keyring.turnStarted("a");
    const out = keyring.signOut();
    const ended = await keyring.signingIn();
    expect(keyring.pending).toBeDefined();
    keyring.turnEnded("a");
    await Promise.resolve();
    expect(forget).not.toHaveBeenCalled();
    ended(true);
    expect(await out).toBe(false);
    expect(keyring.pending).toBeUndefined();
    await Promise.resolve();
    expect(forget).not.toHaveBeenCalled();
  });

  it("keeps the sign-out waiting after a failed sign-in, then deletes", async () => {
    const forget = vi.fn(async () => true);
    const keyring = antigravityKeyringSignOut(forget);
    keyring.turnStarted("a");
    const out = keyring.signOut();
    const ended = await keyring.signingIn();
    ended(false);
    ended(true); // a second end changes nothing
    expect(keyring.pending).toBeDefined();
    expect(forget).not.toHaveBeenCalled();
    keyring.turnEnded("a");
    expect(await out).toBe(true);
    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));
    expect(keyring.pending).toBeUndefined();
  });

  it("deletes when a sign-in fails after the running turns already ended", async () => {
    const forget = vi.fn(async () => true);
    const keyring = antigravityKeyringSignOut(forget);
    keyring.turnStarted("a");
    const out = keyring.signOut();
    const ended = await keyring.signingIn();
    keyring.turnEnded("a");
    expect(forget).not.toHaveBeenCalled();
    ended(false);
    expect(await out).toBe(true);
    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));
  });

  it("clears a refused delete and retries only on a fresh Sign Out", async () => {
    const mark = memoryMark();
    const forget = vi.fn(async () => false);
    const signedOut = vi.fn();
    const keyring = antigravityKeyringSignOut(forget, { mark });
    keyring.attach();
    keyring.onSignedOut(signedOut);
    keyring.turnStarted("a");
    const out = keyring.signOut();
    const duplicate = keyring.signOut();
    keyring.turnEnded("a");
    expect(await out).toBe(false);
    expect(await duplicate).toBe(false);
    expect(signedOut).not.toHaveBeenCalled();
    expect(keyring.pending).toBeUndefined();
    expect(mark.at).toBeUndefined();
    (await keyring.signingIn())(false);
    await keyring.release(() => true);
    expect(forget).toHaveBeenCalledOnce();

    keyring.attach();
    forget.mockResolvedValue(true);
    expect(await keyring.signOut()).toBe(true);
    expect(forget).toHaveBeenCalledTimes(2);
    expect(signedOut).toHaveBeenCalledOnce();
  });

  it("lets a delete already running finish before a sign-in goes ahead", async () => {
    const pending = deferred();
    const keyring = antigravityKeyringSignOut(() => pending.promise);
    keyring.turnStarted("a");
    const out = keyring.signOut();
    keyring.turnEnded("a");
    let started = false;
    const signingIn = keyring.signingIn().then((ended) => { started = true; return ended; });
    await Promise.resolve();
    expect(started).toBe(false);
    pending.resolve(true);
    expect(await out).toBe(true);
    (await signingIn)(true);
    expect(started).toBe(true);
    expect(keyring.pending).toBeUndefined();
  });

  const memoryMark = (at?: number) => {
    const mark = { at, read: () => mark.at, write: (value: number | undefined) => { mark.at = value; } };
    return mark;
  };

  it("clears an interrupted sign-out at boot and only deletes on a fresh Sign Out", async () => {
    const mark = memoryMark();
    const before = antigravityKeyringSignOut(vi.fn(async () => true), { mark });
    before.attach();
    before.turnStarted("a");
    const out = before.signOut();
    expect(mark.at).toBeDefined();

    const forget = vi.fn(async () => true);
    const after = antigravityKeyringSignOut(forget, { mark, present: async () => true });
    after.attach();
    expect(after.pending).toBeUndefined();
    expect(forget).not.toHaveBeenCalled();
    expect(mark.at).toBeUndefined();
    expect(await after.signOut()).toBe(true);
    expect(forget).toHaveBeenCalledOnce();
    before.signedOutByAgy();
    expect(await out).toBe(true);
  });

  it("lands a delete waiting on an instance's turns when that instance lets go, before release resolves", async () => {
    const forget = vi.fn(async () => true);
    const keyring = antigravityKeyringSignOut(forget, { mark: memoryMark() });
    keyring.attach();
    keyring.attach();
    keyring.turnStarted("one\0a");
    keyring.turnStarted("two\0b");
    const out = keyring.signOut();
    await keyring.release((turn) => turn.startsWith("one\0"));
    expect(forget).not.toHaveBeenCalled();
    await keyring.release((turn) => turn.startsWith("two\0"));
    expect(await out).toBe(true);
    expect(forget).toHaveBeenCalledTimes(1);
    expect(keyring.pending).toBeUndefined();
  });

  it("settles a pending sign-out when its run ends during sign-in", async () => {
    const mark = memoryMark();
    const forget = vi.fn(async () => false);
    const keyring = antigravityKeyringSignOut(forget, { mark });
    keyring.attach();
    keyring.turnStarted("a");
    const out = keyring.signOut();
    const lateSignIn = await keyring.signingIn();
    await keyring.release(() => true);
    expect(keyring.pending).toBeUndefined();
    lateSignIn(true); // a sign-in from the run that ended changes nothing now
    expect(await out).toBe(false);
    expect(mark.at).toBeUndefined();
    keyring.attach();
    expect(keyring.pending).toBeUndefined();
    expect(mark.at).toBeUndefined();
    await keyring.release(() => true);
    keyring.attach();
    expect(keyring.pending).toBeUndefined();
  });

  it("answers a sign-out that comes while a delete runs with that delete: one delete, both done", async () => {
    const pending = deferred();
    const forget = vi.fn(() => pending.promise);
    const keyring = antigravityKeyringSignOut(forget);
    const first = keyring.signOut();
    const second = keyring.signOut();
    pending.resolve(true);
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("deletes nothing once the saved sign-in is already gone, and reads signed out", async () => {
    const forget = vi.fn(async () => true);
    const present = vi.fn(async (): Promise<boolean | undefined> => false);
    const keyring = antigravityKeyringSignOut(forget, { present });
    expect(await keyring.signOut()).toBe(true);
    expect(forget).not.toHaveBeenCalled();
    present.mockResolvedValue(undefined); // the store could not say: delete as before
    expect(await keyring.signOut()).toBe(true);
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("ends a pending sign-out once agy's own logout succeeds", async () => {
    const mark = memoryMark();
    const forget = vi.fn(async () => true);
    const keyring = antigravityKeyringSignOut(forget, { mark });
    keyring.attach();
    keyring.turnStarted("a");
    const out = keyring.signOut();
    keyring.signedOutByAgy();
    expect(await out).toBe(true);
    expect(keyring.pending).toBeUndefined();
    expect(mark.at).toBeUndefined();
    keyring.turnEnded("a");
    await Promise.resolve();
    expect(forget).not.toHaveBeenCalled();
  });

  it("finishes a fresh Sign Out after the running turn even if the mark cannot be written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const forget = vi.fn(async () => true);
    const mark = { read: () => undefined, write: () => { throw new Error("mark locked"); } };
    const keyring = antigravityKeyringSignOut(forget, { mark });
    keyring.attach();
    keyring.turnStarted("a");
    const out = keyring.signOut();
    expect(keyring.pending).toBeDefined();
    expect(forget).not.toHaveBeenCalled();
    keyring.turnEnded("a");
    expect(await out).toBe(true);
    await vi.waitFor(() => expect(forget).toHaveBeenCalledOnce());
    expect(keyring.pending).toBeUndefined();
    warn.mockRestore();
  });

  // Gate 2120G B11: the mark could not be removed when the sign-in succeeded (another process held it open).
  it("lets a sign-in win over a mark it could not remove: the next run deletes nothing and drops the mark", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-mark-held-"));
    const path = join(dir, "gemini-signed-out");
    const { rmSync: remove } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const held = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === path) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${path}'`), { code: "EPERM" });
      remove(target, options);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = antigravityKeyringSignOut(vi.fn(async () => false), { mark: signedOutMarkFile(path) });
      before.attach();
      before.turnStarted("a");
      const out = before.signOut();
      expect(before.pending).toBeDefined();
      (await before.signingIn())(true);
      expect(await out).toBe(false);
      expect(before.pending).toBeUndefined();
      expect(existsSync(path)).toBe(true);
      held.mockRestore();

      const forget = vi.fn(async () => true);
      const after = antigravityKeyringSignOut(forget, { mark: signedOutMarkFile(path) });
      after.attach();
      expect(after.pending).toBeUndefined();
      await Promise.resolve();
      expect(forget).not.toHaveBeenCalled();
      expect(existsSync(path)).toBe(false);
    } finally {
      held.mockRestore();
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the mark as a file holding when Wink signed out", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-mark-"));
    try {
      const mark = signedOutMarkFile(join(dir, "data", "gemini-signed-out"));
      expect(mark.read()).toBeUndefined();
      mark.write(Date.UTC(2026, 10, 23, 1, 2, 3, 456));
      expect(mark.read()).toBe(Date.UTC(2026, 10, 23, 1, 2, 3, 456));
      mark.write(undefined);
      mark.write(undefined);
      expect(mark.read()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Gate 2120G B12: only a file holding a time is a mark.
  it.each([
    ["a folder", (path: string) => mkdirSync(path)],
    ["an empty file", (path: string) => writeFileSync(path, "")],
    ["a truncated timestamp", (path: string) => writeFileSync(path, "2026-11")],
    ["junk", (path: string) => writeFileSync(path, Buffer.from([0, 255, 1, 254, 13, 10, 0]))],
  ])("reads %s where the mark goes as no mark", (_what, put) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-mark-"));
    try {
      const path = join(dir, "gemini-signed-out");
      put(path);
      expect(signedOutMarkFile(path).read()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe("Antigravity account from agy's logs", () => {
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
  const home = (logs: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-log-"));
    homes.push(dir);
    const logDir = join(dir, ".gemini", "antigravity-cli", "log");
    mkdirSync(logDir, { recursive: true });
    for (const [name, text] of Object.entries(logs)) writeFileSync(join(logDir, name), text);
    return { HOME: dir };
  };
  const signedIn = (email: string, method: string) => `I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=${method}, quotaProject=\n`;

  it("excludes project billing when selecting a subscription", () => {
    const email = "fixture@example.test";
    const subscription = (text: string) => auth.antigravitySubscription(home({ "cli-20261119_100000.log": text }));
    expect(subscription(signedIn(email, "consumer"))).toBe(email);
    expect(subscription(signedIn(email, "gcp"))).toBeUndefined();
    expect(subscription(signedIn(email, "consumer").replace("quotaProject=", "quotaProject=fixture"))).toBeUndefined();
  });

  it.each(["consumer", "gcp"])("reads the email of a %s sign-in", (method) => {
    expect(readAntigravityAccount(home({ "cli-20261119_100000.log": signedIn("ed@example.com", method) }))).toBe("ed@example.com");
  });

  it("takes the newest log that says anything", () => {
    const env = home({
      "cli-20261118_100000.log": signedIn("old@example.com", "gcp"),
      "cli-20261119_100000.log": signedIn("new@example.com", "consumer"),
      "cli-20261119_110000.log": "I1119 11:00:00.1 1 main.go:1] started\n",
    });
    expect(readAntigravityAccount(env)).toBe("new@example.com");
  });

  it("reads nothing after a logout, even in the same log", () => {
    const env = home({ "cli-20261119_100000.log": `${signedIn("ed@example.com", "consumer")}I1119 10:47:15.2 727 auth_manager.go:315] Logging out current user\n` });
    expect(readAntigravityAccount(env)).toBeUndefined();
  });

  it("reads nothing without logs", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(readAntigravityAccount({ HOME: join(tmpdir(), "omb-agy-no-such-home") })).toBeUndefined();
    const notDir = home({});
    writeFileSync(join(notDir.HOME, "file"), "");
    expect(readAntigravityAccount({ HOME: join(notDir.HOME, "file") })).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("logs a read failure instead of hiding it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = home({});
    mkdirSync(join(env.HOME, ".gemini", "antigravity-cli", "log", "cli-20261119_100000.log"));
    expect(readAntigravityAccount(env)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[antigravity] could not read agy's logs", expect.objectContaining({ code: "EISDIR" }));
    warn.mockRestore();
  });

  it("reads sign-in from the newest login or logout, unknown without either", () => {
    expect(readAntigravityLogSignIn(home({ "cli-20261119_100000.log": signedIn("ed@example.com", "consumer") }))).toBe(true);
    expect(readAntigravityLogSignIn(home({ "cli-20261119_100000.log": `${signedIn("ed@example.com", "consumer")}I1119 10:47:15.2 727 auth_manager.go:315] Logging out current user\n` }))).toBe(false);
    expect(readAntigravityLogSignIn(home({ "cli-20261119_100000.log": "I1119 11:00:00.1 1 main.go:1] started\n" }))).toBeUndefined();
  });

  it("reads when agy last signed in from the line's own time, and nothing after a logout", () => {
    // agy's real line head: month and day, local time to the microsecond, no year.
    const line = "I1204 11:18:49.607525       1 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n";
    expect(readAntigravitySignedInAt(home({ "cli-20261204_111849.log": line }))).toBe(new Date(2026, 11, 4, 11, 18, 49, 607).getTime());
    // A sign-in made hours into a run counts from its line, not from when the run started.
    expect(readAntigravitySignedInAt(home({ "cli-20261204_080000.log": line }))).toBe(new Date(2026, 11, 4, 11, 18, 49, 607).getTime());
    expect(readAntigravitySignedInAt(home({ "cli-20261231_235959.log": line.replace("I1204", "I0101") }))).toBe(new Date(2027, 0, 1, 11, 18, 49, 607).getTime());
    expect(readAntigravitySignedInAt(home({ "cli-20261204_111849.log": `${line}I1204 11:19:00.000001 1 auth_manager.go:315] Logging out current user\n` }))).toBeUndefined();
    expect(readAntigravitySignedInAt(home({ "cli-20261204_111849.log": "I1204 11:18:49.607525 1 main.go:1] started\n" }))).toBeUndefined();
  });

  it("reads the ACP server's logs, where Wink's own sign-out lands, by time and not by name", () => {
    // Real agy 1.5.14: an ACP logout writes to acp-server-<stamp>-<n>.log, not cli-*.log.
    const { logFile, logLine } = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/acp-logout.json", import.meta.url), "utf8")).reply;
    expect(readAntigravityLogSignIn(home({
      "cli-20261122_155418.log": signedIn("ed@example.com", "gcp"),
      [logFile]: `${logLine}\n`,
    }))).toBe(false);
    expect(readAntigravityAccount(home({
      [logFile]: `${logLine}\n`,
      "cli-20261122_170000.log": signedIn("new@example.com", "consumer").replace("I1119 10:47:13.5", "I1122 17:00:01.2"),
    }))).toBe("new@example.com");
  });

  it("takes the newest sign-in across every log, not the newest log's", async () => {
    const line = (clock: string, email: string) => `I1204 ${clock}.123000 1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer, quotaProject=\n`;
    const env = home({ "cli-20261204_090000.log": line("09:00:00", "old@example.com"), "cli-20261204_100000.log": line("10:00:00", "old@example.com") });
    const auth = antigravitySignIn(async () => true, () => true, () => readAntigravitySignedInAt(env), () => new Date(2026, 11, 4, 11).getTime());
    auth.refuse();
    expect(await auth.check(true)).toBe(false);
    // The 09:00 run is still open and signs in again at noon.
    appendFileSync(join(env.HOME, ".gemini", "antigravity-cli", "log", "cli-20261204_090000.log"), line("12:00:00", "new@example.com"));
    expect(readAntigravitySignedInAt(env)).toBe(new Date(2026, 11, 4, 12, 0, 0, 123).getTime());
    expect(readAntigravityAccount(env)).toBe("new@example.com");
    expect(await auth.check(true)).toBe(true);
  });

  it("sees a sign-in from an older run that is still open after 20 newer runs started", async () => {
    const line = (clock: string) => `I1204 ${clock}.123000 1 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n`;
    const at = (hour: number, minute = 0, second = 0) => new Date(2026, 11, 4, hour, minute, second).getTime();
    const newer = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`cli-20261204_1000${String(i).padStart(2, "0")}.log`, line(`10:00:${String(i).padStart(2, "0")}`)]));
    const env = home({ "cli-20261204_090000.log": line("09:00:00"), ...newer });
    const dir = join(env.HOME, ".gemini", "antigravity-cli", "log");
    for (const name of Object.keys(newer)) utimesSync(join(dir, name), at(10) / 1000, at(10) / 1000);
    const auth = antigravitySignIn(async () => true, () => true, () => readAntigravitySignedInAt(env), () => at(11));
    auth.refuse();
    expect(await auth.check(true)).toBe(false);
    // The 09:00 run (a terminal left open) signs in again at noon, after the refusal.
    const open = join(dir, "cli-20261204_090000.log");
    appendFileSync(open, line("12:00:00"));
    utimesSync(open, at(12) / 1000, at(12) / 1000);
    expect(readAntigravitySignedInAt(env)).toBe(at(12) + 123);
    expect(await auth.check(true)).toBe(true);
  });

  it("forgets logs that are no longer listed", () => {
    const env = home({});
    const dir = join(env.HOME, ".gemini", "antigravity-cli", "log");
    const first = join(dir, "cli-00000000_000000.log");
    const write = (path: string, text: string) => { writeFileSync(path, text); utimesSync(path, 1_700_000_000, 1_700_000_000); };
    write(first, signedIn("a@example.com", "gcp"));
    expect(readAntigravityAccount(env)).toBe("a@example.com");
    const newer = Array.from({ length: 20 }, (_, i) => join(dir, `cli-20261119_1000${String(i).padStart(2, "0")}.log`));
    for (const path of newer) write(path, "started\n");
    expect(readAntigravityAccount(env)).toBeUndefined();
    for (const path of newer) rmSync(path);
    write(first, signedIn("b@example.com", "gcp"));
    expect(readAntigravityAccount(env)).toBe("b@example.com");
  });
});

describe("agy's code-flow sign-in log", () => {
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
  const home = (logs: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-login-"));
    homes.push(dir);
    const logDir = join(dir, ".gemini", "antigravity-cli", "log");
    mkdirSync(logDir, { recursive: true });
    for (const [name, text] of Object.entries(logs)) writeFileSync(join(logDir, name), text);
    return { HOME: dir };
  };
  const signedIn = "I1125 19:14:52.1 29948 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n";
  const loggedOut = "I1125 19:07:20.4 1 auth_manager.go:315] Logging out current user\n";

  it("names the account from an acp-login log newer than the last sign-out", () => {
    const env = home({ "acp-server-20261125_190716-1.log": loggedOut, "acp-login-20261125_191430-29948.log": signedIn });
    expect(readAntigravityAccount(env)).toBe("ed@example.com");
    expect(readAntigravityLogSignIn(env)).toBe(true);
  });

  it("orders acp-login logs by time with the others", () => {
    const env = home({ "acp-login-20261125_191430-29948.log": signedIn, "acp-server-20261125_200000-1.log": loggedOut.replace("19:07:20", "20:00:05") });
    expect(readAntigravityAccount(env)).toBeUndefined();
    expect(readAntigravityLogSignIn(env)).toBe(false);
  });
});

describe("Antigravity credential store", () => {
  const homes: string[] = [];
  afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
  const phoneSignIn = (logName: string) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-store-"));
    homes.push(dir);
    const app = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(app, "log"), { recursive: true });
    writeFileSync(join(app, "log", "acp-server-20261124_100000-1.log"), "I1124 10:00:00.0 1 server.go:1] Logging out current user\n");
    writeFileSync(join(app, "log", logName), "I1125 19:30:42.0 1 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n");
    writeFileSync(join(app, "antigravity-oauth-token"), "{\"refresh_token\":\"fixture\"}");
    return { HOME: dir };
  };

  it.each(["acp-login-20261125_193042-28260.log", "acp-paste-20261125_193042-1.log", "login-20261125_193042.log"])("reads a token-file sign-in and its email from %s", async (logName) => {
    const store = auth.antigravityCredentialStore(phoneSignIn(logName), { read: async () => ({ found: [], unknown: false }), forget: async () => false });
    expect(await store.has()).toBe(true);
    expect(store.account()).toBe("ed@example.com");
  });

  it("reads and clears both phone token files, ignoring empty tokens", async () => {
    const env = phoneSignIn("acp-login-20261125_193042-1.log");
    const store = auth.antigravityCredentialStore(env, { read: async () => ({ found: [], unknown: false }), forget: async () => false });
    const newToken = join(env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    rmSync(store.paths[0]);
    writeFileSync(newToken, "");
    expect(store.hasFile()).toBe(false);
    writeFileSync(newToken, "fixture");
    expect(await store.has()).toBe(true);
    writeFileSync(store.paths[0], "older");
    expect(await store.clear()).toBe(true);
    expect(existsSync(store.paths[0])).toBe(false);
    expect(existsSync(newToken)).toBe(false);
  });

  it.each(["win32", "darwin"] as const)("clears only saved Gemini accounts on %s and verifies removal", async (platform) => {
    const env = phoneSignIn("acp-login-20261125_193042-1.log");
    const saved = new Set([legacy, unified, "gemini:other"]);
    const deleted: string[] = [];
    let held = true;
    execFile.mockImplementation((_file, args, _opts, done) => {
      if (args[0] === "/list") return done(null, [...saved].map(name => "LegacyGeneric:target=" + name).join("\r\n"));
      const target = platform === "win32" ? args[0].slice("/delete:".length) : args[2] + ":" + args[4];
      if (args[0] === "find-generic-password") return done(saved.has(target) ? null : { code: 44 }, "");
      deleted.push(target);
      if (!held || target !== unified) saved.delete(target);
      done(null, "");
    });
    const store = auth.antigravityCredentialStore(env, {
      read: () => auth.readAntigravityKeyring(platform, execFile),
      forget: target => forgetAntigravitySignIn(target, platform, execFile),
    });
    expect(await store.clear()).toBe(false);
    expect(deleted).toEqual([legacy, unified]);
    expect(await store.has()).toBe(true);
    held = false;
    deleted.length = 0;
    expect(await store.clear()).toBe(true);
    expect(deleted).toEqual([unified]);
    expect([...saved]).toEqual(["gemini:other"]);
    expect(await store.has()).toBe(false);
  });

  it("does not confirm sign-out when the final lookup times out", async () => {
    const env = phoneSignIn("acp-login-20261125_193042-1.log");
    const forget = vi.fn(async () => true);
    const store = auth.antigravityCredentialStore(env, {
      read: async () => forget.mock.calls.length ? { found: [], unknown: true } : { found: [unified], unknown: false },
      forget,
    });
    expect(await store.clear()).toBe(false);
    expect(forget.mock.calls).toEqual([[unified]]);
  });

  it("signs out of both the keyring and the token file", async () => {
    const env = phoneSignIn("acp-login-20261125_193042-1.log");
    let keyed = true;
    const forget = vi.fn(async () => { keyed = false; return true; });
    const store = auth.antigravityCredentialStore(env, { read: async () => ({ found: keyed ? [legacy] : [], unknown: false }), forget });
    expect(await store.clear()).toBe(true);
    expect(forget).toHaveBeenCalledOnce();
    expect(existsSync(store.paths[0])).toBe(false);
    expect(await store.has()).toBe(false);
  });

  it("clears a token-file sign-in where the keyring can't be read", async () => {
    const store = auth.antigravityCredentialStore(phoneSignIn("acp-login-20261125_193042-1.log"), { read: async () => ({ found: [], unknown: true }), forget: async () => false });
    expect(await store.clear()).toBe(true);
    expect(await store.has()).toBeUndefined();
  });
});
