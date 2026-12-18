import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearGrokAuthHashCache, grokIsAuthenticated, grokSupport, grokAuthIdentity } from "./grok.ts";

let duringRead: (() => void) | null = null;
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      const out = fs.readFileSync(...args);
      duringRead?.();
      return out;
    }) as typeof fs.readFileSync,
  };
});

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A scratch HOME whose `.grok` may or may not hold the CLI's auth.json. */
function scratchHome(signedIn: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-grok-auth-"));
  scratchDirs.push(dir);
  mkdirSync(join(dir, ".grok"), { recursive: true });
  if (signedIn) writeFileSync(join(dir, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  return dir;
}

describe("Grok subscription authentication", () => {
  it("rejects an empty or malformed credential file", () => {
    const home = scratchHome(true);
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    expect(grokIsAuthenticated({ HOME: home })).toBe(false);
    writeFileSync(join(home, ".grok", "auth.json"), "not json");
    expect(grokIsAuthenticated({ HOME: home })).toBe(false);
  });

  it("reads auth.json out of GROK_HOME", () => {
    expect(grokIsAuthenticated({ GROK_HOME: join(scratchHome(true), ".grok") })).toBe(true);
    expect(grokIsAuthenticated({ GROK_HOME: join(scratchHome(false), ".grok") })).toBe(false);
  });

  it("falls back to HOME then USERPROFILE", () => {
    expect(grokIsAuthenticated({ HOME: scratchHome(true) })).toBe(true);
    expect(grokIsAuthenticated({ HOME: scratchHome(false) })).toBe(false);
    expect(grokIsAuthenticated({ USERPROFILE: scratchHome(true) })).toBe(true);
    expect(grokIsAuthenticated({ USERPROFILE: scratchHome(false) })).toBe(false);
  });

  // The probe and the config reader have to land on the same home, or Orbit
  // reports a signed-in engine that cannot run and never offers the login card.
  it("answers from the instance env, not the real homedir", () => {
    const signedIn = { GROK_HOME: join(scratchHome(true), ".grok") };
    const signedOut = { GROK_HOME: join(scratchHome(false), ".grok") };
    expect(grokIsAuthenticated(signedIn)).not.toBe(grokIsAuthenticated(signedOut));
  });

  it("caches auth.json SHA by mtime+size across warmSessionIdentity calls", () => {
    const home = scratchHome(true);
    const authPath = join(home, ".grok", "auth.json");
    clearGrokAuthHashCache();
    writeFileSync(authPath, JSON.stringify({ token: "one" }));
    const first = grokSupport.warmSessionIdentity!({ GROK_HOME: join(home, ".grok") });
    expect(first).toBe(grokAuthIdentity(authPath));
    // same mtime+size: second call must reuse cache (same digest)
    const second = grokSupport.warmSessionIdentity!({ GROK_HOME: join(home, ".grok") });
    expect(second).toBe(first);
    // content + size change invalidates
    writeFileSync(authPath, JSON.stringify({ token: "two-different-length" }));
    const third = grokSupport.warmSessionIdentity!({ GROK_HOME: join(home, ".grok") });
    expect(third).not.toBe(first);
    expect(third).toBe(grokAuthIdentity(authPath));
  });

  it("keeps one identity across a token refresh and changes it for another account", () => {
    const home = scratchHome(true);
    const authPath = join(home, ".grok", "auth.json");
    // Every write lands in one mtime tick, so stat alone cannot tell the accounts apart.
    const tick = new Date();
    const signIn = (id: string, token: string) => {
      writeFileSync(authPath, JSON.stringify({
        [`https://auth.x.ai::${id}`]: { key: `access-${token}`, refresh_token: `refresh-${token}`, expires_at: token, user_id: id, email: `${id}@example.test` },
      }));
      utimesSync(authPath, tick, tick);
    };
    clearGrokAuthHashCache();
    signIn("one", "launch");
    const first = grokAuthIdentity(authPath);
    signIn("one", "refreshed");
    expect(grokAuthIdentity(authPath)).toBe(first);
    signIn("two", "refreshed");
    expect(grokAuthIdentity(authPath)).not.toBe(first);
  });

  it("reuses the cached digest once auth.json's mtime has settled", () => {
    const home = scratchHome(true);
    const authPath = join(home, ".grok", "auth.json");
    const settled = new Date(Date.now() - 60_000);
    clearGrokAuthHashCache();
    writeFileSync(authPath, '{"token":"one"}');
    utimesSync(authPath, settled, settled);
    const first = grokAuthIdentity(authPath);
    // Equal stat with new bytes: only a cache hit returns the old digest.
    writeFileSync(authPath, '{"token":"two"}');
    utimesSync(authPath, settled, settled);
    expect(grokAuthIdentity(authPath)).toBe(first);
    clearGrokAuthHashCache(authPath);
    expect(grokAuthIdentity(authPath)).not.toBe(first);
  });

  it("rereads a settled entry once the clock moves back before its mtime", () => {
    const home = scratchHome(true);
    const authPath = join(home, ".grok", "auth.json");
    const tick = new Date(Date.now() - 3_000);
    clearGrokAuthHashCache();
    writeFileSync(authPath, '{"token":"one"}');
    utimesSync(authPath, tick, tick);
    const first = grokAuthIdentity(authPath);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(statSync(authPath).mtimeMs - 100);
      writeFileSync(authPath, '{"token":"two"}');
      utimesSync(authPath, tick, tick);
      expect(grokAuthIdentity(authPath)).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never caches a read that started before auth.json's mtime settled", () => {
    const home = scratchHome(true);
    const authPath = join(home, ".grok", "auth.json");
    const signIn = (id: string, tick: Date) => {
      writeFileSync(authPath, JSON.stringify({ [`https://auth.x.ai::${id}`]: { key: "access", user_id: id } }));
      utimesSync(authPath, tick, tick);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      clearGrokAuthHashCache();
      signIn("one", new Date());
      const tick = new Date(statSync(authPath).mtimeMs);
      vi.setSystemTime(tick.getTime() + 100);
      // A same-tick in-place switch lands mid-read, then the check stalls past the settle window.
      duringRead = () => {
        duringRead = null;
        signIn("two", tick);
        vi.setSystemTime(tick.getTime() + 5_000);
      };
      const first = grokAuthIdentity(authPath);
      expect(grokAuthIdentity(authPath)).not.toBe(first);
    } finally {
      duringRead = null;
      vi.useRealTimers();
    }
  });

  it("invalidates the hash when equal-size auth content gets a new file identity", () => {
    const home = scratchHome(true);
    const authPath = join(home, ".grok", "auth.json");
    const replacement = join(home, ".grok", "auth.replacement");
    clearGrokAuthHashCache();
    writeFileSync(authPath, '{"token":"one"}');
    const original = statSync(authPath);
    const first = grokAuthIdentity(authPath);

    writeFileSync(replacement, '{"token":"two"}');
    utimesSync(replacement, original.atime, original.mtime);
    rmSync(authPath);
    renameSync(replacement, authPath);

    const replaced = statSync(authPath);
    expect(replaced.size).toBe(original.size);
    expect(replaced.mtimeMs).toBeCloseTo(original.mtimeMs, 0);
    expect(grokAuthIdentity(authPath)).not.toBe(first);
  });
});
