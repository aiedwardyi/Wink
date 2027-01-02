// Generic ACP (Agent Client Protocol) driver core — one JSON-RPC-2.0-over-
// stdio session runtime that every ACP CLI harness (Grok Build, Gemini CLI,
// …) rides. Modeled on t3code's AcpSessionRuntime + per-agent AcpSupport
// split: the protocol mechanics live here, the per-harness quirks (spawn
// argv, auth method, model catalog, sign-in check) live in a small support
// object. Adding a harness = write server/drivers/acp/<name>.ts.
//
// ACP has no `turn/completed` notification: the `session/prompt` RPC *result*
// is the completion signal (it carries stopReason + usage). Permission
// requests arrive as server→client `session/request_permission` and surface
// as canonical request.opened events, answered fail-closed (nothing approved
// unless the agent explicitly offered an `allow`-kind option — option ORDER
// is never a security contract). session/load REPLAYS history as ordinary
// session/update notifications, so updates are double-gated: nothing emits
// before the prompt is sent, and `_meta.isReplay` updates are dropped.
import { createHash } from "node:crypto";
import os, { homedir } from "node:os";
import { z } from "zod";
import { acpConnection } from "./connection.ts";
import { canServeTurn, warmFingerprint, warmToolsKey, type WarmEligibilityInput } from "./warm-eligibility.ts";
import { warmPool as sharedWarmPool, type Captured, type Lease, type WarmPool, type WarmSession } from "../warm-pool.ts";

import { applyCredentialAllowlist } from "../../config.ts";
import { accountLaunch } from "../../account-policy.ts";
import { shareUserSetup } from "../../account-shared-setup.ts";
import { baseAccount } from "../../worker-resume.ts";
import { describeSpawnFailure, execCli, killCliTree, setCliPriority, spawnCli } from "../../procs.ts";
import { captureToolDetail } from "../../tool-detail.ts";
import { safeToolErrorCode } from "../../forum-use.ts";
import { decodeInjectId, LOCAL_HOSTS } from "../local-inject.ts";
import { experimentalAgents } from "../tool-catalog.ts";
import type { CliText, CliTextContext } from "../cli-text.ts";
import { isWslCommand, withWslProbeReason, wslBlockedReason, wslProbeAllowed } from "../../wsl-gate.ts";
import { QUIET_TOOL } from "../../quiet-turn.ts";
import { inputDigest } from "../../repeat-detector.ts";
import { guardInput, wholeAsk } from "../../auto-approve.ts";
import { startTurnTimer } from "../../turn-timing.ts";
import { engineFailure, planModelLimit, SignInRequired } from "../engine-errors.ts";
import { exhaustedWindow, grokRateLimitWindows, isConfirmedNonUsage, usageLimitFromError } from "../rate-limits.ts";
import { saysTooLong } from "../../../shared/too-long.ts";
import { billingThrottle } from "./billing-throttle.ts";
import { grokShell } from "../shell-exit.ts";
import { lateSignIn } from "../auth-status.ts";

const LOCAL_HOST_KEY_ENVS = [
  ...new Set(LOCAL_HOSTS.map((host) => host.apiKeyEnv).filter((key): key is string => Boolean(key))),
];

const toolCallSchema = z.object({
  toolCallId: z.string(),
  title: z.string().optional(),
  kind: z.string().optional(),
  status: z.string().optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  locations: z.array(z.object({ path: z.string() })).optional().catch(undefined),
  content: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("content"), content: z.object({ type: z.string(), text: z.string().optional() }) }),
    z.object({ type: z.literal("diff"), path: z.string(), oldText: z.string().nullable(), newText: z.string() }),
    z.object({ type: z.literal("terminal"), terminalId: z.string() }),
  ])).optional(),
});
const toolInputSchema = z.object({
  path: z.string().optional().catch(undefined),
  file_path: z.string().optional().catch(undefined),
  absolute_path: z.string().optional().catch(undefined),
  filePath: z.string().optional().catch(undefined),
});

function acpToolDetail(call: z.infer<typeof toolCallSchema>) {
  const content = call.content ?? [];
  const text = content.flatMap((block) => block.type === "content" && block.content.type === "text" ? [block.content.text ?? ""] : []).join("\n");
  const rawOutput = z.string().safeParse(call.rawOutput);
  const rawInput = z.string().safeParse(call.rawInput);
  const args = toolInputSchema.safeParse(call.rawInput);
  const paths = [...(call.locations ?? []).map((location) => location.path), ...content.flatMap((block) => block.type === "diff" ? [block.path] : [])];
  if (args.success) paths.push(...Object.values(args.data).filter((path): path is string => path !== undefined));
  if ((call.kind === "read" || call.kind === "edit") && rawInput.success) paths.push(rawInput.data);
  return captureToolDetail({
    name: call.title ?? "tool",
    rawInput: call.rawInput,
    paths,
    input: call.rawInput === undefined ? content.find((block) => block.type === "diff")?.path ?? paths[0] ?? call.title : undefined,
    command: call.kind === "execute" ? rawInput.success ? rawInput.data : call.rawInput === undefined ? call.title : undefined : undefined,
    output: text || (rawOutput.success ? rawOutput.data : JSON.stringify(call.rawOutput)),
    edits: content.flatMap((block) => block.type === "diff" ? [{ oldText: block.oldText ?? "", newText: block.newText }] : []),
    grouped: call.kind === "read" || call.kind === "search",
    isError: call.status === "failed",
  });
}

/**
 * A `host::model` pick talks to a loopback server with its own key.
 * Subscription ACP login (grok.com cached_token) must not fail that turn.
 */
export function skipSubscriptionAuthForLocalInject(model: string | undefined): boolean {
  return Boolean(decodeInjectId(model));
}

export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

/** Translate Windows session paths for a Linux child behind the wsl wrapper
 * (wslpath-style): the session cwd and every MCP server command go through
 * toWslPath. Args are left alone — flags are indistinguishable from paths.
 * Pure so the mapping is unit-testable off-Windows; the sendTurn closure
 * applies it to the session/new + session/load params when the driver opts
 * in via wslPathTranslation. */
export function wslSessionPaths(cwd: string, servers: AcpMcpServer[]): { cwd: string; servers: AcpMcpServer[] } {
  return {
    cwd: toWslPath(cwd),
    servers: servers.map((server) => ({ ...server, command: toWslPath(server.command) })),
  };
}

import type {
  DriverCreateInput,
  EffortLevel,
  EngineInstall,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  ModelCatalog,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  PrepareTurn,
  ProviderErrorCode,
} from "../../contracts.ts";
import { versionFailure } from "../cli-version.ts";
import { SIGN_IN_ANSWER_MS } from "../auth-status.ts";
import { cliNotAnswering, newEventId, newId } from "../../contracts.ts";
import { computerProxyEnv } from "../../container-computer.ts";
import { augmentedPath, toWslPath } from "../../env-path.ts";

// Resolved from the server root, never relative to this file: bundling inlines
// this module two directories up, so the `".."` pair here would climb past the
// packaged server dir entirely. See server/proxy-paths.ts.
const COMPUTER_PROXY_PATH = SPAWNED_PROXIES.computer;
import { appendNative, finishNative } from "../native.ts";
import { systemLedger } from "../system-ledger.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { FREE_ACCESS, routedAccess, type AccessTurn, type TurnAccess } from "../turn-access.ts";

export interface AcpConfig {
  cli: string;
  fullAuto: boolean;
  /** Opt in to background CLI probing and handshake at create time. */
  prewarm?: boolean;
  /** Optional home for this instance's sessions. */
  workspace?: string;
}

