import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { AccountError, AccountService, loginHash, MISSING_HOME, missingAccountHome, type AccountRecord } from "./accounts.ts";
import { LoginBusyError, SIGNED_IN_ELSEWHERE, type LoginCapture } from "./engine-login.ts";
import { ENGINE_OF } from "./account-names.ts";
import type { BotAccounts } from "./bot-accounts.ts";
import { antigravityCredentialStore, readAntigravitySignedInAt } from "./drivers/antigravity-auth.ts";
import { codexHome } from "./drivers/codex-catalog.ts";
import { grokHome } from "./drivers/acp/grok.ts";
import { museAuthPath } from "./drivers/acp/muse.ts";
import { baseAccount } from "./worker-resume.ts";
import { clearCodexPromo, codexPromoBlocked } from "../electron/codex-promo.mjs";

function authStamp(live: ProviderInstance | null | undefined, home?: string): string | undefined {
  const env = live?.loginConfig?.().env;
  if (!live || !env) return undefined;
  const driver = live.driverKind;
  const paths = driver === "codex" ? [join(home ?? codexHome(env), "auth.json")]
    : driver === "claudeAgent" ? [join(home ?? (env.CLAUDE_CONFIG_DIR || join(env.HOME || env.USERPROFILE || homedir(), ".claude")), ".credentials.json")]
    : driver === "grokAgent" ? [join(home ?? grokHome(env), "auth.json")]
    : driver === "museAgent" ? [museAuthPath(env)]
    : driver === "antigravityAgent" ? antigravityCredentialStore(home ? { HOME: home } : env).paths : [];
  const hash = createHash("sha256");
  let found = false;
  for (const path of paths) {
    try { hash.update(path).update("\0").update(readFileSync(path)).update("\0"); found = true; } catch {}
  }
  const at = driver === "antigravityAgent" ? readAntigravitySignedInAt(home ? { HOME: home } : env) : undefined;
  if (at !== undefined) { hash.update(`at:${at}\0`); found = true; }
  return found ? hash.digest("hex") : undefined;
}

/** `working`: leave out helpers that are open but idle. */
export type PaneCheck = { activeOnly?: boolean; signedOut?: boolean; working?: boolean };

type Hooks = {
  reload(): Promise<void>;
  /** What holds the account (named in refusal logs), or false. */
  referenced(id: string, activeOnly: boolean): Promise<string | boolean>;
  invalidate(id: string): void;
  changed?(usageId?: string): void;
  configBusy?(): boolean;
  panesBusy?(id: string, check?: PaneCheck): Promise<boolean>;
  /** The sign-in check, model-list refresh or usage read already running, if any. */
  glance?(id: string): Promise<void> | undefined;
  onMainChanged?(change: MainChange): void;
  /** The account's number in Usage and Connections (Claude 2), when it has one. */
  number?(id: string): number | undefined;
  /** Switch Gemini chat off API key mode in the same step when an added Google row takes Main. */
  leaveGeminiKeyMode?(baseId: string): Promise<void>;
};

type Main = { id: string; generation: number };
/** The session asking (signInOwner) and the sign-in generation it saw when its request arrived. */
export type SignInRequest = { owner?: string; generation?: number };
export type MainChange = { base: string; engine: "claude" | "codex" | "grok" | "gemini"; from: Main; to: Main; seq: number };

let mainSeq = 0;

/** Wink's own short look. A press waits for the one already running, then goes on. */
const shortJob = (held: string | boolean) => held === "sign-in check" || held === "model refresh" || held === "usage read";
function holdCode(held: string | true): "helper-open" | "still-working" | undefined {
  if (held === "Main") return undefined;
  if (held !== true && (held === "live panes" || / live panes?$/.test(held))) return "helper-open";
  return "still-working";
}
function signOutRefused(id: string, held: string | true, message: string) {
  console.warn(`accounts: sign-out of ${id} refused, held by ${held === true ? "unknown" : held}`);
  return new AccountError(message, 409, holdCode(held));
}
const signOutFailed = (message: string) => new AccountError(message, 502, "sign-out-failed");
const loginChanged = () => new AccountError("This account's sign-in changed since it was shown", 409, "login-changed");
type SignInResult = { state: "failed" | "cancelled"; error?: LoginCapture["error"] } | { state: "duplicate"; existingId: string };
/** A press answered when its sign-out ends, outside the account queue. */
class Answer { readonly later: Promise<unknown>; constructor(later: Promise<unknown>) { this.later = later; } }

