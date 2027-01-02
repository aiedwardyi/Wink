import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auth from "./antigravity-auth.ts";
import * as atomic from "../atomic.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { antigravityFileStore, antigravityHelperHome, antigravityIdentity, assertSafeAntigravityHome, dropAntigravityHelperToken } from "./antigravity-home.ts";
import * as procs from "../procs.ts";
import { ensureDirs } from "../config.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-agy-cli.ts");
const roots: string[] = [];

const createSignIn = auth.antigravitySignIn;
beforeEach(() => {
  vi.spyOn(auth, "antigravitySignIn").mockImplementation(() => createSignIn(async () => true));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `omb-agy-home-${name}-`));
  roots.push(root);
  return root;
}

/** Path to a kind: "link", "dir", "hardlink" or the file's hash. */
function tree(dir: string) {
  const out: Record<string, string> = {};
  const walk = (current: string, rel: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const key = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) out[key] = "link";
      else if (stat.isDirectory()) {
        out[`${key}/`] = "dir";
        walk(path, key);
      } else out[key] = stat.nlink > 1 ? "hardlink" : createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(dir, "");
  return out;
}

/** A user's ~/.gemini as agy and the Gemini CLI leave it. */
function realHome(root: string) {
  const home = join(root, "home");
  const gemini = join(home, ".gemini");
  for (const dir of ["antigravity-cli/log", "antigravity-cli/conversations", "antigravity-cli/brain/abc", "antigravity-ide", "config", "history", "hooks", "tmp"]) mkdirSync(join(gemini, dir), { recursive: true });
  const put = (rel: string, body: string) => writeFileSync(join(gemini, rel), body);
  put("antigravity-cli/log/cli-1.log", "applyAuthResult: email=alice@example.test, authMethod=consumer,\n");
  put("antigravity-cli/conversations/c1.db", "conversation");
  put("antigravity-cli/brain/abc/note.md", "brain");
  put("antigravity-cli/settings.json", JSON.stringify({ trustedFolders: ["C:/x"] }));
  put("config/mcp_config.json", JSON.stringify({ mcpServers: { user: { command: "x" } } }));
  put("hooks/pre.cmd", "echo hook");
  put("GEMINI.md", "remember this");
  put("google_accounts.json", JSON.stringify({ active: "alice@example.test" }));
  put("projects.json", "{}");
  put("state.json", "{}");
  return { home, gemini };
}

const readIf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

