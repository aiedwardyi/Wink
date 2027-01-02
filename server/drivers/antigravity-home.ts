import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import { antigravityCredentialStore, hasAntigravityToken, readAntigravityAccount, readAntigravityLogSignIn, readAntigravitySignedInAt } from "./antigravity-auth.ts";
import { execCli, timedOut } from "../procs.ts";
import { SIGN_IN_ANSWER_MS } from "./auth-status.ts";
import { removeWorkspaceDir } from "../workspace.ts";

const MCP_CONFIG = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;
const SIGNED_IN_FILE = "gemini-signed-in";
const FALLBACK_FILE = "gemini-signed-in.fallback";

export const helperHome = (env: Record<string, string | undefined>, dataDir: string) =>
  join(dataDir, "agy-home", createHash("sha256").update(join(env.HOME || env.USERPROFILE || homedir(), ".gemini")).digest("hex").slice(0, 16));

const running = new Map<ReadonlySet<ChildProcess>, { home: string; isolated: boolean }>();
const isolatedWorkers = new Set<string>();

export function noteAntigravityWorker(home: string): void {
  isolatedWorkers.add(canonical(home));
}

export function trackAntigravityHome(env: NodeJS.ProcessEnv, children: ReadonlySet<ChildProcess>) {
  const home = env.HOME || env.USERPROFILE || homedir();
  running.set(children, { home, isolated: Boolean(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) });
  return () => {
    running.delete(children);
    const key = canonical(home);
    if (![...running.values()].some((entry) => canonical(entry.home) === key)) isolatedWorkers.delete(key);
  };
}

const isLiveChild = (child: ChildProcess) => Boolean(child.pid && child.exitCode === null && !child.signalCode);

function hasIsolatedWorker(): boolean {
  for (const home of isolatedWorkers) {
    if (existsSync(home)) return true;
    isolatedWorkers.delete(home);
  }
  return false;
}

function ownedAntigravityPids(env: NodeJS.ProcessEnv): Set<string> {
  const home = env.HOME || env.USERPROFILE || homedir();
  const pids = new Set<string>();
  for (const [children, entry] of running) {
    if (entry.home !== home) continue;
    for (const child of children) if (isLiveChild(child)) pids.add(String(child.pid));
  }
  return pids;
}

// Machine-wide port discovery cannot tell two live signed-in homes apart.
export function antigravityQuotaPids(env: NodeJS.ProcessEnv): Set<string> | undefined {
  if (!env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE && ![...running.entries()].some(([children, entry]) => entry.isolated && [...children].some(isLiveChild))) return undefined;
  return ownedAntigravityPids(env);
}

// Legacy RPC discovery only accepts verified PIDs whenever another Gemini home or worker exists.
export function antigravityRpcPids(env: NodeJS.ProcessEnv): Set<string> | undefined {
  if (!env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE && !hasIsolatedWorker() && ![...running.values()].some((entry) => entry.isolated)) return undefined;
  return ownedAntigravityPids(env);
}

export function firstAntigravityDriver(env: NodeJS.ProcessEnv) {
  if (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || hasIsolatedWorker() || antigravityQuotaPids(env)) return;
  const home = env.HOME || env.USERPROFILE || homedir();
  for (const entry of running.values()) if (!entry.isolated && entry.home === home) return entry;
}

const canonical = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);

function assertPlainPath(path: string, kind: "dir" | "file"): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  const ok = kind === "dir" ? stat.isDirectory() : stat.isFile() && stat.nlink <= 1;
  if (!ok || stat.isSymbolicLink() || canonical(realpathSync(path)) !== canonical(join(realpathSync(dirname(path)), basename(path)))) {
    throw new Error("Account home must not use a link or alias");
  }
}

