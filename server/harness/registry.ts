// Provider instance registry — port of upstream's ProviderInstanceRegistryLive
// behavior, minus Effect: config map → live instances; unknown driver or
// config-decode failure becomes an UNAVAILABLE SHADOW SNAPSHOT instead of a
// startup failure (that behavior is what makes settings forward/backward
// compatible — do not remove it); dispose tears an instance down without
// touching its siblings.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeCache } from "../atomic.ts";
import { applyCredentialAllowlist } from "../config.ts";
import { findCliCandidates, refreshPathCache, splitCliString } from "../env-path.ts";
import { clearVersionCache, cliRevision } from "../procs.ts";
import { accountLaunch, type AccountContext } from "../account-policy.ts";
import { assertSafeAntigravityHome } from "../drivers/antigravity-home.ts";
import { GEMINI_KEY_ENV } from "../gemini-key-mode.ts";
import { loginHash, MISSING_HOME, missingAccountHome } from "../accounts.ts";
import { EngineLogin, type LoginCapture, type SignInMode } from "../engine-login.ts";
import { withWslProbeReason, withWslProbeSnapshot } from "../wsl-gate.ts";
import { warmPool as sharedWarmPool, type WarmPool } from "../drivers/warm-pool.ts";
import { needsPaidPlan, retiredEngineLabel } from "../../shared/model-selection.ts";
import { shownLogin } from "../../shared/usage-identity.ts";
import type {
  AnyProviderDriver,
  InstanceConfigMap,
  InstanceId,
  ModelCatalog,
  ProviderInstance,
  ProviderSnapshot,
} from "../contracts.ts";

interface ShadowInstance {
  instanceId: InstanceId;
  driverKind: string;
  displayName: string | undefined;
  /** Raw `config.cli` from disk — an override exists only if this is set. */
  cli: string | undefined;
  shadow: true;
  reason: string;
}

export type RegistryEntry =
  | { instanceId: InstanceId; live: ProviderInstance; shadow?: undefined }
  | { instanceId: InstanceId; live?: undefined; shadow: ShadowInstance };

const MODEL_REFRESH_TTL_MS = 5_000;
const PROBE_REVISION = 4;

/** The part of a describe() row that costs process launches. */
interface Probe {
  snapshot: ProviderSnapshot;
  retainedSignIn?: boolean;
  cliCandidates: string[];
  models?: ModelCatalog;
}

// The last finished answer about the sign-in, address included: a check that could not tell (a timeout, a missing CLI) changes neither.
// Only rows read it; a sign-out compares a fresh answer. Cleared with the probe, so a new account starts unconfirmed.
class Probes extends Map<InstanceId, Probe> {
  private confirmed = new Map<InstanceId, Pick<ProviderSnapshot, "authenticated" | "account">>();
  override set(id: InstanceId, probe: Probe, restored = false) {
    const { state, authenticated, account } = probe.snapshot;
    if (!restored) delete probe.retainedSignIn;
    const previous = this.get(id)?.snapshot;
    if (authenticated !== undefined) this.confirmed.set(id, { authenticated, account });
    else if (probe.snapshot.signInPending && previous?.state === "available" && previous.authenticated === true) {
      probe.snapshot = { ...previous, signInPending: true };
      probe.retainedSignIn = true;
    } else if (state === "available" && this.signedIn(id)) {
      probe.snapshot = { ...probe.snapshot, ...this.confirmed.get(id) };
      probe.retainedSignIn = true;
    }
    return super.set(id, probe);
  }
  override delete(id: InstanceId) { this.confirmed.delete(id); return super.delete(id); }
  override clear() { this.confirmed.clear(); super.clear(); }
  signedIn(id: InstanceId) { return this.confirmed.get(id)?.authenticated; }
}

const CHECKING: Probe = { snapshot: { state: "checking" }, cliCandidates: [] };
// Settled: a stopped account offers Sign In instead of waiting on a check that never runs.
const BLOCKED: Probe = { snapshot: { state: "unavailable", authChecked: true }, cliCandidates: [] };

const savedProbeSchema = z.object({
  key: z.string(),
  modelKey: z.string().optional(),
  retainedSignIn: z.boolean().optional(),
  snapshot: z.object({
    state: z.enum(["available", "unavailable"]), reason: z.string().optional(),
    authenticated: z.boolean().optional(), authChecked: z.boolean().optional(), account: z.string().optional(), version: z.string().nullable().optional(), cliMissing: z.boolean().optional(),
    billing: z.enum(["metered", "subscription"]).optional(),
  }),
  cliCandidates: z.array(z.string()),
  models: z.object({
    default: z.string(),
    options: z.array(z.object({
      id: z.string(), label: z.string(), custom: z.boolean().optional(),
      loaded: z.boolean().optional(), contextWindow: z.number().optional(),
    })),
  }),
});

export interface ProviderRegistryOptions {
  now?: () => number;
  modelRefreshTtlMs?: number;
  cacheDir?: string;
  warmPool?: WarmPool;
  inUse?: (instanceId: InstanceId) => boolean;
}

/** The `cli` field off a driver's default config, when it has one — the
 * placeholder an override input shows when nothing is set. */
function cliDefaultOf(driver: AnyProviderDriver | undefined): string | undefined {
  if (!driver) return undefined;
  try {
    const cfg = driver.defaultConfig() as { cli?: unknown };
    return typeof cfg?.cli === "string" ? cfg.cli : undefined;
  } catch {
    return undefined;
  }
}

/** Raw `config.cli` straight from disk — shadow snapshots can't decode, so
 * this is the only faithful way to echo back what was configured. */
function cliOfRaw(raw: unknown): string | undefined {
  const cli = (raw as { cli?: unknown } | undefined)?.cli;
  return typeof cli === "string" && cli ? cli : undefined;
}

export class ProviderRegistry {
  readonly logins = new EngineLogin();
  readonly retiring = new Set<ProviderInstance>();
  // The sign-out in flight per instance; a press while one runs gets its answer.
  private signingOut = new Map<string, Promise<boolean | "changed">>();
  private logouts = new Map<string, Promise<unknown>>();
  private accounts = new Map<string, AccountContext>();
  private blockedAccounts = new Set<string>();
  private accountHolds = new Map<string, Set<object>>();
  private checkingAccounts = new Set<string>();
  private unverifiedAccounts = new Set<string>();
  private accountIdentity?: (id: string, snapshot: ProviderSnapshot) => Promise<void>;
  private userSignedOut?: (id: string, found?: ProviderSnapshot) => boolean;
  private environmentByInstance = new Map<InstanceId, Record<string, string>>();
  private loadedConfigs = new Map<InstanceId, InstanceConfigMap[string]>();
  private byId = new Map<InstanceId, RegistryEntry>();
  /** decoded per-instance `cli` overrides, for describe() — drivers spawn
   * from their own config; this map only reports what was configured */
  private cliByInstance = new Map<InstanceId, string>();
  private modelRefreshAt = new Map<InstanceId, number>();
  private modelRefreshInFlight = new Map<InstanceId, Promise<void>>();
  private probed = new Probes();
  private blockedChecks = new Map<InstanceId, Probe>();
  private probing = new Map<InstanceId, Promise<Probe>>();
  private probedListeners = new Set<(instanceId: InstanceId) => void>();
  private helperWork = new Map<InstanceId, number>();
  private tracked = new WeakSet<ProviderInstance>();
  private driversByKind: Map<string, AnyProviderDriver>;
  private readonly now: () => number;
  private readonly modelRefreshTtlMs: number;
  private readonly cacheDir: string | undefined;
  private cacheKeys = new Map<InstanceId, string>();
  private probeVersion = 0;
  private savedVersion = 0;
  private savingProbes?: { version: number; done: Promise<void> };
  private readonly warmPool: WarmPool;
  private readonly inUse: (instanceId: InstanceId) => boolean;
  private identityHolds = new Map<InstanceId, { release: () => void; seq: number }>();
  private holdSeq = 0;
  private incarnations = new Map<InstanceId, string>();
  private incarnationSeq = 0;

