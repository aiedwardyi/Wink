import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { checkFolder, type FolderCheck } from "../folder-check.ts";
import { cachedSignIn, lateSignIn, SIGN_IN_ANSWER_MS } from "./auth-status.ts";
import { runKeyringTool, type KeyringExec } from "./os-keyring.ts";

const SIGN_INS = [
  { target: "gemini:antigravity", token: "antigravity-oauth-token", sessions: [] },
  { target: "gemini:antigravity-unified", token: "antigravity-oauth-token-unified",
    sessions: ["antigravity-unified-session", "antigravity-cli/antigravity-oauth-token-unified-session"] },
] as const;
export const GEMINI_SIGNED_OUT = "Gemini is not signed in.";
export const ANTIGRAVITY_KEYRINGS = Object.freeze(SIGN_INS.map(entry => entry.target));
export const ANTIGRAVITY_TOKEN_FILES = Object.freeze(SIGN_INS.map(entry => entry.token));
type Target = typeof ANTIGRAVITY_KEYRINGS[number];
type KeyringEntries = { found: Target[]; unknown: boolean };

function macArgs(action: "find" | "delete", target: Target) {
  const [service, account] = target.split(":");
  return [action + "-generic-password", "-s", service, "-a", account];
}

/** Windows lists all entries at once. On macOS only a missing item (44) rules an account out. */
export async function readAntigravityKeyring(platform = process.platform, run: KeyringExec = runKeyringTool, timeout = 3000): Promise<KeyringEntries> {
  const options = { windowsHide: true, timeout, encoding: "utf8" } as const;
  if (platform === "win32") {
    return new Promise((resolve) => {
      run("cmdkey.exe", ["/list"], options, (error, stdout) => {
        if (error) return resolve({ found: [], unknown: true });
        const targets = new Set(Array.from(stdout.matchAll(/(?:^|\s)LegacyGeneric:target=(\S+)\s*$/gm), match => match[1]));
        resolve({ found: ANTIGRAVITY_KEYRINGS.filter(target => targets.has(target)), unknown: false });
      });
    });
  }
  if (platform !== "darwin") return { found: [], unknown: true };
  const results = await Promise.all(ANTIGRAVITY_KEYRINGS.map(target => new Promise<boolean | undefined>((resolve) => {
    run("security", macArgs("find", target), options, (error) => resolve(!error ? true : error.code === 44 ? false : undefined));
  })));
  return { found: ANTIGRAVITY_KEYRINGS.filter((_, i) => results[i]), unknown: results.includes(undefined) };
}

function signedIn({ found, unknown }: KeyringEntries) {
  if (found.length) return true;
  return unknown ? undefined : false;
}

export async function probeAntigravitySignIn(platform = process.platform, run: KeyringExec = runKeyringTool): Promise<boolean | undefined> {
  return signedIn(await readAntigravityKeyring(platform, run));
}

/** Delete only an exact Gemini sign-in, even when called from JavaScript. */
export function forgetAntigravitySignIn(target: Target, platform = process.platform, run: KeyringExec = runKeyringTool): Promise<boolean> {
  if (!ANTIGRAVITY_KEYRINGS.includes(target) || (platform !== "win32" && platform !== "darwin")) return Promise.resolve(false);
  const file = platform === "win32" ? "cmdkey.exe" : "security";
  const args = platform === "win32" ? ["/delete:" + target] : macArgs("delete", target);
  return new Promise((resolve) => {
    run(file, args, { windowsHide: true, timeout: 5000, encoding: "utf8" }, (error) => resolve(!error));
  });
}

/** The on-disk record of a deferred sign-out. */
export interface SignedOutMark {
  /** When Wink signed out (epoch ms), with no sign-in since; undefined when it has not. */
  read(): number | undefined;
  /** Throws when it cannot be saved. */
  write(signedOutAt: number | undefined): void;
}

type Refusal = { at: number; confirmed: boolean };

function readMark(path: string): Refusal | undefined {
  try {
    const [text, status, extra] = readFileSync(path, "utf8").trim().split("\n");
    if (extra !== undefined || (status !== undefined && status !== "confirmed")) return undefined;
    const at = Date.parse(text);
    if (Number.isFinite(at) && new Date(at).toISOString() === text) return { at, confirmed: status === "confirmed" };
  } catch {
    return undefined;
  }
  return undefined;
}