/** Per-harness specifics — everything that differs between Grok, Gemini, … */
export interface AcpSupport {
  grokInterjections?: boolean;
  /** Who is signed in, steady across the CLI's own token refresh: a change reads as "the sign-in changed". */
  warmSessionIdentity?(env: Record<string, string | undefined>): string | null;
  warmPool?: WarmPool;
  /** When true the harness can report subscription windows. */
  rateLimits?: boolean;
  /** ACP extension method that returns a billing payload the Grok mapper understands. */
  billingMethod?: string;
  driverKind: string;
  displayName: string;
  /** Omit for subscription CLIs (the default). Custom-only CLIs sit below
   *  the picker-rail divider and have no first-party cloud catalog. */
  access?: "subscription" | "custom";
  models: { default: string; options: Array<{ id: string; label: string; contextWindow?: number }> };
  /** Effort levels this harness's CLI accepts, ascending. Omit when it has
   * no reasoning-effort control. Static for the same reason `models` is:
   * describe() runs before any session exists, so there is no _meta to read
   * — eventually both should come from initialize's _meta.modelState. */
  effortLevels?: readonly EffortLevel[];
  /** Default CLI binary name if the instance config doesn't override it. */
  defaultCli: string;
  /** Optional live model catalog. A failed lookup keeps the last usable catalog.
   *  `config` is the instance decode so a support can ask the same binary it
   *  will spawn (custom `cli` paths), not whatever happens to be named on PATH. */
  resolveModels?(
    environment: Record<string, string | undefined>,
    config: AcpConfig,
  ): ModelCatalog | Promise<ModelCatalog>;
  discoverModels?(env: NodeJS.ProcessEnv, cli: string, catalog: ModelCatalog): Promise<ModelCatalog | undefined>;
  restoreModels?(local: ModelCatalog, saved: ModelCatalog): ModelCatalog;
  sessionModels?(catalog: ModelCatalog, state: unknown): ModelCatalog;
  /** Native-protocol log label, e.g. "grok.acp". */
  nativeSource: string;
  /** Whether models behind this ACP harness can consume a referenced image.
   * Most coding agents can open local files; opt out for text-only agents. */
  images?: boolean;
  /** Message shown when the CLI is present but not signed in. */
  loginNote: string;
  /** How a user installs this harness's CLI; surfaced by the setup UI. */
  install?: EngineInstall;
  /** CLI argv AFTER the binary name to enter ACP stdio mode. */
  spawnArgs(config: AcpConfig, turn: SendTurnInput): string[];
  /** The grants spawnArgs launches with; without it, fullAuto is free and every other ask reaches Wink. */
  grants?(config: AcpConfig, turn: AccessTurn): TurnAccess;
  /** Provider credential variables this ACP child is allowed to inherit. */
  credentialEnv?: readonly string[];
  /** Select the model through a session config option instead of argv, for
   *  harnesses whose ACP subcommand takes no -m (opencode). The agent must
   *  CONFIRM the requested model before we prompt: silently running a model
   *  other than the one the picker shows is the failure this guards. */
  selectModel?: { configId: string };
  /** Mutate the child env in place: strip a key, inject a policy. Receives the
   *  instance config so a support can vary with fullAuto. */
  transformEnv?(env: Record<string, string | undefined>, config: AcpConfig): void;
  /** Pick the ACP authenticate methodId from initialize's advertised
   * authMethods; return null to skip the authenticate step. */
  pickAuthMethod(authMethods: Array<{ id?: string }>): string | null;
  /** "fail": abort the turn if auth is missing/errors (subscription CLIs).
   *  "continue": proceed anyway (CLIs that work off an ambient login). */
  authFailure: "fail" | "continue";
  /** The child is a Linux process behind the wsl wrapper while orbit's paths
   * are Windows ones: translate the session cwd and MCP server commands
   * (wslpath-style) before session/new. MCP args are left alone — flags are
   * indistinguishable from paths. Only drivers whose CLI crosses into WSL
   * opt in; everyone else sends paths verbatim. Known limit (Codex P1
   * 4002576106, recorded not fixed — a full env/path bridge for MCP-over-WSL
   * is a project, not a patch): MCP server env beyond the driver's
   * credentialEnv and non-command paths do not cross into WSL, so
   * integrations depending on them are unavailable to WSL-crossing turns.
   * Normal turns without integrations are unaffected. */
  wslPathTranslation?: boolean;
  /** win32 only: when the `--version` probe fails, retry once through the
   * CLI this returns (null = no fallback). Lets a bare-CLI override keep
   * working when only the WSL login exists, without the user typing a
   * filepath. The winner is remembered for later spawns until a rescan. */
  wslProbeWrapper?: (cli: string) => string | null;
  /** win32 only, after the wrapper: asynchronously resolve the CLI to the
   * spelling that actually works (null = no resolution). For muse this is
   * the login-shell `command -v` that finds ~/.local/bin, which the
   * non-login `wsl <cmd>` PATH never contains. The resolved winner is
   * probed, then remembered for later spawns exactly like a wrapper win —
   * one resolution steers both the snapshot probe and every turn, so the
   * picker can never disagree with what turns spawn. */
  wslResolveCli?: (cli: string, probeEnv: NodeJS.ProcessEnv) => Promise<string | null>;
  /** snapshot(): can this harness actually run a turn? (env already carries the
   *  merged config). May be async for harnesses that have to ask the CLI. */
  isAuthenticated(env: Record<string, string | undefined>, config: AcpConfig): boolean | undefined | Promise<boolean | undefined>;
  account?(env: Record<string, string | undefined>): string | undefined;
  /** Stable hash of who is signed in, so an added account can tell people apart. */
  accountIdentity?(env: Record<string, string | undefined>): string | undefined;
  /** Refuse a first-party cloud turn before spawning when snapshot auth is
   * false. Local injected models deliberately bypass this subscription gate. */
  requireAuthenticationBeforeSpawn?: boolean;
  /** Classify provider-native failures without coupling the core to messages. */
  classifyError?(error: unknown): ProviderErrorCode | undefined;
  /** Compose the session/prompt text. Default prepends the persona. The
   * persona is absent when the resumed session already holds that text. */
  buildPromptText?(turn: SendTurnInput): string;
  /** True when a notification says the agent compacted its own context, so
   * the next turn re-sends the system text. Without it, every turn sends it. */
  compacted?(msg: { method?: string; params?: any }): boolean;
  /** Unwrap a harness MCP proxy tool to its underlying tool name. */
  toolTitle?(title: unknown, rawInput: unknown): string | undefined;
  /** True when a notification says the CLI is retrying an empty (no-prose) reply. */
  emptyResponseRetry?(msg: { method?: string; params?: any }): boolean;
  promptReport?(result: any, modelState: any, model: string | undefined): { prompt: { first: number; last: number }; contextWindow?: number } | undefined;
  /** Rewrite a picker id (`omlx::model`) into the CLI-native id before spawn
   * and session/select. Local inject writers live here so the child sees a
   * model it already knows. */
  resolveTurnModel?(
    model: string | undefined,
    env: Record<string, string | undefined>,
    config: AcpConfig,
  ): string | undefined;
  /** Apply per-session settings between session/new (or session/load) and the
   * first session/prompt. Some CLIs ignore argv and take the model/mode over
   * the wire instead (droid), so this is the only place the pick can land; a
   * throw here fails the turn rather than silently running another model. */
  configureSession?(ctx: {
    request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>;
    sessionId: string;
    config: AcpConfig;
    turn: SendTurnInput;
    /** Raw `session/new` (or `session/load`) result, verbatim. Carries
     * affordances like `configOptions` for drivers that pin a setting over
     * the wire (grok's reasoning effort); drivers tolerate a missing or
     * foreign shape themselves — core never interprets it. */
    sessionResult?: unknown;
    modelState?: unknown;
  }): Promise<void>;
  /** One-shot text for summaries, outside any ACP session. */
  text?(ctx: CliTextContext): CliText;
}

/**
 * Probe a CLI for its version, with an optional platform fallback wrapper.
 *
 * On win32, when `configCli --version` fails but the driver supplies a
 * `wslProbeWrapper`, the wrapped command is probed; a hit means the CLI
 * lives inside WSL. When that also fails and the driver supplies a
 * `wslResolveCli`, its resolved spelling is probed last. The resolved
 * `{ cli, version }` tells callers which command to spawn until the next
 * rescan. A `null` return means nothing answered. `probe` is injectable so
 * the fallback order is unit-testable.
 */
export async function probeCliVersion(
  configCli: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  wslProbeWrapper: ((cli: string) => string | null) | undefined,
  probe: (target: string, probeEnv: NodeJS.ProcessEnv) => Promise<string | null>,
  wslResolveCli?: (cli: string, probeEnv: NodeJS.ProcessEnv) => Promise<string | null>,
): Promise<{ cli: string; version: string } | null> {
  const version = await probe(configCli, env);
  if (version) return { cli: configCli, version };
  if (platform !== "win32") return null;
  const tried = new Set([configCli]);
  const wrapped = wslProbeWrapper?.(configCli) ?? null;
  if (wrapped && !tried.has(wrapped)) {
    tried.add(wrapped);
    const wrappedVersion = await probe(wrapped, env);
    if (wrappedVersion) return { cli: wrapped, version: wrappedVersion };
  }
  if (!wslResolveCli) return null;
  const resolved = await wslResolveCli(configCli, env);
  if (!resolved || tried.has(resolved)) return null;
  const resolvedVersion = await probe(resolved, env);
  return resolvedVersion ? { cli: resolved, version: resolvedVersion } : null;
}

const INIT_TIMEOUT = 20_000;
class WarmChildBusy extends Error {}
const SIGN_IN_CHANGED = "the sign-in changed while the reply was starting";
// The billing read on a failed turn sits between the user and the error
// chip, so it gets a far shorter leash than the one on a clean turn.
const USAGE_PROBE_TIMEOUT = 5_000;
const SESSION_CONFIG_TIMEOUT = 20_000; // configureSession's per-request default
const NEW_SESSION_TIMEOUT = 30_000;
const LOAD_SESSION_TIMEOUT = 120_000; // history replay on a long thread is slow

