import { readFileSync, statSync } from "node:fs";

const fileChecks = new Map<string, { identity: string; authenticated: boolean }>();
const fileAccounts = new Map<string, { identity: string; account?: string }>();

function fileIdentity(path: string): string {
  const stat = statSync(path);
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

// Claude reports a half-written login file exactly like a sign-out.
export function stableLoginFile(path: string) {
  const revision = () => {
    try { return fileIdentity(path); }
    catch (error) { return error instanceof Error && "code" in error && error.code === "ENOENT" ? null : undefined; }
  };
  const before = revision();
  return () => {
    if (before === undefined || before !== revision()) return false;
    if (before === null) return true;
    try { JSON.parse(readFileSync(path, "utf8")); return true; }
    catch { return false; }
  };
}

/** Only a missing file is signed out; an unreadable or half-written one keeps the last answer. */
export function storedSignIn(path: string, classify: (text: string) => boolean): boolean | undefined {
  try {
    const identity = fileIdentity(path);
    const cached = fileChecks.get(path);
    if (cached?.identity === identity) return cached.authenticated;
    const authenticated = classify(readFileSync(path, "utf8"));
    fileChecks.set(path, { identity, authenticated });
    return authenticated;
  } catch (error) {
    // SAFETY: Filesystem failures expose Node's errno code; a parse error has none.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return fileChecks.get(path)?.authenticated;
    fileChecks.delete(path);
    return false;
  }
}

export function accountLabel(...fields: unknown[]): string | undefined {
  for (const field of fields) if (typeof field === "string" && field.trim()) return field.trim();
  return undefined;
}

export function storedAccount(path: string, read: (auth: unknown) => string | undefined): string | undefined {
  try {
    const identity = fileIdentity(path);
    const cached = fileAccounts.get(path);
    if (cached?.identity === identity) return cached.account;
    const account = read(JSON.parse(readFileSync(path, "utf8")));
    fileAccounts.set(path, { identity, account });
    return account;
  } catch (error) {
    // SAFETY: Filesystem failures expose Node's errno code; a parse error has none.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return fileAccounts.get(path)?.account;
    fileAccounts.delete(path);
    return undefined;
  }
}

/** A row reads "checking" this long at most; then Sign In is offered again. */
export const SIGN_IN_ANSWER_MS = 30_000;

/** Bounds the caller's wait for a sign-in check, never the check: an answer after the wait goes to the listeners. The newest check decides. */
export function lateSignIn<T>(unknown: T, signedIn: (answer: T) => boolean | undefined) {
  type Check = { turn: number; late?: boolean; giveUp?: ReturnType<typeof setTimeout> };
  const listeners = new Set<(answer: T) => void>();
  const checks = new WeakMap<object, Check & { answer: Promise<T> }>();
  const out = new Set<Check>();
  let asked = 0;
  let newest = { turn: 0, answer: unknown };
  let waiting = false;
  const end = (check: Check) => {
    clearTimeout(check.giveUp);
    out.delete(check);
  };
  const tell = (answer: T) => {
    waiting = false;
    for (const listener of listeners) listener(answer);
  };
  // The newest check's caller hands its answer on itself.
  const settle = (check: Check, answer: T) => {
    if (check.late || (waiting && check.turn < asked)) tell(answer);
    waiting = false;
  };
  const land = (check: Check, answer: T) => {
    end(check);
    if (check.turn < newest.turn) return newest.answer;
    const yes = signedIn(answer);
    // Asked before the newer check, so the person may have signed in since.
    if (yes === false && [...out].some((other) => other.turn > check.turn)) {
      waiting = true;
      return unknown;
    }
    if (yes === undefined) {
      if (out.size) waiting = true;
      else settle(check, answer);
      return answer;
    }
    newest = { turn: check.turn, answer };
    for (const other of out) if (other.turn < check.turn) end(other);
    settle(check, answer);
    return answer;
  };
  const start = (work: Promise<T>) => {
    const check: Check = { turn: ++asked };
    out.add(check);
    check.giveUp = setTimeout(() => {
      end(check);
      if (waiting && !out.size) tell(unknown);
    }, SIGN_IN_ANSWER_MS);
    check.giveUp.unref?.();
    return Object.assign(check, { answer: work.then((answer) => land(check, answer), () => land(check, unknown)) });
  };
  return {
    pending: () => out.size > 0,
    overdue: () => waiting,
    /** Asks that join one running check pass it as `same`: they share its wait. */
    wait: (work: Promise<T>, waitMs = 3000, same: object = work) => new Promise<T>((resolve) => {
      if (checks.has(same)) work.catch(() => {});
      const check = checks.get(same) ?? start(work);
      checks.set(same, check);
      const deadline = setTimeout(() => {
        if (check.turn < newest.turn) return resolve(newest.answer);
        check.late = true;
        waiting ||= out.size > 0;
        resolve(unknown);
      }, waitMs);
      void check.answer.then((answer) => {
        clearTimeout(deadline);
        resolve(answer);
      });
    }),
    /** An answer read elsewhere is newer than every check still out. */
    record: (answer: T) => { land({ turn: ++asked, late: waiting }, answer); },
    onLate(listener: (answer: T) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** Reuses only a signed-in result, so a fresh terminal sign-in shows on the next check. */
export function cachedSignIn<T = boolean | undefined>(
  probe: () => Promise<T>,
  signedIn: (result: T) => boolean = (result) => result === true,
) {
  let cached: Promise<T> | undefined;
  let reuseUntil = 0;
  const keep = (current: Promise<T>) => {
    cached = current;
    reuseUntil = Infinity;
    void current.then((result) => {
      if (cached === current) reuseUntil = signedIn(result) ? Date.now() + 30_000 : 0;
    });
    return current;
  };
  return Object.assign((refresh = false) => refresh || !cached || Date.now() >= reuseUntil ? keep(probe()) : cached,
    { /** An answer read elsewhere replaces the kept one. */ keep: (result: T) => { keep(Promise.resolve(result)); } });
}