/** The mark as a file holding when Wink signed out. A sign-in or delete that cannot remove it (another process holds
 * it open) writes when it ended beside it, so the next run knows the mark is older than that. */
export function signedOutMarkFile(path: string) {
  const cleared = `${path}.cleared`;
  const readRefusal = () => {
    const mark = readMark(path);
    if (!mark || (readMark(cleared)?.at ?? -Infinity) < mark.at) return mark;
    try {
      rmSync(path, { force: true });
      rmSync(cleared, { force: true });
    } catch (error) {
      console.warn("[antigravity] could not remove an old signed-out mark for agy", error);
    }
    return undefined;
  };
  return {
    read: () => readRefusal()?.at,
    readRefusal,
    write: (signedOutAt: number | undefined, confirmed = false) => {
      if (signedOutAt !== undefined) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${new Date(signedOutAt).toISOString()}\n${confirmed ? "confirmed\n" : ""}`);
        return;
      }
      try {
        rmSync(path, { force: true });
      } catch {
        writeFileSync(cleared, `${new Date().toISOString()}\n`);
        return;
      }
      rmSync(cleared, { force: true });
    },
  };
}

/**
 * Signs agy out by deleting its saved sign-in, without cutting off a running turn: agy before 1.5 rereads that
 * sign-in on every request. The sign-out request and new turns wait for the delete, which lands when the last
 * running turn ends or Wink shuts down.
 *
 * Only the current run may finish a deferred delete. At boot Wink clears any readable mark and uses the saved
 * sign-in as it is, because the keyring cannot identify which login a past run meant to delete.
 *
 * A sign-in holds the delete off while it may be saving a new sign-in. Success clears the pending sign-out, as
 * does a successful agy logout. A failed sign-in lets a pending delete land once no turn runs.
 *
 * One delete at a time: a sign-out while a delete runs gets that delete's answer, and a delete finds out first
 * whether there is still a saved sign-in (`present`), so a second sign-out never fails on the first one's delete.
 */
export function antigravityKeyringSignOut(forget: () => Promise<boolean>, opts: {
  present?: () => Promise<boolean | undefined>;
  mark?: SignedOutMark;
} = {}) {
  const running = new Set<string>();
  const signedOut = new Set<() => void>();
  let deferred: { result: Promise<boolean>; resolve: (ok: boolean) => void } | undefined;
  let signIns = 0;
  // Instances attached in this run; the last one to let go ends the run, and the next attach reads `mark` again.
  let attached = 0;
  let run = 0;
  let loaded = false;
  let landing: Promise<boolean> | undefined;
  const writeMark = (at: number | undefined) => {
    try {
      opts.mark?.write(at);
    } catch (error) {
      console.warn("[antigravity] could not update Wink's signed-out mark for agy", error);
    }
  };
  const finishDeferred = (ok: boolean) => {
    if (!deferred) return;
    const { resolve } = deferred;
    deferred = undefined;
    writeMark(undefined);
    resolve(ok);
  };
  const land = () => landing ??= (async () => {
    let ok = false;
    try {
      ok = (await opts.present?.()) === false || await forget();
      if (ok) for (const listener of signedOut) listener();
      return ok;
    } finally {
      finishDeferred(ok);
      landing = undefined;
    }
  })();
  const landWhenFree = () => {
    if (!deferred || running.size || landing || signIns) return;
    void land().catch((error) => console.warn("[antigravity] could not delete agy's saved sign-in", error));
  };
  return {
    get pending() {
      return deferred?.result ?? landing;
    },
    /** Only this run may finish a deferred delete. */
    attach() {
      attached += 1;
      if (loaded) return;
      loaded = true;
      if (opts.mark?.read() !== undefined) writeMark(undefined);
    },
    /** An instance is gone and its turns stopped: a waiting delete lands now, before Wink can exit. */
    async release(stopped: (turn: string) => boolean) {
      for (const id of running) if (stopped(id)) running.delete(id);
      landWhenFree();
      await landing;
      attached -= 1;
      if (attached > 0) return;
      running.clear();
      finishDeferred(false);
      signIns = 0;
      loaded = false;
      run += 1;
    },
    turnStarted(id: string) {
      running.add(id);
    },
    turnEnded(id: string) {
      if (running.delete(id)) landWhenFree();
    },
    async signOut(): Promise<boolean> {
      if (deferred) return deferred.result;
      if (landing) return landing;
      if (!running.size && !signIns) return land();
      let resolve!: (ok: boolean) => void;
      const result = new Promise<boolean>((done) => { resolve = done; });
      deferred = { result, resolve };
      writeMark(Date.now());
      return result;
    },
    /** agy's own logout succeeded: its saved sign-in is gone, so nothing is left to delete. */
    signedOutByAgy() {
      finishDeferred(true);
    },
    /** A sign-in is starting: once any delete in flight has finished, holds the delete off until `ended`. */
    async signingIn(): Promise<(succeeded: boolean) => void> {
      signIns += 1;
      const started = run;
      await landing;
      let open = true;
      return (succeeded) => {
        if (!open || started !== run) return;
        open = false;
        signIns -= 1;
        if (succeeded) finishDeferred(false);
        else landWhenFree();
      };
    },
    onSignedOut(listener: () => void) {
      signedOut.add(listener);
      return () => signedOut.delete(listener);
    },
  };
}

const LOG_EVENT = /applyAuthResult: email=([^,\s]+),|Logging out current user/g;
// Every agy mode names its log <mode>-<stamp>[-<n>].log (cli, acp-server, acp-login, ...), so any mode's sign-in counts.
const LOG_NAME = /^[a-z]+(?:-[a-z]+)*-(\d{8}_\d{6})\S*\.log$/;
const LOG_FILES = 20;
const LOG_MAX_BYTES = 8 * 1024 * 1024;
// glog's line head: month, day and local time, no year.
const LOG_LINE_TIME = /^[A-Z](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/;
/** A sign-in (its email) or a logout (null), and when agy logged it. */
type LogEvent = { account: string | null; consumer?: boolean; at: number; index: number };
const logResults = new Map<string, { identity: string; last: LogEvent | undefined }>();

/** When a log line was written: the year comes from the log's name, which is when its run started. */
function logLineTime(line: string, stamp: string): number {
  const year = Number(stamp.slice(0, 4));
  const started = new Date(year, Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)), Number(stamp.slice(9, 11)), Number(stamp.slice(11, 13)), Number(stamp.slice(13, 15))).getTime();
  const head = LOG_LINE_TIME.exec(line);
  if (!head) return started;
  const [month, day, hour, minute, second] = head.slice(1, 6).map(Number);
  // A run that crosses New Year logs January lines in a December log.
  const at = new Date(month < Number(stamp.slice(4, 6)) ? year + 1 : year, month - 1, day, hour, minute, second, Number((head[6] ?? "").padEnd(3, "0").slice(0, 3))).getTime();
  return Number.isFinite(at) ? at : started;
}

/** What one agy log says last; undefined for neither a sign-in nor a logout. */
function logEvent(path: string, stamp: string): LogEvent | undefined {
  const stat = statSync(path);
  const identity = `${stat.size}:${stat.mtimeMs}`;
  const cached = logResults.get(path);
  if (cached?.identity === identity) return cached.last;
  let last: LogEvent | undefined;
  if (stat.size <= LOG_MAX_BYTES) {
    const text = readFileSync(path, "utf8");
    let found: RegExpMatchArray | undefined;
    for (const match of text.matchAll(LOG_EVENT)) found = match;
    const index = found?.index ?? 0;
    if (found) {
      const consumer = /^\s*authMethod=consumer,\s*quotaProject=\s*$/.test(text.slice(index + found[0].length).split("\n", 1)[0]);
      last = { account: found[1] ?? null, consumer, at: logLineTime(text.slice(text.lastIndexOf("\n", index) + 1, index), stamp), index };
    }
  }
  logResults.set(path, { identity, last });
  return last;
}

export const geminiDir = (env: Record<string, string | undefined>) => join(env.HOME || env.USERPROFILE || homedir(), ".gemini");
const appDir = (env: Record<string, string | undefined>) => join(geminiDir(env), "antigravity-cli");
const logDir = (env: Record<string, string | undefined>) => join(appDir(env), "log");

export function hasAntigravityToken(path: string) {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

/** Over SSH agy saves its sign-in to a token file. A session marker alone is never a sign-in. */
export function antigravityCredentialStore(env: Record<string, string | undefined> = process.env, keyring: {
  read: (timeout?: number) => Promise<KeyringEntries>;
  forget: (target: Target) => Promise<boolean>;
} = { read: (timeout) => readAntigravityKeyring(undefined, undefined, timeout), forget: forgetAntigravitySignIn }) {
  const paths = ANTIGRAVITY_TOKEN_FILES.map(token => join(appDir(env), token));
  const markers = SIGN_INS.flatMap(entry => entry.sessions.map(session => join(geminiDir(env), session)));
  const hasFile = () => paths.some(hasAntigravityToken);
  return {
    paths,
    markers,
    hasFile,
    async has(): Promise<boolean | undefined> { return hasFile() || signedIn(await keyring.read(SIGN_IN_ANSWER_MS)); },
    /** True once neither place holds a sign-in. */
    async clear(): Promise<boolean> {
      const hadFile = hasFile();
      for (const path of paths) rmSync(path, { force: true });
      const { found, unknown } = await keyring.read();
      // Preserve file-only sign-out when the keyring is unavailable.
      if (!found.length) return (!unknown || hadFile) && !hasFile();
      await Promise.all(found.map(target => keyring.forget(target)));
      return signedIn(await keyring.read()) === false && !hasFile();
    },
    account: () => readAntigravityAccount(env),
  };
}

/** The logs written last: an older run still open after LOG_FILES newer ones started is among them. Stats every log. */
function lastWritten(dir: string, names: string[]): string[] {
  const written = names.flatMap((name) => {
    try {
      return [{ name, at: statSync(join(dir, name)).mtimeMs }];
    } catch (error) {
      // A run's log can be deleted between the listing and its stat.
      // SAFETY: Filesystem failures expose Node's errno code.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
  return written.sort((a, b) => b.at - a.at).slice(0, LOG_FILES).map(({ name }) => name);
}

/** `written` also reads the logs written last, not only the runs started last. */
function latestLogEvent(env: Record<string, string | undefined>, written = false): LogEvent | undefined {
  const dir = logDir(env);
  try {
    const stamp = (name: string) => LOG_NAME.exec(name)![1];
    const all = readdirSync(dir).filter((name) => LOG_NAME.test(name));
    const started = all.toSorted((a, b) => stamp(b).localeCompare(stamp(a)) || b.localeCompare(a)).slice(0, LOG_FILES);
    const names = written ? [...new Set([...started, ...lastWritten(dir, all)])] : started;
    const listed = new Set(names.map((name) => join(dir, name)));
    for (const path of logResults.keys()) if (dirname(path) === dir && !listed.has(path)) logResults.delete(path);
    // An older run that is still open can log a sign-in after a newer run's: the newest event wins, not the newest log.
    let latest: LogEvent | undefined;
    for (const name of names) {
      const last = logEvent(join(dir, name), stamp(name));
      if (last && (!latest || last.at > latest.at)) latest = last;
    }
    return latest;
  } catch (error) {
    // SAFETY: Filesystem failures expose Node's errno code.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") console.warn("[antigravity] could not read agy's logs", error);
  }
  return undefined;
}

/** agy keeps no account file; its own logs name the email on every sign-in, subscription or Cloud project. */
export function readAntigravityAccount(env: Record<string, string | undefined> = process.env, cutoff?: number): string | undefined {
  const event = latestLogEvent(env, cutoff !== undefined);
  return event && (cutoff === undefined || event.at >= cutoff) ? event.account ?? undefined : undefined;
}

export function antigravitySubscription(env: Record<string, string | undefined>) {
  const last = latestLogEvent(env);
  return last?.consumer ? last.account : undefined;
}

/** Sign-in as agy's logs last recorded it, for platforms whose keyring cannot be probed. */
export function readAntigravityLogSignIn(env: Record<string, string | undefined> = process.env): boolean | undefined {
  const last = latestLogEvent(env);
  return last === undefined ? undefined : last.account !== null;
}

/** When agy last signed in, by its logs; undefined when they end on a logout or record neither.
 * Reads the logs written last too, so a sign-in in a run left open counts: it stats every log, so only a held refusal asks. */
export function readAntigravitySignedInAt(env: Record<string, string | undefined> = process.env): number | undefined {
  const last = latestLogEvent(env, true);
  return last?.account ? last.at : undefined;
}

const AUTH_NETWORK_ERROR = /dial tcp|no such host|i\/o timeout|connection re(?:set|fused)|connectex|wsarecv|network is unreachable|TLS handshake|proxyconnect|x509|deadline exceeded|cannot fetch token: (?:429|5\d\d)/i;

type Env = Record<string, string | undefined>;

/** Every agy log in one home, by name, oldest start first. */
function logNames(env: Env): string[] {
  try {
    const stamp = (name: string) => LOG_NAME.exec(name)![1];
    return readdirSync(logDir(env)).filter((name) => LOG_NAME.test(name)).sort((a, b) => stamp(a).localeCompare(stamp(b)) || a.localeCompare(b));
  } catch (error) {
    // SAFETY: Filesystem failures expose Node's errno code.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Whether a run opened Google's sign-in page by itself and nobody finished it, by the logs that were not there `before` it.
 * Offline, agy opens it too: that says nothing about the saved sign-in. A log that names another helper's `folder` is not this run's. */
function waitedForSignIn(env: Env, before: string[], folder?: string): boolean {
  return logNames(env).some((name) => {
    const path = join(logDir(env), name);
    if (before.includes(name) || statSync(path).size > LOG_MAX_BYTES) return false;
    const text = readFileSync(path, "utf8");
    const owner = /omb-agy-summary-\w+/.exec(text)?.[0];
    const [silent, page] = text.split("Print mode: triggering interactive OAuth");
    return page !== undefined && (!owner || owner === folder) && !AUTH_NETWORK_ERROR.test(silent) && !page.includes("applyAuthResult: email=");
  });
}

/** The token files and session markers by what is in them, never by date: a failed run can write the same token again. */
function savedSignIn(env: Env): string {
  const { paths, markers } = antigravityCredentialStore(env);
  return [...paths, ...markers].map((path) => {
    if (!statSync(path, { throwIfNoEntry: false })) return "";
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  }).join();
}
const loggedSignIns = (env: Env) => logNames(env).flatMap((name) => {
  const event = logEvent(join(logDir(env), name), LOG_NAME.exec(name)![1]);
  return event ? [`${name}:${event.index}`] : [];
});

/** Per hold file, how often a chat, Sign In or Sign Out settled its sign-in: a run that started before that says nothing about it. */
const settled = new Map<string, number>();

export function helperLogs(input: Extract<FolderCheck, { logs: string }>) {
  const home = { HOME: input.logs };
  const run = { HOME: input.run };
  if (input.before && !waitedForSignIn(run, input.before, input.owner)) return;
  const before = input.before ?? logNames(run);
  const event = latestLogEvent(home, true);
  return { before, event, account: readAntigravityAccount(home), logged: input.held ? loggedSignIns(home) : undefined };
}

/** Stops work nobody pressed once such a run opened Google's page and nobody finished it, until anything about the sign-in saved
 * for that home differs. `path` is the only record, so entries on one home agree. Unknown means run. */
export function antigravitySignInHold(path: string, env: () => Env, usesGoogle: () => boolean, keyringNames: () => Promise<string[]>) {
  const failed = (error: unknown) => console.warn("[antigravity] could not update the hold on background work", error);
  const names = () => keyringNames().catch(() => []);
  const end = () => {
    try { rmSync(path, { force: true }); } catch (error) { failed(error); }
  };
  const begin = (keyring: string[], logged = loggedSignIns(env())) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ saved: savedSignIn(env()), keyring, logged }));
  };
  const settle = () => {
    settled.set(path, (settled.get(path) ?? 0) + 1);
    end();
  };
  const unchanged = async () => {
    try {
      const held = JSON.parse(readFileSync(path, "utf8")) as { saved: string; keyring: string[]; logged: string[] };
      const home = dirname(geminiDir(env()));
      const logged = (await checkFolder({ logs: home, run: home, held: true }))?.logged;
      if (!logged) return false;
      // an old log that was cleaned up is no change: only a new entry or a missing last one is
      return savedSignIn(env()) === held.saved && logged.at(-1) === held.logged.at(-1) && logged.every((entry) => held.logged.includes(entry)) &&
        (await names()).every((name) => held.keyring.includes(name));
    } catch {
      return false;
    }
  };
  return {
    worked() {
      if (usesGoogle()) settle();
    },
    signedOut() {
      if (!usesGoogle()) return;
      settle();
      // another entry's sign-out leaves this home's own token file
      if (antigravityCredentialStore(env()).hasFile()) return;
      try { begin([]); } catch (error) { failed(error); }
    },
    /** Answers at once while there is no hold, so a turn nobody pressed still starts in the same moment. */
    refused(): boolean | Promise<boolean> {
      if (!usesGoogle() || !existsSync(path)) return false;
      return unchanged().then((held) => {
        if (!held) end();
        return held;
      });
    },
    /** Only logs opened during this run can put background work on hold. */
    async watch(run: Env, folder?: string) {
      // only a run in agy's own home can have changed the saved sign-in itself
      const now = (event: LogEvent | undefined) => JSON.stringify([settled.get(path), event, logDir(run) !== logDir(env()) && savedSignIn(env())]);
      const skip = { failed: async () => {}, account: undefined };
      try {
        if (!usesGoogle()) return skip;
        const folders = { logs: dirname(geminiDir(env())), run: dirname(geminiDir(run)) };
        const logs = await checkFolder(folders);
        if (!logs) return skip;
        const started = now(logs.event);
        const onFailure = async () => {
          try {
            if (!await checkFolder({ ...folders, before: logs.before, owner: folder })) return;
            const keyring = await names();
            const checked = await checkFolder({ ...folders, held: true });
            if (checked?.logged && now(checked.event) === started) begin(keyring, checked.logged);
          } catch (error) {
            failed(error);
          }
        };
        return { failed: onFailure, account: logs.account };
      } catch {
        return skip;
      }
    },
  };
}

/** `probe` only says a sign-in is saved, not that agy can use it: agy's refusal holds, across restarts through `refusal`,
 * until agy signs in after it (`signedInAt`) or `record` settles the sign-in. */
export function antigravitySignIn(
  probe = probeAntigravitySignIn,
  unprobed: () => boolean | undefined = () => undefined,
  signedInAt: () => number | undefined = () => undefined,
  now: () => number = Date.now,
  refusal?: ReturnType<typeof signedOutMarkFile>,
) {
  let revision = 0;
  let applied = 0;
  let authenticated: boolean | undefined;
  let mark = refusal?.readRefusal();
  const listeners = new Set<(authenticated: boolean | undefined) => void>();
  const current = () => mark ? false : authenticated;
  const refused = (next: Refusal | undefined) => {
    mark = next;
    try {
      refusal?.write(next?.at, next?.confirmed);
    } catch (error) {
      console.warn("[antigravity] could not save agy's refused sign-in", error);
    }
  };
  const changed = (before: boolean | undefined) => {
    const after = current();
    if (after !== before) for (const listener of listeners) listener(after);
  };
  const late = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
  late.onLate((answer) => {
    if (answer !== undefined) {
      applied = ++revision;
      authenticated = answer;
    }
    for (const listener of listeners) listener(current());
  });
  const check = cachedSignIn(async () => {
    const started = ++revision;
    const result = (await late.wait(probe())) ?? unprobed();
    if (result !== undefined && started > applied) {
      applied = started;
      authenticated = result;
    }
    return result;
  });
  return {
    async check(refresh = false) {
      await check(refresh);
      if (mark && (signedInAt() ?? -Infinity) > mark.at) refused(undefined);
      return current();
    },
    pending: () => current() === undefined && late.pending(),
    record(signedIn: boolean) {
      const before = current();
      late.record(signedIn);
      applied = ++revision;
      authenticated = signedIn;
      if (mark) refused(undefined);
      changed(before);
    },
    /** agy said it cannot sign in with what is saved. */
    refuse(confirmed = true) {
      const before = current();
      refused({ at: now(), confirmed });
      changed(before);
    },
    canRecoverSignOut: () => !mark || mark.confirmed,
    /** record() or refuse() changed what check() reads. */
    onChange(listener: (authenticated: boolean | undefined) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
