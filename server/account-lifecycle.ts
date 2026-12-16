import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import type { ProviderSnapshot } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { AccountError, AccountService, MISSING_HOME, missingAccountHome, type AccountRecord } from "./accounts.ts";
import { LoginBusyError, SIGNED_IN_ELSEWHERE, type LoginCapture } from "./engine-login.ts";
import { ENGINE_OF } from "./account-names.ts";
import type { BotAccounts } from "./bot-accounts.ts";
import { baseAccount } from "./worker-resume.ts";
import { clearCodexPromo, codexPromoBlocked } from "../electron/codex-promo.mjs";

type Hooks = {
  reload(): Promise<void>;
  /** What holds the account (named in refusal logs), or false. */
  referenced(id: string, activeOnly: boolean): Promise<string | boolean>;
  invalidate(id: string): void;
  changed?(usageId?: string): void;
  configBusy?(): boolean;
  panesBusy?(id: string, activeOnly?: boolean): Promise<boolean>;
  /** The sign-in check, model-list refresh or usage read already running, if any. */
  glance?(id: string): Promise<void> | undefined;
  onMainChanged?(change: MainChange): void;
  recheck?(): Promise<unknown>;
  /** The account's number in Usage and Connections (Claude 2), when it has one. */
  number?(id: string): number | undefined;
};

type Main = { id: string; generation: number };
/** The session asking (signInOwner) and the sign-in generation it saw when its request arrived. */
export type SignInRequest = { owner?: string; generation?: number };
export type MainChange = { base: string; engine: "claude" | "codex" | "grok"; from: Main; to: Main; seq: number };

let mainSeq = 0;
// As long as the install window is waited on, checked as often as the setup screen checks.
const INSTALL_MS = 10 * 60_000;
const INSTALL_CHECK_MS = 5_000;
const INSTALLS_FILE = "install-sign-ins.json";

/** The one sign-in Wink owes an engine's install. `owner` is the tab that asked first; a request restored after a restart has none yet. */
type InstallSignIn = { owner?: string; until: number; since: number; starting: boolean };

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
/** A press answered when its sign-out ends, outside the account queue. */
class Answer { readonly later: Promise<unknown>; constructor(later: Promise<unknown>) { this.later = later; } }