  constructor(drivers: readonly AnyProviderDriver[], options: ProviderRegistryOptions = {}) {
    this.driversByKind = new Map(drivers.map((d) => [d.driverKind, d]));
    this.now = options.now ?? Date.now;
    this.modelRefreshTtlMs = options.modelRefreshTtlMs ?? MODEL_REFRESH_TTL_MS;
    this.cacheDir = options.cacheDir;
    this.warmPool = options.warmPool ?? sharedWarmPool;
    this.inUse = options.inUse ?? (() => false);
  }

  async load(configs: InstanceConfigMap, options?: { deferAccountAuth?: boolean }) {
    let saved: Record<string, unknown> = {};
    if (this.cacheDir) {
      try { saved = JSON.parse(readFileSync(join(this.cacheDir, "provider-probes.json"), "utf8")); } catch {}
    }
    const loaded = await Promise.all(Object.entries(configs).map(async ([instanceId, entry]) => {
      const savedEntry: InstanceConfigMap[string] = { ...entry };
      if (entry.environment) savedEntry.environment = { ...entry.environment };
      this.loadedConfigs.set(instanceId, savedEntry);
      this.environmentByInstance.set(instanceId, entry.environment ?? {});
      if (entry.account) this.accounts.set(instanceId, entry.account);
      else this.accounts.delete(instanceId);
      if (entry.account && options?.deferAccountAuth) this.checkAccount(instanceId);
      const driver = this.driversByKind.get(entry.driver);
      if (!driver) {
        return {
          entry: {
            instanceId,
            shadow: {
              instanceId,
              driverKind: entry.driver,
              displayName: entry.displayName,
              cli: cliOfRaw(entry.config),
              shadow: true,
              reason: `unknown driver "${entry.driver}": kept as configured, unavailable here`,
            },
          },
        } satisfies { entry: RegistryEntry; rawCli?: string; incarnation?: string };
      }
      const rawCli = cliOfRaw(entry.config);
      try {
        const config = entry.config === undefined ? driver.defaultConfig() : driver.decodeConfig(entry.config);
        // Override detection is on the RAW config, never the decoded one:
        // decodeConfig fills in the driver default ("claude", "codex", …),
        // so reading `cli` there would flag every instance as overridden.
        const incarnation = `${instanceId}#${++this.incarnationSeq}`;
        const probe = this.cacheDir ? savedProbeSchema.safeParse(saved?.[instanceId]).data : undefined;
        const live = await driver.create({
          instanceId,
          incarnation,
          displayName: entry.displayName ?? driver.metadata.displayName,
          environment: entry.environment ?? {},
          enabled: entry.enabled ?? true,
          ...(probe?.modelKey && { cachedModels: { key: probe.modelKey, models: probe.models } }),
          config,
          ...(entry.account ? { account: entry.account, waitForLogin: () => this.waitForLogin(instanceId) } : {}),
          // A provider reload defers like a cold load where the check would start the CLI in a missing home; Sign In creates it.
          ...(entry.account && (options?.deferAccountAuth || missingAccountHome(entry.account)) ? { deferAccountAuth: true } : {}),
        });
        live.onSignInChanged?.((signIn) => this.signInChanged(instanceId, live, signIn));
        live.onServerChanged?.(() => void this.serverChanged(instanceId, live));
        return { entry: { instanceId, live }, rawCli, incarnation, probe };
      } catch (e) {
        return {
          entry: {
            instanceId,
            shadow: {
              instanceId,
              driverKind: entry.driver,
              displayName: entry.displayName ?? driver.metadata.displayName,
              cli: cliOfRaw(entry.config),
              shadow: true,
              reason: e instanceof Error ? e.message : String(e),
            },
          },
          rawCli,
        } satisfies { entry: RegistryEntry; rawCli?: string; incarnation?: string };
      }
    }));
    for (const result of loaded) {
      void this.logins.cancel(result.entry.instanceId);
      this.logins.clear(result.entry.instanceId);
      this.forget(result.entry.instanceId);
      if (result.rawCli) this.cliByInstance.set(result.entry.instanceId, result.rawCli);
      else this.cliByInstance.delete(result.entry.instanceId);
      this.retire(result.entry.instanceId);
      if (result.entry.live && result.incarnation) this.incarnations.set(result.entry.instanceId, result.incarnation);
      this.byId.set(result.entry.instanceId, result.entry);
      result.entry.live?.setAccountBlocked?.(this.accountBlocked(result.entry.instanceId));
      const live = result.entry.live;
      if (live) this.trackWork(live);
      const driver = live && this.driversByKind.get(live.driverKind);
      if (driver && this.cacheDir) {
        const key = createHash("sha256").update(JSON.stringify([
          PROBE_REVISION, process.platform, configs[result.entry.instanceId], driver.defaultConfig(), driver.models,
          cliRevision(result.rawCli ?? cliDefaultOf(driver) ?? ""),
        ])).digest("hex");
        this.cacheKeys.set(result.entry.instanceId, key);
        const probe = result.probe;
        if (!this.accounts.has(result.entry.instanceId) && probe?.key === key) this.probed.set(result.entry.instanceId, probe, true);
      }
      if (live?.modelsReady) {
        const ready = live.modelsReady
          .then(() => {
            if (this.byId.get(result.entry.instanceId)?.live === live) {
              this.modelRefreshAt.set(result.entry.instanceId, this.now());
            }
          })
          .catch(() => {
            if (this.byId.get(result.entry.instanceId)?.live === live) {
              this.modelRefreshAt.set(result.entry.instanceId, this.now());
            }
          })
          .finally(() => {
            if (this.modelRefreshInFlight.get(result.entry.instanceId) === ready) {
              this.modelRefreshInFlight.delete(result.entry.instanceId);
            }
          });
        this.modelRefreshAt.delete(result.entry.instanceId);
        this.modelRefreshInFlight.set(result.entry.instanceId, ready);
      } else if (live?.refreshModels) this.modelRefreshAt.set(result.entry.instanceId, this.now());
      else {
        this.modelRefreshAt.delete(result.entry.instanceId);
        this.modelRefreshInFlight.delete(result.entry.instanceId);
      }
    }
    if (this.cacheDir) this.savedVersion = this.probeVersion;
  }

  get(instanceId: InstanceId): ProviderInstance | null {
    return this.byId.get(instanceId)?.live ?? null;
  }

  geminiAuthChanged(id: string, next: InstanceConfigMap[string] | undefined) {
    const current = this.loadedConfigs.get(id);
    const key = z.object({ auth: z.literal("key") });
    return current?.driver === "antigravityAgent" && next?.driver === current.driver && !current.account && !next.account
      && key.safeParse(current.config).success !== key.safeParse(next.config).success;
  }