export class AccountLifecycle {
  private queue: Promise<unknown> = Promise.resolve();
  private waitingMain = new Map<string, symbol>();
  private jobs = new Map<string, object>();
  private pending = new Map<string, Promise<void>>();
  private restoring?: Map<string, Promise<void>>;
  private restoreSorted!: () => void;
  /** Restore knows which accounts it checks, so restoredFor can answer. */
  readonly sorted = new Promise<void>((resolve) => { this.restoreSorted = resolve; });
  private mutations = 0;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private retries = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout>; firstAnswer?: () => void }>();
  private disposed = false;
  // The login and credential hash each expired account held, null once a check read it signed out: its CLI can still call the dead one signed in.
  private expired = new Map<string, { account?: string; stamp?: string } | null>();
  private stopProbed: () => void;
  // Sign-outs waiting on the login's check, for presses that join them.
  private endings = new Map<string, Promise<unknown>>();
  // Presses waiting on a short job already running. A second press joins the first.
  private glanced = new Map<string, Promise<unknown>>();
  // Set while that wait holds the block, so a finishing check cannot lift it.
  private settling = new Set<string>();
  private results = new Map<string, SignInResult>();
  // Signed in, while no check could read which login it is yet.
  private unread = new Set<string>();
  private confirmed = new WeakMap<ProviderInstance, ProviderSnapshot>();
  readonly accounts: AccountService;
  private readonly registry: ProviderRegistry;
  private readonly hooks: Hooks;
  readonly bots?: BotAccounts;

  constructor(accounts: AccountService, registry: ProviderRegistry, hooks: Hooks, bots?: BotAccounts) {
    this.accounts = accounts;
    this.registry = registry;
    this.hooks = hooks;
    this.bots = bots;
    registry.onAccountIdentity((id, snapshot) => this.observe(id, snapshot));
    registry.recheckSignedOut((id, found) => !accounts.drains[id] && !this.pending.has(id)
      && (this.newLogin(id, found) || accounts.list().some((row) => row.id === id && row.userSignedOut)));
    // Any confirmed login on a base ends its user Sign Out, also one made outside Wink: when it expires later its Sign In row stays.
    this.stopProbed = registry.onProbed((id) => {
      if (this.expired.has(id)) {
        if (registry.accountSnapshot(id)?.authenticated === false) this.expired.set(id, null);
        else if (!registry.ownBlock(id) && registry.accountAvailable(id, true)) this.expired.delete(id);
      }
      if (accounts.isBase(id) && registry.accountAvailable(id, true)) void accounts.markSignedOut(id, false).catch(() => { console.error("Signed-in base could not be saved"); });
      const of = accounts.get(id)?.of ?? id;
      void this.foldBase(of).catch(() => { console.error("Main could not move to the account holding its login"); });
    });
    for (const account of accounts.snapshot) if (account.state !== "ready") registry.blockAccount(account.id, true);
    for (const id of Object.keys(accounts.drains)) registry.blockAccount(id, true);
  }

  get busy() { return this.mutations > 0 || this.jobs.size > 0 || this.accounts.signingOut.size > 0 || Object.values(this.accounts.drains).some((row) => row.phase !== "failed"); }
  settled(id: string) { return this.pending.get(id) ?? Promise.resolve(); }
  signInResult(id: string, owner: string) {
    const account = this.accounts.get(id);
    const settled = account?.state === "ready" ? !this.identityUnread(account) : account?.state === "stopped" && !this.registry.logins.state(id);
    return this.results.get(id) ?? (this.pending.has(id) || (account?.state === "ready" && !settled) ? { ...this.registry.signInCapture(id, owner), state: "pending" as const }
      : settled ? { state: "complete" as const } : undefined);
  }

  // undefined until restore can answer per account: before it starts, or while a drain may still move routing.
  restoredFor(of: string): Promise<void> | undefined {
    if (!this.restoring || !this.bots) return undefined;
    return this.restoring.get(this.bots.routedAccount(of) ?? "") ?? Promise.resolve();
  }

  async restore() {
    if (this.accounts.hasPendingCleanup) await this.accounts.cleanupRetiredHomes();
    for (const [id, drain] of Object.entries(this.accounts.drains)) {
      if (drain.phase === "logout") await this.accounts.drain(id, drain.destinationId, "failed");
    }
    const accounts = this.accounts.snapshot.filter((account) => !this.accounts.drains[account.id]);
    // A slot no sign-in ever finished in has no account behind it, so it goes like a pending one; so does a second slot of one login.
    const copies = this.copies();
    for (const account of accounts) {
      const copy = copies.find((row) => row.id === account.id);
      if (copy) await this.dropCopy(copy);
      else if (account.state === "pending" || (account.state !== "ready" && !account.identity)) await this.discard(account.id);
    }
    const ready = new Map(accounts.filter((account) => account.state === "ready" && this.accounts.get(account.id)).map((account) => [account.id, this.restoreAccount(account)]));
    if (!Object.values(this.accounts.drains).some((drain) => drain.phase !== "failed")) {
      // A first line waits for its own login across checks without holding up startup for other accounts.
      this.restoring = new Map([...ready].map(([id, check]) => [id, check.then(async () => {
        const retry = this.retries.get(id);
        if (!retry || !this.registry.ownBlock(id) || this.registry.cliMissing(id)) return;
        await new Promise<void>((resolve) => { retry.firstAnswer = resolve; });
        await this.queue;
      })]));
    }
    this.restoreSorted();
    await Promise.all(ready.values());
    await this.resumeDrains().catch(() => {
      console.error("Account drain recovery failed");
      this.scheduleDrains();
    });
  }

  private async restoreAccount(account: AccountRecord) {
    const { id, generation } = account;
    this.registry.checkAccount(id);
    const live = this.registry.get(id);
    // Listing an account's models also reads who is signed in; this check comes after it.
    await live?.modelsReady?.catch(() => {});
    let snapshot = live && missingAccountHome(account) ? MISSING_HOME : await live?.snapshot({ refresh: true }).catch(() => undefined);
    if (snapshot?.signInPending && live?.onSignInChanged) {
      const answer = await new Promise<Partial<ProviderSnapshot>>((resolve) => {
        const off = live.onSignInChanged!((result) => { off(); resolve(result); });
      });
      snapshot = answer.authenticated && !answer.accountIdentity ? await live.snapshot().catch(() => undefined)
        : { ...snapshot, state: "available", ...answer, signInPending: undefined, authChecked: true };
    }
    if (live !== this.registry.get(id) || !this.registry.accountChecking(id) || this.accounts.get(id)?.generation !== generation) return;
    try {
      await this.observe(id, snapshot ?? { state: "unavailable" }, generation);
      if (snapshot?.authenticated === true && this.accounts.get(id)?.identity === snapshot.accountIdentity) {
        this.registry.recordAccountCheck(id, snapshot);
      }
    } catch {
      console.error("Account restoration is waiting for recovery");
    }
  }

  dispose() {
    this.disposed = true;
    this.stopProbed();
    clearTimeout(this.drainTimer);
    for (const id of this.retries.keys()) this.clearRetry(id);
  }

  resumeDrains() {
    const waits = Object.keys(this.accounts.drains).map((id) => this.hooks.glance?.(id) ?? Promise.resolve());
    return Promise.all(waits).then(() => {}, () => {}).then(() => this.exclusive(async () => {
      for (const [id, drain] of Object.entries(this.accounts.drains)) {
        if (drain.phase !== "failed") await this.advanceDrain(id);
      }
      this.scheduleDrains();
    }, false));
  }

  async useForBots(id: string, guard?: () => boolean) {
    const of = this.accounts.get(id)?.of ?? id;
    const login = this.registry.waitForLogin(id);
    // A manual choice supersedes an earlier one even when it picks the current Main.
    if (!guard) this.waitingMain.delete(of);
    if (login) {
      const press = Symbol();
      if (!guard) this.waitingMain.set(of, press);
      try {
        await login;
        if (!guard && this.waitingMain.get(of) !== press) return {};
      } finally {
        if (this.waitingMain.get(of) === press) this.waitingMain.delete(of);
      }
    }
    return this.exclusive(async () => {
      if (!this.bots) throw new AccountError("Account routing is unavailable", 503);
      const account = this.accounts.get(id);
      const previous = account ? (this.accounts.defaultFor(account.of) ?? account.of) : undefined;
      await this.bots.useForBots(id, guard);
      if (account && this.registry.get(id)?.driverKind === "antigravityAgent") {
        try {
          if (this.hooks.leaveGeminiKeyMode) await this.hooks.leaveGeminiKeyMode(account.of);
          else await this.registry.leaveGeminiKeyMode?.(account.of);
        } catch (error) {
          if (previous) await this.accounts.setDefault(account.of, previous).catch(() => {});
          throw error;
        }
      }
      return {};
    });
  }

  /** Put Gemini Main back on the default row when chat switches onto the saved API key. */
  resetGeminiMainForKeyMode() {
    return this.exclusive(async () => {
      if (this.accounts.error) return;
      for (const row of this.accounts.list()) {
        if (!row.existing || row.driverKind !== "antigravityAgent" || this.accounts.drains[row.of]) continue;
        if (this.accounts.defaultFor(row.of)) await this.accounts.setDefault(row.of, row.of);
        if (this.registry.get(row.of)?.adapter.capabilities.rateLimits === false && this.registry.accountBlocked(row.of)) {
          this.registry.blockAccount(row.of, false);
        }
      }
    }, false);
  }

  add(of: string, device: boolean, owner: string) {
    return this.exclusive(async () => {
      const account = await this.accounts.add(of);
      this.registry.blockAccount(account.id, true);
      try {
        await this.hooks.reload();
        const capture = await this.begin(account, device, owner);
        return { id: account.id, generation: account.generation, ...capture };
      } catch (error) {
        await this.discard(account.id);
        throw error;
      }
    });
  }

  signIn(id: string, device: boolean, owner: string) {
    return this.unwrap(this.exclusive(() => this.signInNow(id, device, owner)));
  }

  private unwrap<T>(pending: Promise<T | Answer>): Promise<T> {
    return pending.then((out) => out instanceof Answer ? out.later as Promise<T> : out);
  }

  /** A short job is not a hold: the press already waited for the one that was running. */
  private async activeHold(id: string, activeOnly: boolean): Promise<string | boolean> {
    const held = await this.hooks.referenced(id, activeOnly);
    return shortJob(held) ? false : held;
  }

  /** A helper stops a sign-out only while it works. Gemini's own account keeps its login in one place for every agy on the PC,
   * and an open agy can save its old login there over a newer one, so there any open helper counts. */
  private helperHolds(id: string) {
    const shared = !this.accounts.get(id) && this.registry.get(id)?.driverKind === "antigravityAgent";
    return this.hooks.panesBusy?.(id, shared ? {} : { working: true });
  }

  /** The press already holds the account. Wait outside the queue for its short job, then run `run` there.
   * `join` lets the next press of this account share that wait. A sign-out that answers later (Claude's check)
   * is unwrapped after this queue turn ends, so the check can finish. */
  private handoff<T>(id: string, run: () => Promise<T>, join = false): Promise<T> | Answer {
    const glance = this.hooks.glance?.(id);
    if (!glance) return run();
    this.settling.add(id);
    const later = glance.then(() => {}, () => {}).then(() => this.exclusive(() => run(), false)).then((out) => (
      out instanceof Answer ? out.later : out
    )).finally(() => { this.settling.delete(id); });
    if (join) {
      this.glanced.set(id, later);
      void later.then(() => {}, () => {}).finally(() => { if (this.glanced.get(id) === later) this.glanced.delete(id); });
    }
    return new Answer(later);
  }

  private async signInNow(id: string, device: boolean, owner: string) {
    const destinations = Object.values(this.accounts.drains).filter((row) => row.destinationId === id);
    if (destinations.some((row) => row.phase !== "signed-out") || (destinations.length > 0 && this.registry.accountSignedIn(id))) throw new AccountError("This account is the destination of a pending removal");
    const drain = this.accounts.drains[id];
    if (drain?.phase === "failed") await this.accounts.clearDrain(id);
    else if (drain) throw new AccountError("This account is draining");
    const logins = this.registry.logins;
    if (logins.joins(id, owner, this.registry.signInMode(id, device))) return { ...this.registry.signInCapture(id, owner), loginGeneration: logins.generation(id) };
    // Any other start replaces the waiting sign-in, so its pending job must not read as this account's active work.
    if (logins.state(id) === "pending" && !this.registry.signingOutNow(id)) await this.registry.cancelSignIn(id);
    const account = this.accounts.get(id);
    // Read once this press runs: a sign-out it waited for may have ended either way.
    const checkWork = async () => {
      const message = "Finish this account's active work before signing in";
      if (await this.activeHold(id, true)) throw new AccountError(message, 409, "account-busy");
      const blocked = this.registry.ownBlock(id);
      const stopped = account ? this.accounts.get(id)?.state === "stopped" : blocked;
      const signedOut = blocked || stopped || this.registry.accountSnapshot(id)?.authenticated === false;
      const activeOnly = stopped && destinations.length === 0;
      if (await this.hooks.panesBusy?.(id, { activeOnly, signedOut })) throw new AccountError(message, 409, "helper-open");
    };
    if (!account) {
      if (!this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
      await this.pending.get(id);
      const home = this.promoHome(id);
      const guarded = this.registry.accountBlocked(id) || (home && codexPromoBlocked(home)) || this.accounts.snapshot.length > 0 || destinations.length > 0;
      if (!guarded) return this.startBaseSignIn(id, device, owner, home);
      const release = this.registry.holdAccount(id);
      return this.handoff(id, async () => {
        try {
          await checkWork();
        } catch (error) {
          release();
          throw error;
        }
        return this.startBaseSignIn(id, device, owner, home, release);
      });
    }
    const release = this.registry.holdAccount(id);
    return this.handoff(id, async () => {
      try {
        await checkWork();
        this.accounts.openHome(id);
        return await this.begin(account, device, owner, release);
      } catch (error) {
        try { if (account.state === "pending") await this.discard(id); }
        finally { release(); }
        throw error;
      }
    });
  }

  private async startBaseSignIn(id: string, device: boolean, owner: string, home: string | undefined, release?: () => void) {
    const logins = this.registry.logins;
    let capture;
    try {
      capture = await this.registry.startSignIn(id, device, owner, true);
      if (!capture) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    } catch (error) { release?.(); throw error; }
    const generation = logins.generation(id);
    // Every device hears the end from here: reads never check a waiting sign-in.
    const finished = logins.wait(id).then(async () => {
      if (logins.generation(id) !== generation) return;
      const state = logins.state(id);
      const snapshot = state === "cancelled" ? undefined : await this.registry.settleSignIn(id, generation);
      const accepted = snapshot?.authenticated === true || (logins.state(id) === "complete" && snapshot?.authenticated === undefined && !snapshot?.cliMissing && snapshot?.state !== "unavailable");
      if (snapshot?.authenticated === true && home && logins.state(id) === "complete") clearCodexPromo(home);
      if (accepted) this.expired.delete(id);
      if (release && accepted) this.registry.blockAccount(id, false);
      release?.();
      if (snapshot?.authenticated === true) await this.accounts.markSignedOut(id, false).catch(() => { console.error("Signed-in base could not be saved"); });
      // Not awaited: this sign-in's end is awaited inside the queue.
      if (snapshot?.authenticated === true) void this.foldBase(id, snapshot).catch(() => { console.error("Main could not move to the account holding its login"); });
    }).catch(() => {
      console.error("Account sign-in snapshot could not be refreshed");
    }).finally(() => {
      release?.();
      if (this.pending.get(id) === finished) this.pending.delete(id);
      this.hooks.changed?.(id);
    });
    this.pending.set(id, finished);
    return { ...capture, loginGeneration: generation };
  }

  // Clears only through a successful sign-in; sessions, generation and Main stay.
  async signedOut(id: string) {
    const account = this.accounts.get(id);
    if (this.jobs.has(id) || this.pending.has(id) || this.registry.logins.state(id) === "pending" || this.accounts.drains[id] || (account && account.state !== "ready")) return;
    if (!account && this.registry.accountBlocked(id)) return;
    const shown = this.registry.accountSnapshot(id);
    const stamp = authStamp(this.registry.get(id), account?.home);
    this.expired.set(id, !account && shown?.authenticated === false ? null : { account: shown?.account, stamp });
    this.registry.blockAccount(id, true);
    if (!account) {
      this.hooks.changed?.();
      return;
    }
    await this.exclusive(async () => {
      const current = this.accounts.get(id);
      if (this.jobs.has(id) || this.pending.has(id) || this.registry.logins.state(id) === "pending" || this.accounts.drains[id]) return;
      if (current?.generation === account.generation && current.state === "ready") await this.accounts.stop(id);
    }, false).catch(() => { console.error("Signed-out account could not be saved"); });
  }

  private newLogin(id: string, found?: ProviderSnapshot) {
    if (!this.expired.has(id)) return false;
    const held = this.expired.get(id);
    if (held === null) return true;
    const account = this.accounts.get(id);
    const stamp = authStamp(this.registry.get(id), account?.home);
    const renewed = Boolean(stamp && stamp !== held?.stamp);
    if (account) return !found ? stamp !== held?.stamp : renewed;
    return !found || renewed || Boolean(held?.account && found.account && found.account !== held.account);
  }

  cancel(id: string, from?: SignInRequest) {
    return this.exclusive(async () => {
      if (!this.accounts.get(id) && !this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
      this.mayEndSignIn(id, from);
      await this.registry.cancelSignIn(id);
      return {};
    });
  }

  /** `login`: the sign-in the pressed row showed; the logout runs only when a check after the press finds it. */
  async remove(id: string, destinationId?: string, from?: SignInRequest, login?: string | null) {
    if (!destinationId) return this.unwrap(this.removeNow(id, destinationId, from, login));
    if (this.accounts.isDefault(id)) this.waitingMain.delete(this.accounts.get(id)?.of ?? id);
    const destination = this.registry.waitForLogin(destinationId);
    const release = destination || login !== undefined ? this.registry.holdAccount(id) : undefined;
    try {
      if (destination) await destination;
      if (login !== undefined && await this.registry.checkedLogin(id) !== login) {
        void this.registry.retryAccount(id).catch(() => { console.error("Account check could not be refreshed"); });
        throw loginChanged();
      }
      return await this.unwrap(this.removeNow(id, destinationId, from, login));
    } finally { release?.(); }
  }

  private removeNow(id: string, destinationId?: string, from?: SignInRequest, login?: string | null) {
    // A press while its sign-out waits on the login's check joins it and gets its answer.
    if (!destinationId && this.accounts.signingOut.has(id) && !this.accounts.drains[id]) return this.endings.get(id) ?? Promise.resolve({});
    // A press while this engine's sign-out runs joins it and gets its answer.
    if (!destinationId && !this.accounts.get(id) && this.registry.signingOutNow(id)) return this.registry.signOut(id).then((success) => this.signedOutBase(success));
    return this.exclusive(async () => {
      const joined = this.glanced.get(id) ?? this.endings.get(id);
      if (joined) return new Answer(joined);
      this.mayEndSignIn(id, from);
      if (Object.values(this.accounts.drains).some((row) => row.destinationId === id)) throw new AccountError("This account is the destination of a pending removal");
      if (!destinationId && this.accounts.drains[id]) throw new AccountError("Use the recorded removal destination to retry explicitly");
      if (destinationId) {
        if (!this.bots) throw new AccountError("Bot account routing is unavailable", 503);
        this.bots.destination(id, destinationId);
        if (await this.helperHolds(id)) throw signOutRefused(id, "live panes", "This account is still used by a pane");
        const current = this.accounts.drains[id];
        if (current && (current.destinationId !== destinationId || current.phase !== "failed")) {
          throw new AccountError("This account already has a recorded removal destination");
        }
        const release = this.registry.holdAccount(id);
        try {
          await this.accounts.drain(id, destinationId, "draining", login);
          this.registry.blockAccount(id, true);
        } finally { release(); }
        return this.handoff(id, async () => {
          try { return await this.advanceDrain(id); } finally { this.scheduleDrains(); }
        }, true);
      }
      const account = this.accounts.get(id);
      const lastExisting = account
        ? this.accounts.isDefault(id) && this.accounts.list().some((row) => row.id === account.of && row.userSignedOut)
          && !this.registry.accountSignedIn(account.of, true) && !this.accounts.snapshot.some((row) => row.of === account.of && row.id !== id)
        : this.accounts.isBase(id) && !this.accounts.snapshot.some((row) => row.of === id);
      if (this.bots?.hasReferences(id) && !lastExisting) throw new AccountError("This account is still used by a bot or pending choice; a confirmed destination account id is required", 400);
      if (!account) {
        if (!this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
        if (this.pending.has(id)) {
          await this.registry.cancelSignIn(id);
          await this.pending.get(id);
        }
        // A lone base that is already signed out has nothing to sign out, and Usage and Connections keep it as the engine's Sign In row.
        if (!this.accounts.snapshot.some((row) => row.of === id && !this.accounts.drains[row.id]) && !this.registry.accountSignedIn(id)) {
          throw new AccountError("This engine's only account is already signed out", 409);
        }
        const guarded = this.accounts.snapshot.length > 0;
        return this.leave(id, async (release) => {
          const held = await this.activeHold(id, true) || (await this.helperHolds(id) && "live panes");
          if (held) throw signOutRefused(id, held === true ? true : held, "This account is still used by a turn, helper or pane");
          return this.signOutThen(id, loginHash(login), async (success) => {
          // With no added accounts a signed-out base stays unblocked, as before.
          if (success === true) this.registry.blockAccount(id, guarded);
          // Not signed out: its row shows the login there now. A line's check waits outside the account queue.
          else if (success !== null) {
            release();
            const redrawn = this.registry.recheck(id).catch(() => { console.error("Account check could not be refreshed"); });
            if (!this.registry.queuesSignOut(id)) await redrawn;
          }
          this.signedOutBase(success);
          // A base can't be retired: it stays in the store, marked, and leaves Usage and Connections while another account is listed.
          await this.accounts.markSignedOut(id, true).catch(() => { console.error("Signed-out base could not be saved"); });
          if (guarded) {
            this.hooks.invalidate(id);
            // Invalidating drops the signed-out check and a stopped base never checks on its own: without a new one it reads as not installed.
            await this.registry.retryAccount(id).catch(() => { console.error("Signed-out base check could not be refreshed"); });
          }
          return {};
        });
        });
      }
      return this.leave(id, async (release) => {
        const held = await this.activeHold(id, lastExisting) || (lastExisting && await this.helperHolds(id) && "live panes");
        if (held) throw signOutRefused(id, held === true ? true : held, "This account is still used by a bot, pending choice, turn or pane");
        this.jobs.delete(id);
        await this.registry.cancelSignIn(id);
        return this.signOutThen(id, loginHash(login), async (success) => {
        if (success === "changed") {
          release();
          // Its own check redraws the row and verifies the login there now.
          void this.registry.retryAccount(id).catch(() => { console.error("Account check could not be refreshed"); });
          throw loginChanged();
        }
        this.registry.blockAccount(id, true);
        if (success !== true) {
          await this.accounts.stop(id);
          throw signOutFailed("Sign-out did not finish; the account is stopped");
        }
        // Where the press is answered with the outcome, the account stops only once the check found the login the row showed.
        if (!this.registry.queuesSignOut(id)) await this.accounts.stop(id);
        await this.discard(id);
        return {};
      });
      });
    });
  }

  /** One Sign Out from the press to its answer: the account is held and its row says "Signing out…". `run` may end that sooner. */
  private leave<T>(id: string, run: (release: () => void) => Promise<T>) {
    const hold = this.registry.holdAccount(id);
    const release = () => { this.accounts.signingOut.delete(id); hold(); };
    this.accounts.signingOut.add(id);
    const out = Promise.resolve(this.handoff(id, () => run(release)));
    const ended: Promise<unknown> = out.then((result) => result instanceof Answer ? result.later : result).finally(() => {
      release();
      if (this.endings.get(id) === ended) this.endings.delete(id);
      this.hooks.changed?.();
    });
    this.endings.set(id, ended);
    void ended.catch(() => {});
    this.hooks.changed?.();
    return out.then<unknown, unknown>((result) => result instanceof Answer ? new Answer(ended) : ended, () => ended);
  }

  /** The logout, then `tail` with its outcome. Where the login's checks and logout share one line (Claude) the logout may wait as long
   * as a check runs: `tail` runs in the account queue when it ends, and the press gets its answer then
   * (a drain's press is answered at once with `pending`). */
  private async signOutThen<T>(id: string, expectedHash: string | undefined, tail: (success: boolean | "changed" | null) => Promise<T>, pending?: object): Promise<T | object> {
    if (!this.registry.queuesSignOut(id)) return tail(await this.registry.signOut(id, expectedHash));
    if (pending) this.accounts.signingOut.add(id);
    const ended = this.registry.signOut(id, expectedHash).catch(() => false as const);
    const outcome = ended.then((success) => this.exclusive(() => { if (pending) this.accounts.signingOut.delete(id); return tail(success); }, false));
    void outcome.catch((error: unknown) => {
      console.warn(`accounts: sign-out of ${id} ended without signing out: ${error instanceof Error ? error.message : String(error)}`);
    });
    return pending ?? new Answer(outcome);
  }

  private signedOutBase(success: boolean | "changed" | null) {
    if (success === "changed") throw loginChanged();
    if (success === null) throw new AccountError("Unknown engine sign-out", 404);
    if (!success) throw signOutFailed("Sign-out failed");
    return {};
  }

  private confirmedLogin(account: AccountRecord, live = this.registry.get(account.id)) {
    const confirmed = live?.account?.generation === account.generation && this.confirmed.get(live);
    return confirmed && confirmed.accountIdentity === account.identity && !this.registry.ownBlock(account.id) ? confirmed : undefined;
  }

  observe(id: string, snapshot: ProviderSnapshot, generation?: number): Promise<void> {
    const account = this.accounts.get(id);
    if (!account || this.accounts.signingOut.has(id) || this.settling.has(id) || this.accounts.drains[id] || (generation !== undefined && generation !== account.generation) || this.jobs.has(id)) return Promise.resolve();
    if (account.state !== "ready") {
      if (account.state === "stopped" && this.newLogin(id, snapshot)) {
        if (snapshot.authenticated === false) {
          this.registry.recordAccountCheck(id, snapshot);
          return Promise.resolve();
        }
        if (snapshot.authenticated === true && snapshot.accountIdentity === account.identity) {
          return this.exclusive(async () => {
            const current = this.accounts.get(id);
            if (!current || current.generation !== account.generation || current.state !== "stopped") return;
            await this.accept(current, snapshot);
          }, false);
        }
      }
      return Promise.resolve();
    }
    const live = this.registry.get(id);
    const confirmed = this.confirmedLogin(account, live);
    const unanswered = snapshot.authenticated === undefined && !snapshot.cliMissing && (!snapshot.accountIdentity || snapshot.accountIdentity === account.identity);
    if (unanswered && confirmed) {
      if (!snapshot.signInPending || !this.registry.accountSnapshot(id)?.accountIdentity) this.registry.recordAccountCheck(id, { ...confirmed, signInPending: snapshot.signInPending });
      if (!snapshot.signInPending) this.retry(account);
      return Promise.resolve();
    }
    if (snapshot.authenticated !== false && !(snapshot.authenticated === true && snapshot.accountIdentity)) {
      if (snapshot.state === "available" && this.identityUnread(account)) this.registry.checkAccount(id);
      else this.registry.holdUnverifiedAccount(id, snapshot);
      if (!snapshot.signInPending || !live?.onSignInChanged) this.retry(account);
      return Promise.resolve();
    }
    const retrying = this.retries.has(id);
    this.clearRetry(id);
    const unread = this.identityUnread(account);
    if (snapshot.authenticated === true && snapshot.accountIdentity === account.identity) {
      if (live) this.confirmed.set(live, snapshot);
      this.unread.delete(id);
      this.registry.blockAccount(id, false);
      if (retrying) this.hooks.changed?.();
      return Promise.resolve();
    }
    const chosen = (confirmed || retrying || this.registry.accountChecking(id)) && this.bots?.hasReferences(id);
    this.registry.blockAccount(id, true);
    return this.exclusive(async () => {
      const current = this.accounts.get(id);
      if (!current || current.generation !== account.generation) return;
      // Nothing has used it yet, and its sign-in still owes the check every new login gets.
      if (unread) {
        if (snapshot.authenticated === false || !await this.dropDuplicate(current, snapshot)) await this.accept(current, snapshot);
        this.unread.delete(id);
        return;
      }
      const inUse = chosen || await this.hooks.referenced(id, true) || await this.hooks.panesBusy?.(id);
      if (inUse) await this.accounts.stop(id);
      else await this.accept(current, snapshot);
      if (snapshot.authenticated === false) {
        this.registry.recordAccountCheck(id, snapshot);
        if (inUse && retrying) this.hooks.changed?.();
      }
    }, false).catch((error) => {
      this.retry(account);
      throw error;
    });
  }

  private async advanceDrain(id: string) {
    const drain = this.accounts.drains[id];
    if (!drain || drain.phase === "failed") return { state: "stopped" };
    // Its logout still waits on the login's check.
    if (this.accounts.signingOut.has(id)) return { state: "draining", destinationId: drain.destinationId };
    let destination;
    try { destination = this.bots!.destination(id, drain.destinationId); }
    catch (error) {
      if (drain.phase === "draining") await this.accounts.drain(id, drain.destinationId, "failed");
      throw error;
    }
    if (drain.phase === "draining") {
      const held = await this.hooks.referenced(id, true);
      if ((held && !shortJob(held)) || this.jobs.has(id) || await this.helperHolds(id)) return { state: "draining", destinationId: drain.destinationId };
      await this.registry.cancelSignIn(id);
      await this.accounts.drain(id, drain.destinationId, "logout");
      return this.signOutThen(id, drain.loginHash, async (success) => {
        // With nobody signed in there any more, the removal has nothing left to end.
        const gone = success === "changed" && (await this.registry.get(id)?.snapshot({ refresh: true }).catch(() => undefined))?.authenticated === false;
        if (success === "changed" && !gone) {
          // Not the login the row showed: the removal is dropped and the account is as before the press.
          await this.accounts.clearDrain(id);
          const account = this.accounts.get(id);
          if (account) await this.accounts.identify(id, account.identity);
          this.registry.blockAccount(id, false);
          void this.registry.retryAccount(id).catch(() => { console.error("Account check could not be refreshed"); });
          throw loginChanged();
        }
        if (success !== true && !gone) {
          await this.accounts.drain(id, drain.destinationId, "failed");
          throw signOutFailed("Sign-out did not finish; the account is stopped");
        }
        await this.accounts.drain(id, drain.destinationId, "signed-out");
        return this.finishDrain(id, drain.destinationId, destination);
      }, { state: "draining", destinationId: drain.destinationId }).catch(async (error: unknown) => {
        // A logout that rejects (another sign-in of this engine still running) fails the removal, as before.
        if (this.accounts.drains[id]?.phase !== "logout") throw error;
        await this.accounts.drain(id, drain.destinationId, "failed");
        throw signOutFailed("Sign-out did not finish; the account is stopped");
      });
    }
    return this.finishDrain(id, drain.destinationId, destination);
  }

  private async finishDrain(id: string, destinationId: string, destination: ReturnType<BotAccounts["destination"]>) {
    const added = Boolean(this.accounts.get(id));
    await this.accounts.finishDrain(id, destination, () => { this.bots!.destination(id, destinationId); });
    this.clearRetry(id);
    this.hooks.invalidate(id);
    await this.hooks.reload();
    this.registry.blockAccount(id, !added);
    if (!added) await this.registry.retryAccount(id).catch(() => { console.error("Signed-out base check could not be refreshed"); });
    return { state: "removed", destinationId };
  }

  private scheduleDrains() {
    clearTimeout(this.drainTimer);
    if (this.disposed || !Object.values(this.accounts.drains).some((row) => row.phase === "draining" || row.phase === "signed-out")) return;
    this.drainTimer = setTimeout(() => {
      void this.resumeDrains().catch(() => { this.scheduleDrains(); });
    }, 250);
    this.drainTimer.unref?.();
  }

  private clearRetry(id: string) {
    const retry = this.retries.get(id);
    clearTimeout(retry?.timer);
    retry?.firstAnswer?.();
    this.retries.delete(id);
  }

  private retry(account: AccountRecord) {
    const retry = this.retries.get(account.id) ?? { delay: 1_000, timer: undefined };
    if (this.disposed || retry.timer) return;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      const current = this.accounts.get(account.id);
      if (!current || current.state !== "ready" || current.generation !== account.generation || this.accounts.drains[account.id] || this.accounts.signingOut.has(account.id) || this.jobs.has(account.id)) {
        this.clearRetry(account.id);
        return;
      }
      retry.delay = Math.min(retry.delay * 2, 60_000);
      void this.registry.retryAccount(account.id).catch(() => this.retry(account));
    }, retry.delay);
    retry.timer.unref?.();
    this.retries.set(account.id, retry);
  }

  private async begin(account: AccountRecord, device: boolean, owner: string, release = () => {}) {
    const logins = this.registry.logins;
    const token = {};
    this.results.delete(account.id);
    this.unread.delete(account.id);
    this.jobs.set(account.id, token);
    let capture;
    try {
      capture = await this.registry.startSignIn(account.id, device, owner, true);
      if (!capture) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    } catch (error) {
      this.jobs.delete(account.id);
      throw error;
    }
    const generation = logins.generation(account.id);
    const finished = logins.wait(account.id).then(async () => {
      const queued = this.queue;
      await queued;
      if (this.jobs.get(account.id) !== token || !this.accounts.get(account.id)) return;
      // A credential check can wait behind a renewal. Keep cancellation and
      // other accounts free to proceed, then commit only the same job's answer.
      const checked = await this.registry.readSignInSnapshot(account.id, logins.commandSucceeded(account.id));
      if (this.jobs.get(account.id) !== token) return;
      const probes = logins.commandSucceeded(account.id)
        ? await this.duplicateProbes(account) : undefined;
      const snapshots = this.queue === queued ? probes : undefined;
      return this.exclusive(async () => {
        if (this.jobs.get(account.id) !== token || !this.accounts.get(account.id)) return;
        const state = logins.state(account.id);
        const error = logins.capture(account.id).error;
        const succeeded = logins.commandSucceeded(account.id);
        const snapshot: ProviderSnapshot = state === "cancelled" ? { state: "unavailable" } : checked;
        this.jobs.delete(account.id);
        if (this.accounts.drains[account.id]) {
          logins.acknowledge(account.id, false);
          await this.accounts.stop(account.id);
          this.registry.blockAccount(account.id, true);
          return;
        }
        const current = this.accounts.get(account.id)!;
        const answered = snapshot.authenticated === false || (snapshot.authenticated === true && Boolean(snapshot.accountIdentity));
        if (succeeded && snapshot.authenticated === true && snapshot.accountIdentity) {
          if (await this.dropDuplicate(current, snapshot, snapshots)) {
            logins.acknowledge(account.id, false);
            return;
          }
          // From here its own state holds it until the new login is in place.
          this.registry.blockAccount(account.id, true);
          release();
          await this.accept(current, snapshot, true);
          logins.acknowledge(account.id, true);
        } else if (succeeded && !answered && current.state === "ready" && this.confirmedLogin(current) && this.registry.get(account.id)?.matchesLogin?.()) {
          logins.acknowledge(account.id, true);
          this.retry(current);
        } else if (succeeded && !answered && current.state !== "ready") {
          // The sign-in worked and only its check could not tell who it is: it settles through the check signed-in accounts use.
          this.hooks.invalidate(account.id);
          const next = await this.accounts.identify(account.id, current.identity, true);
          await this.hooks.reload();
          this.unread.add(account.id);
          this.registry.checkAccount(account.id);
          logins.acknowledge(account.id, true);
          this.retry(next);
        } else {
          logins.acknowledge(account.id, false);
          this.keepResult(account.id, { state: state === "cancelled" ? "cancelled" : "failed", error });
          if (current.state === "pending") {
            await this.dropAdded(account.id, state === "cancelled" ? "cancelled" : "failed");
            return;
          }
          // Its saved sign-in may still be good: until a check answers, the row keeps its last one.
          if (current.state === "ready" && !answered) this.registry.holdUnverifiedAccount(account.id, state === "cancelled" ? { state: "available" } : snapshot);
          else this.registry.blockAccount(account.id, true);
          release();
          await this.accept(current, snapshot);
        }
      }, false);
    }).catch(() => this.exclusive(async () => {
      if (logins.generation(account.id) === generation) logins.acknowledge(account.id, false);
      if (this.jobs.has(account.id) && this.jobs.get(account.id) !== token) return;
      this.jobs.delete(account.id);
      const current = this.accounts.get(account.id);
      try {
        if (current?.state === "pending") await this.dropAdded(account.id, "failed");
        else if (current) await this.observe(account.id, { state: "unavailable" });
      } catch { console.error("Account sign-in state could not be saved"); }
    }, false)).finally(() => {
      release();
      if (this.pending.get(account.id) === finished) this.pending.delete(account.id);
      this.hooks.changed?.();
    });
    this.pending.set(account.id, finished);
    return { ...capture, loginGeneration: generation };
  }

  private keepResult(id: string, result: SignInResult) {
    this.results.set(id, result);
    if (this.results.size > 50) this.results.delete(this.results.keys().next().value!);
  }

  /** A login another slot holds stays there: this sign-in is dropped, and a slot that had an account goes back to signed out. */
  private async dropDuplicate(account: AccountRecord, snapshot: ProviderSnapshot, snapshots?: Map<string, ProviderSnapshot | undefined>) {
    const existingId = await this.duplicate(account, snapshot, snapshots);
    if (!existingId) return false;
    this.keepResult(account.id, { state: "duplicate", existingId });
    if (account.state === "pending" || !account.identity) await this.dropAdded(account.id, "duplicate");
    else {
      if (this.accounts.get(account.id)?.state === "ready") await this.accounts.stop(account.id);
      this.registry.blockAccount(account.id, true);
    }
    return true;
  }

  private duplicateCandidates(account: { id: string }, signedOut = false) {
    const driver = this.registry.get(account.id)?.driverKind;
    return this.accounts.list().filter((row) => row.id !== account.id && row.driverKind === driver
      && (signedOut || row.state === "ready") && !this.accounts.drains[row.id]);
  }

  private async duplicateProbes(account: { id: string }) {
    return new Map(await Promise.all(this.duplicateCandidates(account).map(async (row) => [
      row.id, await this.registry.get(row.id)?.snapshot({ refresh: true }).catch(() => undefined),
    ] as const)));
  }

  // The one identity check of every sign-in: which other row already holds this login. A slot signing back in to its own login keeps it.
  private async duplicate(account: { id: string; identity?: string }, snapshot: ProviderSnapshot, snapshots?: Map<string, ProviderSnapshot | undefined>) {
    if (account.identity && account.identity === snapshot.accountIdentity) return undefined;
    const rows = this.duplicateCandidates(account);
    // A signed-out slot still holds its login: signing that login in again belongs in that slot.
    const saved = this.duplicateCandidates(account, true).find((row) => snapshot.accountIdentity && this.accounts.get(row.id)?.identity === snapshot.accountIdentity);
    if (saved) return saved.id;
    const probes = snapshots ?? await this.duplicateProbes(account);
    const email = snapshot.account?.trim().toLowerCase();
    for (const row of rows) {
      const other = probes.get(row.id);
      if (other?.authenticated !== true) continue;
      const identity = other.accountIdentity ?? this.accounts.get(row.id)?.identity;
      if ((snapshot.accountIdentity && identity === snapshot.accountIdentity) || (email && other.account?.trim().toLowerCase() === email)) return row.id;
    }
  }

  private async accept(account: AccountRecord, snapshot: ProviderSnapshot, force = false) {
    if (snapshot.authenticated !== false && !(snapshot.authenticated === true && snapshot.accountIdentity)) {
      if (account.state === "ready") this.retry(account);
      return;
    }
    this.clearRetry(account.id);
    // A sign-out only stops the account, as signedOut() does: identity, generation and sessions wait for the next sign-in.
    if (snapshot.authenticated === false) {
      await this.accounts.stop(account.id);
      this.registry.blockAccount(account.id, true);
      this.hooks.changed?.();
      return;
    }
    if (force && this.registry.get(account.id)?.driverKind === "codex") clearCodexPromo(account.home);
    if (force || snapshot.accountIdentity !== account.identity) this.hooks.invalidate(account.id);
    const next = await this.accounts.identify(account.id, snapshot.accountIdentity, force);
    if (next.generation !== account.generation) await this.hooks.reload();
    // After a sign-in, a copy still in use stays until the next start.
    if (force || next.identity !== account.identity) {
      for (const copy of this.copies(account.of)) if (!(await this.hooks.referenced(copy.id, true) || await this.hooks.panesBusy?.(copy.id, { activeOnly: true }).catch(() => true))) await this.dropCopy(copy);
      // The engine's own account was signed out and is still Main: the account signed in after it takes over, and its row goes.
      const own = this.accounts.list().find((row) => row.id === account.of);
      if (own?.userSignedOut && !this.accounts.defaultFor(own.id) && !this.accounts.drains[own.id] && !this.registry.accountSignedIn(own.id, true)) await this.accounts.setDefault(own.id, account.id);
    }
    const live = this.registry.get(account.id);
    if (live?.account?.generation === next.generation) this.confirmed.set(live, snapshot);
    this.expired.delete(account.id);
    this.registry.blockAccount(account.id, false);
    this.hooks.changed?.(account.id);
  }

  // One login lives in one slot of an engine: a signed-in slot over a signed-out one, then Main, then the lowest number, keeps it with its name and usage; these are the others.
  private copies(of?: string) {
    const rows = this.accounts.snapshot.filter((row) => (of === undefined || row.of === of) && row.identity && !this.accounts.drains[row.id]);
    const rank = (row: AccountRecord) => this.accounts.defaultFor(row.of) === row.id ? 0 : this.hooks.number?.(row.id) ?? Number.MAX_SAFE_INTEGER;
    const order = (a: AccountRecord, b: AccountRecord) => Number(a.state !== "ready") - Number(b.state !== "ready") || rank(a) - rank(b);
    return rows.flatMap((row) => {
      const keep = rows.filter((other) => other.of === row.of && other.identity === row.identity).sort(order)[0];
      return keep === row ? [] : [{ id: row.id, keep: keep.id }];
    });
  }

  // Main on a dropped copy moves to the slot that keeps the login, and bots on Main go with it.
  private async dropCopy(copy: { id: string; keep: string }) {
    const of = this.accounts.get(copy.id)?.of;
    if (of && this.accounts.defaultFor(of) === copy.id && this.accounts.get(copy.keep)?.state === "ready") await this.accounts.setDefault(of, copy.keep);
    await this.discard(copy.id);
  }

  // The engine's own account can't be retired: while it is Main on the login a signed-in added slot holds, that slot takes Main and the engine's own row folds into it.
  // A fresh sign-in probes the other slots as any sign-in does; otherwise the last checks are read.
  private async foldBase(of: string, signedIn?: ProviderSnapshot) {
    if (this.accounts.defaultFor(of) || !this.registry.accountAvailable(of, true) || !this.accounts.snapshot.some((row) => row.of === of && row.state === "ready")) return;
    const saved = signedIn ? undefined : new Map(this.registry.describeSaved().map((row) => [row.instanceId, row.snapshot]));
    const snapshot = signedIn ?? saved!.get(of);
    const id = snapshot?.authenticated === true ? await this.duplicate({ id: of }, snapshot, saved) : undefined;
    const holder = id ? this.accounts.get(id) : undefined;
    if (holder?.of !== of || this.registry.accountBlocked(holder.id)) return;
    await this.exclusive(async () => {
      if (!this.accounts.defaultFor(of) && this.accounts.get(holder.id)?.state === "ready" && !this.accounts.drains[holder.id]) await this.accounts.setDefault(of, holder.id);
    }, false);
  }

  private promoHome(id: string) {
    const live = this.registry.get(id);
    return live?.driverKind === "codex" ? this.accounts.get(id)?.home ?? baseAccount(id, "codex", live.loginConfig?.().env ?? process.env).home : undefined;
  }

  private identityUnread(account: AccountRecord) { return this.unread.has(account.id) || !account.identity; }

  private dropAdded(id: string, why: "cancelled" | "failed" | "duplicate") {
    console.warn(`accounts: added account ${id} dropped: ${why}`);
    return this.discard(id);
  }

  private async discard(id: string) {
    this.clearRetry(id);
    this.unread.delete(id);
    this.hooks.invalidate(id);
    await this.accounts.retire(id);
    await this.hooks.reload();
    this.registry.blockAccount(id, false);
  }

  /** Checked inside the queue: a request ends only the pending sign-in it saw, and only from the session that started it. */
  private mayEndSignIn(id: string, from?: SignInRequest) {
    const logins = this.registry.logins;
    if (!from || logins.state(id) !== "pending") return;
    if (!logins.owns(id, from.owner)) throw new AccountError(SIGNED_IN_ELSEWHERE, 403, "sign-in-elsewhere");
    if (logins.generation(id) !== from.generation) throw new LoginBusyError();
  }

  private mains() {
    const rows = this.accounts.list();
    return new Map(rows.filter((row) => row.existing).map((row) => {
      const id = this.accounts.defaultFor(row.of) ?? row.of;
      return [row.of, { engine: ENGINE_OF[row.driverKind] ?? "claude", id, generation: rows.find((entry) => entry.id === id)?.generation ?? 0 }];
    }));
  }

  private reportMains(before: ReturnType<AccountLifecycle["mains"]>) {
    for (const [base, to] of this.mains()) {
      const from = before.get(base);
      if (!from || (from.id === to.id && from.generation === to.generation)) continue;
      try {
        this.hooks.onMainChanged!({ base, engine: to.engine, from: { id: from.id, generation: from.generation }, to: { id: to.id, generation: to.generation }, seq: ++mainSeq });
      } catch { console.error("Main change could not be reported"); }
    }
  }

  private exclusive<T>(run: () => Promise<T>, checkConfig = true): Promise<T> {
    this.mutations += 1;
    const pending = this.queue.then(async () => {
      if (checkConfig && this.hooks.configBusy?.()) throw new AccountError("Provider settings are being updated", 409, "provider-config-busy");
      const before = this.hooks.onMainChanged && this.mains();
      try { return await run(); }
      finally { if (before) this.reportMains(before); }
    }).finally(() => {
      this.mutations -= 1;
      this.hooks.changed?.();
    });
    this.queue = pending.catch(() => {});
    return pending;
  }
}