/** Rejects junctions, symlinks, hard links or aliases at every directory and token/config file level. */
export function assertSafeAntigravityHome(home: string, opts: { config?: boolean } = {}): void {
  const store = antigravityCredentialStore({ HOME: home });
  const cliDir = dirname(store.paths[0]);
  const gemini = dirname(cliDir);
  for (const dir of [dirname(home), home, gemini, cliDir, ...(opts.config ? [join(gemini, "config")] : [])]) {
    assertPlainPath(dir, "dir");
  }
  for (const file of [...store.paths, ...store.markers, join(home, SIGNED_IN_FILE), join(home, FALLBACK_FILE), ...(opts.config ? [join(gemini, "config", "mcp_config.json")] : [])]) {
    assertPlainPath(file, "file");
  }
}

function clearFiles(home: string) {
  try {
    assertSafeAntigravityHome(home);
  } catch {
    return false;
  }
  const store = antigravityCredentialStore({ HOME: home });
  for (const path of [...store.paths, ...store.markers]) {
    try { assertSafeAntigravityHome(home); } catch { return false; }
    rmSync(path, { force: true });
  }
  return !store.hasFile();
}

function readSignedInBoundary(path: string): number | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    const at = Date.parse(text);
    if (Number.isFinite(at) && new Date(at).toISOString() === text) return at;
    return Number.POSITIVE_INFINITY;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    return Number.POSITIVE_INFINITY;
  }
}