function agentCancel(meta: any, engine: string) {
  const category = meta?.cancellationCategory;
  if (category !== "HookDenied") {
    return { message: `${engine} stopped this reply on its own${category ? ` (${category})` : ""}`, stopReason: "agent_cancelled" };
  }
  const context = meta.cancellationContext ?? {};
  const hook = String(context.hook_name ?? "").split(":")[0].split("/").pop() || "?";
  const home = new RegExp(homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const reason = String(context.reason ?? "").replace(home, "~").replace(/\s+/g, " ").trim();
  const short = reason.length > 200 ? `${reason.slice(0, 199)}…` : reason;
  return { message: `${engine} hook failed (${hook})${short ? `: ${short}` : ""}`, stopReason: "hook_denied" };
}

function decodeAcpConfig(defaultCli: string) {
  return (raw: unknown): AcpConfig => {
    const o = (raw ?? {}) as Record<string, unknown>;
    return {
      cli: typeof o.cli === "string" ? o.cli : defaultCli,
      fullAuto: o.fullAuto === true,
      prewarm: o.prewarm === true,
      workspace: typeof o.workspace === "string" ? o.workspace : undefined,
    };
  };
}

export function acpChildEnv(support: AcpSupport, config: AcpConfig, environment: NodeJS.ProcessEnv, extraAllowed: readonly string[] = []) {
  const env: Record<string, string | undefined> = { ...environment };
  for (const key of Object.keys(env)) if (key.startsWith("ORBIT_")) delete env[key];
  applyCredentialAllowlist(env, [...(support.credentialEnv ?? []), ...extraAllowed]);
  support.transformEnv?.(env, config);
  return env;
}

/**
 * ACP JSON-RPC-over-stdio driver. Harness differences (argv, auth, catalog)
 * live in `support`; this is the shared handshake and turn runtime.
 */
export function createAcpDriver(support: AcpSupport): ProviderDriver<AcpConfig> {
  const DRIVER_KIND = support.driverKind;
  const SOURCE = support.nativeSource;
  const decodeConfig = decodeAcpConfig(support.defaultCli);

  return {
    driverKind: DRIVER_KIND,
    metadata: {
      displayName: support.displayName,
      supportsMultipleInstances: true,
      access: support.access ?? "subscription",
    },
    install: support.install,
    models: support.models,
    decodeConfig,
    defaultConfig: () => decodeConfig({}),

    async create(input: DriverCreateInput<AcpConfig>): Promise<ProviderInstance> {
      const { instanceId, config } = input;
      // win32 WSL auto-detect: when the bare CLI probe fails but the wrapped
      // one answers, remember the winner for later spawns until a rescan.
      // A later bare success clears it, so a native install always wins.
      let wslCli: string | null = null;
      const effectiveCli = () => wslCli ?? config.cli;
      const probe = async (target: string, probeEnv: NodeJS.ProcessEnv, onMiss?: (err: Error, cli: string) => void): Promise<string | null> => {
        if (isWslCommand(target) && !await wslProbeAllowed()) return null;
        return new Promise((resolve) => {
          execCli(target, ["--version"], { timeout: SIGN_IN_ANSWER_MS, env: probeEnv }, (err, stdout) => {
            if (err) onMiss?.(err, target);
            resolve(err ? null : stdout.trim());
          });
        });
      };
      const childEnv = (extraAllowed: readonly string[] = []) => {
        const source = { ...process.env, ...input.environment, PATH: augmentedPath() };
        return acpChildEnv(support, config, input.account ? accountLaunch(input.account, DRIVER_KIND, [], source).env : source, extraAllowed);
      };
      const lateAuth = lateSignIn<boolean | undefined>(undefined, (answer) => answer);
      const matchesLogin = (): boolean | undefined => {
        if (!input.account?.identity || !support.accountIdentity) return true;
        const id = support.accountIdentity(childEnv());
        if (id !== undefined) return id === input.account.identity;
        if (lateAuth.pending() || support.isAuthenticated(childEnv(), config) === undefined) return undefined;
        return false;
      };
      let admitted = !input.account || (!input.deferAccountAuth && !!input.account.identity && !!support.accountIdentity && matchesLogin() === true);
      let accountBlocked = false;
      const available = () => admitted && !accountBlocked && matchesLogin() === true;
      let models: ModelCatalog = support.models;
      let disposed = false;
      let catalogChanged: (() => void) | undefined;
      let discovering: Promise<void> | undefined;
      let revision = 0;
      const localModels = () => support.resolveModels?.(childEnv(LOCAL_HOST_KEY_ENVS), config) ?? support.models;
      const publish = (next: ModelCatalog) => {
        if (disposed || !next.options.length || JSON.stringify(next) === JSON.stringify(models)) return;
        models = next;
        catalogChanged?.();
      };
      const refreshModels = async () => {
        try { publish(await localModels()); } catch {}
      };
      // Shared by snapshot() and the pre-spawn path: resolves (and
      // remembers) the WSL fallback, so a first turn that never saw a
      // snapshot still launches the working wrapper. snapshot() always
      // probes fresh and refreshes the memo; turns reuse the memo.
      let cliVersion: string | undefined;
      let cliProbe: Promise<{ cli: string; version: string } | null> | null = null;
      let cliProbeSawWsl = true;
      const usesWsl = support.wslProbeWrapper !== undefined || isWslCommand(config.cli);
      const resolveCli = async (probeEnv: NodeJS.ProcessEnv, onMiss?: (err: Error, cli: string) => void) => {
        const allowWsl = !usesWsl || await wslProbeAllowed();
        const started = probeCliVersion(config.cli, probeEnv, process.platform, support.wslProbeWrapper, (target, env) => probe(target, env, onMiss), allowWsl ? support.wslResolveCli : undefined).then(
          (probed) => {
            // Side-effect, not a pure read: steers effectiveCli() for all
            // later spawns until the next rescan clears or replaces it.
            cliVersion = probed?.version;
            wslCli = probed && probed.cli !== config.cli ? probed.cli : null;
            return probed;
          },
        );
        cliProbe = started;
        cliProbeSawWsl = allowWsl;
        return started;
      };
      // A miss recorded while the WSL gate was shut is not "not installed":
      // re-probe once the caller is allowed to start WSL.
      const ensureCli = async (probeEnv: NodeJS.ProcessEnv): Promise<{ cli: string; version: string } | null> => {
        const pending = cliProbe;
        if (!pending) return resolveCli(probeEnv);
        if (cliProbeSawWsl || !await wslProbeAllowed()) return pending;
        return (await pending) ?? resolveCli(probeEnv);
      };

      await refreshModels();
      const discover = support.discoverModels;
      const modelIdentity = () => {
        if (!discover) return;
        const login = support.warmSessionIdentity?.(childEnv());
        return login ? createHash("sha256").update(JSON.stringify([DRIVER_KIND, instanceId, login])).digest("hex") : null;
      };
      let owner = modelIdentity();
      let local = models;
      if (owner && input.cachedModels?.key === owner && support.restoreModels) models = support.restoreModels(local, input.cachedModels.models);
      const refreshLive = (initial?: ModelCatalog) => {
        if (!discover || disposed || !input.enabled) return Promise.resolve();
        const account = modelIdentity();
        if (owner !== account) {
          owner = account;
          discovering = undefined;
          publish(local);
        }
        if (discovering) return discovering;
        const started = ++revision;
        const pending = (async () => {
          const next = initial ?? await localModels();
          if (started !== revision) return;
          const catalog = await discover(childEnv(), effectiveCli(), next);
          if (started !== revision || account !== modelIdentity()) return;
          local = next;
          publish(catalog ?? support.restoreModels?.(local, models) ?? local);
        })().catch(() => {}).finally(() => { if (discovering === pending) discovering = undefined; });
        discovering = pending;
        return pending;
      };
      // Startup and sends await modelsReady. Optional subscription models arrive independently.
      if (discover && input.enabled) void Promise.resolve(input.deferCatalog).catch(() => {}).then(() => refreshLive(local));
      const text = support.text?.({ version: () => cliVersion ?? (async () => (await ensureCli(childEnv()))?.version), cli: async () => effectiveCli(), env: () => childEnv() });
      const listeners = new Set<RuntimeEventListener>();
      type SteerResult = { taken: boolean; afterReply?: boolean };
      interface Turn {
        stop: () => void;
        steer: (text: string, approval?: "ask" | "auto", read?: () => void) => Promise<SteerResult>;
        interrupt: () => void;
        end?: () => void;
        turnId: string;
        asks: Map<string, (behavior: string, source?: "user" | "timeout" | "system") => string | null>;
      }
      const active = new Map<string, Turn>();
      const systemHeld = systemLedger(true, instanceId, { anchored: true });
      const billingStops = new Set<() => void>();
      const billing = billingThrottle();
      const pool = support.warmPool ?? sharedWarmPool;
      const incarnation = input.incarnation ?? newId();
      const keyFor = (threadId: string) => ({ engine: DRIVER_KIND, instanceId, threadId });
      let lastCapture: Captured | null = null;
      const generationNow = () => input.account?.generation ?? pool.generation(keyFor(""));
      const capture = (): Captured => (lastCapture = {
        generation: generationNow(),
        incarnation,
        identity: support.warmSessionIdentity?.(childEnv()) ?? "",
      });
      type WarmEntry = {
        connection: ReturnType<typeof acpConnection>;
        lease?: Lease;
        ready: Promise<void>;
        init: any;
        sessionId: string | null;
        model: string | null;
        session: WarmSession;
        loaded: boolean;
        resumeFailed: boolean;
        detached?: boolean;
        onPromptWrite?: () => void;
        setupStarted?: boolean;
        closing?: Promise<void>;
        // This process delivered the system text its session holds, so a
        // change can travel as changed lines. A load proves no such thing.
        delivered?: boolean;
      };
      const entries = new WeakMap<Lease, WarmEntry>();
      const preparing = new Set<Promise<void>>();
      const borrowedHandshakes = new Set<string>();
      const alive = (entry: WarmEntry) => entry.connection.healthy
        && entry.connection.child.signalCode == null && !entry.connection.child.stdout.destroyed
        && !entry.connection.child.stdout.readableEnded;
      const close = (entry: WarmEntry): Promise<void> => {
        if (entry.detached) return Promise.resolve();
        if (entry.closing) return entry.closing;
        const child = entry.connection.child;
        if (child.exitCode !== null || child.signalCode != null) return Promise.resolve();
        entry.closing = new Promise<void>((resolve) => child.once("close", () => resolve()));
        entry.connection.rejectPending("warm child closed");
        killCliTree(child);
        return entry.closing;
      };
      const attach = (entry: WarmEntry, lease: Lease) => {
        entry.lease = lease;
        entries.set(lease, entry);
        lease.attach({
          get session() { return entry.session; },
          alive: () => alive(entry),
          close: () => close(entry),
        });
      };
      const release = (entry: WarmEntry, reason: string) => {
        if (entry.lease) entry.lease.release(reason);
        else void close(entry);
      };
      const wait = <T,>(promise: Promise<T>, signal: AbortSignal, check: () => void): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
          const abort = () => reject(new Error("warm setup cancelled"));
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          promise.then((value) => {
            try { check(); resolve(value); } catch (error) { reject(error); }
          }, reject).finally(() => signal.removeEventListener("abort", abort));
        });
      };

      const emit = (event: RuntimeEvent) => {
        finishNative(event);
        for (const l of [...listeners]) l(event);
      };
      const base = (threadId: string, turnId: string) => ({
        eventId: newEventId(),
        provider: DRIVER_KIND,
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
      });

      // ACP session mcpServers: stdio is the baseline every ACP agent
      // supports (mcpCapabilities.http/.sse only add EXTRA transports), so
      // an injected stdio proxy — e.g. the peer-agent comms tool — attaches
      // fine here. env is the ACP {name,value}[] shape.
      const acpMcpServers = (turn: SendTurnInput) => {
        const servers: AcpMcpServer[] = [];
        const acpEnv = (env: Record<string, string>) =>
          Object.entries(env).map(([name, value]) => ({ name, value: String(value) }));
        // Off by default: Grok already searches MCP tools itself; ORBIT_WINK_TOOL_CATALOG=1 opts in
        const agents = turn.integrations?.agents && experimentalAgents(turn.integrations.agents);
        if (agents) {
          servers.push({ name: "agents", command: agents.command, args: agents.args, env: acpEnv(agents.env) });
        }
        const composio = turn.integrations?.composio;
        if (composio) {
          servers.push({
            name: "composio",
            command: composio.command,
            args: composio.args,
            env: acpEnv(composio.env),
          });
        }
        const browser = turn.integrations?.browser;
        if (browser) {
          servers.push({ name: "browser", command: browser.command, args: browser.args, env: acpEnv(browser.env) });
        }
        const terminal = turn.integrations?.terminal;
        if (terminal) {
          servers.push({ name: "terminal", command: terminal.command, args: terminal.args, env: acpEnv(terminal.env) });
        }
        const phone = turn.integrations?.phone;
        if (phone) {
          servers.push({ name: "phone", command: phone.command, args: phone.args, env: acpEnv(phone.env) });
        }
        // The bot's computer, mounted exactly like the Claude driver does.
        // Cloud boxes use the REST adapter; host and sandbox Cua connections
        // expose Cua Driver's official MCP server directly.
        const computer = turn.integrations?.computer;
        if (computer) {
          servers.push({
            name: "computer",
            command: process.execPath,
            args: [COMPUTER_PROXY_PATH],
            env: acpEnv({ ELECTRON_RUN_AS_NODE: "1", ...computerProxyEnv(computer) }),
          });
        } else if (turn.integrations?.localComputer) {
          const local = turn.integrations.localComputer;
          servers.push({
            name: "computer",
            command: local.command,
            args: local.args,
            env: acpEnv(local.env ?? {}),
          });
        }
        return servers;
      };

      const context = (turn: SendTurnInput, captured: Captured) => {
        const cwd = turn.cwd ?? config.workspace ?? homedir();
        const env = childEnv(LOCAL_HOST_KEY_ENVS);
        const resolvedModel = support.resolveTurnModel?.(turn.model, env, config);
        const allowed = new Set(support.credentialEnv ?? []);
        for (const key of LOCAL_HOST_KEY_ENVS) if (!allowed.has(key)) delete env[key];
        const cliTurn = resolvedModel !== undefined && resolvedModel !== turn.model ? { ...turn, model: resolvedModel } : turn;
        const paths = support.wslPathTranslation === true
          ? wslSessionPaths(cwd, acpMcpServers(turn)) : { cwd, servers: acpMcpServers(turn) };
        const eligibility: WarmEligibilityInput = {
          identity: captured.identity, generation: captured.generation, threadId: turn.threadId,
          cli: effectiveCli(), argsKey: support.spawnArgs(config, cliTurn).join("\0"), cwd, sessionCwd: paths.cwd,
          model: cliTurn.model, effort: cliTurn.effort, approval: turn.approval,
          fullAuto: config.fullAuto === true, toolsKey: warmToolsKey(turn.integrations),
        };
        return { cwd, env, cliTurn, paths, eligibility };
      };
      const spawnEntry = (turn: SendTurnInput, env: NodeJS.ProcessEnv, cwd: string, lease?: Lease): WarmEntry => {
        let entry!: WarmEntry;
        if (input.account) shareUserSetup(DRIVER_KIND, input.account, baseAccount(input.account.of, DRIVER_KIND, { ...process.env, ...input.environment }).home);
        const connection = acpConnection(spawnCli(effectiveCli(), support.spawnArgs(config, turn), {
          cwd, env, stdio: ["pipe", "pipe", "pipe"],
        }), (dir, msg: any) => {
          appendNative(turn.threadId, { dir, source: SOURCE, msg });
          if (dir === "out" && msg.method === "session/prompt") entry.onPromptWrite?.();
          // Seen whichever handler is installed: a compacted session no
          // longer holds the text this process delivered.
          if (dir === "in" && entry.sessionId && support.compacted?.(msg) && msg.params?._meta?.isReplay !== true) {
            systemHeld.forget(entry.sessionId);
          }
        });
        entry = { connection, ready: Promise.resolve(), init: null, sessionId: null,
          model: null, session: { kind: "argv" }, loaded: false, resumeFailed: false };
        connection.onRequest = (msg) => connection.send({ jsonrpc: "2.0", id: msg.id,
          error: { code: -32600, message: "no active turn" } });
        connection.child.stdout.once("end", () => release(entry, "stdout closed"));
        connection.onError = () => release(entry, "transport error");
        connection.onClose = () => entry.lease?.release("process closed");
        if (lease) attach(entry, lease);
        return entry;
      };
      const setup = async (entry: WarmEntry, turn: SendTurnInput, paths: { cwd: string; servers: AcpMcpServer[] },
        signal: AbortSignal, check: () => void, handshakeOnly = false,
        skipAuth = skipSubscriptionAuthForLocalInject(turn.model)) => {
        const request = async (method: string, params: unknown, timeoutMs = SESSION_CONFIG_TIMEOUT) => {
          check();
          return wait(entry.connection.request(method, params, timeoutMs), signal, check);
        };
        if (!entry.init) {
          entry.init = await request("initialize", {
            protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          }, INIT_TIMEOUT);
          check();
          if (typeof entry.init?.agentInfo?.version === "string") cliVersion = entry.init.agentInfo.version;
          const methods: Array<{ id?: string }> = Array.isArray(entry.init?.authMethods) ? entry.init.authMethods : [];
          const methodId = support.pickAuthMethod(methods);
          if (!skipAuth) {
            if (methodId) {
              try { await request("authenticate", { methodId }, INIT_TIMEOUT); }
              catch { check(); if (support.authFailure === "fail") throw new SignInRequired(support.loginNote); }
              check();
            } else if (support.authFailure === "fail") throw new SignInRequired(support.loginNote);
            if (support.sessionModels && entry.init?._meta?.modelState) {
              const account = modelIdentity();
              const base = account === owner ? models : local;
              owner = account;
              publish(support.sessionModels(base, entry.init._meta.modelState));
              revision++;
            }
          }
        }
        if (handshakeOnly || entry.sessionId) return;
        let sessionResult: any = null;
        const cursor = typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
        if (cursor) {
          try {
            sessionResult = await request("session/load", { sessionId: cursor, cwd: paths.cwd, mcpServers: paths.servers }, LOAD_SESSION_TIMEOUT);
            check();
            entry.sessionId = cursor;
            entry.loaded = true;
          } catch { check(); entry.resumeFailed = true; }
        }
        if (!entry.sessionId) {
          sessionResult = await request("session/new", { cwd: paths.cwd, mcpServers: paths.servers }, NEW_SESSION_TIMEOUT);
          check();
          entry.sessionId = typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : null;
          if (!entry.sessionId) throw new Error("session/new returned no sessionId");
        }
        entry.session = entry.loaded ? { kind: "loaded", id: entry.sessionId } : { kind: "fresh" };
        if (support.selectModel) {
          const { configId } = support.selectModel;
          const currentOf = (r: any) => (Array.isArray(r?.configOptions) ? r.configOptions : [])
            .find((o: any) => o?.id === configId)?.currentValue ?? null;
          entry.model = currentOf(sessionResult);
          if (turn.model && turn.model !== entry.model) {
            entry.model = currentOf(await request("session/set_config_option", {
              sessionId: entry.sessionId, configId, value: turn.model,
            }, INIT_TIMEOUT));
            check();
            if (entry.model !== turn.model) throw new Error(
              `${DRIVER_KIND} did not switch to ${turn.model} (still ${entry.model ?? "unknown"})`);
          }
        }
        if (support.configureSession) {
          await support.configureSession({ request, sessionId: entry.sessionId, config, turn, sessionResult, modelState: entry.init?._meta?.modelState });
          check();
          if (!entry.model && turn.model) entry.model = turn.model;
        }
      };
      const prepare = (shape?: PrepareTurn): Promise<void> => {
        if (!input.enabled || disposed || (shape ? active.has(shape.threadId) : active.size > 0)) return Promise.resolve();
        if (shape?.integrations?.localComputer?.scope === "local-computer" && config.fullAuto) return Promise.resolve();
        const captured = capture();
        if (shape && (!captured.identity || shape.captured.generation !== captured.generation
          || shape.captured.identity !== captured.identity
          || shape.captured.incarnation !== captured.incarnation)) return Promise.resolve();
        const turn: SendTurnInput = { ...(shape ?? { threadId: "__prewarm__" }), text: "" };
        const ctx = context(turn, captured);
        const fingerprint = warmFingerprint(ctx.eligibility);
        const lease = pool.reserve(keyFor(turn.threadId), fingerprint, captured, shape ? "speculative" : "handshake");
        if (typeof lease === "string") return Promise.resolve();
        const existing = entries.get(lease);
        if (existing) return existing.ready.catch(() => { lease.release("prepare failed"); });
        const epoch = pool.generation(lease.key);
        const check = (entry?: WarmEntry) => {
          const current = capture();
          if (disposed || lease.signal.aborted || epoch !== pool.generation(lease.key)
            || current.generation !== captured.generation || current.identity !== captured.identity
            || current.incarnation !== captured.incarnation
            || warmFingerprint(context(turn, current).eligibility) !== fingerprint || (entry && !alive(entry))) {
            throw new Error("warm setup invalidated");
          }
        };
        // Publish the promise before the first await so simultaneous prepares join it.
        const holder = {} as WarmEntry;
        entries.set(lease, holder);
        const pending = (async () => {
          let entry: WarmEntry | undefined;
          try {
            await wait(ensureCli(ctx.env), lease.signal, () => check());
            if (support.requireAuthenticationBeforeSpawn && !skipSubscriptionAuthForLocalInject(turn.model)) {
              const authenticated = await wait(Promise.resolve(support.isAuthenticated(ctx.env, config)), lease.signal, () => check());
              if (authenticated === false) throw new SignInRequired(support.loginNote);
            }
            check();
            entry = spawnEntry(ctx.cliTurn, ctx.env, ctx.cwd, lease);
            if (!shape) setCliPriority(entry.connection.child, "low");
            entry.ready = holder.ready;
            await setup(entry, ctx.cliTurn, ctx.paths, lease.signal, () => check(entry), !shape,
              skipSubscriptionAuthForLocalInject(turn.model));
            check(entry);
            if (shape) {
              try { await wait(entry.connection.request("ping", {}, 1000), lease.signal, () => check(entry)); }
              catch (error) { check(entry); if ((error as { code?: number }).code !== -32601) throw error; }
              check(entry);
            }
            lease.ready();
          } catch (error) {
            const current = capture();
            const retryCli = !entry && !disposed && !lease.signal.aborted
              && epoch === pool.generation(lease.key) && current.identity === captured.identity
              && current.generation === captured.generation && ctx.eligibility.cli !== effectiveCli();
            lease.release("prepare failed");
            if (retryCli) { await prepare(shape); return; }
            throw error;
          }
        })();
        holder.ready = pending;
        preparing.add(pending);
        void pending.catch(() => {}).finally(() => preparing.delete(pending));
        return pending.catch(() => {});
      };
      if (input.enabled && config.prewarm === true) void prepare();

      const sendTurn = async (turn: SendTurnInput) => {
        const { threadId } = turn;
        if (disposed) throw new Error("provider disposed");
        if (active.has(threadId)) throw new Error("a turn is already running on this thread");
        const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
        if (controlsHost && config.fullAuto) {
          throw new Error("local computer control requires interactive provider approvals");
        }
        if (!available()) throw new Error(`Sign in to this ${support.displayName} account before starting a turn`);
        const turnId = newId();
        const captured = capture();
        const epoch = pool.generation(keyFor(threadId));
        const controller = new AbortController();
        let interrupted = false;
        const onStop = (stop: () => void) => () => {
          interrupted = true;
          stop();
        };
        let canceledBeforePrompt = false;
        const cancelSetup = () => { canceledBeforePrompt = true; controller.abort(); };
        // The sign-in moving under a starting turn says so: a quiet cancel reads as a Stop nobody pressed.
        const signInMoved = () => !disposed && (epoch !== pool.generation(keyFor(threadId)) || capture().identity !== captured.identity);
        const setupEnded = () => {
          const moved = !interrupted && signInMoved();
          if (moved) emit({ ...base(threadId, turnId), type: "runtime.error", message: SIGN_IN_CHANGED });
          emit({ ...base(threadId, turnId), type: "turn.completed", ok: !moved && !interrupted, stopReason: moved ? "sign_in_changed" : interrupted ? "interrupted" : "cancelled", cost: null });
        };
        const cwd = turn.cwd ?? config.workspace ?? homedir();
        let env = childEnv(LOCAL_HOST_KEY_ENVS);
        const spawnArgs = support.spawnArgs(config, turn);
        const turnTimer = startTurnTimer({
          threadId,
          engine: DRIVER_KIND,
          model: turn.model,
          effort: turn.effort ?? null,
          systemPromptChars: typeof turn.system === "string" ? turn.system.length : 0,
          argsLength: spawnArgs.join(" ").length,
        });
        turnTimer.mark("dispatch");
        // Own the thread before any auth, CLI probe or pool adoption can await.
        active.set(threadId, { stop: cancelSetup, steer: async () => ({ taken: false }), interrupt: onStop(cancelSetup), turnId, asks: new Map() });
        let preludeReady = false;
        const checkCaptured = () => {
          const current = capture();
          if (disposed || controller.signal.aborted || epoch !== pool.generation(keyFor(threadId))
            || current.generation !== captured.generation || current.identity !== captured.identity
            || current.incarnation !== captured.incarnation) throw new Error("turn setup cancelled");
        };
        const prelude = await (async () => {
          try {
            if (
              support.requireAuthenticationBeforeSpawn
              && !skipSubscriptionAuthForLocalInject(turn.model)
              && await wait(Promise.resolve(withWslProbeReason("turn", () => support.isAuthenticated(env, config))),
                controller.signal, checkCaptured) === false
            ) {
              emit({ ...base(threadId, turnId), type: "turn.started" });
              emit({ ...base(threadId, turnId), type: "runtime.error", message: support.loginNote, setup: true });
              turnTimer.mark("turnDone");
              turnTimer.finish();
              emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "auth_required", cost: null });
              return { early: true as const };
            }
            const ctx = context(turn, captured);
            const cliReady = await wait(withWslProbeReason("turn", () => ensureCli(env)), controller.signal, checkCaptured);
            ctx.eligibility.cli = effectiveCli();
            if (!cliReady && support.wslProbeWrapper && !await wslProbeAllowed("turn")) {
              emit({ ...base(threadId, turnId), type: "turn.started" });
              emit({ ...base(threadId, turnId), type: "runtime.error", message: wslBlockedReason(support.displayName), setup: true });
              turnTimer.mark("turnDone");
              turnTimer.finish();
              emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "unavailable", cost: null });
              return { early: true as const };
            }
            turnTimer.mark("cliProbed");
            preludeReady = true;
            return { early: false as const, ...ctx };
          } catch (error) {
            if (!disposed && !controller.signal.aborted && epoch === pool.generation(keyFor(threadId))
              && capture().identity === captured.identity) throw error;
            emit({ ...base(threadId, turnId), type: "turn.started" });
            turnTimer.finish();
            setupEnded();
            return { early: true as const };
          } finally {
            if (!preludeReady && active.get(threadId)?.turnId === turnId) active.delete(threadId);
          }
        })();
        if (prelude.early) return { turnId };
        env = prelude.env;
        const { cliTurn, paths, eligibility: builtEligibility } = prelude;
        const eligibility = captured.identity && !skipSubscriptionAuthForLocalInject(turn.model) ? builtEligibility : null;
        const fingerprint = warmFingerprint(builtEligibility);
        const check = (entry?: WarmEntry) => {
          const current = capture();
          if (disposed || canceledBeforePrompt || controller.signal.aborted
            || active.get(threadId)?.turnId !== turnId || epoch !== pool.generation(keyFor(threadId))
            || current.generation !== captured.generation || current.identity !== captured.identity
            || current.incarnation !== captured.incarnation
            || warmFingerprint(context(turn, current).eligibility) !== fingerprint
            || (entry && (!alive(entry) || entry.lease?.signal.aborted))) throw new Error("turn setup cancelled");
        };
        let entry: WarmEntry | undefined;
        let cold: WarmEntry | undefined;
        let borrowed: Lease | undefined;
        const cancel = () => {
          cancelSetup();
          borrowed?.release("turn cancelled");
          if (cold) release(cold, "turn cancelled");
          if (entry && entry !== cold) release(entry, "turn cancelled");
        };
        let borrowedSignal: AbortSignal | undefined;
        const onBorrowedAbort = () => {
          const current = capture();
          if (epoch !== pool.generation(keyFor(threadId)) || current.generation !== captured.generation
            || current.identity !== captured.identity) cancel();
        };
        const unlisten = () => borrowedSignal?.removeEventListener("abort", onBorrowedAbort);
        active.set(threadId, { stop: cancel, steer: async () => ({ taken: false }), interrupt: onStop(cancel), turnId, asks: new Map() });
        let started = false;
        let spawning = false;
        let reused = false;
        let handshakeReuse = false;
        try {
          check();
          let take = pool.take(keyFor(threadId), fingerprint, captured, turn.resumeCursor);
          if (take === "miss" && borrowedHandshakes.size === 0) {
            const handshakeFingerprint = warmFingerprint({ ...builtEligibility, threadId: "__prewarm__" });
            take = pool.take(keyFor("__prewarm__"), handshakeFingerprint, captured, turn.resumeCursor);
            if (typeof take !== "string") borrowedHandshakes.add(threadId);
          }
          if (take === "busy") throw new WarmChildBusy("a warm child is already in use on this thread");
          borrowed = typeof take === "string" ? undefined : "hit" in take ? take.hit : take.pending;
          emit({ ...base(threadId, turnId), type: "turn.started" });
          started = true;
          check();
          borrowedSignal = borrowed?.signal;
          borrowedSignal?.addEventListener("abort", onBorrowedAbort, { once: true });
          if (typeof take === "string" || "pending" in take || !entries.get(take.hit)?.sessionId) {
            emit({ ...base(threadId, turnId), type: "turn.stage", stage: "setup" });
          }
          const spawnCold = () => {
            spawning = true;
            cold = spawnEntry(cliTurn, env, cwd);
            spawning = false;
            return cold;
          };
          if (typeof take !== "string" && "hit" in take) {
            entry = entries.get(take.hit);
            if (entry && !alive(entry)) {
              release(entry, "warm child closed");
              entry = undefined;
              borrowed = undefined;
              emit({ ...base(threadId, turnId), type: "turn.stage", stage: "setup" });
            }
          } else if (typeof take !== "string") {
            const lease = take.pending;
            if (os.totalmem() < 8 * 1024 ** 3 || os.cpus().length <= 4) {
              lease.release("smaller PC cold setup");
              borrowed = undefined;
            } else {
              const racer = spawnCold();
              const candidate = entries.get(lease);
              const pending = candidate?.ready.then(() => {
                const prepared = entries.get(lease);
                if (!prepared) throw new Error("warm child missing");
                check(prepared);
                if (!canServeTurn(prepared.session, turn.resumeCursor)) throw new Error("warm session cursor changed");
                return prepared;
              });
              racer.setupStarted = true;
              racer.ready = setup(racer, cliTurn, paths, controller.signal, () => check(racer), false,
                skipSubscriptionAuthForLocalInject(turn.model));
              const coldReady = racer.ready.then(() => { check(racer); return racer; });
              const race = Promise.any([pending ?? Promise.reject(new Error("warm child missing")), coldReady])
                .catch(() => { check(); return racer; });
              entry = await wait(race, controller.signal, () => check());
              check(entry);
              if (entry === racer) { lease.release("cold setup won"); borrowed = undefined; }
              else release(racer, "warm setup won");
            }
          }
          check();
          entry ??= spawnCold();
          setCliPriority(entry.connection.child, "normal");
          reused = !!entry.sessionId;
          handshakeReuse = !reused && !!entry.init;
          check(entry);
        } catch (error) {
          unlisten();
          const cancelled = disposed || controller.signal.aborted || epoch !== pool.generation(keyFor(threadId))
            || capture().identity !== captured.identity;
          cancel();
          borrowedHandshakes.delete(threadId);
          if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
          if (!started) {
            if (error instanceof WarmChildBusy) throw error;
            emit({ ...base(threadId, turnId), type: "turn.started" });
          }
          turnTimer.finish();
          if (!cancelled && spawning) {
            emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(error instanceof Error ? error : new Error(String(error)), effectiveCli(), cwd) });
            emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "spawn_error", cost: null });
          } else if (!cancelled) throw error;
          else setupEnded();
          return { turnId };
        }
        turnTimer.mark("spawnOrReuse");
        turnTimer.setMeta({ reusedSession: reused, reusedHandshake: handshakeReuse });
        const connection = entry.connection;
        const child = connection.child;

        // promptAccepted: the agent answered this prompt, so its session holds it
        const state = { settled: false, promptSent: false, promptAccepted: false, text: "" };
        let promptReport: { prompt: { first: number; last: number }; contextWindow?: number } | undefined;
        const toolCalls = new Map<string, z.infer<typeof toolCallSchema>>();
        const interjections = new Set<string>();
        const interjectionWaiters = new Map<string, (delivered: boolean) => void>();
        // Steer prompts Grok has not answered. If the running prompt ends
        // first, Grok runs each one as its own prompt inside this turn.
        const queuedSteers = new Map<Promise<any>, () => void>();
        // Set while a steer runs as its own prompt: its first output shows Grok read it.
        let ownPrompt: (() => void) | undefined;
        const asks = new Map<string, (behavior: string, source?: "user" | "timeout" | "system") => string | null>();
        let sessionId: string | null = entry.sessionId;
        let selectedModel: string | null = entry.model;
        let interruptTimer: ReturnType<typeof setTimeout> | null = null;
        let askCancelled = false;
        // no_reply_needed asked for this cancel: it settles as a clean finish
        let quietEnd = false;
        const quietToolIds = new Set<string>();
        let quietToolDone = false;
        // the system text this turn's prompt carried, and whether the agent
        // compacted its context while the prompt ran
        let systemSent: string | null = null;
        let compacted = false;
        const { send, request } = connection;
        const stop = () => {
          canceledBeforePrompt = true;
          controller.abort();
          release(entry, "turn stopped");
        };

        const steer = (text: string, approval?: "ask" | "auto", read?: () => void): Promise<SteerResult> => {
          if ((approval === "ask" && turn.approval === "auto") || !support.grokInterjections || !state.promptSent || state.settled || interruptTimer || asks.size || !sessionId) {
            return Promise.resolve({ taken: false });
          }
          return new Promise<SteerResult>((resolve) => {
            const reply = request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
            const taken = () => {
              resolve({ taken: true, afterReply: true });
              // Tool output can flush the answer before the next promise callback.
              read?.();
            };
            queuedSteers.set(reply, taken);
            reply.then(
              (result) => {
                queuedSteers.delete(reply);
                const promptId = result?._meta?.promptId;
                if (result?.stopReason === "end_turn" || result?.stopReason === "refusal") {
                  if (ownPrompt === taken) return taken();
                  return resolve({ taken: true });
                }
                if (interjections.delete(promptId)) return resolve({ taken: true });
                if (!promptId) return resolve({ taken: false });
                // The result can beat its interjection notification.
                let timer: ReturnType<typeof setTimeout> | undefined;
                const finish = (delivered: boolean) => {
                  clearTimeout(timer);
                  interjectionWaiters.delete(promptId);
                  resolve({ taken: delivered });
                };
                interjectionWaiters.set(promptId, finish);
                timer = setTimeout(() => finish(false), 1_000);
                timer.unref?.();
              },
              () => {
                queuedSteers.delete(reply);
                resolve({ taken: false });
              },
            );
          });
        };

        /** Emit buffered assistant text as its own item, then clear it. */
        const flushAssistantText = (last = false) => {
          const text = state.text;
          state.text = "";
          if (!text.trim()) return;
          emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text, ...(last && { last }) });
        };

        const settle = (ok: boolean, stopReason: string | null, readBilling = false) => {
          if (state.settled) return;
          state.settled = true;
          if (quietEnd && ok) stopReason = null;
          if (sessionId && compacted) systemHeld.forget(sessionId);
          else if (sessionId && systemSent && state.promptAccepted) {
            systemHeld.record(sessionId, systemSent);
            entry.delivered = true;
          } else if (sessionId) systemHeld.keep(sessionId);
          if (interruptTimer) clearTimeout(interruptTimer);
          for (const finish of [...asks.values()]) finish("cancel", "system");
          for (const finish of interjectionWaiters.values()) finish(false);
          connection.rejectPending("turn settled");
          // Drop turn-scoped handlers so late untagged session/update chunks
          // cannot attach after completion. Untagged same-session chunks that
          // arrive after the next turn arms promptSent cannot be distinguished
          // from that turn's chunks — ACP gives no Orbit turnId on the wire.
          connection.onNotification = () => {};
          // askPermission-shaped cancel is only valid for session/request_permission;
          // other methods get a JSON-RPC error so the CLI does not mis-parse the result.
          connection.onRequest = (msg) => {
            if (msg.method === "session/request_permission") {
              send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } });
              return;
            }
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "no active turn" } });
          };
          connection.onError = () => release(entry, "transport error");
          entry.onPromptWrite = undefined;
          const finish = () => {
            unlisten();
            billingStops.delete(stop);
            borrowedHandshakes.delete(threadId);
            const current = capture();
            const keep = !turn.webhook && eligibility && ok && stopReason === null && sessionId && alive(entry)
              && !disposed && !interruptTimer && !canceledBeforePrompt && !controller.signal.aborted
              && epoch === pool.generation(keyFor(threadId)) && current.generation === captured.generation
              && current.identity === captured.identity;
            if (keep && sessionId) {
              entry.sessionId = sessionId;
              entry.resumeFailed = false;
              entry.model = selectedModel;
              entry.session = { kind: "loaded", id: sessionId };
              // A legacy handshake moves to the real thread's key after billing.
              if (entry.lease?.key.threadId === "__prewarm__") {
                entry.detached = true;
                entry.lease.release("handshake adopted");
                entry.detached = false;
                entry.lease = undefined;
              }
              if (!entry.lease) {
                const offered = pool.reserve(keyFor(threadId), fingerprint, captured, "speculative");
                if (typeof offered !== "string") {
                  attach(entry, offered);
                  offered.ready();
                  pool.take(keyFor(threadId), fingerprint, captured, sessionId);
                }
              }
              entry.lease?.ready();
              if (!entry.lease || !pool.offer(entry.lease)) release(entry, "offer refused");
            } else release(entry, "turn finished");
            if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
            flushAssistantText(ok && !interrupted);
            turnTimer.mark("turnDone");
            turnTimer.finish();
            emit({ ...base(threadId, turnId), type: "turn.completed", ok: ok && !interrupted,
              stopReason: interrupted ? "interrupted" : canceledBeforePrompt ? "cancelled" : stopReason, cost: null,
              ...(state.promptAccepted ? { promptAccepted: true } : {}), ...promptReport });
          };
          const claim = readBilling && support.billingMethod ? billing.take(`${captured.generation}:${captured.identity}`) : null;
          if (claim && support.billingMethod) {
            billingStops.add(stop);
            void request(support.billingMethod, {}, INIT_TIMEOUT).then((result) => {
              const windows = grokRateLimitWindows(result);
              if (windows.length > 0) emit({ ...base(threadId, turnId), type: "account.rate-limits.updated", windows });
            }).catch(() => claim.release()).then(finish);
          } else finish();
        };

        // Whether this turn could have spent a subscription window at all.
        // A local inject talks to a loopback endpoint on someone else's key.
        const billsSubscription = support.rateLimits === true && !skipSubscriptionAuthForLocalInject(turn.model);

        /** A rejection that names nothing still leaves the account's own
         *  numbers to read — and a failed turn is the one path that never
         *  read them, because settle() only bills a turn that finished.
         *
         *  Two turns are skipped. A `host::model` one never touched the
         *  subscription, so billing would explain a loopback failure with the
         *  wrong account; and anything that failed before the prompt went out
         *  — session setup, model pinning — has its own actionable message
         *  that a spent window must not be allowed to overwrite. */
        const probeUsageLimit = async (): Promise<{ resetsAt: number | null } | null> => {
          if (!support.billingMethod || !state.promptSent || !billsSubscription) return null;
          if (child.exitCode !== null || child.killed) return null;
          try {
            const windows = grokRateLimitWindows(await request(support.billingMethod, {}, USAGE_PROBE_TIMEOUT));
            if (windows.length > 0) {
              emit({ ...base(threadId, turnId), type: "account.rate-limits.updated", windows });
            }
            const spent = exhaustedWindow(windows);
            return spent ? { resetsAt: spent.resetsAt } : null;
          } catch {
            return null;
          }
        };

        // server→client permission request → canonical request.opened
        const handleServerRequest = (msg: any) => {
          if (msg.method !== "session/request_permission") {
            // never leave an unknown server request hanging — the agent blocks
            return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
          }
          const params = msg.params ?? {};
          flushAssistantText();
          const options: Array<{ optionId?: string; kind?: string }> = Array.isArray(params.options) ? params.options : [];
          // exact `_once`, never a prefix match: agents advertise `<want>_always`
          // in any order, and that grant lives inside the provider CLI, where
          // this app never recorded it and cannot revoke it
          const optionFor = (want: "allow" | "reject") =>
            options.find((o) => o.kind === `${want}_once` && typeof o.optionId === "string")?.optionId ?? null;
          const cancelled = () => { askCancelled = true; return { outcome: { outcome: "cancelled" } }; };
          const missing = (want: string) =>
            !interrupted && emit({
              ...base(threadId, turnId),
              type: "runtime.error",
              message: `${DRIVER_KIND} offered no "${want}_once" permission option — cancelling the request instead of guessing`,
            });

          const toolCall = params.toolCall ?? {};
          // a read-only turn approves nothing, whatever the instance's Auto
          if (turn.readOnly) {
            const reject = optionFor("reject");
            if (!reject) missing("reject");
            return send({
              jsonrpc: "2.0",
              id: msg.id,
              result: reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled(),
            });
          }
          if (config.fullAuto) {
            const allow = optionFor("allow");
            if (!allow) missing("allow");
            return send({
              jsonrpc: "2.0",
              id: msg.id,
              result: allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled(),
            });
          }
          const kind = String(toolCall.kind ?? "");
          const tool = kind === "execute" ? "shell" : kind === "edit" ? "edit" : kind || "tool";
          const args = String(toolCall.rawInput?.command ?? (kind === "execute" && typeof toolCall.rawInput === "string" ? toolCall.rawInput : toolCall.title) ?? tool);
          const summary = args.slice(0, 200);
          const requestId = newId();
          const finish = (behavior: string, source: "user" | "timeout" | "system" = "user") => {
            if (!asks.delete(requestId)) return null;
            const want = behavior === "allow" ? "allow" : "reject";
            const optionId = behavior === "cancel" ? null : optionFor(want);
            if (behavior !== "cancel" && !optionId) missing(want);
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: optionId ? { outcome: { outcome: "selected", optionId } } : cancelled(),
            });
            emit({
              ...base(threadId, turnId),
              type: "request.resolved",
              requestId,
              behavior: optionId && behavior === "allow" ? "allow" : "deny",
              source: optionId ? source : "system",
              approvalScope: controlsHost ? "local-computer" : undefined,
            });
            return optionId;
          };
          asks.set(requestId, finish);
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "permission",
            tool,
            summary,
            ...wholeAsk(args),
            inputDigest: inputDigest(toolCall.rawInput ?? args),
            ...(controlsHost && turn.attended ? {} : guardInput(toolCall.rawInput)),
            approvalScope: controlsHost ? "local-computer" : undefined,
          });
        };

        const completeTool = (itemId: string, ok: boolean, call: z.infer<typeof toolCallSchema> | undefined) => {
          const detail = call ? acpToolDetail(call) : undefined;
          toolCalls.delete(itemId);
          if (quietToolIds.delete(itemId) && ok) quietToolDone = true;
          const event: Extract<RuntimeEvent, { type: "item.completed"; itemType: "tool" }> = {
            ...base(threadId, turnId),
            type: "item.completed",
            itemType: "tool",
            itemId,
            ok,
          };
          if (detail) event.detail = detail;
          if (DRIVER_KIND === "grokAgent" && call?.kind === "execute") Object.assign(event, grokShell(call));
          if (!ok) {
            const contentText = (call?.content ?? [])
              .flatMap((block) => block.type === "content" && block.content.type === "text" ? [block.content.text ?? ""] : [])
              .join("\n");
            const rawOut = typeof call?.rawOutput === "string" ? call.rawOutput : "";
            const errorCode = safeToolErrorCode({
              toolName: call?.kind ?? call?.title,
              status: call?.status,
              text: contentText || rawOut,
            });
            if (errorCode) event.errorCode = errorCode;
          }
          if (ok && call?.kind === "edit") {
            const args = toolInputSchema.safeParse(call.rawInput);
            event.writes = [...new Set([...(call.locations ?? []).map(location => location.path), ...(call.content ?? []).flatMap(block => block.type === "diff" ? [block.path] : []), ...(args.success ? Object.values(args.data).filter((path): path is string => path !== undefined) : typeof call.rawInput === "string" ? [call.rawInput] : [])])].slice(0, 32);
          }
          emit(event);
        };

        const handleNotification = (msg: any) => {
          if (support.grokInterjections && msg.method === "_x.ai/session/interjection" && msg.params?.sessionId === sessionId) {
            quietToolDone = false;
            flushAssistantText();
            const waiter = interjectionWaiters.get(msg.params.interjectionId);
            if (waiter) waiter(true);
            else interjections.add(msg.params.interjectionId);
          }
          const p = msg.params ?? {};
          if (
            support.compacted?.(msg)
            && state.promptSent
            && !state.settled
            && p._meta?.isReplay !== true
            && (!p.sessionId || p.sessionId === sessionId)
          ) {
            compacted = true;
          }
          if (
            support.emptyResponseRetry?.(msg)
            && quietToolDone
            && !toolCalls.size
            && !asks.size
            && !interruptTimer
            && !interrupted
            && state.promptSent
            && !state.settled
            && p._meta?.isReplay !== true
            && (!p.sessionId || p.sessionId === sessionId)
          ) {
            end();
            return;
          }
          if (msg.method !== "session/update") return;
          // Evidence-supported gates only: prompt arming, explicit replay flag,
          // and a present sessionId that disagrees. Orbit's turnId is never sent
          // to the provider, so _meta.turnId is not a shared namespace.
          if (state.settled || !state.promptSent || p._meta?.isReplay === true || (p.sessionId && p.sessionId !== sessionId)) return;
          const u = p.update ?? {};
          if (["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(u.sessionUpdate)) {
            state.promptAccepted = true;
            ownPrompt?.();
          }
          switch (u.sessionUpdate) {
            case "agent_message_chunk": {
              const delta = u.content?.text;
              if (typeof delta === "string" && delta) {
                if (delta.trim()) quietToolDone = false;
                state.text += delta;
                turnTimer.mark("firstVisible");
                emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta });
              }
              break;
            }
            case "agent_thought_chunk": {
              const delta = u.content?.text;
              if (typeof delta === "string" && delta) {
                emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta });
              }
              break;
            }
            case "tool_call": {
              flushAssistantText();
              const call = toolCallSchema.safeParse(u);
              if (call.success) toolCalls.set(call.data.toolCallId, call.data);
              const args = String(u.rawInput?.command ?? support.toolTitle?.(u.title, u.rawInput) ?? u.title ?? "tool");
              const title = args.slice(0, 80);
              if (QUIET_TOOL.test(title) && typeof u.toolCallId === "string") quietToolIds.add(u.toolCallId);
              else if (!quietToolIds.size) quietToolDone = false;
              const kind = call.success ? call.data.kind : undefined;
              const verb =
                kind === "execute" ? "Bash"
                : kind === "edit" ? "Edit"
                : kind === "read" ? "Read"
                : kind === "search" ? "Grep"
                : kind === "fetch" ? "WebFetch"
                : undefined;
              const started: Extract<RuntimeEvent, { type: "item.started" }> = {
                ...base(threadId, turnId),
                type: "item.started",
                itemType: "tool",
                itemId: u.toolCallId,
                title,
                inputDigest: inputDigest(u.rawInput ?? args),
              };
              if (verb) started.verb = verb;
              emit(started);
              if (u.status === "completed" || u.status === "failed") completeTool(u.toolCallId, u.status !== "failed", call.success ? call.data : undefined);
              break;
            }
            case "tool_call_update": {
              const parsed = toolCallSchema.safeParse(u);
              const previous = parsed.success ? toolCalls.get(parsed.data.toolCallId) : undefined;
              const call = parsed.success ? {
                ...previous,
                ...parsed.data,
                rawInput: parsed.data.rawInput ?? previous?.rawInput,
                rawOutput: parsed.data.rawOutput ?? previous?.rawOutput,
                locations: parsed.data.locations ?? previous?.locations,
              } : undefined;
              if (call) toolCalls.set(call.toolCallId, call);
              if (u.status === "completed" || u.status === "failed") {
                completeTool(u.toolCallId, u.status !== "failed", call);
              } else {
                emit({
                  ...base(threadId, turnId),
                  type: "item.updated",
                  itemType: "tool",
                  itemId: u.toolCallId,
                  tokens: typeof u.tokens === "number" ? u.tokens : null,
                });
              }
              break;
            }
          }
        };

        connection.onRequest = handleServerRequest;
        connection.onNotification = handleNotification;
        connection.onError = (e) => {
          if (state.settled) return;
          if (interrupted || canceledBeforePrompt) return settle(false, "interrupted");
          emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(e, effectiveCli(), cwd) });
          settle(false, "spawn_error");
        };
        connection.onClose = (code, stderr) => {
          if (state.settled) entry.lease?.release("process closed");
          if (!state.settled) {
            // Stop killed the child before the prompt result: settle quietly.
            if (interrupted || interruptTimer || canceledBeforePrompt) {
              settle(true, "cancelled");
              return;
            }
            emit({ ...base(threadId, turnId), type: "runtime.error", message: `${DRIVER_KIND} exited ${code} before the prompt result${stderr ? `: ${stderr.trim().slice(-300)}` : ""}` });
            settle(false, "exit_before_result");
          }
        };

        const interrupt = () => {
          if (!state.promptSent || state.settled) { stop(); settle(true, "cancelled"); return; }
          if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          else stop();
          // armed once: the grace runs from the FIRST cancel, so pressing
          // Stop again cannot push the settle further out
          if (interruptTimer || state.settled) return;
          interruptTimer = setTimeout(() => settle(true, "cancelled"), 5_000);
          interruptTimer.unref?.();
        };
        const end = () => { quietEnd = true; interrupt(); };
        active.set(threadId, { stop, steer, interrupt: onStop(interrupt), end, turnId, asks });
        if (canceledBeforePrompt || disposed) {
          stop();
          settle(true, "cancelled");
          return { turnId };
        }

        (async () => {
          try {
            if (canceledBeforePrompt) {
              settle(true, "cancelled");
              return;
            }
            const emitSessionStarted = () => {
              if (!entry.sessionId) return;
              emit({ ...base(threadId, turnId), type: "session.started", sessionId: entry.sessionId,
                model: entry.model ?? entry.init?._meta?.modelState?.currentModelId ?? cliTurn.model ?? null });
            };
            try {
              if (entry.setupStarted) await entry.ready;
              else if (!reused) await setup(entry, cliTurn, paths, controller.signal, () => check(entry), false,
                skipSubscriptionAuthForLocalInject(turn.model));
              check(entry);
            } catch (error) {
              emitSessionStarted();
              throw error;
            }
            const init = entry.init;
            const resumeFailed = entry.resumeFailed;
            const loaded = entry.loaded;
            sessionId = entry.sessionId;
            selectedModel = entry.model;
            if (!sessionId) throw new Error("session/new returned no sessionId");
            const activeSessionId = sessionId;
            emitSessionStarted();
            // Handshake + session config done (or warm reuse); CLI ready to prompt.
            turnTimer.mark("cliReady");
            const fallbackTurn = resumeFailed && turn.resumeFallback
              ? { ...cliTurn, text: turn.resumeFallback.text, system: turn.resumeFallback.freshSystem?.() ?? cliTurn.system }
              : cliTurn;
            // A new session always gets the system text; a resumed one only
            // when it might not hold this exact text, and only what changed
            // when this process delivered the text it holds. Engines that
            // never report their own compaction keep it on every turn.
            const resumed = entry.session.kind === "loaded" || loaded;
            const system = resumed && support.compacted && entry.delivered
              ? systemHeld.prompt(activeSessionId, fallbackTurn.system, fallbackTurn.savedNotes)
              : fallbackTurn.system
                && (!resumed || !support.compacted || !systemHeld.holds(activeSessionId, fallbackTurn.system, fallbackTurn.savedNotes))
                ? fallbackTurn.system
                : undefined;
            if (system) {
              systemHeld.forget(activeSessionId);
              systemSent = fallbackTurn.system ?? null;
            } else systemHeld.begin(activeSessionId);
            const promptTurn = { ...fallbackTurn, system };
            const text = support.buildPromptText
              ? support.buildPromptText(promptTurn)
              : promptTurn.system
                ? `${promptTurn.system}\n\n${promptTurn.text}`
                : promptTurn.text;
            check(entry);
            if (turn.canContinue && !turn.canContinue()) return settle(false, "interrupted");
            state.promptSent = true;
            let stageSent = false;
            entry.onPromptWrite = () => {
              if (stageSent) return;
              stageSent = true;
              turn.onPromptSent?.();
              emit({ ...base(threadId, turnId), type: "turn.stage", stage: "prompt-sent" });
            };
            let result = await request("session/prompt", {
              sessionId: activeSessionId,
              prompt: [{ type: "text", text }],
            });
            state.promptAccepted = true;
            // opencode 1.18.18 reports usage at the result root; grok and
            // gemini put it under _meta. Read both rather than lose the count.
            const usage = result?.usage ?? result?._meta ?? {};
            if (typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number") {
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: usage.inputTokens ?? 0,
                output: usage.outputTokens ?? 0,
                ...(typeof usage.cachedReadTokens === "number" ? { cachedInput: usage.cachedReadTokens } : {}),
              });
            }
            let refused = false;
            const showRefusal = () => {
              if (refused || result?.stopReason !== "refusal" || DRIVER_KIND !== "grokAgent") return;
              refused = true;
              flushAssistantText();
              emit({ ...base(threadId, turnId), type: "runtime.error", safetyRefusal: "Grok", message: "" });
            };
            for (let next = queuedSteers.entries().next().value; next; next = queuedSteers.entries().next().value) {
              showRefusal();
              if (!refused && result?.stopReason !== "end_turn") break;
              quietToolDone = false;
              quietToolIds.clear();
              flushAssistantText();
              ownPrompt = next[1];
              const own = await next[0];
              // a removed prompt was never run; the one before it decides the outcome
              if (own?._meta?.completionKind !== "removedFromQueue") {
                result = own;
                refused = false;
              }
            }
            promptReport = support.promptReport?.(result, init?._meta?.modelState, selectedModel ?? cliTurn.model);
            const reason = result?.stopReason;
            if (reason === "end_turn") settle(true, null, true);
            else if (reason === "refusal" && DRIVER_KIND === "grokAgent") {
              showRefusal();
              settle(false, "refusal");
            } else if (reason === "cancelled" && (interruptTimer || canceledBeforePrompt || askCancelled)) settle(true, "cancelled", true);
            else if (reason === "cancelled") {
              // Nobody pressed Stop: a quiet cancel would leave a Resume card and no reply.
              const { message, stopReason } = agentCancel(result?._meta, support.displayName);
              emit({ ...base(threadId, turnId), type: "runtime.error", message });
              settle(false, stopReason, true);
            } else settle(false, reason ?? "failed", true);
          } catch (e) {
            if (!state.settled) {
              const cancelled = e instanceof Error && e.message === "turn setup cancelled";
              const moved = cancelled && signInMoved();
              if (interrupted || (cancelled && !moved)) return settle(false, "interrupted");
              // Grok keeps the reason under `data` of a bare "Internal error"
              const detail = e instanceof Error && "data" in e ? JSON.stringify(e.data) ?? "" : "";
              const message = moved ? SIGN_IN_CHANGED : saysTooLong(detail) ? detail : e instanceof Error ? e.message : String(e);
              const code = support.classifyError?.(e);
              const reason = !code && e instanceof Error && "rejection" in e
                ? engineFailure(DRIVER_KIND === "grokAgent" ? "grok" : "muse", { source: "rpc", error: e.rejection }, cliVersion) : null;
              const needsAuth = reason === "signed-out" || e instanceof SignInRequired || code === "invalid_credentials" || code === "inactive_subscription";
              const named = needsAuth || !(e instanceof Error)
                ? null
                : usageLimitFromError(e, billsSubscription, Date.now(), reason);
              // A rejection that names the limit but not its end still leaves
              // billing to ask, so the probe runs for that too — but not when
              // the provider already ruled a usage limit out.
              const ruledOut = reason === "payment" || reason === "plan-model" || (e instanceof Error && isConfirmedNonUsage(e));
              const probed = needsAuth || ruledOut || named?.resetsAt != null ? null : await probeUsageLimit();
              // The probe awaited, and a child that closed meanwhile has
              // already settled this turn and reported its own failure.
              if (state.settled) return;
              if (interrupted) return settle(false, "interrupted");
              const usageLimit = named?.resetsAt != null ? named : probed ?? named;
              const failure: Extract<RuntimeEvent, { type: "runtime.error" }> = {
                ...base(threadId, turnId),
                type: "runtime.error",
                message,
                ...(needsAuth ? { setup: true } : {}),
              };
              if (reason === "payment" && billsSubscription) failure.paymentDue = true;
              if (reason === "plan-model" && billsSubscription) failure.usageLimit = planModelLimit;
              else if (usageLimit) failure.usageLimit = usageLimit;
              if (probed) failure.planSpent = true;
              emit(failure);
              settle(false, needsAuth ? "auth_required" : moved ? "sign_in_changed" : "rpc_error");
            }
          }
        })();

        return { turnId };
      };

      // Last real answer, replayed while the WSL gate is shut so a sleeping
      // WSL engine does not flap to "not found" on every passive refresh.
      let lastSnapshot: ProviderSnapshot | null = null;
      let checkingAuth: Promise<boolean | undefined> | undefined;
      const authAnswer = (env: NodeJS.ProcessEnv, authenticated: boolean | undefined) => {
        if (authenticated !== undefined) {
          lastCapture = authenticated ? capture() : null;
          if (input.account) admitted = authenticated;
        }
        return {
          authenticated,
          account: authenticated ? support.account?.(env) : undefined,
          ...(input.account ? { accountIdentity: authenticated ? support.accountIdentity?.(env) : undefined, accountAuthenticated: authenticated } : {}),
        };
      };
      const checkAuth = (env: NodeJS.ProcessEnv) => {
        const result = support.isAuthenticated(env, config);
        if (typeof result === "boolean" || result === undefined) {
          lateAuth.record(result);
          return Promise.resolve(result);
        }
        const run = checkingAuth ??= Promise.resolve(result).finally(() => { if (checkingAuth === run) checkingAuth = undefined; });
        return lateAuth.wait(run, 3000, run);
      };
      const snapshot = async (opts?: { rescan?: boolean }): Promise<ProviderSnapshot> =>
        withWslProbeReason(opts?.rescan ? "rescan" : "passive", async () => {
          const env = childEnv();
          if (owner !== modelIdentity()) void refreshLive();
          const gated = usesWsl && !await wslProbeAllowed();
          const misses: { err: Error; cli: string }[] = [];
          const probed = await resolveCli(env, (err, cli) => misses.push({ err, cli }));
          if (!probed) {
            const blocked = gated ? lastSnapshot ?? cliNotAnswering("wsl") : undefined;
            return versionFailure(effectiveCli(), misses, { env }, blocked);
          }
          const authenticated = await checkAuth(env);
          const ready: ProviderSnapshot = { state: "available", version: probed.version, ...authAnswer(env, authenticated), ...(authenticated === undefined && lateAuth.pending() && { signInPending: true }) };
          if (!gated) lastSnapshot = ready;
          return ready;
        });

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        displayName: input.displayName,
        enabled: input.enabled,
        get models() {
          return models;
        },
        get modelCacheKey() { return owner; },
        onServerChanged: discover ? listener => { catalogChanged = listener; } : undefined,
        refreshModels: discover ? () => refreshLive() : support.resolveModels ? refreshModels : undefined,
        snapshot,
        onSignInChanged: (listener) => lateAuth.onLate((authenticated) => listener(authAnswer(childEnv(), authenticated))),
        loginConfig: () => ({ cli: effectiveCli(), env: childEnv() }),
        ...(input.account ? { account: input.account, matchesLogin, invalidateAccount: () => { admitted = false; listeners.clear(); }, accountBusy: () => active.size > 0 } : {}),
        setAccountBlocked: (blocked: boolean) => { accountBlocked = blocked; },
        adapter: {
          provider: DRIVER_KIND,
          capabilities: {
            queueing: support.grokInterjections === true,
            // steer resolves true only once Grok interjects or runs the message
            steerConsumed: support.grokInterjections === true,
            rateLimits: support.rateLimits === true,
            sessionModelSwitch: "unsupported",
            agentsMcp: true,
            computerMcp: true,
            composioMcp: true,
            browserMcp: true,
            phoneMcp: true,
            images: support.images !== false,
            effortLevels: support.effortLevels,
            localComputerMcp: !config.fullAuto,
            askApproval: !config.fullAuto,
            readOnlyTurns: true,
          },
          sendTurn,
          // fullAuto selects "allow" on every session/request_permission; the rest reach Wink
          access: (turn) => support.grants?.(config, turn) ?? (config.fullAuto ? FREE_ACCESS : routedAccess(turn)),
          steer: support.grokInterjections
            ? async (threadId, text, consumed, opts) => {
              let reported = false;
              const report = (afterReply = true) => {
                if (reported) return;
                reported = true;
                consumed?.(true, afterReply, true);
              };
              const result: SteerResult = await (active.get(threadId)?.steer(text, opts?.approval, report) ?? { taken: false });
              if (result.taken) report(result.afterReply === true);
              return result.taken;
            }
            : undefined,
          interruptTurn: async (threadId) => active.get(threadId)?.interrupt(),
          endTurn: async (threadId, turnId) => {
            const turn = active.get(threadId);
            if (turn?.turnId === turnId) turn.end?.();
          },
          respondToRequest: async (threadId, requestId, decision) => {
            const turn = active.get(threadId);
            const finish = turn?.asks.get(requestId);
            if (!finish) return "unavailable"; // settled, timed out, or turn gone
            const optionId = finish(decision.behavior === "allow" ? "allow" : "deny", "user");
            if (decision.behavior !== "allow") return "rejected";
            // A cancelled ask granted nothing. Reporting "allowed-once" here puts a
            // user-approved row in the decision log for a call that never ran.
            return optionId ? "allowed-once" : "unavailable";
          },
          hasSession: (threadId) => active.has(threadId),
          stopAll: async () => {
            for (const { stop } of active.values()) stop();
            for (const stop of billingStops) stop();
            pool.invalidate({ instanceId, incarnation }, "stop all");
          },
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        generateText: text && input.account ? async (prompt, options) => {
          if (!available()) throw new SignInRequired(support.loginNote);
          return text.generateText(prompt, options);
        } : text?.generateText,
        textModel: text?.textModel,
        textTimeoutMs: text?.textTimeoutMs,
        prepare,
        cachedCapture: () => (input.enabled && !disposed && lastCapture && lastCapture.identity
          && lastCapture.generation === generationNow()) ? { ...lastCapture } : null,
        dispose: async () => {
          disposed = true;
          text?.dispose();
          pool.invalidate({ instanceId, incarnation }, "dispose");
          for (const { stop } of active.values()) stop();
          for (const stop of billingStops) stop();
          listeners.clear();
          await Promise.allSettled([...preparing]);
        },
      };
    },
  };
}