  /** Reload a key-mode default Gemini instance onto Google login when an added row takes Main without a server hook. */
  async leaveGeminiKeyMode(instanceId: InstanceId): Promise<boolean> {
    const live = this.get(instanceId);
    if (!live || live.driverKind !== "antigravityAgent" || live.account || live.adapter.capabilities.rateLimits !== false) return false;
    const saved = this.loadedConfigs.get(instanceId);
    if (!saved) return false;
    const environment = { ...saved.environment };
    delete environment[GEMINI_KEY_ENV];
    const parsed = z.looseObject({ auth: z.string().optional() }).safeParse(saved.config);
    let config = saved.config;
    if (parsed.success) {
      const next = { ...parsed.data };
      delete next.auth;
      config = next;
    }
    await this.load({ [instanceId]: { ...saved, config, environment } });
    await live.dispose().catch(() => {});
    return true;
  }

  private trackWork(instance: ProviderInstance) {
    if (this.tracked.has(instance)) return;
    this.tracked.add(instance);
    const id = instance.instanceId;
    for (const key of ["generateText", "reviewPermission", "prepare", "snapshot"] as const) {
      const method = instance[key];
      // Where checks and the logout share one line, a check holds nothing: the logout waits its turn.
      if (!method || (key === "snapshot" && instance.afterSignInCheck)) continue;
      Object.assign(instance, { [key]: async (...args: unknown[]) => {
        if (key !== "snapshot" && this.accountBlocked(id)) throw new Error("Account authentication is unavailable");
        this.helperWork.set(id, (this.helperWork.get(id) ?? 0) + 1);
        try { return await Reflect.apply(method, instance, args); }
        finally {
          const count = (this.helperWork.get(id) ?? 1) - 1;
          if (count) this.helperWork.set(id, count);
          else this.helperWork.delete(id);
        }
      } });
    }
  }

  onAccountIdentity(listener: (id: string, snapshot: ProviderSnapshot) => Promise<void>) { this.accountIdentity = listener; }
  /** A base the user signed out, or whose login expired, stays blocked, but a refresh or rescan still reads its CLI home: a login found there ends the block. */
  recheckSignedOut(check: (id: string, found?: ProviderSnapshot) => boolean) { this.userSignedOut = check; }
  private signedOutBase(id: string, found?: ProviderSnapshot) {
    return this.accountStopped(id) && !this.signingOut.has(id) && this.logins.state(id) !== "pending" && this.userSignedOut?.(id, found) === true;
  }
  private failedAccount(id: string) {
    const failed = this.blockedChecks.get(id)?.snapshot;
    return failed?.state === "unavailable" && failed.authenticated === undefined && !this.signingOut.has(id) && this.logins.state(id) !== "pending";
  }
  blockAccount(id: string, blocked: boolean) {
    this.checkingAccounts.delete(id);
    this.unverifiedAccounts.delete(id);
    if (blocked) this.blockedAccounts.add(id);
    else {
      this.blockedAccounts.delete(id);
      this.blockedChecks.delete(id);
    }
    this.get(id)?.setAccountBlocked?.(this.accountBlocked(id));
  }
  /** Keeps new work off an account while one press needs it still. Only the returned release ends this hold, and it never touches the account's own state. */
  holdAccount(id: string): () => void {
    const hold = {};
    const holds = this.accountHolds.get(id) ?? new Set<object>();
    this.accountHolds.set(id, holds.add(hold));
    this.get(id)?.setAccountBlocked?.(true);
    return () => {
      if (!holds.delete(hold)) return;
      if (!holds.size) this.accountHolds.delete(id);
      this.get(id)?.setAccountBlocked?.(this.accountBlocked(id));
    };
  }
  accountBlocked(id: string) { return this.ownBlock(id) || this.accountHolds.has(id); }
  /** The account's own state, whatever a press holds. */
  ownBlock(id: string) { return this.blockedAccounts.has(id); }
  /** Blocked like blockAccount until its check answers, but reads as checking: the saved sign-in is not known to be gone. */
  checkAccount(id: string) {
    this.probing.delete(id);
    this.blockedChecks.delete(id);
    this.blockAccount(id, true);
    this.checkingAccounts.add(id);
  }
  /** Blocked for a reason that shows as signed out; an account whose check is still running, or could not tell, is not. */
  accountStopped(id: string) { return this.blockedAccounts.has(id) && !this.checkingAccounts.has(id) && !this.unverifiedAccounts.has(id); }
  accountChecking(id: string) { return this.checkingAccounts.has(id); }
  /** Its check could not tell: held from new turns until one answers, while its row keeps the last answer. A CLI that is not available shows so, as before. */
  holdUnverifiedAccount(id: string, snapshot: ProviderSnapshot) {
    this.probing.delete(id);
    this.blockAccount(id, true);
    if (snapshot.state === "available") this.unverifiedAccounts.add(id);
    else this.recordAccountCheck(id, { ...snapshot, authenticated: undefined, account: undefined, accountIdentity: undefined, accountAuthenticated: undefined });
  }
  recordAccountCheck(id: string, snapshot: ProviderSnapshot) {
    if (!this.accounts.has(id) || this.probing.has(id)) return;
    const probe = { snapshot: this.keepAddress(id, snapshot), cliCandidates: [] };
    // A blocked account's last check only describes its row.
    if (snapshot.authenticated !== true && this.accountStopped(id)) this.blockedChecks.set(id, probe);
    else if (snapshot.authenticated === true && !this.accountBlocked(id)) this.probed.set(id, probe);
    else return;
    this.probeVersion += 1;
    for (const listener of this.probedListeners) listener(id);
  }
  // A signed-out account keeps showing the address it was signed in as.
  private keepAddress(id: string, snapshot: ProviderSnapshot): ProviderSnapshot {
    const account = this.probed.get(id)?.snapshot.account;
    return this.accounts.has(id) && snapshot.authenticated === false && !snapshot.account && account ? { ...snapshot, account } : snapshot;
  }
  // An account under a check never shows an earlier probe: its sign-in may have changed since.
  private known(id: string) { return this.checkingAccounts.has(id) ? CHECKING : this.blockedChecks.get(id) ?? this.probed.get(id); }
  signedIn(id: string) { return this.probed.signedIn(id); }
  /** A check already running may have read the old answer, so the new one starts after it. */
  private async serverChanged(id: InstanceId, live: ProviderInstance) {
    await this.probing.get(id);
    const entry = this.byId.get(id);
    if (entry?.live !== live || this.probing.has(id)) return;
    this.modelRefreshAt.set(id, this.now());
    await this.startProbe(entry, this.candidateScan());
    if (live.modelCacheKey !== undefined) await this.saveProbes();
  }
  /** The engine's own answer about its sign-in from a turn: rows show it now, not at the next check.
   * A check that could not reach the CLI keeps its state; the sign-in still lands, since rows show the last one known. */
  private signInChanged(id: InstanceId, live: ProviderInstance, answer: Partial<ProviderSnapshot>) {
    const probe = this.probed.get(id);
    if (this.get(id) !== live || this.logins.verifying(id) || !probe) return;
    const pending = this.signInPending(id);
    const own = this.accounts.has(id);
    if (own && !pending && answer.authenticated !== false && !answer.accountIdentity) return;
    const blocked = this.accountBlocked(id) && !((this.unverifiedAccounts.has(id) || this.checkingAccounts.has(id)) && !this.accountHolds.has(id) && !this.signingOut.has(id));
    if (pending && blocked) answer = {};
    else if (own && answer.authenticated && !answer.accountIdentity) {
      const entry = this.byId.get(id);
      if (entry) return void (this.probing.get(id) ?? this.startProbe(entry, this.candidateScan()));
    }
    const retained = live.driverKind === "claudeAgent" && probe.retainedSignIn;
    const { authenticated, account } = answer;
    const reason = "reason" in answer ? answer.reason : probe.snapshot.reason;
    if (!retained && !pending && !(own && !blocked && this.accountBlocked(id)) && probe.snapshot.authenticated === authenticated && probe.snapshot.account === account && probe.snapshot.reason === reason) return;
    const snapshot = { ...probe.snapshot, authenticated, account, reason, ...((pending || own) && { signInPending: undefined, authChecked: true, accountIdentity: answer.accountIdentity, accountAuthenticated: answer.accountAuthenticated }) };
    this.probed.set(id, { ...probe, snapshot });
    this.probeVersion += 1;
    if (own && !blocked) void this.accountIdentity?.(id, snapshot).catch(() => { console.error("Account check could not be saved"); });
    for (const listener of this.probedListeners) listener(id);
  }
  /** Its sign-in check outlasted the wait; the answer still comes through signInChanged. */
  signInPending(id: string) { return this.probed.get(id)?.snapshot.signInPending === true; }
  canWaitForLogin(id: string) {
    return !!this.get(id)?.afterSignInCheck && (this.probing.has(id) || this.signInPending(id));
  }
  waitForLogin(id: string) {
    const live = this.get(id);
    const late = () => this.signInPending(id) && this.get(id) === live ? live?.afterSignInCheck?.(async () => {}) : undefined;
    if (!this.accounts.has(id)) return this.probed.signedIn(id) === false ? late() : undefined;
    if (!this.canWaitForLogin(id) || live?.matchesLogin?.() !== undefined) return;
    const check = this.probing.get(id);
    return check ? check.then(late) : late();
  }
  cliMissing(id: string) { return this.probed.get(id)?.snapshot.cliMissing === true; }
  /** The sign-in a check started now finds, as a row shows it (shownLogin): the check's own answer, never the row's. */
  async checkedLogin(id: InstanceId) {
    const live = this.get(id);
    const now: Pick<ProviderSnapshot, "authenticated" | "account"> = await (live?.afterSignInCheck ? live.afterSignInCheck(async (answer) => answer) : live?.snapshot({ refresh: true }))?.catch(() => undefined) ?? {};
    return shownLogin({ authenticated: now.authenticated, account: now.account });
  }
  /** Reads the account's CLI home again, a signed-out base's too, so a refused sign-out shows the login there now. */
  async recheck(id: string) {
    const entry = this.byId.get(id);
    if (entry?.live) await (this.probing.get(id) ?? this.startProbe(entry, this.candidateScan(), { refresh: true }));
  }
  async retryAccount(id: string) {
    const entry = this.byId.get(id);
    if (entry?.live) await (this.probing.get(id) ?? this.startProbe(entry, this.candidateScan(), { refresh: true }, true));
  }
  // Private admission evidence. Public rows and the on-disk probe cache omit identity.
  accountSnapshot(id: string) { return this.known(id)?.snapshot; }
  accountAvailable(id: string, confirmed = false) { return !this.accountHolds.has(id) && this.accountSignedIn(id, confirmed); }
  /** As accountAvailable, also while a press holds the account. */
  accountSignedIn(id: string, confirmed = false) {
    const snapshot = this.probed.get(id)?.snapshot;
    return Boolean(this.get(id)?.enabled) && !this.ownBlock(id) && snapshot?.state !== "unavailable" &&
      (confirmed ? snapshot?.authenticated === true : snapshot?.authenticated !== false);
  }
  accountBusy(id: string) { return this.accountBusyReason(id) !== undefined; }
  accountBusyReason(id: string) {
    // Where checks and the logout share one line, a running check holds nothing: the logout waits its turn.
    if (this.probing.has(id) && !this.queuesSignOut(id)) return "sign-in check";
    if (this.modelRefreshInFlight.has(id)) return "model refresh";
    if (this.helperWork.has(id)) return `${this.helperWork.get(id)} helper call${this.helperWork.get(id) === 1 ? "" : "s"}`;
    if (this.logins.state(id) === "pending") return "pending sign-in";
    if (this.get(id)?.accountBusy?.() === true) return "engine turn or helper";
  }
  /** Its sign-out waits in the login's line of checks, which may take as long as a check does. */
  queuesSignOut(id: string) { return Boolean(this.get(id)?.afterSignInCheck); }
  /** The sign-in check or model-list refresh already running. A press waits for this one, then goes on. */
  glance(id: string): Promise<void> | undefined {
    const pending: Promise<unknown>[] = [];
    const probe = this.queuesSignOut(id) ? undefined : this.probing.get(id);
    if (probe) pending.push(probe);
    const models = this.modelRefreshInFlight.get(id);
    if (models) pending.push(models);
    return pending.length ? Promise.all(pending).then(() => {}) : undefined;
  }
  invalidateAccount(id: string) { this.holdIdentity(id, "account"); this.get(id)?.invalidateAccount?.(); this.forget(id); }