export function antigravityIdentity(email: string) {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

export function antigravityFileStore(home: string, confirmed?: string) {
  const slotIdentity = confirmed;
  const store = antigravityCredentialStore({ HOME: home });
  const boundaryFile = join(home, SIGNED_IN_FILE);
  const fallback = join(home, FALLBACK_FILE);
  let statusAccount: { email: string; consumer: boolean } | undefined;
  const diskBoundary = () => Math.max(readSignedInBoundary(boundaryFile) ?? -Infinity, readSignedInBoundary(fallback) ?? -Infinity);
  let signedInAfter = diskBoundary();
  const persistBoundary = (at: number) => {
    const existing = readAntigravitySignedInAt({ HOME: home });
    const boundary = existing !== undefined && existing >= at ? existing + 1 : at;
    signedInAfter = Math.max(signedInAfter, boundary);
    try {
      assertSafeAntigravityHome(home);
      const text = `${new Date(signedInAfter).toISOString()}\n`;
      try {
        writeFileAtomic(boundaryFile, text, { mode: 0o600 });
      } catch (error) {
        console.warn("[antigravity] could not replace the sign-in cutoff", error);
        writeFileAtomic(fallback, text, { mode: 0o600 });
      }
    } catch (error) {
      console.warn("[antigravity] could not save the sign-in cutoff", error);
    }
  };
  const logAccount = () => {
    const cutoff = Math.max(signedInAfter, diskBoundary());
    const email = readAntigravityAccount({ HOME: home }, cutoff === -Infinity ? undefined : cutoff);
    return email && confirmed && antigravityIdentity(email) !== confirmed ? undefined : email;
  };
  const status = (cli: string, env: NodeJS.ProcessEnv) =>
    new Promise<typeof statusAccount | "timeout">(done => {
      execCli(cli, ["login", "--status"], { env, timeout: SIGN_IN_ANSWER_MS }, (error, stdout, stderr) => {
        if (error && timedOut(error)) return done("timeout");
        const match = !error && /\bSigned in as:?\s+([^\s()@]+@[^\s()@]+?)(?=\.?(?:\s|$))([ \t]+\(consumer\)\.?[ \t]*$)?/im.exec(stdout + "\n" + stderr);
        done(match ? { email: match[1], consumer: Boolean(match[2]) } : undefined);
      });
    });
  return {
    account: logAccount,
    has: async () => store.hasFile(),
    matchesLogin(): boolean {
      if (!slotIdentity || !/^[a-f0-9]{64}$/.test(slotIdentity)) return true;
      if (!store.hasFile()) return false;
      const cutoff = Math.max(signedInAfter, diskBoundary());
      const logged = readAntigravityAccount({ HOME: home }, cutoff === -Infinity ? undefined : cutoff);
      if (logged) return antigravityIdentity(logged) === slotIdentity;
      if (statusAccount) return antigravityIdentity(statusAccount.email) === slotIdentity;
      return true;
    },
    status: async (cli: string, env: NodeJS.ProcessEnv) => {
      const live = await status(cli, env);
      return live && live !== "timeout" ? live.email : undefined;
    },
    consumer: () => statusAccount?.consumer ? statusAccount.email : undefined,
    markSignedIn(at = Date.now()) {
      persistBoundary(at);
      statusAccount = undefined;
    },
    clearStatus() { statusAccount = undefined; },
    cachedAccount: () => statusAccount?.email ?? logAccount(),
    // Current CLI login status wins over an older session's log on the same home.
    async currentAccount(cli: string, env: NodeJS.ProcessEnv, refresh: boolean) {
      if (refresh || statusAccount === undefined) {
        const live = await status(cli, env);
        if (live && live !== "timeout") {
          statusAccount = live;
          confirmed = antigravityIdentity(live.email);
          const logged = store.account();
          if (logged && logged.trim().toLowerCase() !== live.email.trim().toLowerCase()) persistBoundary(Date.now());
          return live.email;
        }
        if (refresh && live !== "timeout") statusAccount = undefined;
      }
      return statusAccount?.email ?? logAccount();
    },
    clear: async () => { statusAccount = undefined; return clearFiles(home); },
  };
}

export async function antigravityMainSignedIn(home?: string): Promise<boolean | undefined> {
  if (home) return antigravityFileStore(home).has();
  return (await antigravityCredentialStore().has()) ?? readAntigravityLogSignIn();
}

export function removeAntigravityHome(home: string, dataDir: string) {
  isolatedWorkers.delete(canonical(home));
  removeWorkspaceDir(home);
  const helper = helperHome({ HOME: home }, dataDir);
  assertPlainPath(dirname(helper), "dir");
  removeWorkspaceDir(helper);
}

/** Sign-out removes the helper's token files and session markers. */
export function dropAntigravityHelperToken(env: Record<string, string | undefined>, dataDir = DATA_DIR): void {
  clearFiles(helperHome(env, dataDir));
}

/** agy home for note helpers, all Wink's own: only agy's sign-in files are copied in. */
export function antigravityHelperHome(env: Record<string, string | undefined>, dataDir = DATA_DIR): string {
  // Older helper homes junctioned the real ~/.gemini; a recursive rm under Electron would empty it.
  removeWorkspaceDir(join(dataDir, "agy-helper"));
  const home = helperHome(env, dataDir);
  assertSafeAntigravityHome(home, { config: true });
  const config = join(home, ".gemini", "config", "mcp_config.json");
  let current: string | undefined;
  try {
    current = readFileSync(config, "utf8");
  } catch {}
  if (current !== MCP_CONFIG) {
    mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
    assertSafeAntigravityHome(home, { config: true });
    writeFileAtomic(config, MCP_CONFIG, { mode: 0o600 });
  }
  const source = antigravityCredentialStore(env);
  const copy = antigravityCredentialStore({ HOME: home });
  const refresh = (path: string, target: string, present: boolean) => {
    assertSafeAntigravityHome(home, { config: true });
    const prior = lstatSync(target, { throwIfNoEntry: false });
    if (!present) {
      if (prior) rmSync(target);
      return;
    }
    const bytes = readFileSync(path);
    if (prior?.isFile() && prior.nlink === 1 && (process.platform === "win32" || !(prior.mode & 0o077)) &&
      prior.size === bytes.length && bytes.equals(readFileSync(target))) return;
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    assertSafeAntigravityHome(home, { config: true });
    writeFileAtomic(target, bytes, { mode: 0o600 });
  };
  source.paths.forEach((path, i) => refresh(path, copy.paths[i], hasAntigravityToken(path)));
  // An empty marker selects the unified sign-in, also when the token lives in the keyring: without it agy opens Google's sign-in page.
  source.markers.forEach((marker, i) => refresh(marker, copy.markers[i], existsSync(marker)));
  return home;
}