export class AccountLifecycle {
  private queue: Promise<unknown> = Promise.resolve();
  private jobs = new Map<string, object>();
  private pending = new Map<string, Promise<void>>();
  private restoring?: Map<string, Promise<void>>;
  private mutations = 0;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private retries = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  private disposed = false;
  private stopProbed: () => void;
  // The login a Main row's press showed, for its drain's logout.
  private drainLogins = new Map<string, string | null>();
  // Sign-outs waiting on the login's check, for presses that join them.
  private endings = new Map<string, Promise<unknown>>();
  // Presses waiting on a short job already running. A second press joins the first.
  private glanced = new Map<string, Promise<unknown>>();
  // Set while that wait holds the block, so a finishing check cannot lift it.
  private settling = new Map<string, number>();
  private results = new Map<string, { state: "failed" | "cancelled"; error?: LoginCapture["error"] } | { state: "duplicate"; existingId: string }>();
  private afterInstall = new Map<string, InstallSignIn>();
  private installCheck?: ReturnType<typeof setTimeout>;
  private starting = new Set<Promise<unknown>>();
  // Sign-ins started for a restored install, whose tab is gone, by the generation Wink started: the first tab on this PC that opens one takes it.
  private unclaimed = new Map<string, number>();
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
    registry.recheckSignedOut((id) => !accounts.drains[id] && !this.pending.has(id) && accounts.list().some((row) => row.id === id && row.userSignedOut));
    // Any confirmed login on a base ends its user Sign Out, also one made outside Wink: when it expires later its Sign In row stays.
    this.stopProbed = registry.onProbed((id) => {
      if (accounts.isBase(id) && registry.accountAvailable(id, true)) void accounts.markSignedOut(id, false).catch(() => { console.error("Signed-in base could not be saved"); });
      this.signInInstalled(id);
      const of = accounts.get(id)?.of ?? id;
      void this.foldBase(of).catch(() => { console.error("Main could not move to the account holding its login"); });
    });
    for (const account of accounts.snapshot) if (account.state !== "ready") registry.blockAccount(account.id, true);
    for (const id of Object.keys(accounts.drains)) registry.blockAccount(id, true);
    this.restoreInstalls();
  }

  get busy() { return this.mutations > 0 || this.settling.size > 0 || this.jobs.size > 0 || this.accounts.signingOut.size > 0 || Object.values(this.accounts.drains).some((row) => row.phase !== "failed"); }
  settled(id: string) { return this.pending.get(id) ?? Promise.resolve(); }
  signInResult(id: string, owner: string) {
    this.claim(id, owner);
    return this.results.get(id) ?? (this.pending.has(id) ? { ...this.registry.signInCapture(id, owner), state: "pending" as const }
      : this.accounts.get(id)?.state === "ready" ? { state: "complete" as const } : undefined);
  }

  // undefined until restore can answer per account: before it starts, or while a drain may still move routing.
  restoredFor(of: string): Promise<void> | undefined {
    if (!this.restoring || !this.bots) return undefined;
    return this.restoring.get(this.bots.routedAccount(of) ?? "") ?? Promise.resolve();
  }

  async restore() {
    for (const [id, drain] of Object.entries(this.accounts.drains)) {
      if (drain.phase === "logout") await this.accounts.drain(id, drain.destinationId, "failed");
    }
    const accounts = this.accounts.snapshot.filter((account) => !this.accounts.drains[account.id]);
    // A slot no sign-in ever finished in has no account behind it, so it goes like a pending one; so does a second slot of one login.
    const copies = this.copies();
    for (const account of accounts) {
      const copy = copies.find((row) => row.id === account.id);
      if (copy) await this.dropCopy(copy);
      else if (account.state === "pending" || !account.identity) await this.discard(account.id);
    }
    const ready = new Map(accounts.filter((account) => account.state === "ready" && this.accounts.get(account.id)).map((account) => [account.id, this.restoreAccount(account)]));
    if (!Object.values(this.accounts.drains).some((drain) => drain.phase !== "failed")) this.restoring = ready;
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
    const snapshot = live && missingAccountHome(account) ? MISSING_HOME : await live?.snapshot({ refresh: true }).catch(() => undefined);
    if (!this.registry.accountChecking(id) || this.accounts.get(id)?.generation !== generation) return;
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
    clearTimeout(this.installCheck);
    for (const retry of this.retries.values()) clearTimeout(retry.timer);
    this.retries.clear();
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

  useForBots(id: string) {
    return this.exclusive(async () => {
      if (!this.bots) throw new AccountError("Account routing is unavailable", 503);
      await this.bots.useForBots(id);
      return {};
    });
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

  signIn(id: string, device: boolean, owner: string, owed?: () => boolean) {
    return this.unwrap(this.exclusive(async () => owed && !owed() ? undefined : this.signInNow(id, device, owner)));
  }

  private unwrap<T>(pending: Promise<T | Answer>): Promise<T> {
    return pending.then((out) => out instanceof Answer ? out.later as Promise<T> : out);
  }

  /** A short job is not a hold: the press already waited for the one that was running. */
  private async activeHold(id: string, activeOnly: boolean): Promise<string | boolean> {
    const held = await this.hooks.referenced(id, activeOnly);
    return shortJob(held) ? false : held;
  }

  /** The account is already blocked. Wait outside the queue for its short job, then run `run` there.
   * `join` lets the next press of this account share that wait. A sign-out that answers later (Claude's check)
   * is unwrapped after this queue turn ends, so the check can finish. */
  private handoff<T>(id: string, run: () => Promise<T>, join = false): Promise<T> | Answer {
    const glance = this.hooks.glance?.(id);
    if (!glance) return run();
    this.settling.set(id, (this.settling.get(id) ?? 0) + 1);
    const later = glance.then(() => {}, () => {}).then(() => this.exclusive(() => run(), false)).then((out) => (
      out instanceof Answer ? out.later : out
    )).finally(() => {
      const left = this.settling.get(id)! - 1;
      if (left) this.settling.set(id, left);
      else this.settling.delete(id);
    });
    if (join) {
      this.glanced.set(id, later);
      void later.then(() => {}, () => {}).finally(() => { if (this.glanced.get(id) === later) this.glanced.delete(id); });
    }
    return new Answer(later);
  }

  private async signInNow(id: string, device: boolean, owner: string) {
    const destinations = Object.values(this.accounts.drains).filter((row) => row.destinationId === id);
    if (destinations.some((row) => row.phase !== "signed-out") || (destinations.length > 0 && this.registry.accountAvailable(id))) throw new AccountError("This account is the destination of a pending removal");
    const drain = this.accounts.drains[id];
    if (drain?.phase === "failed") await this.accounts.clearDrain(id);
    else if (drain) throw new AccountError("This account is draining");
    const logins = this.registry.logins;
    this.claim(id, owner);
    if (logins.joins(id, owner, this.registry.signInMode(id, device))) return this.registry.signInCapture(id, owner);
    // Any other start replaces the waiting sign-in, so its pending job must not read as this account's active work.
    if (logins.state(id) === "pending" && !this.registry.signingOutNow(id)) await this.registry.cancelSignIn(id);
    const account = this.accounts.get(id);
    const busy = new AccountError("Finish this account's active work before signing in", 409, "account-busy");
    if (!account) {
      if (!this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
      // A replaced sign-in first puts back the block it found.
      await this.pending.get(id);
      const blocked = this.registry.accountBlocked(id);
      const home = this.promoHome(id);
      const guarded = blocked || (home && codexPromoBlocked(home)) || this.accounts.snapshot.length > 0 || destinations.length > 0;
      const start = () => this.startBaseSignIn(id, device, owner, blocked, home, guarded);
      if (!guarded) return start();
      this.registry.blockAccount(id, true);
      return this.handoff(id, async () => {
        try {
          if (await this.activeHold(id, true) || await this.hooks.panesBusy?.(id, blocked && destinations.length === 0)) throw busy;
        } catch (error) {
          this.registry.blockAccount(id, blocked);
          throw error;
        }
        return start();
      });
    }
    const blocked = this.registry.accountBlocked(id);
    this.registry.blockAccount(id, true);
    return this.handoff(id, async () => {
      try {
        if (await this.activeHold(id, true) || await this.hooks.panesBusy?.(id, account.state === "stopped" && destinations.length === 0)) throw busy;
        this.accounts.openHome(id);
        return await this.begin(account, device, owner);
      } catch (error) {
        if (account.state === "pending") await this.discard(id);
        else this.registry.blockAccount(id, blocked || account.state !== "ready");
        throw error;
      }
    });
  }

  private async startBaseSignIn(id: string, device: boolean, owner: string, blocked: boolean, home: string | undefined, guarded: boolean | string | undefined) {
    const logins = this.registry.logins;
    let capture;
    try {
      capture = await this.registry.startSignIn(id, device, owner, true);
      if (!capture) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    } catch (error) { if (guarded) this.registry.blockAccount(id, blocked); throw error; }
    this.installTaken(id);
    const generation = logins.generation(id);
    // Every device hears the end from here: reads never check a waiting sign-in.
    const finished = logins.wait(id).then(async () => {
      if (logins.generation(id) !== generation) return;
      const state = logins.state(id);
      const snapshot = state === "cancelled" ? undefined : await this.registry.settleSignIn(id, generation);
      if (snapshot?.authenticated === true && home && logins.state(id) === "complete") clearCodexPromo(home);
      if (guarded) this.registry.blockAccount(id, snapshot?.authenticated === true ? false : blocked);
      if (snapshot?.authenticated === true) await this.accounts.markSignedOut(id, false).catch(() => { console.error("Signed-in base could not be saved"); });
      // Not awaited: this sign-in's end is awaited inside the queue.
      if (snapshot?.authenticated === true) void this.foldBase(id, snapshot).catch(() => { console.error("Main could not move to the account holding its login"); });
    }).catch(() => {
      if (guarded) this.registry.blockAccount(id, blocked);
      console.error("Account sign-in snapshot could not be refreshed");
    }).finally(() => {
      if (this.pending.get(id) === finished) this.pending.delete(id);
      this.hooks.changed?.(id);
    });
    this.pending.set(id, finished);
    return capture;
  }

  signInAfterInstall(id: string, owner: string) {
    if (!this.accounts.isBase(id) || !this.registry.supportsSignIn(id)) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    this.installWaiting();
    const held = this.afterInstall.get(id);
    const before = held && { ...held };
    const wanted = held ?? { owner, until: 0, since: this.registry.probesStarted, starting: false };
    wanted.owner ??= owner;
    wanted.until = Date.now() + INSTALL_MS;
    this.afterInstall.set(id, wanted);
    try { this.saveInstalls(); } catch (error) {
      if (held) Object.assign(held, before);
      else this.afterInstall.delete(id);
      throw error;
    }
    this.registry.awaitInstall(id, true);
    if (!held) this.hooks.changed?.();
    this.checkInstalls();
    return {};
  }

  installHeld(id: string) { return this.afterInstall.has(id); }

  async installSignIns() {
    const started = [...this.starting];
    await Promise.all(started);
    return started.length > 0;
  }

  private get installsFile() { return this.accounts.dataDir ? join(this.accounts.dataDir, INSTALLS_FILE) : undefined; }

  private restoreInstalls() {
    const file = this.installsFile;
    let saved: unknown;
    try { saved = file && JSON.parse(readFileSync(file, "utf8")); } catch { return; }
    if (!saved || typeof saved !== "object") return;
    const entries = Object.entries(saved);
    for (const [id, until] of entries) {
      if (typeof until === "number" && until >= Date.now() && this.accounts.isBase(id)) this.afterInstall.set(id, { until, since: 0, starting: false });
    }
    for (const id of this.afterInstall.keys()) this.registry.awaitInstall(id, true);
    if (entries.length > this.afterInstall.size) this.saveInstalls(false);
    this.checkInstalls();
  }

  private saveInstalls(strict = true) {
    const file = this.installsFile;
    if (!file) return;
    try {
      if (this.afterInstall.size) writeFileAtomic(file, JSON.stringify(Object.fromEntries([...this.afterInstall].map(([id, wanted]) => [id, wanted.until]))), { mode: 0o600 });
      else rmSync(file, { force: true });
    } catch (error) {
      if (strict) throw error;
      console.error("Install sign-ins could not be saved");
    }
  }

  private dropInstall(...ids: string[]) {
    for (const id of ids) {
      this.afterInstall.delete(id);
      this.registry.awaitInstall(id, false);
    }
    this.saveInstalls(false);
    this.hooks.changed?.();
  }

  private installTaken(id: string) {
    if (this.afterInstall.has(id)) this.dropInstall(id);
  }

  /** A restored install's sign-in goes to the first tab on this PC that opens it; a phone never takes the PC's, and one started since is its own tab's. */
  private claim(id: string, owner: string) {
    const generation = this.unclaimed.get(id);
    if (generation === undefined) return;
    const logins = this.registry.logins;
    const waiting = logins.state(id) === "pending" && logins.generation(id) === generation;
    if (waiting && !owner.startsWith("pc:")) return;
    if (waiting) logins.handOver(id, owner);
    this.unclaimed.delete(id);
  }

  private signInWaiting(base: string) {
    const logins = this.registry.logins;
    return [base, ...this.accounts.snapshot.filter((row) => row.of === base).map((row) => row.id)].some((id) => logins.state(id) === "pending");
  }

  private installOwed(base: string, wanted: InstallSignIn) {
    if (this.afterInstall.get(base) !== wanted) return false;
    if (!this.signInWaiting(base)) return true;
    this.dropInstall(base);
    return false;
  }

  private installWaiting() {
    const now = Date.now();
    const expired = [...this.afterInstall].filter(([, wanted]) => wanted.until < now && !wanted.starting).map(([id]) => id);
    if (expired.length) this.dropInstall(...expired);
    return [...this.afterInstall.values()].some((wanted) => !wanted.starting);
  }

  private checkInstalls() {
    if (this.disposed || this.installCheck || ![...this.afterInstall.values()].some((wanted) => !wanted.starting)) return;
    this.installCheck = setTimeout(() => {
      if (!this.installWaiting()) {
        this.installCheck = undefined;
        return;
      }
      void Promise.resolve().then(() => this.hooks.recheck ? this.hooks.recheck() : this.registry.describe({ refresh: true }))
        .catch(() => { console.error("Engine check after install failed"); })
        .finally(() => {
          this.installCheck = undefined;
          this.checkInstalls();
        });
    }, INSTALL_CHECK_MS);
    this.installCheck.unref?.();
  }

  private signInInstalled(id: string) {
    for (const [base, wanted] of this.afterInstall) {
      const main = this.accounts.defaultFor(base) ?? base;
      if (id === base || id === main) this.installChecked(base, main, wanted);
    }
  }

  private installChecked(base: string, main: string, wanted: InstallSignIn) {
    const registry = this.registry;
    // A saved check, or one begun before the request, may predate the install.
    if (wanted.until < Date.now()) return this.dropInstall(base);
    if (wanted.starting || registry.probeStarted(base) <= wanted.since || !registry.cliFound(base)) return;
    if (this.signInWaiting(base)) return this.dropInstall(base);
    // Main can still be blocked by the missing engine while its own check is in flight.
    if (main !== base && registry.accountBlocked(main) && this.accounts.get(main)?.state === "ready") return;
    const signedIn = main === base ? registry.checkedSignIn(main)
      : registry.accountBlocked(main) ? false : registry.probeStarted(main) > wanted.since ? registry.checkedSignIn(main) : undefined;
    if (signedIn === true) return this.dropInstall(base);
    if (signedIn !== false) return;
    wanted.starting = true;
    const owner = wanted.owner;
    const logins = registry.logins;
    const started: Promise<unknown> = this.signIn(main, false, owner ?? "pc:", () => this.installOwed(base, wanted)).then((capture) => {
      const generation = logins.generation(main);
      if (capture && !owner && generation !== undefined) this.unclaimed.set(main, generation);
    }, () => {
      wanted.starting = false;
      console.error("Sign-in after install did not start");
      if (this.afterInstall.get(base) !== wanted) return;
      logins.refused(main);
      this.hooks.changed?.();
      this.checkInstalls();
    }).finally(() => { this.starting.delete(started); });
    this.starting.add(started);
  }

  // Clears only through a successful sign-in; sessions, generation and Main stay.
  async signedOut(id: string) {
    const account = this.accounts.get(id);
    if (this.jobs.has(id) || this.pending.has(id) || this.registry.logins.state(id) === "pending" || this.accounts.drains[id] || (account && account.state !== "ready")) return;
    if (!account && this.registry.accountBlocked(id)) return;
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

  cancel(id: string, from?: SignInRequest) {
    return this.exclusive(async () => {
      if (!this.accounts.get(id) && !this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
      this.mayEndSignIn(id, from);
      await this.registry.cancelSignIn(id);
      return {};
    });
  }

  /** `login`: the sign-in the pressed row showed; the logout runs only when a check after the press finds it. */
  remove(id: string, destinationId?: string, from?: SignInRequest, login?: string | null) {
    // A Main row's confirmation saves a removal that a restart finishes without the press: the login it showed is checked first.
    if (destinationId && login !== undefined) return this.registry.checkedLogin(id).then((now) => {
      if (now === login) return this.unwrap(this.removeNow(id, destinationId, from, login));
      void this.registry.retryAccount(id).catch(() => { console.error("Account check could not be refreshed"); });
      throw loginChanged();
    });
    return this.unwrap(this.removeNow(id, destinationId, from, login));
  }

  private removeNow(id: string, destinationId?: string, from?: SignInRequest, login?: string | null) {
    // A press while its sign-out waits on the login's check joins it and gets its answer.
    if (!destinationId && this.accounts.signingOut.has(id) && !this.accounts.drains[id]) return this.endings.get(id) ?? Promise.resolve({});
    // A press while this engine's sign-out runs joins it and gets its answer.
    if (!destinationId && !this.accounts.get(id) && this.registry.signingOutNow(id)) return this.registry.signOut(id).then((success) => this.signedOutBase(success));
    return this.exclusive(async () => {
      const joined = this.glanced.get(id);
      if (joined) return new Answer(joined);
      this.mayEndSignIn(id, from);
      if (Object.values(this.accounts.drains).some((row) => row.destinationId === id)) throw new AccountError("This account is the destination of a pending removal");
      if (!destinationId && this.accounts.drains[id]) throw new AccountError("Use the recorded removal destination to retry explicitly");
      if (destinationId) {
        if (!this.bots) throw new AccountError("Bot account routing is unavailable", 503);
        this.bots.destination(id, destinationId);
        if (await this.hooks.panesBusy?.(id)) throw new AccountError("This account is still used by a pane");
        const current = this.accounts.drains[id];
        if (current && (current.destinationId !== destinationId || current.phase !== "failed")) {
          throw new AccountError("This account already has a recorded removal destination");
        }
        const blocked = this.registry.accountBlocked(id);
        this.registry.blockAccount(id, true);
        try { await this.accounts.drain(id, destinationId); }
        catch (error) { this.registry.blockAccount(id, blocked); throw error; }
        if (login !== undefined) this.drainLogins.set(id, login);
        return this.handoff(id, async () => {
          try { return await this.advanceDrain(id); } finally { this.scheduleDrains(); }
        }, true);
      }
      const account = this.accounts.get(id);
      const lastExisting = !account && this.accounts.isBase(id) && !this.accounts.snapshot.some((row) => row.of === id);
      if (this.bots?.hasReferences(id) && !lastExisting) throw new AccountError("This account is still used by a bot or pending choice; a confirmed destination account id is required", 400);
      if (!account) {
        if (!this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
        // Its sign-in ends first, so that sign-in's restored block can't land during the sign-out.
        if (this.pending.has(id)) {
          await this.registry.cancelSignIn(id);
          await this.pending.get(id);
        }
        // A lone base that is already signed out has nothing to sign out, and Usage and Connections keep it as the engine's Sign In row.
        if (!this.accounts.snapshot.some((row) => row.of === id && !this.accounts.drains[row.id]) && !this.registry.accountAvailable(id)) {
          throw new AccountError("This engine's only account is already signed out", 409);
        }
        const guarded = this.accounts.snapshot.length > 0;
        const blocked = this.registry.accountBlocked(id);
        this.registry.blockAccount(id, true);
        return this.handoff(id, async () => {
          try {
            const held = await this.activeHold(id, true) || (await this.hooks.panesBusy?.(id) && "live panes");
            if (held) throw signOutRefused(id, held === true ? true : held, "This account is still used by a turn, helper or pane");
          } catch (error) {
            this.registry.blockAccount(id, blocked);
            throw error;
          }
          return this.signOutThen(id, login, async (success) => {
          // With no added accounts a signed-out base stays unblocked, as before.
          if (!guarded || success === "changed") this.registry.blockAccount(id, blocked);
          // Refused: a signed-out base that holds a login now is unblocked by reading it again. A line's check waits outside the account queue.
          if (success === "changed") {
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
        }, true);
      }
      const blocked = this.registry.accountBlocked(id);
      this.registry.blockAccount(id, true);
      return this.handoff(id, async () => {
        try {
          const held = await this.activeHold(id, false);
          if (held) throw signOutRefused(id, held === true ? true : held, "This account is still used by a bot, pending choice, turn or pane");
        } catch (error) {
          this.registry.blockAccount(id, blocked);
          throw error;
        }
        this.jobs.delete(id);
        await this.registry.cancelSignIn(id);
        return this.signOutThen(id, login, async (success) => {
        if (success === "changed") {
          this.registry.blockAccount(id, blocked);
          // Its own check redraws the row and verifies the login there now.
          void this.registry.retryAccount(id).catch(() => { console.error("Account check could not be refreshed"); });
          throw loginChanged();
        }
        if (success !== true) {
          await this.accounts.stop(id);
          throw signOutFailed("Sign-out did not finish; the account is stopped");
        }
        // Where the press is answered with the outcome, the account stops only once the check found the login the row showed.
        if (!this.registry.queuesSignOut(id)) await this.accounts.stop(id);
        await this.discard(id);
        return {};
      });
      }, true);
    });
  }

  /** The logout, then `tail` with its outcome. Where the login's checks and logout share one line (Claude) the logout may wait as long
   * as a check runs: the row shows "Signing out…", `tail` runs in the account queue when it ends, and the press gets its answer then
   * (a drain's press is answered at once with `pending`). */
  private async signOutThen<T>(id: string, login: string | null | undefined, tail: (success: boolean | "changed" | null) => Promise<T>, pending?: object): Promise<T | object> {
    if (!this.registry.queuesSignOut(id)) return tail(await this.registry.signOut(id, login));
    this.accounts.signingOut.add(id);
    const ended = this.registry.signOut(id, login).catch(() => false as const);
    const outcome = ended.then((success) => this.exclusive(() => { this.accounts.signingOut.delete(id); return tail(success); }, false));
    void outcome.catch((error: unknown) => {
      console.warn(`accounts: sign-out of ${id} ended without signing out: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (pending) return pending;
    this.endings.set(id, outcome);
    void outcome.catch(() => {}).finally(() => { if (this.endings.get(id) === outcome) this.endings.delete(id); });
    return new Answer(outcome);
  }

  private signedOutBase(success: boolean | "changed" | null) {
    if (success === "changed") throw loginChanged();
    if (success === null) throw new AccountError("Unknown engine sign-out", 404);
    if (!success) throw signOutFailed("Sign-out failed");
    return {};
  }

  observe(id: string, snapshot: ProviderSnapshot, generation?: number): Promise<void> {
    const account = this.accounts.get(id);
    if (!account || this.accounts.signingOut.has(id) || this.settling.has(id) || this.accounts.drains[id] || (generation !== undefined && generation !== account.generation) || account.state !== "ready" || this.jobs.has(id)) return Promise.resolve();
    if (snapshot.authenticated !== false && !(snapshot.authenticated === true && snapshot.accountIdentity)) {
      this.registry.holdUnverifiedAccount(id, snapshot);
      this.retry(account);
      return Promise.resolve();
    }
    const retrying = this.retries.has(id);
    this.clearRetry(id);
    if (snapshot.authenticated === true && snapshot.accountIdentity === account.identity) {
      this.registry.blockAccount(id, false);
      if (retrying) this.hooks.changed?.();
      return Promise.resolve();
    }
    this.registry.blockAccount(id, true);
    return this.exclusive(async () => {
      const current = this.accounts.get(id);
      if (!current || current.generation !== account.generation) return;
      const inUse = await this.hooks.referenced(id, true) || await this.hooks.panesBusy?.(id);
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
      if ((held && !shortJob(held)) || this.jobs.has(id) || await this.hooks.panesBusy?.(id)) return { state: "draining", destinationId: drain.destinationId };
      await this.registry.cancelSignIn(id);
      await this.accounts.drain(id, drain.destinationId, "logout");
      const login = this.drainLogins.get(id);
      this.drainLogins.delete(id);
      return this.signOutThen(id, login, async (success) => {
        if (success === "changed") {
          // Not the login the row showed: the removal is dropped and the account is as before the press.
          await this.accounts.clearDrain(id);
          const account = this.accounts.get(id);
          if (account) await this.accounts.identify(id, account.identity);
          this.registry.blockAccount(id, false);
          void this.registry.retryAccount(id).catch(() => { console.error("Account check could not be refreshed"); });
          throw loginChanged();
        }
        if (success !== true) {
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
    clearTimeout(this.retries.get(id)?.timer);
    this.retries.delete(id);
  }

  private retry(account: AccountRecord) {
    const retry = this.retries.get(account.id) ?? { delay: 1_000, timer: undefined };
    if (this.disposed || retry.timer) return;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      const current = this.accounts.get(account.id);
      if (!current || current.state !== "ready" || current.generation !== account.generation || this.accounts.drains[account.id] || this.accounts.signingOut.has(account.id) || this.jobs.has(account.id)) {
        this.retries.delete(account.id);
        return;
      }
      retry.delay = Math.min(retry.delay * 2, 60_000);
      void this.registry.retryAccount(account.id).catch(() => this.retry(account));
    }, retry.delay);
    retry.timer.unref?.();
    this.retries.set(account.id, retry);
  }

  private async begin(account: AccountRecord, device: boolean, owner: string) {
    const logins = this.registry.logins;
    const token = {};
    this.results.delete(account.id);
    this.jobs.set(account.id, token);
    let capture;
    try {
      capture = await this.registry.startSignIn(account.id, device, owner, true);
      if (!capture) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    } catch (error) {
      this.jobs.delete(account.id);
      throw error;
    }
    this.installTaken(account.of);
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
        if (succeeded && snapshot.authenticated === true && snapshot.accountIdentity) {
          // A login another slot holds stays there: this sign-in is dropped, and a slot that had an account goes back to signed out.
          const existingId = await this.duplicate(account, snapshot, snapshots);
          if (existingId) {
            logins.acknowledge(account.id, false);
            this.results.set(account.id, { state: "duplicate", existingId });
            if (this.results.size > 50) this.results.delete(this.results.keys().next().value!);
            if (account.state === "pending") await this.discard(account.id);
            else {
              if (this.accounts.get(account.id)?.state === "ready") await this.accounts.stop(account.id);
              this.registry.blockAccount(account.id, true);
            }
            return;
          }
          await this.accept(this.accounts.get(account.id)!, snapshot, true);
          logins.acknowledge(account.id, true);
        } else {
          logins.acknowledge(account.id, false);
          this.results.set(account.id, { state: state === "cancelled" ? "cancelled" : "failed", ...(error ? { error } : {}) });
          if (this.results.size > 50) this.results.delete(this.results.keys().next().value!);
          if (account.state === "pending") await this.discard(account.id);
          else await this.accept(this.accounts.get(account.id)!, snapshot);
        }
      }, false);
    }).catch(() => this.exclusive(async () => {
      if (logins.generation(account.id) === generation) logins.acknowledge(account.id, false);
      if (this.jobs.has(account.id) && this.jobs.get(account.id) !== token) return;
      this.jobs.delete(account.id);
      const current = this.accounts.get(account.id);
      try {
        if (current?.state === "pending") await this.discard(account.id);
        else if (current) await this.observe(account.id, { state: "unavailable" });
      } catch { console.error("Account sign-in state could not be saved"); }
    }, false)).finally(() => { if (this.pending.get(account.id) === finished) this.pending.delete(account.id); });
    this.pending.set(account.id, finished);
    return capture;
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
      for (const copy of this.copies(account.of)) if (!(await this.hooks.referenced(copy.id, true) || await this.hooks.panesBusy?.(copy.id, true).catch(() => true))) await this.dropCopy(copy);
    }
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

  private async discard(id: string) {
    this.clearRetry(id);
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