  /** Warm helpers for this instance stay unadoptable until a later probe settles who is signed in. */
  private holdIdentity(id: InstanceId, reason: string) {
    const release = this.warmPool.barrier({ instanceId: id }, reason);
    this.identityHolds.get(id)?.release();
    this.identityHolds.set(id, { release, seq: ++this.holdSeq });
    return this.holdSeq;
  }

  private settleIdentity(id: InstanceId, since = this.holdSeq) {
    const hold = this.identityHolds.get(id);
    if (!hold || hold.seq > since || this.logins.state(id) === "pending") return;
    hold.release();
    this.identityHolds.delete(id);
  }

  signIn(instanceId: InstanceId) {
    const entry = this.byId.get(instanceId);
    const kind = entry?.live?.driverKind ?? entry?.shadow?.driverKind;
    const driver = kind ? this.driversByKind.get(kind) : undefined;
    const command = driver?.install?.signInCommand;
    return command ? { driverKind: driver!.driverKind, command } : null;
  }

  install(instanceId: InstanceId) {
    const entry = this.byId.get(instanceId);
    const kind = entry?.live?.driverKind ?? entry?.shadow?.driverKind;
    const driver = kind ? this.driversByKind.get(kind) : undefined;
    const install = driver?.install;
    const command = install?.command?.[process.platform as "win32" | "darwin" | "linux"];
    if (command) this.holdIdentity(instanceId, "install");
    return command ? { driverKind: driver!.driverKind, command, needsNode: Boolean(install?.needsNode), signInCommand: install?.signInCommand, login: install?.login ? true : undefined } : null;
  }

  private loginConfig(instanceId: InstanceId) {
    const live = this.get(instanceId);
    const driver = live && this.driversByKind.get(live.driverKind);
    const resolved = live?.loginConfig?.();
    const cli = resolved?.cli ?? this.cliByInstance.get(instanceId) ?? cliDefaultOf(driver || undefined);
    const env = resolved?.env ?? { ...process.env, ...this.environmentByInstance.get(instanceId) };
    if (!resolved) applyCredentialAllowlist(env);
    const account = this.accounts.get(instanceId);
    const merged = { ...env, ...driver?.install?.login?.env };
    return live && driver && cli ? {
      engine: driver.driverKind, cli, install: driver.install,
      env: account ? accountLaunch(account, driver.driverKind, [], merged).env : merged,
      account,
    } : null;
  }

