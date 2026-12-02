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
  referenced(id: string, activeOnly: boolean): Promise<boolean>;
  invalidate(id: string): void;
  changed?(usageId?: string): void;
  configBusy?(): boolean;
  panesBusy?(id: string, activeOnly?: boolean): Promise<boolean>;
  onMainChanged?(change: MainChange): void;
  /** The check a refreshed engine list runs, which also finds a CLI installed since Wink started. */
  recheck?(): Promise<unknown>;
};

type Main = { id: string; generation: number };
/** The session asking (signInOwner) and the sign-in generation it saw when its request arrived. */
export type SignInRequest = { owner?: string; generation?: number };
export type MainChange = { base: string; engine: "claude" | "codex" | "grok"; from: Main; to: Main; seq: number };

let mainSeq = 0;
// As long as the install window is waited on, checked as often as the setup screen checks.
const INSTALL_MS = 10 * 60_000;
const INSTALL_CHECK_MS = 5_000;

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
  private results = new Map<string, { state: "failed" | "cancelled"; error?: LoginCapture["error"] } | { state: "duplicate"; existingId: string }>();
  private afterInstall = new Map<string, { owner: string; until: number; since: number; starting: boolean }>();
  private installCheck?: ReturnType<typeof setTimeout>;
  private starting = new Set<Promise<unknown>>();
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
    });
    for (const account of accounts.snapshot) if (account.state !== "ready") registry.blockAccount(account.id, true);
    for (const id of Object.keys(accounts.drains)) registry.blockAccount(id, true);
  }

  get busy() { return this.mutations > 0 || this.jobs.size > 0 || Object.values(this.accounts.drains).some((row) => row.phase !== "failed"); }
  settled(id: string) { return this.pending.get(id) ?? Promise.resolve(); }
  signInResult(id: string, owner: string) {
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
    for (const account of accounts) if (account.state === "pending") await this.discard(account.id);
    const ready = new Map(accounts.filter((account) => account.state === "ready").map((account) => [account.id, this.restoreAccount(account)]));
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
    return this.exclusive(async () => {
      for (const [id, drain] of Object.entries(this.accounts.drains)) {
        if (drain.phase !== "failed") await this.advanceDrain(id);
      }
      this.scheduleDrains();
    }, false);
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

  signIn(id: string, device: boolean, owner: string) {
    return this.exclusive(async () => {
      const destinations = Object.values(this.accounts.drains).filter((row) => row.destinationId === id);
      if (destinations.some((row) => row.phase !== "signed-out") || (destinations.length > 0 && this.registry.accountAvailable(id))) throw new AccountError("This account is the destination of a pending removal");
      const drain = this.accounts.drains[id];
      if (drain?.phase === "failed") await this.accounts.clearDrain(id);
      else if (drain) throw new AccountError("This account is draining");
      const logins = this.registry.logins;
      if (logins.joins(id, owner, this.registry.signInMode(id, device))) return this.registry.signInCapture(id, owner);
      // Any other start replaces the waiting sign-in, so its pending job must not read as this account's active work.
      if (logins.state(id) === "pending" && !this.registry.signingOutNow(id)) await this.registry.cancelSignIn(id);
      const account = this.accounts.get(id);
      if (!account) {
        if (!this.accounts.isBase(id)) throw new AccountError("Unknown account", 404);
        // A replaced sign-in first puts back the block it found.
        await this.pending.get(id);
        const blocked = this.registry.accountBlocked(id);
        const home = this.promoHome(id);
        const guarded = blocked || (home && codexPromoBlocked(home)) || this.accounts.snapshot.length > 0 || destinations.length > 0;
        if (guarded) {
          this.registry.blockAccount(id, true);
          try {
            if (await this.hooks.referenced(id, true) || await this.hooks.panesBusy?.(id, blocked && destinations.length === 0)) throw new AccountError("Finish this account's active work before signing in", 409, "account-busy");
          } catch (error) {
            this.registry.blockAccount(id, blocked);
            throw error;
          }
        }
        let capture;
        try {
          capture = await this.registry.startSignIn(id, device, owner);
          if (!capture) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
        } catch (error) { if (guarded) this.registry.blockAccount(id, blocked); throw error; }
        const generation = logins.generation(id);
        // Every device hears the end from here: reads never check a waiting sign-in.
        const finished = logins.wait(id).then(async () => {
          if (logins.generation(id) !== generation) return;
          const state = logins.state(id);
          const snapshot = state === "cancelled" ? undefined : await this.registry.settleSignIn(id, generation);
          if (snapshot?.authenticated === true && home && state === "complete") clearCodexPromo(home);
          if (guarded) this.registry.blockAccount(id, snapshot?.authenticated === true ? false : blocked);
          if (snapshot?.authenticated === true) await this.accounts.markSignedOut(id, false).catch(() => { console.error("Signed-in base could not be saved"); });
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
      const blocked = this.registry.accountBlocked(id);
      this.registry.blockAccount(id, true);
      try {
        if (await this.hooks.referenced(id, true) || await this.hooks.panesBusy?.(id, account.state === "stopped" && destinations.length === 0)) throw new AccountError("Finish this account's active work before signing in", 409, "account-busy");
        this.accounts.openHome(id);
        return await this.begin(account, device, owner);
      } catch (error) {
        if (account.state === "pending") await this.discard(id);
        else this.registry.blockAccount(id, blocked || account.state !== "ready");
        throw error;
      }
    });
  }

  /** The install window only installs: Wink checks for the CLI itself, and the first check begun after this that finds it signed out starts the one sign-in, for the session that asked. */
  signInAfterInstall(id: string, owner: string) {
    if (!this.accounts.isBase(id) || !this.registry.signsIn(id)) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    const wanted = { owner, until: Date.now() + INSTALL_MS, since: this.registry.probesStarted };
    this.afterInstall.set(id, Object.assign(this.afterInstall.get(id) ?? { starting: false }, wanted));
    this.checkInstalls();
    return {};
  }

  /** Wink signs in after this engine's install, so no install window may. */
  installHeld(id: string) { return this.afterInstall.has(id); }

  /** Whether checks started a sign-in, once each has: their rows then read pending. */
  async installSignIns() {
    const started = [...this.starting];
    await Promise.all(started);
    return started.length > 0;
  }

  private checkInstalls() {
    if (this.disposed || this.installCheck || this.afterInstall.size === 0) return;
    this.installCheck = setTimeout(() => {
      for (const [id, wanted] of this.afterInstall) if (wanted.until < Date.now() && !wanted.starting) this.afterInstall.delete(id);
      if (this.afterInstall.size === 0) {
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
    const wanted = this.afterInstall.get(id);
    // A saved check, or one begun before the request, may predate the install.
    if (!wanted || wanted.starting || this.registry.probeStarted(id) <= wanted.since || !this.registry.cliFound(id)) return;
    const main = this.accounts.defaultFor(id) ?? id;
    if (wanted.until < Date.now() || this.registry.accountAvailable(main, true)) {
      this.afterInstall.delete(id);
      return;
    }
    // A timed-out auth check reads unknown, not signed out: the next check answers.
    if (this.registry.accountAvailable(main)) return;
    wanted.starting = true;
    const started: Promise<unknown> = this.signIn(main, false, wanted.owner).then(() => {
      if (this.afterInstall.get(id) === wanted) this.afterInstall.delete(id);
    }, () => {
      // A refused start (provider settings busy, say) stays wanted until the next check.
      wanted.starting = false;
      console.error("Sign-in after install did not start");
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

  remove(id: string, destinationId?: string, from?: SignInRequest) {
    // A press while this engine's sign-out runs joins it and gets its answer.
    if (!destinationId && !this.accounts.get(id) && this.registry.signingOutNow(id)) return this.registry.signOut(id).then((success) => this.signedOutBase(success));
    return this.exclusive(async () => {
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
        try { return await this.advanceDrain(id); } finally { this.scheduleDrains(); }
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
        try {
          if (await this.hooks.referenced(id, true) || await this.hooks.panesBusy?.(id)) throw new AccountError("This account is still used by a turn, helper or pane");
        } catch (error) {
          this.registry.blockAccount(id, blocked);
          throw error;
        }
        let success;
        // With no added accounts a signed-out base stays unblocked, as before.
        try { success = await this.registry.signOut(id); } finally { if (!guarded) this.registry.blockAccount(id, blocked); }
        this.signedOutBase(success);
        // A base can't be retired: it stays in the store, marked, and leaves Usage and Connections while another account is listed.
        await this.accounts.markSignedOut(id, true).catch(() => { console.error("Signed-out base could not be saved"); });
        if (guarded) {
          this.hooks.invalidate(id);
          // Invalidating drops the signed-out check and a stopped base never checks on its own: without a new one it reads as not installed.
          await this.registry.retryAccount(id).catch(() => { console.error("Signed-out base check could not be refreshed"); });
        }
        return {};
      }
      const blocked = this.registry.accountBlocked(id);
      this.registry.blockAccount(id, true);
      try {
        if (await this.hooks.referenced(id, false)) throw new AccountError("This account is still used by a bot, pending choice, turn or pane");
      } catch (error) {
        this.registry.blockAccount(id, blocked);
        throw error;
      }
      this.jobs.delete(id);
      await this.accounts.stop(id);
      await this.registry.cancelSignIn(id);
      if (await this.registry.signOut(id) !== true) throw new AccountError("Sign-out did not finish; the account is stopped", 502);
      await this.discard(id);
      return {};
    });
  }

  private signedOutBase(success: boolean | null) {
    if (success === null) throw new AccountError("Unknown engine sign-out", 404);
    if (!success) throw new AccountError("Sign-out failed", 502);
    return {};
  }

  observe(id: string, snapshot: ProviderSnapshot, generation?: number): Promise<void> {
    const account = this.accounts.get(id);
    if (!account || this.accounts.drains[id] || (generation !== undefined && generation !== account.generation) || account.state !== "ready" || this.jobs.has(id)) return Promise.resolve();
    if (snapshot.authenticated !== false && !(snapshot.authenticated === true && snapshot.accountIdentity)) {
      this.registry.recordUnverifiedAccountCheck(id, snapshot);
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
    let destination;
    try { destination = this.bots!.destination(id, drain.destinationId); }
    catch (error) {
      if (drain.phase === "draining") await this.accounts.drain(id, drain.destinationId, "failed");
      throw error;
    }
    if (drain.phase === "draining") {
      if (await this.hooks.referenced(id, true) || this.jobs.has(id) || await this.hooks.panesBusy?.(id)) return { state: "draining", destinationId: drain.destinationId };
      await this.registry.cancelSignIn(id);
      await this.accounts.drain(id, drain.destinationId, "logout");
      try {
        if (await this.registry.signOut(id) !== true) throw new Error("Sign-out not confirmed");
      } catch {
        await this.accounts.drain(id, drain.destinationId, "failed");
        throw new AccountError("Sign-out did not finish; the account is stopped", 502);
      }
      await this.accounts.drain(id, drain.destinationId, "signed-out");
    }
    const added = Boolean(this.accounts.get(id));
    await this.accounts.finishDrain(id, destination, () => { this.bots!.destination(id, drain.destinationId); });
    this.clearRetry(id);
    this.hooks.invalidate(id);
    await this.hooks.reload();
    this.registry.blockAccount(id, !added);
    if (!added) await this.registry.retryAccount(id).catch(() => { console.error("Signed-out base check could not be refreshed"); });
    return { state: "removed", destinationId: drain.destinationId };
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
      if (!current || current.state !== "ready" || current.generation !== account.generation || this.accounts.drains[account.id] || this.jobs.has(account.id)) {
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
    const token = {};
    this.results.delete(account.id);
    this.jobs.set(account.id, token);
    let capture;
    try {
      capture = await this.registry.startSignIn(account.id, device, owner);
      if (!capture) throw new AccountError("Unknown engine sign-in", 404, "unknown-engine-sign-in");
    } catch (error) {
      this.jobs.delete(account.id);
      throw error;
    }
    const finished = this.registry.logins.wait(account.id).then(async () => {
      const queued = this.queue;
      await queued;
      const probes = account.state === "pending" && this.registry.logins.state(account.id) === "complete"
        ? await this.duplicateProbes(account) : undefined;
      const snapshots = this.queue === queued ? probes : undefined;
      return this.exclusive(async () => {
        if (this.jobs.get(account.id) !== token || !this.accounts.get(account.id)) return;
        const state = this.registry.logins.state(account.id);
        const error = this.registry.logins.capture(account.id).error;
        const snapshot = await this.registry.get(account.id)?.snapshot({ refresh: true }).catch(() => undefined);
        this.jobs.delete(account.id);
        if (this.accounts.drains[account.id]) {
          await this.accounts.stop(account.id);
          this.registry.blockAccount(account.id, true);
          return;
        }
        if (state === "complete" && snapshot?.authenticated === true && snapshot.accountIdentity) {
          const existingId = account.state === "pending" && await this.duplicate(account, snapshot, snapshots);
          if (existingId) {
            this.results.set(account.id, { state: "duplicate", existingId });
            if (this.results.size > 50) this.results.delete(this.results.keys().next().value!);
            await this.discard(account.id);
            return;
          }
          await this.accept(this.accounts.get(account.id)!, snapshot, true);
          this.registry.logins.acknowledge(account.id, true);
        } else {
          this.results.set(account.id, { state: state === "cancelled" ? "cancelled" : "failed", ...(error ? { error } : {}) });
          if (this.results.size > 50) this.results.delete(this.results.keys().next().value!);
          if (account.state === "pending") await this.discard(account.id);
          else await this.accept(this.accounts.get(account.id)!, snapshot ?? { state: "unavailable" });
        }
      }, false);
    }).catch(() => this.exclusive(async () => {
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

  private duplicateCandidates(account: AccountRecord) {
    const driver = this.registry.get(account.id)?.driverKind;
    return this.accounts.list().filter((row) => row.id !== account.id && row.driverKind === driver
      && row.state === "ready" && !this.accounts.drains[row.id]);
  }

  private async duplicateProbes(account: AccountRecord) {
    return new Map(await Promise.all(this.duplicateCandidates(account).map(async (row) => [
      row.id, await this.registry.get(row.id)?.snapshot({ refresh: true }).catch(() => undefined),
    ] as const)));
  }

  private async duplicate(account: AccountRecord, snapshot: ProviderSnapshot, snapshots?: Map<string, ProviderSnapshot | undefined>) {
    const rows = this.duplicateCandidates(account);
    const saved = rows.find((row) => snapshot.accountIdentity && this.accounts.get(row.id)?.identity === snapshot.accountIdentity);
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
    this.registry.blockAccount(account.id, false);
    this.hooks.changed?.(account.id);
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