describe("antigravityHelperHome", () => {
  it("replaces only the helper files whose bytes changed", () => {
    const home = scratch("repeat");
    const data = scratch("repeat-data");
    const token = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const marker = join(home, ".gemini", "antigravity-unified-session");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "one");
    writeFileSync(marker, "");
    const helper = () => antigravityHelperHome({ HOME: home }, data);
    helper();
    const writes = vi.spyOn(atomic, "writeFileAtomic");
    helper();
    expect(writes).toHaveBeenCalledTimes(0);
    writeFileSync(token, "two");
    utimesSync(token, 1, 1);
    expect(readFileSync(join(helper(), ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8")).toBe("two");
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("signs note helpers in with a phone sign-in's token file, and drops it after sign-out", () => {
    const home = scratch("token");
    const data = scratch("token-data");
    const token = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "token-fixture");
    const copy = join(antigravityHelperHome({ HOME: home }, data), ".gemini", "antigravity-cli", "antigravity-oauth-token");
    expect(readFileSync(copy, "utf8")).toBe("token-fixture");
    rmSync(token);
    antigravityHelperHome({ HOME: home }, data);
    expect(existsSync(copy)).toBe(false);
  });

  it("mirrors the empty session marker independently of either token", () => {
    const home = scratch("unified");
    const data = scratch("unified-data");
    const marker = join(home, ".gemini", "antigravity-unified-session");
    mkdirSync(dirname(marker));
    writeFileSync(marker, "");
    const helper = () => antigravityHelperHome({ HOME: home }, data);
    const copy = join(helper(), ".gemini", "antigravity-unified-session");
    expect(readIf(copy)).toBe("");
    const token = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    mkdirSync(dirname(token));
    writeFileSync(token, "fixture");
    rmSync(marker);
    const copiedToken = join(helper(), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    expect(existsSync(copy)).toBe(false);
    expect(readIf(copiedToken)).toBe("fixture");
    rmSync(token);
    helper();
    expect(existsSync(copiedToken)).toBe(false);
  });

  it("copies the unified token's own session marker exactly while the source has it", () => {
    const home = scratch("session");
    const data = scratch("session-data");
    const token = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token + "-session", "");
    expect(auth.antigravityCredentialStore({ HOME: home }).hasFile()).toBe(false);
    const copy = join(antigravityHelperHome({ HOME: home }, data), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    expect(readIf(copy + "-session")).toBe("");
    writeFileSync(token, "fixture");
    antigravityHelperHome({ HOME: home }, data);
    expect([readIf(copy), readIf(copy + "-session")]).toEqual(["fixture", ""]);
    dropAntigravityHelperToken({ HOME: home }, data);
    expect([existsSync(copy), existsSync(copy + "-session")]).toEqual([false, false]);
    antigravityHelperHome({ HOME: home }, data);
    rmSync(token + "-session");
    antigravityHelperHome({ HOME: home }, data);
    expect([readIf(copy), existsSync(copy + "-session")]).toEqual(["fixture", false]);
  });

  it("clears an account's session marker at sign-out, and refuses one that is a link", async () => {
    const home = scratch("session-clear");
    const token = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "fixture");
    writeFileSync(token + "-session", "");
    expect(await antigravityFileStore(home).clear()).toBe(true);
    expect([existsSync(token), existsSync(token + "-session")]).toEqual([false, false]);
    const elsewhere = join(scratch("session-elsewhere"), "kept");
    writeFileSync(elsewhere, "kept");
    linkSync(elsewhere, token + "-session");
    expect(() => assertSafeAntigravityHome(home)).toThrow("must not use a link or alias");
    expect(await antigravityFileStore(home).clear()).toBe(false);
    expect(readFileSync(elsewhere, "utf8")).toBe("kept");
  });

  it("drops the helper's token copy at sign-out, before any helper starts", async () => {
    ensureDirs();
    const home = join(scratch("signout"), "home");
    const token = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "token-fixture");
    const marker = join(home, ".gemini", "antigravity-unified-session");
    writeFileSync(marker, "");
    writeFileSync(token + "-unified", "new");
    const env = { HOME: home, USERPROFILE: home };
    const copy = join(antigravityHelperHome(env), ".gemini", "antigravity-cli", "antigravity-oauth-token");
    expect(readFileSync(copy, "utf8")).toBe("token-fixture");
    const copiedMarker = join(dirname(dirname(copy)), "antigravity-unified-session");
    expect(readIf(copiedMarker)).toBe("");
    expect(readIf(copy + "-unified")).toBe("new");
    const agy = await AntigravityDriver.create({
      instanceId: "agy-home-signout", displayName: undefined, environment: env, enabled: true, config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      rmSync(token);
      agy.signedOutByCli!();
      expect(existsSync(copiedMarker)).toBe(false);
      expect(existsSync(copy + "-unified")).toBe(false);
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(copy)).toBe(false);
    } finally {
      await agy.dispose();
    }
  });

  it("holds only Wink's empty MCP config: no link, hard link or copy of the real ~/.gemini", () => {
    const root = scratch("shape");
    const { home, gemini } = realHome(root);
    const data = join(root, "data");
    const before = tree(gemini);
    const helper = antigravityHelperHome({ HOME: home }, data);
    expect(antigravityHelperHome({ HOME: home }, data)).toBe(helper);
    const owned = tree(data);
    expect(Object.entries(owned).filter(([, kind]) => kind === "link" || kind === "hardlink")).toEqual([]);
    expect(Object.keys(tree(join(helper, ".gemini")))).toEqual(["config/", "config/mcp_config.json"]);
    expect(JSON.parse(readFileSync(join(helper, ".gemini", "config", "mcp_config.json"), "utf8"))).toEqual({ mcpServers: {} });
    expect(tree(gemini)).toEqual(before);
  });

  it("never shows a helper an account the real home no longer has", () => {
    const root = scratch("signin");
    const { home, gemini } = realHome(root);
    const data = join(root, "data");
    const accounts = join(gemini, "google_accounts.json");
    const seen = () => readIf(join(antigravityHelperHome({ HOME: home }, data), ".gemini", "google_accounts.json"));
    const steps: Array<() => void> = [
      () => {},
      () => writeFileSync(accounts, JSON.stringify({ active: "bravo@example.test" })),
      () => unlinkSync(accounts),
      () => {
        writeFileSync(accounts, JSON.stringify({ active: "carol@example.test" }));
        const old = new Date("2020-01-01T00:00:00Z");
        utimesSync(accounts, old, old);
      },
    ];
    for (const step of steps) {
      step();
      expect([undefined, readIf(accounts)]).toContain(seen());
    }
  });

  it("keeps the MCP config Wink's: restores an edit, leaves a matching file alone", () => {
    const root = scratch("config");
    const { home } = realHome(root);
    const data = join(root, "data");
    const config = join(antigravityHelperHome({ HOME: home }, data), ".gemini", "config", "mcp_config.json");
    const first = statSync(config);
    antigravityHelperHome({ HOME: home }, data);
    expect(statSync(config).ino).toBe(first.ino);
    writeFileSync(config, JSON.stringify({ mcpServers: { box: { env: { OGB_BOX_TOKEN: "box-tok" } } } }));
    antigravityHelperHome({ HOME: home }, data);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ mcpServers: {} });
    expect(readdirSync(dirname(config))).toEqual(["mcp_config.json"]);
  });

  it("unlinks an older helper home's junctions without touching what they point at", () => {
    const root = scratch("legacy");
    const { home, gemini } = realHome(root);
    const data = join(root, "data");
    const old = join(data, "agy-helper", "0123456789abcdef", ".gemini");
    mkdirSync(old, { recursive: true });
    symlinkSync(join(gemini, "antigravity-cli"), join(old, "antigravity-cli"), "junction");
    writeFileSync(join(old, "google_accounts.json"), "stale");
    const before = tree(gemini);
    antigravityHelperHome({ HOME: home }, data);
    expect(existsSync(join(data, "agy-helper"))).toBe(false);
    expect(Object.values(tree(data))).not.toContain("link");
    expect(tree(gemini)).toEqual(before);
  });

  it("leaves the real home byte-same through every remover and a folder or file swapped in the real home", async () => {
    const { requestStartFresh, applyStartFresh } = await import("../../electron/start-fresh.mjs");
    const root = scratch("removers");
    const { home, gemini } = realHome(root);
    const removers = {
      "rmSync data": (data) => rmSync(data, { recursive: true, force: true }),
      "rmSync agy-home": (data) => rmSync(join(data, "agy-home"), { recursive: true, force: true }),
      "start fresh, then delete the backup": async (data) => {
        requestStartFresh({ dataDir: data });
        const result = await applyStartFresh({ dataDir: data, userData: join(data, "desktop"), clearUiState: async () => {} });
        expect(result.status).toBe("reset");
        rmSync(result.backup!, { recursive: true, force: true });
      },
    } satisfies Record<string, (data: string) => Promise<void> | void>;
    for (const [name, remove] of Object.entries(removers)) {
      const data = join(root, name.replace(/\W+/g, "-"));
      antigravityHelperHome({ HOME: home }, data);
      const before = tree(gemini);
      await remove(data);
      expect(tree(gemini), name).toEqual(before);
    }
    const data = join(root, "flip");
    antigravityHelperHome({ HOME: home }, data);
    rmSync(join(gemini, "hooks"), { recursive: true });
    writeFileSync(join(gemini, "hooks"), "now a file");
    unlinkSync(join(gemini, "projects.json"));
    mkdirSync(join(gemini, "projects.json"));
    const flipped = tree(gemini);
    antigravityHelperHome({ HOME: home }, data);
    expect(tree(gemini)).toEqual(flipped);
  });

  it("keeps a helper run's own writes in the helper home, the real home byte-same", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const root = scratch("writes");
    const { home, gemini } = realHome(root);
    const helper = await AntigravityDriver.create({
      instanceId: "agy-home-writes",
      displayName: undefined,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_WRITE_HOME: "1" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const before = tree(gemini);
    try {
      expect(await helper.generateText!("notes")).toBe("done from fake agy");
    } finally {
      await helper.dispose();
    }
    expect(tree(gemini)).toEqual(before);
    const own = tree(join(antigravityHelperHome({ HOME: home, USERPROFILE: home }), ".gemini"));
    expect(Object.keys(own)).toEqual(expect.arrayContaining(["antigravity-cli/conversations/", "antigravity-cli/settings.json", "state.json", "trustedFolders.json"]));
    expect(Object.values(own)).not.toContain("link");
  });

  it("refuses a stranger who signs into an added Gemini folder during a check while keeping own renewals usable", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = scratch("gemini-stranger");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    const token = join(cliDir, "antigravity-oauth-token");
    const logs = join(cliDir, "log");
    mkdirSync(logs, { recursive: true });
    writeFileSync(token, "alice-token");
    writeFileSync(join(logs, "cli-20270101_100000.log"), "applyAuthResult: email=alice@example.test, authMethod=consumer, quotaProject=\n");
    const account = { id: "acct_gemini", of: "antigravity", home, generation: 1, identity: antigravityIdentity("alice@example.test") };
    const agy = await AntigravityDriver.create({
      instanceId: account.id,
      displayName: "Gemini",
      environment: { HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      enabled: true,
      account,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(agy.matchesLogin?.()).toBe(true);
      // Same-account token renewal stays usable.
      writeFileSync(token, "alice-renewed");
      expect(agy.matchesLogin?.()).toBe(true);
      // Stranger signing into this folder is refused immediately before sending.
      writeFileSync(join(logs, "cli-20270102_100000.log"), "applyAuthResult: email=stranger@example.test, authMethod=consumer, quotaProject=\n");
      expect(agy.matchesLogin?.()).toBe(false);
      await expect(agy.generateText!("private")).rejects.toThrow(/signed out|sign in|not signed in/i);
      const events: unknown[] = [];
      const off = agy.adapter.onEvent((event) => events.push(event));
      await agy.adapter.sendTurn({ threadId: "t1", text: "private" });
      off();
      expect(events).toContainEqual(expect.objectContaining({ type: "runtime.error", signedOut: true }));
    } finally {
      await agy.dispose();
    }
  });

  it("keeps the confirmed Gemini status account when login --status times out on refresh", async () => {
    const home = scratch("gemini-status-timeout");
    const store = antigravityFileStore(home, antigravityIdentity("alice@example.test"));
    const run = vi.spyOn(procs, "execCli")
      .mockImplementationOnce((_cli, _args, _opts, done) => done(null, "Signed in as: alice@example.test (consumer)\n", ""))
      .mockImplementationOnce((_cli, _args, _opts, done) => done(Object.assign(new Error("timed out"), { killed: true, code: "ETIMEDOUT" }), "", ""))
      .mockImplementationOnce((_cli, _args, _opts, done) => done(null, "Not signed in\n", ""));
    try {
      expect(await store.currentAccount("agy", { HOME: home }, true)).toBe("alice@example.test");
      expect(await store.currentAccount("agy", { HOME: home }, true)).toBe("alice@example.test");
      expect(await store.currentAccount("agy", { HOME: home }, true)).toBeUndefined();
    } finally {
      run.mockRestore();
    }
  });
});