  /** Code when the CLI opens nothing on this PC: a device-flow request, or an engine whose only login is a device flow (Muse). */
  signInMode(instanceId: InstanceId, device: boolean): SignInMode {
    const entry = this.byId.get(instanceId);
    const kind = entry?.live?.driverKind ?? entry?.shadow?.driverKind;
    const login = kind ? this.driversByKind.get(kind)?.install?.login : undefined;
    if (kind === "antigravityAgent" && (process.platform === "win32" || this.accounts.has(instanceId))) return "code";
    return device || Boolean(login?.deviceArgs && login.deviceArgs.join("\0") === login.args.join("\0")) ? "code" : "browser";
  }

  async startSignIn(instanceId: InstanceId, device: boolean, owner: string, verify = false) {
    const config = this.loginConfig(instanceId);
    if (!config || this.signingOut.has(instanceId)) return null;
    this.holdIdentity(instanceId, "sign-in");
    const login = config.install?.login;
    const google = config.engine === "antigravityAgent" ? config.account : undefined;
    if (google) assertSafeAntigravityHome(google.home);
    const mode = this.signInMode(instanceId, device);
    const useDevice = device || (!google && config.engine === "antigravityAgent" && mode === "code");
    const args = google ? ["login", "--no-browser"] : useDevice ? login?.deviceArgs : login?.args;
    if (!args) return null;
    const env = useDevice ? { ...config.env, ...login?.deviceEnv } : config.env;
    const paste = useDevice || Boolean(google) || config.engine === "claudeAgent";
    const signInEnded = await this.get(instanceId)?.signingIn?.();
    let capture: LoginCapture;
    try {
      if (google) assertSafeAntigravityHome(google.home);
      // A code-only CLI started on this PC opens nothing, so Wink opens its link there as the other engines' CLIs do.
      capture = await this.logins.start(instanceId, config.cli, args, env, login?.authHosts, { scope: config.engine, account: config.account, logExit: true, paste, owner, mode, ...(verify ? { verify } : {}), openLink: !device && mode === "code" });
    } catch (error) {
      signInEnded?.(false);
      throw error;
    }
    if (signInEnded) {
      const generation = this.logins.generation(instanceId);
      void this.logins.wait(instanceId).then(() => signInEnded(this.logins.generation(instanceId) === generation
        && this.logins.commandSucceeded(instanceId)));
    }
    return this.shownCapture(instanceId, capture);
  }

  /** The waiting sign-in's details for `owner`, empty unless that session started it; no shared row carries them. */
  signInCapture(instanceId: InstanceId, owner: string): LoginCapture {
    return this.shownCapture(instanceId, this.logins.captureFor(instanceId, owner));
  }

  private shownCapture(instanceId: InstanceId, capture: LoginCapture): LoginCapture {
    const kind = this.get(instanceId)?.driverKind;
    const login = kind ? this.driversByKind.get(kind)?.install?.login : undefined;
    if (login?.deviceArgs) return capture;
    const shown: LoginCapture = {};
    if (capture.url) shown.url = capture.url;
    if (capture.error) shown.error = capture.error;
    if (this.accounts.has(instanceId) && kind === "claudeAgent" && capture.inputGeneration) shown.inputGeneration = capture.inputGeneration;
    return shown;
  }

  async cancelSignIn(instanceId: InstanceId) {
    const config = this.loginConfig(instanceId);
    if (!config) return false;
    if (this.signingOut.has(instanceId)) return true;
    await this.logins.cancel(instanceId);
    return true;
  }

  /** Whether a sign-out runs for this instance now; a press then joins it (signOut returns its answer). */
  signingOutNow(instanceId: InstanceId) {
    return this.signingOut.has(instanceId);
  }

  /** Only a fresh check matching the pressed row's login hash may end that sign-in. */
  async signOut(instanceId: InstanceId, expectedHash?: string): Promise<boolean | "changed" | null> {
    const config = this.loginConfig(instanceId);
    if (!config?.install?.logout) return null;
    // A second press (another client, the phone, a reload, a retry) waits for the running sign-out and gets its answer.
    const running = this.signingOut.get(instanceId);
    if (running) return running;
    let join!: (out: Promise<boolean | "changed">) => void;
    const shared = new Promise<boolean | "changed">((resolve) => { join = resolve; });
    shared.catch(() => undefined);
    this.signingOut.set(instanceId, shared);
    const out = this.signOutOnce(instanceId, config, config.install.logout, expectedHash);
    join(out);
    return out;
  }

  private async signOutOnce(instanceId: InstanceId, config: NonNullable<ReturnType<ProviderRegistry["loginConfig"]>>, logout: string[], expectedHash?: string) {
    const since = this.holdIdentity(instanceId, "sign-out");
    try {
      await this.logins.cancel(instanceId);
      const checked = this.get(instanceId);
      // One logout helper per engine at a time, as the account queue kept them before sign-outs waited on their checks.
      const logOut = () => {
        if (config.account && config.engine === "antigravityAgent") return checked?.signOutWithoutCli?.(undefined) ?? Promise.resolve(false);
        const run = (this.logouts.get(config.engine) ?? Promise.resolve()).then(async () => {
          await this.logins.start(instanceId, config.cli, logout, config.env, [], { scope: config.engine, account: config.account, mode: "sign-out" });
          await this.logins.wait(instanceId);
          return this.logins.state(instanceId) === "complete";
        });
        this.logouts.set(config.engine, run.catch(() => {}));
        return run;
      };
      // A check's own answer, never the row: the row keeps its last answer through a check that could not tell.
      const shown = async (now: Pick<ProviderSnapshot, "authenticated" | "account">) => {
        const current = shownLogin({ authenticated: now.authenticated, account: now.account });
        if (expectedHash === undefined || loginHash(current) === expectedHash) return logOut();
        console.warn(`accounts: sign-out of ${instanceId} refused, its sign-in ${now.authenticated === undefined ? "could not be read" : "is not the one shown"}`);
        if (checked && now.authenticated !== undefined) this.signInChanged(instanceId, checked, now);
        return "changed" as const;
      };
      const ran = checked?.afterSignInCheck ? await checked.afterSignInCheck(shown)
        : expectedHash === undefined ? await logOut() : await shown(await checked?.snapshot({ refresh: true }).catch(() => ({})) ?? {});
      if (ran === "changed") { this.settleIdentity(instanceId, since); return ran; }
      let success = ran;
      const signingOut = this.get(instanceId);
      if (success && !config.account) signingOut?.signedOutByCli?.();
      else if (!success && !config.account && signingOut?.signOutWithoutCli) success = await signingOut.signOutWithoutCli(this.logins.capture(instanceId).error);
      if (success || this.accounts.has(instanceId)) {
        if (success) this.logins.clear(instanceId);
        const previous = this.probed.get(instanceId);
        const live = this.get(instanceId);
        if (live) {
          // A probe started before logout must not restore the old authentication.
          this.probing.delete(instanceId);
          // In a shared line the check after the logout is a new one, and its real answer decides.
          const snapshot: ProviderSnapshot = live.afterSignInCheck
            ? { ...previous?.snapshot ?? { state: "available" }, ...await live.afterSignInCheck(async (now) => now) }
            : await live.snapshot({ refresh: true });
          success = success && (this.accounts.has(instanceId) ? snapshot.accountAuthenticated === false : snapshot.authenticated === false);
          if (this.get(instanceId) === live) this.probed.set(instanceId, {
            ...previous, snapshot,
            cliCandidates: previous?.cliCandidates ?? this.candidateScan()(this.driversByKind.get(live.driverKind)),
            models: previous?.models ?? (this.cacheDir ? structuredClone(live.models) : undefined),
          });
          this.probeVersion += 1;
        }
      }
      if (success) this.settleIdentity(instanceId, since);
      return success;
    } finally {
      this.signingOut.delete(instanceId);
    }
  }

  /** One auth check after a base sign-in of `generation` ends; reads never check while it waits. */
  async settleSignIn(instanceId: InstanceId, generation: number | undefined) {
    const live = this.get(instanceId);
    if (!live || live.account || this.signingOut.has(instanceId) || this.logins.generation(instanceId) !== generation) return undefined;
    const verifying = this.logins.verifying(instanceId);
    let since = this.holdIdentity(instanceId, "refresh");
    const snapshot = await this.readSignInSnapshot(instanceId, verifying);
    if (this.signingOut.has(instanceId) || this.logins.generation(instanceId) !== generation) return undefined;
    if (this.get(instanceId) !== live || (verifying && !this.logins.verifying(instanceId))) {
      this.logins.acknowledge(instanceId, false);
      this.settleIdentity(instanceId, since);
      return undefined;
    }
    const previous = this.probed.get(instanceId);
    this.probing.delete(instanceId);
    this.probed.set(instanceId, { ...previous, snapshot,
      cliCandidates: previous?.cliCandidates ?? this.candidateScan()(this.driversByKind.get(live.driverKind)),
      models: previous?.models ?? (this.cacheDir ? structuredClone(live.models) : undefined),
    });
    this.probeVersion += 1;
    if (snapshot.authenticated) {
      const newer = (this.identityHolds.get(instanceId)?.seq ?? since) > since;
      const complete = this.holdIdentity(instanceId, "sign-in complete");
      if (!newer) since = complete;
    }
    const inconclusive = verifying && snapshot.authenticated === undefined && !snapshot.cliMissing && snapshot.state !== "unavailable";
    this.logins.acknowledge(instanceId, snapshot.authenticated === true || inconclusive);
    this.settleIdentity(instanceId, since);
    for (const listener of this.probedListeners) listener(instanceId);
    return snapshot;
  }

  async readSignInSnapshot(instanceId: InstanceId, fresh: boolean): Promise<ProviderSnapshot> {
    const live = this.get(instanceId);
    const previous = this.probed.get(instanceId)?.snapshot;
    const signal = this.logins.verificationSignal(instanceId);
    // The check may be renewing credentials. Leave it in the driver's line,
    // but let cancellation finish this generation and restore its account block.
    const cancelled = signal && new Promise<undefined>((resolve) => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    try {
      const check = fresh && live?.afterSignInCheck
        ? live.afterSignInCheck(async (auth): Promise<ProviderSnapshot> => ({
          ...(previous?.state === "available" ? previous : undefined), state: "available", ...auth,
        }), { fresh: true, signal })
        : live?.snapshot({ refresh: true });
      const snapshot = await (cancelled ? Promise.race([check, cancelled]) : check);
      if (snapshot) return snapshot.state === "available" ? { ...snapshot, authChecked: true } : snapshot;
    } catch {}
    return { state: "unavailable", authChecked: true };
  }

  entries(): RegistryEntry[] {
    return [...this.byId.values()];
  }

  instances(): ProviderInstance[] {
    return [...this.byId.values()].flatMap((e) => (e.live ? [e.live] : []));
  }

  engineAccess(kind: string) {
    return this.driversByKind.get(kind)?.metadata.access;
  }

  /** `Captured.incarnation` for this instance's warm leases; a replacement or removal invalidates the old one's. */
  incarnation(instanceId: InstanceId): string | undefined { return this.incarnations.get(instanceId); }

  private retire(instanceId: InstanceId) {
    const incarnation = this.incarnations.get(instanceId);
    if (incarnation === undefined) return;
    this.incarnations.delete(instanceId);
    this.warmPool.invalidate({ instanceId, incarnation }, "reload");
  }

  remove(instanceId: InstanceId): ProviderInstance | null {
    const live = this.get(instanceId);
    this.retire(instanceId);
    void this.logins.cancel(instanceId);
    this.logins.clear(instanceId);
    this.byId.delete(instanceId);
    this.cliByInstance.delete(instanceId);
    this.environmentByInstance.delete(instanceId);
    this.loadedConfigs.delete(instanceId);
    this.accounts.delete(instanceId);
    this.blockedAccounts.delete(instanceId);
    this.checkingAccounts.delete(instanceId);
    this.modelRefreshAt.delete(instanceId);
    this.modelRefreshInFlight.delete(instanceId);
    this.forget(instanceId);
    return live;
  }

  /** instance snapshots for the model picker: id, driver, models, health */
  async describe(opts?: { rescan?: boolean; refresh?: boolean }) {
    if (opts?.rescan) clearVersionCache();
    const candidatesFor = this.candidateScan();
    const probe = async () => {
      const pending = [];
      for (const entry of this.entries()) {
        if (this.cacheDir) await new Promise<void>((resolve) => setImmediate(resolve));
        pending.push(this.settled(entry, this.startProbe(entry, candidatesFor, opts)).then((probe) => ({ entry, probe })));
      }
      const completed = await Promise.all(pending);
      const rows = completed.map(({ entry, probe }) => this.row(entry, this.known(entry.instanceId) ?? probe));
      if (this.cacheDir) await this.saveProbes();
      return this.currentAccountRows(rows);
    };
    return this.prepareProbes(probe);
  }

  /** describe() rows from the last completed probe; only instances added or changed since are probed. */
  async describeCached() {
    const read = async () => {
      const candidatesFor = this.candidateScan();
      const rows = await Promise.all(
        this.entries().map(async (entry) => this.row(entry, await this.cachedProbe(entry, candidatesFor))),
      );
      if (this.cacheDir) await this.saveProbes();
      return this.currentAccountRows(rows);
    };
    return this.entries().some((entry) => !this.probed.has(entry.instanceId) && !this.probing.has(entry.instanceId))
      ? this.prepareProbes(read) : read();
  }

  /** Instances whose last check found no working, signed-in AI. */
  failed() {
    return this.entries().filter((entry) => {
      const { state, authenticated, reason } = this.known(entry.instanceId)?.snapshot ?? CHECKING.snapshot;
      return state === "unavailable" || authenticated === false || needsPaidPlan({ reason });
    });
  }

  /** describeCached() after a fresh check of the failed instances only: one of every AI starts a program per account. */
  async describeFailed() {
    const candidatesFor = this.candidateScan();
    await this.prepareProbes(() => Promise.all(this.failed().map((entry) =>
      this.settled(entry, this.probing.get(entry.instanceId) ?? this.startProbe(entry, candidatesFor, { refresh: true })))));
    return this.describeCached();
  }

  /** describeCached() rows that never wait on a first check: such an instance reads "checking". */
  async describeKnown() {
    // A blocked account never probes, so it reads as startProbe() answers it.
    const rows = this.entries().map((entry) => this.row(entry, this.known(entry.instanceId)
      ?? (this.accountStopped(entry.instanceId) && !this.probing.has(entry.instanceId) ? BLOCKED : CHECKING)));
    if (this.cacheDir) await this.saveProbes();
    return this.currentAccountRows(rows);
  }

  /** Runs after each completed probe, kept or not. */
  onProbed(listener: (instanceId: InstanceId) => void) {
    this.probedListeners.add(listener);
    return () => { this.probedListeners.delete(listener); };
  }

  /** describe() rows for instances with a saved probe; probes nothing. */
  describeSaved() {
    return this.entries().flatMap((entry) => {
      const probe = this.known(entry.instanceId);
      if (probe === CHECKING || this.hidden(entry.instanceId)) return [];
      return probe ? [this.row(entry, probe)] : [];
    });
  }

  /** A live list can change without any change in sign-in. */
  standing(id: InstanceId) {
    const entry = this.byId.get(id);
    if (entry?.live?.driverKind === "grokAgent") return JSON.stringify(entry.live.models.options);
    return entry?.live?.hidden && !this.hidden(id) ? JSON.stringify(this.row(entry, this.known(id) ?? CHECKING)) : undefined;
  }

  /** No list waits for such an engine: its server may be silent. Its row follows through onProbed. */
  private settled(entry: RegistryEntry, probe: Promise<Probe>) {
    return entry.live?.hidden ? Promise.resolve(CHECKING) : probe;
  }

  private hidden(id: InstanceId) {
    return this.get(id)?.hidden?.() === true && !this.inUse(id);
  }

  private async currentAccountRows(rows: ReturnType<ProviderRegistry["row"]>[]) {
    const current = await Promise.all(rows.filter((row) => !this.hidden(row.instanceId)).map(async (row) => {
      for (let attempt = 0; "accountGeneration" in row && row.accountGeneration !== undefined && this.accounts.get(row.instanceId)?.generation !== row.accountGeneration; attempt++) {
        const entry = this.byId.get(row.instanceId);
        if (!entry || attempt > 0 || entry.live?.account?.generation !== this.accounts.get(row.instanceId)?.generation) return [];
        row = this.row(entry, await this.cachedProbe(entry, this.candidateScan()));
      }
      return [row];
    }));
    return current.flat();
  }

  private async prepareProbes<T>(probe: () => Promise<T>): Promise<T> {
    const names = this.entries().flatMap((entry) => {
      const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
      return [cliDefaultOf(driver), this.cliByInstance.get(entry.instanceId)].flatMap((cli) => cli ? [splitCliString(cli)[0]] : []);
    });
    if (this.cacheDir && names.length) {
      await refreshPathCache([...names, "node.exe", "wsl"]);
      return withWslProbeSnapshot(probe);
    }
    return probe();
  }

  private async saveProbes() {
    if (!this.cacheDir || this.savedVersion === this.probeVersion) return;
    const version = this.probeVersion;
    if (this.savingProbes?.version === version) return this.savingProbes.done;
    try {
      const saved = Object.fromEntries([...this.probed].flatMap(([id, probe]) => {
        const key = this.cacheKeys.get(id);
        const snapshot = { ...probe.snapshot };
        delete snapshot.accountIdentity;
        delete snapshot.accountAuthenticated;
        const live = this.get(id);
        const models = live?.modelCacheKey !== undefined ? live.models : probe.models;
        return key && models && !snapshot.signInPending ? [[id, { key, ...probe, snapshot, models, modelKey: live?.modelCacheKey ?? undefined }]] : [];
      }));
      const done = writeCache(join(this.cacheDir, "provider-probes.json"), JSON.stringify(saved))
        .then(() => { this.savedVersion = version; }, () => {});
      this.savingProbes = { version, done };
      await done;
    } catch {} finally {
      if (this.savingProbes?.version === version) this.savingProbes = undefined;
    }
  }

  // Multiple instances may share a driver. Scan each default binary once
  // per response instead of repeating filesystem work for every row.
  private candidateScan() {
    const candidatesByName = new Map<string, string[]>();
    return (driver: AnyProviderDriver | undefined): string[] => {
      const name = cliDefaultOf(driver);
      if (!name) return [];
      const cached = candidatesByName.get(name);
      if (cached) return cached;
      const found = findCliCandidates(name);
      candidatesByName.set(name, found);
      return found;
    };
  }

  private async cachedProbe(entry: RegistryEntry, candidatesFor: ReturnType<ProviderRegistry["candidateScan"]>) {
    const id = entry.instanceId;
    const known = this.known(id);
    if (known) return known;
    const probe = await this.settled(entry, this.probing.get(id) ?? this.startProbe(entry, candidatesFor));
    return this.known(id) ?? probe;
  }

  private startProbe(
    entry: RegistryEntry,
    candidatesFor: (driver: AnyProviderDriver | undefined) => string[],
    opts?: { rescan?: boolean; refresh?: boolean },
    retryAccount = false,
  ): Promise<Probe> {
    const id = entry.instanceId;
    const since = this.holdSeq;
    const signal = this.logins.verificationSignal(id);
    if (signal) {
      const live = entry.live;
      const current = () => this.probed.get(id) ?? CHECKING;
      if (!opts?.refresh || !live?.joinSignInCheck || live.account) return Promise.resolve(current());
      const generation = this.logins.generation(id);
      return live.joinSignInCheck(signal).then((answer) => {
        // Only a refresh that outlasted the login waiter needs to publish its answer.
        if (answer.authenticated && !signal.aborted && this.logins.generation(id) === generation &&
            (this.logins.state(id) === "failed" || this.logins.state(id) === "complete") && !this.signingOut.has(id)) this.signInChanged(id, live, answer);
        return current();
      });
    }
    const recheck = !retryAccount && Boolean(opts?.rescan || opts?.refresh) && (this.signedOutBase(id) || this.failedAccount(id));
    if (this.accountBlocked(id) && !retryAccount && !recheck) return this.accountChecking(id) ? Promise.resolve(CHECKING) : this.probing.get(id) ?? Promise.resolve(this.probed.get(id) ?? (this.ownBlock(id) ? BLOCKED : CHECKING));
    const pending: Promise<Probe> = this.probe(entry, candidatesFor, opts).then(async (probe) => {
      if (this.byId.get(id) === entry && this.probing.get(id) === pending) {
        // Identity observation must not count its own completed probe as live work.
        this.probing.delete(id);
        if (this.logins.verifying(id)) return this.probed.get(id) ?? CHECKING;
        const checked = probe.snapshot;
        const own = Boolean(entry.live && this.accounts.has(id));
        const holdStopped = recheck && own;
        if (!holdStopped) {
          this.probed.set(id, probe);
          this.probeVersion += 1;
          if (recheck && checked.authenticated === true && this.signedOutBase(id, checked)) this.blockAccount(id, false);
        }
        if (own) {
          try { await this.accountIdentity?.(id, checked); }
          catch (error) {
            const failed = { ...probe, snapshot: { state: "unavailable" as const, reason: error instanceof Error ? error.message : String(error) } };
            if (this.byId.get(id) === entry && (holdStopped ? !this.accountStopped(id) : this.probed.get(id) === probe)) {
              this.probed.set(id, failed);
              this.probeVersion += 1;
            }
            return failed;
          }
          if (holdStopped && !this.accountStopped(id)) {
            this.probed.set(id, probe);
            this.probeVersion += 1;
          }
        }
        if (probe.snapshot.state === "available" && !this.signingOut.has(id)) this.settleIdentity(id, since);
      }
      return probe;
    });
    this.probing.set(id, pending);
    void pending.then(() => { for (const listener of this.probedListeners) listener(id); });
    return pending;
  }

  private forget(instanceId: InstanceId) {
    this.probed.delete(instanceId);
    this.blockedChecks.delete(instanceId);
    this.probing.delete(instanceId);
    this.cacheKeys.delete(instanceId);
    this.probeVersion += 1;
  }

  private async probe(
    entry: RegistryEntry,
    candidatesFor: (driver: AnyProviderDriver | undefined) => string[],
    opts?: { rescan?: boolean; refresh?: boolean },
  ): Promise<Probe> {
    const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
    if (entry.shadow) {
      return {
        snapshot: { state: "unavailable", reason: entry.shadow.reason },
        // a shadow is exactly the "your CLI is broken, pick another"
        // case where the detected-path dropdown matters most
        cliCandidates: candidatesFor(driver),
      };
    }
    const inst = entry.live;
    let snapshot: ProviderSnapshot;
    try {
      const account = this.accounts.get(inst.instanceId);
      // Launching would fail (Codex) or create the home (Claude, Grok); Sign In creates it.
      if (account && missingAccountHome(account)) {
        return { snapshot: { ...MISSING_HOME, authChecked: true }, cliCandidates: candidatesFor(driver), models: this.cacheDir ? structuredClone(inst.models) : undefined };
      }
      const discovery = this.modelRefreshInFlight.get(inst.instanceId);
      if (discovery) await discovery;
      const lastRefresh = this.modelRefreshAt.get(inst.instanceId) ?? 0;
      // Creation may have resolved a stale cached CLI path; this probe runs after a fresh PATH scan.
      const freshPath = opts?.refresh || opts?.rescan;
      if (inst.refreshModels && (freshPath || this.now() - lastRefresh >= this.modelRefreshTtlMs)) {
        const inFlight = this.modelRefreshInFlight.get(inst.instanceId);
        if (inFlight) await inFlight;
        else {
          const refresh = (async () => {
            try {
              const models = withWslProbeReason(opts?.rescan ? "rescan" : "passive", () => inst.refreshModels!());
              if (inst.driverKind === "grokAgent") void models.catch(() => {});
              else await models;
            } finally {
              if (this.byId.get(inst.instanceId)?.live === inst) {
                this.modelRefreshAt.set(inst.instanceId, this.now());
              }
            }
          })();
          this.modelRefreshInFlight.set(inst.instanceId, refresh);
          try {
            await refresh;
          } finally {
            if (this.modelRefreshInFlight.get(inst.instanceId) === refresh) this.modelRefreshInFlight.delete(inst.instanceId);
          }
        }
      }
      snapshot = await inst.snapshot(opts);
    } catch (e) {
      snapshot = { state: "unavailable", reason: e instanceof Error ? e.message : String(e) };
    }
    if (snapshot.state === "available" && !snapshot.signInPending) snapshot = { ...snapshot, authChecked: true };
    return {
      snapshot: this.keepAddress(entry.instanceId, snapshot),
      // every copy of the driver's default binary on the augmented PATH -
      // the dropdown's "detected" entries. Snapshotted per probe so a
      // newly installed CLI shows up on the next refresh.
      cliCandidates: candidatesFor(driver),
      models: this.cacheDir ? structuredClone(inst.models) : undefined,
    };
  }

  private row(entry: RegistryEntry, probe: Probe) {
    const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
    const snapshot = { ...probe.snapshot };
    delete snapshot.accountIdentity;
    delete snapshot.accountAuthenticated;
    delete snapshot.signInPending;
    if (driver?.driverKind === "claudeAgent" && probe.retainedSignIn) snapshot.retainedSignIn = true;
    // Every row shows the last confirmed sign-in, whatever this check found of the CLI.
    const confirmed = probe === this.probed.get(entry.instanceId) ? this.probed.signedIn(entry.instanceId) : undefined;
    if (snapshot.authenticated === undefined && confirmed !== undefined && !probe.snapshot.signInPending) {
      snapshot.authenticated = confirmed;
      if (!confirmed) delete snapshot.authChecked;
    }
    if (probe.snapshot.signInPending && snapshot.authenticated === undefined) snapshot.state = "checking";
    if (entry.shadow) {
      const models: ModelCatalog = { default: "", options: [] };
      return {
        instanceId: entry.instanceId,
        loginState: undefined,
        loginGeneration: undefined,
        loginOpensBrowser: undefined,
        loginError: undefined,
        driverKind: entry.shadow.driverKind,
        displayName: entry.shadow.displayName ?? retiredEngineLabel(entry.shadow.driverKind) ?? entry.shadow.driverKind,
        snapshot,
        models,
        capabilities: { computerMcp: false, agentsMcp: false, localComputerMcp: false },
        // an unknown driver has no driver record, hence no install path
        access: driver?.metadata.access ?? "subscription",
        install: driver?.install,
        installHost: driver?.install ? process.platform as "darwin" | "win32" | "linux" : undefined,
        cli: entry.shadow.cli,
        cliDefault: cliDefaultOf(driver),
        cliCandidates: probe.cliCandidates,
      };
    }
    const inst = entry.live;
    return {
      instanceId: inst.instanceId,
      ...(inst.account ? { accountOf: inst.account.of, accountGeneration: inst.account.generation, canRefreshUsage: true } : {}),
      ...(this.logins.capture(inst.instanceId).error ? { loginError: this.logins.capture(inst.instanceId).error } : {}),
      loginState: this.signingOut.has(inst.instanceId) ? "cancelled" : this.logins.state(inst.instanceId),
      loginGeneration: this.logins.generation(inst.instanceId),
      loginOpensBrowser: (!this.signingOut.has(inst.instanceId) && this.logins.opensBrowser(inst.instanceId)) || undefined,
      driverKind: inst.driverKind,
      displayName: inst.displayName ?? inst.driverKind,
      snapshot,
      // A disk probe can predate a change of destination, including a move off loopback.
      models: inst.driverKind === "codex" || inst.driverKind === "claudeAgent" || inst.driverKind === "grokAgent" || inst.refreshWindow ? inst.models : probe.models ?? inst.models,
      capabilities: {
        computerMcp: inst.adapter.capabilities.computerMcp === true,
        agentsMcp: inst.adapter.capabilities.agentsMcp === true,
        composioMcp: inst.adapter.capabilities.composioMcp === true,
        phoneMcp: inst.adapter.capabilities.phoneMcp === true,
        browserMcp: inst.adapter.capabilities.browserMcp === true,
        images: inst.adapter.capabilities.images === true,
        effortLevels: inst.adapter.capabilities.effortLevels,
        queueing: inst.adapter.capabilities.queueing === true,
        interruptOnSend: inst.adapter.capabilities.interruptOnSend === true,
        localComputerMcp: inst.adapter.capabilities.localComputerMcp === true,
        askApproval: inst.adapter.capabilities.askApproval !== false,
        approvalReview: inst.reviewPermission !== undefined,
        rateLimits: inst.adapter.capabilities.rateLimits === true,
      },
      access: driver?.metadata.access ?? "subscription",
      install: driver?.install,
      installHost: driver?.install ? process.platform as "darwin" | "win32" | "linux" : undefined,
      cli: this.cliByInstance.get(inst.instanceId),
      cliDefault: cliDefaultOf(driver),
      cliCandidates: probe.cliCandidates,
    };
  }

  async disposeAll() {
    await this.logins.dispose();
    this.environmentByInstance.clear();
    await Promise.allSettled([...this.instances(), ...this.retiring].map((i) => i.dispose()));
    this.retiring.clear();
    await this.warmPool.closeAll("exit", { final: true });
    this.byId.clear();
    this.cliByInstance.clear();
    this.modelRefreshAt.clear();
    this.modelRefreshInFlight.clear();
    this.probed.clear();
    this.blockedChecks.clear();
    this.probing.clear();
    this.cacheKeys.clear();
  }
}
