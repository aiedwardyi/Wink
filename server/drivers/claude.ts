// Claude driver — upstream ClaudeDriver skeleton over agentcal's
// drivers/claude.js runtime (stream-json both directions, prompt over
// stdin, completion from a real `result` event — verified against
// claude 2.1.211 by agentcal). Per-turn CLI process; the conversation
// continues across turns via --resume <sessionId> (the resumeCursor)
// only while Orbit has not compacted the thread and the native session
// is not already tool-fat. After compaction or a pre-compact soak
// recycle the harness drops the cursor and injects the bounded
// transcript — a --resume of the old session, or reuse of a still-idle
// process that holds that session, would re-send uncompacted tool
// history. Warm reuse therefore requires an explicit matching cursor.
// Stop recovery still --resumes when there is no compaction yet.
//
// Integrations become MCP servers on the CLI:
//   - Composio Sessions (connected apps → tools) over streamable HTTP
//   - the bot's cloud computer (box.ascii.dev) via server/computer-proxy.ts
//     — screenshot/exec/open_url, the CUA-on-the-box bridge
import { readCliText } from "./cli-output.ts";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import os, { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

import { currentPinnedModel } from "../../shared/replaced-models.ts";
import { saysTooLong } from "../../shared/too-long.ts";
import { ATTACHMENTS_DIR, sniffImageMime } from "../attachments.ts";
import { BACKGROUND_DENY_NOTE, guardInput, wholeAsk } from "../auto-approve.ts";
import { applyCredentialAllowlist, DATA_DIR } from "../config.ts";
import { augmentedPath } from "../env-path.ts";
import { isAllowedOrigin } from "../http-helpers.ts";
import { applicable as appliesToModel } from "../limit-wait.ts";
import { brokerSocketPath, describeSpawnFailure, execCli, killCliTree, spawnCli } from "../procs.ts";
import { inputDigest } from "../repeat-detector.ts";
import { CHAT_PARTS, tidyQuarter } from "../tidy-note.ts";
import { REPLY_MARKER } from "../turn-context.ts";
import { startTurnTimer, startTurnTrace, traceHelperCall, traceRuntimeEvent, type TurnTrace, type UsageObserver } from "../turn-timing.ts";
import { experimentalAgents, originalCatalogCall } from "./tool-catalog.ts";
import { claudeShell } from "./shell-exit.ts";
import { askPreallowedOps, BUILTIN_SERVERS, claudeAskRules, type BuiltinServer } from "./builtin-ops.ts";
import { captureToolDetail } from "../tool-detail.ts";
import { safeToolErrorCode } from "../forum-use.ts";

import type {
  DriverCreateInput,
  ModelCatalog,
  PrepareFocus,
  PrepareTurn,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  QuickText,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
import { computerProxyEnv } from "../container-computer.ts";
import { checkCliVersion } from "./cli-version.ts";
import { NeedsTurn, newEventId, newId } from "../contracts.ts";
import {
  classifyError,
  computeBackoff,
  interruptibleDelay,
  isResumeCursorRejected,
  retryAttempts,
} from "./retry.ts";
import {
  applyClaudeInject,
  decodeInjectId,
  mergeLocalInject,
  probeLocalInjects,
  resolveInjectId,
} from "./local-inject.ts";
import { appendNative, finishNative } from "./native.ts";
import { chatUsageLimit, claudeLimitResult, claudeRateLimitWindows, textUsageError } from "./rate-limits.ts";
import { switchEffort, switchIdle, type SwitchRequest } from "./claude-effort.ts";
import { forkClaude, type ClaudeSpawn } from "./claude-fork.ts";
import { createKeptText } from "./kept-text.ts";
import { warmPool, type Lease } from "./warm-pool.ts";
import { awakeInterval, networkAddresses } from "../pc-wake.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { redactSecretsInText } from "../redact.ts";
import { accountLabel, cachedSignIn, lateSignIn, SIGN_IN_ANSWER_MS, stableLoginFile } from "./auth-status.ts";
import { engineFailure, PaymentRequired, PlanModelError, SignInRequired, unsupportedClaudeOption, type FailureReason } from "./engine-errors.ts";
import { accountLaunch, claudeAccountAdmission, claudeSkillDescriptionCap, type AccountContext } from "../account-policy.ts";
import { baseAccount } from "../worker-resume.ts";
import { FREE_ACCESS, guestText, type AccessTurn, type TurnAccess } from "./turn-access.ts";

const helperReplySchema = z.object({
  api_error: z.unknown().optional(), api_error_status: z.unknown().optional(), api_error_type: z.unknown().optional(),
  stop_reason: z.unknown().optional(), terminal_reason: z.unknown().optional(),
  result: z.string().optional().catch(undefined), is_error: z.boolean().optional().catch(undefined), usage: z.any().optional(),
});
const claudeAuthSchema = z.object({ loggedIn: z.boolean(), email: z.unknown().optional(), orgName: z.unknown().optional(), authMethod: z.string().optional(), configDirectory: z.string().optional(), orgId: z.unknown().optional(), subscriptionType: z.unknown().optional(), planTier: z.unknown().optional() });
// One line per login folder: its checks and its logout run one after another, never side by side, and a check asked
// once a logout is queued starts after it. A check is never killed: it can be renewing the OAuth token, and a renewal cut short signs the account out.
type ClaudeCheck = Promise<{ stdout: string; stable: (email?: string) => boolean; configDir?: string }>;
const authLines = new Map<string, { tail: Promise<unknown>; check?: ClaudeCheck }>();
const verifications = new WeakMap<AbortSignal, ClaudeCheck>();
const AUTH_STATUS_MS = 3000;
type ClaudeAuth = { signedIn?: boolean; account?: string; identity?: string; engineSignedIn?: boolean; reason?: "inactive_subscription" };

function inAuthLine<T>(key: string, work: () => Promise<T>): Promise<T> {
  const line = authLines.get(key) ?? { tail: Promise.resolve() };
  authLines.set(key, line);
  const run = line.tail.then(work);
  const tail = run.catch(() => {});
  line.tail = tail;
  void tail.then(() => { if (line.tail === tail) authLines.delete(key); });
  return run;
}

// Joins the check that is running or waiting in the line, unless a logout was queued after it.
function claudeAuthCheck(cli: string, env: NodeJS.ProcessEnv, run: typeof execCli, account: AccountContext | undefined, key: string): ClaudeCheck {
  const waiting = authLines.get(key)?.check;
  if (waiting) return waiting;
  const check = inAuthLine(key, (): ClaudeCheck => new Promise((resolve) => {
    const credentials = stableLoginFile(join(account?.home ?? claudeConfigDir(env), ".credentials.json"));
    const profile = join(account?.home ?? claudeConfigDir(env), ".claude.json");
    const unchanged = account && stableLoginFile(profile);
    const stable = (email?: string) => credentials() && (!unchanged || unchanged() || sameClaudeProfile(profile, email) === true);
    const started = Date.now();
    run(cli, ["auth", "status", "--json"], { env, ...(account ? { account, accountDriver: "claudeAgent" } : {}) }, (_error, stdout) => {
      console.log(`claude: sign-in check answered in ${Date.now() - started} ms`);
      resolve({ stdout, stable, configDir: env.CLAUDE_CONFIG_DIR });
    });
  }));
  const line = authLines.get(key)!;
  line.check = check;
  void check.finally(() => { if (line.check === check) line.check = undefined; }).catch(() => {});
  return check;
}

// A renewal rewrites the token, but leaves the CLI's login name alone.
function sameClaudeProfile(profile: string, email?: string) {
  if (!email) return;
  try {
    const { oauthAccount } = JSON.parse(readFileSync(profile, "utf8"));
    return oauthAccount?.emailAddress?.trim().toLowerCase() === email.toLowerCase();
  } catch { return; }
}

function sameClaudeLogin(home: string, email?: string, profile = join(home, ".claude.json")) {
  const matches = sameClaudeProfile(profile, email);
  if (!matches) return matches;
  try {
    if (JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"))) return true;
  } catch { return; }
}

function claudeAuthAnswer({ stdout, stable, configDir }: Awaited<ClaudeCheck>, account?: AccountContext): ClaudeAuth {
  try {
    const parsed = claudeAuthSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success) return {};
    const admission = claudeAccountAdmission(parsed.data, account, configDir);
    const email = accountLabel(parsed.data.email);
    if (!stable(parsed.data.loggedIn ? email : undefined) && (!parsed.data.loggedIn || (account && !sameClaudeLogin(account.home, email)))) return {};
    return { ...admission, account: admission.signedIn ? accountLabel(parsed.data.email, parsed.data.orgName) : undefined };
  } catch {
    return {};
  }
}

/** Whether `claude` is signed in, and as whom.
 *
 * Only the CLI can confirm a login, including one held in the macOS Keychain.
 */
export function claudeAuthStatus(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
  account?: AccountContext,
  deadlineMs = AUTH_STATUS_MS,
  late?: ReturnType<typeof lateClaudeAuth>,
): Promise<ClaudeAuth> {
  const check = claudeAuthCheck(cli, env, run, account, `${cli}\n${account?.home ?? claudeConfigDir(env)}`);
  return waitForClaudeAuth(check, account, deadlineMs, late);
}

// Only bound the caller's wait. The CLI may be renewing credentials.
function waitForClaudeAuth(check: ClaudeCheck, account: AccountContext | undefined, deadlineMs: number, late = lateClaudeAuth()): Promise<ClaudeAuth> {
  return late.wait(check.then((answer) => claudeAuthAnswer(answer, account)), deadlineMs, check);
}
const lateClaudeAuth = () => lateSignIn<ClaudeAuth>({}, (status) => status.signedIn);

/** `work` runs alone in the login's line, right after a check that ends after this call, with that check's answer
 * (the one running or waiting, else a new one); a check asked meanwhile starts after `work`. A sign-out logs out in `work`. */
function claudeAfterAuthCheck<T>(cli: string, env: NodeJS.ProcessEnv, run: typeof execCli, account: AccountContext | undefined, work: (status: ClaudeAuth) => Promise<T>, opts?: { fresh?: boolean; signal?: AbortSignal }): Promise<T> {
  const key = `${cli}\n${account?.home ?? claudeConfigDir(env)}`;
  const line = authLines.get(key);
  if (opts?.fresh && line) line.check = undefined;
  const check = claudeAuthCheck(cli, env, run, account, key);
  authLines.get(key)!.check = undefined;
  if (opts?.fresh) {
    if (opts.signal) verifications.set(opts.signal, check);
    // A post-login check can queue behind a running check. Allow both their
    // usual wait, keeping later checks and logout behind the actual renewal.
    const result = waitForClaudeAuth(check, account, 2 * AUTH_STATUS_MS).then(work);
    void inAuthLine(key, () => result);
    return result;
  }
  return inAuthLine(key, () => check.then((answer) => work(claudeAuthAnswer(answer, account))));
}

export function claudeSignedIn(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
): Promise<boolean | undefined> {
  return claudeAuthStatus(cli, env, run).then((status) => status.signedIn);
}

/** The CLI environment shared by auth probes and real turns.
 *
 * Subscription users can be billed pay-as-you-go if an inherited API key
 * leaks through, and a nested CLI must not inherit this session's identity.
 * Keeping the probe and turn environments identical prevents setup from
 * claiming an API-key login that the turn itself would deliberately remove.
 */
function claudeEnvironment(
  model?: string | null,
  source: NodeJS.ProcessEnv = process.env,
  account?: AccountContext,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, PATH: augmentedPath(), NPM_CONFIG_LOGLEVEL: "error" };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  // Undocumented CLI switch: the silent-turn nudge makes bots post progress lines; Wink shows live activity instead.
  env.CLAUDE_CODE_SILENT_TURN_REMINDER ??= "0";
  // Wink's synced memory is the bot memory; the CLI's per-folder auto memory never leaves this PC.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  // Inject first, allowlist after: the local host reads its key out of this
  // env, and the tokens it writes are the only credentials the CLI is granted.
  // Everything else the harness holds — every other provider's key, the
  // workspace secrets, whatever key ships next — is someone else's.
  const applied = account ? { injected: false } : applyClaudeInject(env, model);
  applyCredentialAllowlist(env, applied.injected ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] : []);
  return account ? accountLaunch(account, "claudeAgent", [], env).env : env;
}

const DRIVER_KIND = "claudeAgent";

// Stays empty: the CLI lists its start folder, so a lean helper must not start in a busy one.
const HELPER_DIR = join(DATA_DIR, "helper");

export interface ClaudeConfig {
  cli: string;
  permissionMode: "acceptEdits" | "auto" | "bypassPermissions";
  /** Available Claude built-ins. An empty list passes `--tools ""`. */
  tools?: string[];
  /** Claude tool patterns to deny after the available set is selected. */
  disallowedTools?: string[];
  /** Optional fallback cap for the Claude Code skill listing. */
  skillListingMaxDescChars?: number;
  /** Set by a driver whose model has little room and sees no pictures: no settings, rules or MCP servers of the PC's owner. */
  bare?: boolean;
}

// model catalog ported from upstream packages/contracts/src/model.ts
// Every current Claude model ships a 1M window. Stated here because an
// option without `contextWindow` falls back to MODEL_CONTEXT_FALLBACK (128k),
// which compacts a healthy Claude thread long before Claude would.
export const STATIC_CLAUDE_MODELS: ModelCatalog = {
  default: "claude-sonnet-5-6",
  options: [
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000 },
    { id: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 1_000_000 },
    { id: "claude-fable-5", label: "Claude Fable 5", contextWindow: 1_000_000 },
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", contextWindow: 1_000_000 },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", contextWindow: 1_000_000 },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000 },
  ],
};

const CLAUDE_MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/i;

/** Rewrite a leftover API slug (`orcarouter/Qwen…`) to `host::model` when a
 *  local host is serving it, so the turn injects instead of asking for /login.
 *  Official cloud ids and already-encoded inject ids skip the probe. */
async function resolveLocalModel(
  model: string | null | undefined,
  env: Record<string, string | undefined>,
  catalog?: ModelCatalog,
): Promise<string | null | undefined> {
  // Discovery must never replace an explicit endpoint with a different host.
  if (!model || env.ANTHROPIC_BASE_URL || decodeInjectId(model) || STATIC_CLAUDE_MODELS.options.some((option) => option.id === model)) return undefined;
  const resolved = resolveInjectId(model, await probeLocalInjects(env));
  if (resolved !== model) return resolved;
  // If a known local host just disappeared, Auto must not try the cloud.
  return catalog?.options.some(({ id }) => decodeInjectId(id)?.model === model) ? null : undefined;
}

export function claudeConfigDir(env: Record<string, string | undefined>): string {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  return join(env.HOME || env.USERPROFILE || homedir(), ".claude");
}

function extrasFromUnknown(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") {
      return CLAUDE_MODEL_ID.test(item) ? [{ id: item, label: item }] : [];
    }
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; model?: unknown; slug?: unknown; name?: unknown; displayName?: unknown; label?: unknown };
    const id = [row.id, row.model, row.slug].find((candidate): candidate is string => typeof candidate === "string");
    if (!id || !CLAUDE_MODEL_ID.test(id)) return [];
    const label = [row.name, row.displayName, row.label].find((candidate): candidate is string => typeof candidate === "string");
    return [{ id, label: label || id }];
  });
}

/** Extra ids from ~/.claude/settings.json. Official cloud rows stay untagged.
 *  `model` is Claude Code's last-used slug, not a catalog — listing it as
 *  Custom put a non-inject id in the picker and the turn then had no
 *  ANTHROPIC_API_KEY ("Not logged in · Please run /login"). Live injects
 *  come from mergeLocalInject. */
export function readClaudeModelCatalog(env: Record<string, string | undefined> = process.env) {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(join(claudeConfigDir(env), "settings.json"), "utf8")) as Record<string, unknown>;
  } catch {
    if (!env.ANTHROPIC_BASE_URL) return STATIC_CLAUDE_MODELS;
  }

  const extras = [
    ...extrasFromUnknown(settings.availableModels),
    ...extrasFromUnknown(settings.customModels),
    ...extrasFromUnknown(settings.extraModels),
  ];
  const nestedEnv = settings.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : {};
  const envModel = nestedEnv.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL;
  if (typeof envModel === "string") extras.push(...extrasFromUnknown([envModel]));

  const options = STATIC_CLAUDE_MODELS.options.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    if (seen.has(extra.id) || (!env.ANTHROPIC_BASE_URL && currentPinnedModel(DRIVER_KIND, extra.id) !== extra.id)) continue;
    seen.add(extra.id);
    options.push({ id: extra.id, label: extra.label, custom: true });
  }
  const baseUrlLoopback = env.ANTHROPIC_BASE_URL ? isAllowedOrigin(env.ANTHROPIC_BASE_URL) : undefined;
  return {
    default: baseUrlLoopback && typeof envModel === "string" && seen.has(envModel) ? envModel : STATIC_CLAUDE_MODELS.default,
    options, baseUrlLoopback,
  };
}

// Resolved from the server root, never relative to this file: bundling inlines
// this module into an entry one directory up, so a `".."` here would climb too
// far. See server/proxy-paths.ts.
const PROXY_PATH = SPAWNED_PROXIES.computer;
const PERM_PROXY_PATH = SPAWNED_PROXIES.permission;
const DWEB_PROXY_PATH = SPAWNED_PROXIES.dweb;
// in the packaged app process.execPath is the Electron binary — this env
// makes it behave as plain node for the spawned MCP proxies (harmless in dev)
const NODE_ENV_FLAG = { ELECTRON_RUN_AS_NODE: "1" };
const QUIET_TOOL = "mcp__agents__no_reply_needed";
const QUIET_HOOK = "quiet-end";
const NOTE_HOOK = "note-back";
const CHAT_HOOKS = Array.from({ length: CHAT_PARTS }, (_, part) => `chat-back-${part}`);
const SESSION_HOOKS = {
  PostToolUse: [{ matcher: `^${QUIET_TOOL}$`, hookCallbackIds: [QUIET_HOOK] }, { hookCallbackIds: [NOTE_HOOK] }],
  SessionStart: [{ matcher: "compact", hookCallbackIds: CHAT_HOOKS }],
};
const hooksDisabled = z.object({ disableAllHooks: z.literal(true) });

// ── permission broker (ported from agentcal drivers/claude.js) ─────────
// A headless run that hits a permission acceptEdits doesn't cover should
// neither stall silently NOR get blanket-denied — it should ask the user.
// The broker is a net server on a per-turn socket; the proxy (spawned by
// the claude CLI) forwards asks over it and waits. Unanswered permission
// asks deny after timeoutMs with a keep-moving note; unanswered questions
// answer with "use your best judgment" — guidance, never a block.
interface Ask {
  id: string;
  kind: "permission" | "question";
  tool: string;
  input: Record<string, unknown>;
  at: number;
  /** raised by background work between turns */
  background?: boolean;
}
type AskBehavior = "allow" | "deny" | "answer";
type AskResolutionSource = "user" | "timeout" | "system";

// Ask rules outrank every allow list, the user's own settings.json included,
// so Ask for approval reaches the broker even where Write, Bash or a Wink tool is allowed.
// Sandbox auto-allow is switched off too, or sandboxed Bash would skip them.
const WRITE_TOOLS = ["Bash", "PowerShell", "Edit", "Write", "MultiEdit", "NotebookEdit"];
// The CLI's default mode runs these on the turn's own folder unasked.
const READ_TOOLS = ["Read", "Glob", "Grep", "LSP"];
const askSettings = (builtinAsks: string[], deny: string[] = []) => ({
  permissions: { ask: [...WRITE_TOOLS, ...builtinAsks], ...(deny.length ? { deny } : {}) },
  sandbox: { autoAllowBashIfSandboxed: false },
});

/** The CLI's absolute rule form: Windows paths match as /c/Users/... */
const rulePath = (path: string) => {
  const drive = /^([A-Za-z]):[\\/]?(.*)$/.exec(path);
  return drive ? `//${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, "/")}` : `/${path}`;
};

/** Sign-ins, SSH keys and Wink's data stay unread on a read-only turn. A root holding the turn's folder is skipped:
 * the folder stays readable, and the rest of that root is outside it, where reads need an approval nobody gives. */
function readOnlyReadDeny(cwd: string, env: Record<string, string | undefined>, account?: AccountContext): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  // process.env: an engine carried by this CLI signs in to a folder of its own, the owner's stays closed all the same
  const roots = [DATA_DIR, join(DATA_DIR, "accounts"), join(home, ".ssh"), claudeConfigDir(env), claudeConfigDir(process.env),
    baseAccount("codex", "codex", env).home, baseAccount("grokAgent", "grokAgent", env).home, ...(account ? [account.home] : [])];
  const inside = (root: string) => {
    const rel = relative(root, cwd);
    return !rel || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const rules = roots.filter((root) => !inside(root)).map((root) => `Read(${rulePath(root).replace(/\/+$/, "")}/**)`);
  // Windows paths match whatever case the model writes
  return [...new Set(process.platform === "win32" ? rules.flatMap((rule) => [rule, rule.toLowerCase()]) : rules)];
}

const ownDefaultModeSchema = z.object({ permissions: z.object({ defaultMode: z.string() }) });
const skillDescriptionSettings = z.object({ skillListingMaxDescChars: claudeSkillDescriptionCap });

const enabledPluginsSchema = z.object({ enabledPlugins: z.record(z.string(), z.unknown()) });
const installedPluginsSchema = z.object({ plugins: z.record(z.string(), z.array(z.object({ scope: z.string().optional(), installPath: z.string() }))) });
const chromeDefaultSchema = z.object({ claudeInChromeDefaultEnabled: z.boolean() });

function readSetting<T>(file: string, schema: z.ZodType<T>): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

// An account home starts without the plugins and Chrome default the user turned on in their own Claude setup.
// The account home itself is never read here; the CLI applies its own "<name>@inline": false and dedupes installed copies.
function userSetupArgs(baseHome: string, baseConfig: string): string[] {
  const enabled = readSetting(join(baseHome, "settings.json"), enabledPluginsSchema)?.enabledPlugins ?? {};
  const installed = readSetting(join(baseHome, "plugins", "installed_plugins.json"), installedPluginsSchema)?.plugins ?? {};
  const args = Object.entries(enabled).flatMap(([id, on]) => {
    if (on !== true) return [];
    const entry = installed[id]?.find((each) => each.scope === "user" && statSync(each.installPath, { throwIfNoEntry: false })?.isDirectory());
    return entry ? ["--plugin-dir", entry.installPath] : [];
  });
  if (readSetting(baseConfig, chromeDefaultSchema)?.claudeInChromeDefaultEnabled === true) args.push("--chrome");
  return args;
}

function hasOwnDefaultMode(configDir: string, cwd: string): boolean {
  return [join(configDir, "settings.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")].some((file) => {
    try {
      return ownDefaultModeSchema.safeParse(JSON.parse(readFileSync(file, "utf8"))).success;
    } catch {
      return false;
    }
  });
}

function hasOwnSkillDescriptionCap(cwd: string, configDir: string, user: boolean, local: boolean): boolean {
  if (user && readSetting(join(configDir, "settings.json"), skillDescriptionSettings)) return true;
  const project = resolve(cwd, ".claude");
  return Boolean(readSetting(join(project, "settings.json"), skillDescriptionSettings)
    || (local && readSetting(join(project, "settings.local.json"), skillDescriptionSettings)));
}

/** The grants of the launch flags in sendTurn; server/turn-access.test.ts checks them against the real argv. */
export function claudeAccess(config: Pick<ClaudeConfig, "permissionMode" | "tools" | "disallowedTools">, turn: AccessTurn, ownMode = false): TurnAccess {
  if (turn.readOnly) return { edits: "off", commands: "off" };
  const has = (names: string[]) => names.some((name) => (config.tools?.includes(name) ?? true) && !config.disallowedTools?.includes(name));
  const grants: TurnAccess = ownMode ? { edits: "own", commands: "own" }
    : config.permissionMode === "bypassPermissions" ? FREE_ACCESS
    : turn.approval === "ask" ? { edits: "ask", commands: "ask" }
    : { edits: "free", commands: turn.approval === "auto" ? "auto" : "ask" };
  return {
    edits: has(["Edit", "Write", "MultiEdit", "NotebookEdit"]) ? grants.edits : "off",
    commands: has(["Bash", "PowerShell"]) ? grants.commands : "off",
  };
}

const DUPLICATE_ASK_ID_NOTE = "Wink: duplicate ask id - skipping this request.";

/** The system-source reply for an ask that outlives the turn — used both to
 * drain in-flight `pending` asks on close() and to answer one that arrives
 * on an already-closed broker (see the `closed` branch below). */
function systemEndedReply(kind: Ask["kind"]): { behavior: AskBehavior; message: string } {
  return kind === "question"
    ? { behavior: "answer", message: "Wink: the turn is ending - wrap up." }
    : { behavior: "deny", message: "Wink: the turn ended" };
}

/** The ask's full arguments; askSummary is this, cut for the card. */
function askArgs(ask: Ask): string {
  const input = ask.input ?? {};
  if (typeof input.command === "string") return input.command;
  if (typeof input.question === "string") return input.question;
  if (typeof input.url === "string") return input.url;
  const text = JSON.stringify(input);
  return text === "{}" ? (ask.tool ?? "tool") : text;
}

/** One human-readable line for an ask — what the card subtitle shows. */
function askSummary(ask: Ask): string {
  return askArgs(ask).slice(0, typeof ask.input?.question === "string" ? 300 : 200);
}

const brokerGeneration = new Map<string, number>();

export function permissionSocketPath(threadId: string, generation = 1) {
  // A readable prefix alone is not unique: ids that agree on their first
  // characters ("t-perm-dup-1", "t-perm-dup-2") would share a socket. POSIX
  // hides that — a new broker's listen replaces the socket FILE, so the name
  // always points at the fresh server — but Windows named pipes live in a
  // global namespace that is never unlinked, and a reused name races the
  // previous broker's async teardown. Half the tag is a digest of the FULL
  // id so distinct threads get distinct sockets; the tag stays at 8 chars
  // total because the POSIX path already brushes the 104-byte sun_path
  // limit under deep tmp home dirs. Later Windows generations append a
  // suffix so a leftover listener cannot EADDRINUSE the replacement.
  const prefix = threadId.replace(/[^\w-]/g, "").slice(0, 4);
  const digest = createHash("sha256").update(threadId).digest("hex").slice(0, 4);
  const path = brokerSocketPath(DATA_DIR, `${prefix}${digest}`);
  if (generation > 1 && process.platform === "win32") return `${path}-g${generation}`;
  return path;
}

function createPermissionBroker(opts: {
  socketPath: string;
  onAsk: (ask: Ask) => void;
  onResolve: (resolved: Ask & { behavior: AskBehavior; source: AskResolutionSource }) => void;
  isActive?: () => boolean;
  /** Between turns: "auto" when live background work keeps its turn's Auto
   * approvals, "denied" when it has nobody to ask, null when there is none. */
  backgroundAsks?: (tool: string) => "auto" | "denied" | null;
}) {
  const pending = new Map<
    string,
    { ask: Ask; finish: (behavior: AskBehavior, message: string | undefined, source: AskResolutionSource) => void }
  >();
  // server.close() only stops accepting NEW connections — it does not touch
  // a connection that's already open. A still-alive child's MCP proxy can
  // keep sending asks on such a connection after the turn has ended, and
  // this handler stays fully wired to it. Without this flag those asks would
  // become new `pending` entries and `request.opened` cards for a turn the
  // driver already forgot (`active.delete(threadId)` already ran), which can
  // never be answered: a "zombie card".
  let closed = false;
  try {
    unlinkSync(opts.socketPath);
  } catch {}
  const server = createNetServer((conn) => {
    conn.on("error", () => {});
    let buf = "";
    conn.setEncoding("utf8").on("data", (chunk: string) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.t !== "ask") continue;
        const askId = String(msg.id ?? newId());
        const kind = msg.kind === "question" ? ("question" as const) : ("permission" as const);
        if (closed) {
          // Closure is terminal and takes precedence over every active-turn
          // rule, including duplicate-id rejection. Never register a pending
          // entry or notify onAsk, but always answer an existing connection:
          // permission-proxy.ts only resolves on an explicit answer (or a
          // connection error/close), so a silent drop would hang the tool.
          try {
            conn.write(JSON.stringify({ t: "answer", id: askId, ...systemEndedReply(kind) }) + "\n");
          } catch {}
          continue;
        }
        // A retained Claude process keeps its proxy connection between
        // turns. Late/background asks must still fail closed without opening
        // a card for a turn that has already settled.
        let background = false;
        if (opts.isActive && !opts.isActive()) {
          const work = kind === "permission" ? (opts.backgroundAsks?.(String(msg.tool ?? "tool")) ?? null) : null;
          if (work !== "auto") {
            const reply = work === "denied" ? { behavior: "deny" as const, message: BACKGROUND_DENY_NOTE } : systemEndedReply(kind);
            try {
              conn.write(JSON.stringify({ t: "answer", id: askId, ...reply }) + "\n");
            } catch {}
            continue;
          }
          background = true;
        }
        // `pending` is server-scoped, not per-connection: two asks with the
        // same id — a buggy/adversarial client, never a legitimate retry
        // (permission-proxy mints a fresh randomUUID per ask) — would
        // otherwise let the second `pending.set` silently overwrite the
        // first, orphaning it as an unanswerable card once the first
        // resolves and deletes the shared key. Reject before either ask
        // becomes visible to onAsk.
        if (pending.has(askId)) {
          // askId is client-controlled; JSON.stringify escapes newlines and
          // control characters so it can't corrupt the log line or terminal.
          console.error(`permission broker on ${opts.socketPath}: duplicate ask id ${JSON.stringify(askId)} — denying`);
          try {
            conn.write(JSON.stringify({ t: "answer", id: askId, behavior: "deny", message: DUPLICATE_ASK_ID_NOTE }) + "\n");
          } catch {}
          continue;
        }
        const ask: Ask = { id: askId, kind, tool: msg.tool ?? "tool", input: msg.input ?? {}, at: Date.now(), ...(background ? { background } : {}) };
        const finish = (behavior: AskBehavior, message: string | undefined, source: AskResolutionSource) => {
          if (!pending.delete(askId)) return;
          try {
            conn.write(JSON.stringify({ t: "answer", id: askId, behavior, message }) + "\n");
          } catch {}
          opts.onResolve({ ...ask, behavior, source });
        };
        pending.set(askId, { ask, finish });
        opts.onAsk(ask);
      }
    });
  });
  // A broker that never came up used to be silent — every approval then
  // timed out into a deny nobody could explain. Keep the turn fail-closed,
  // but leave an actionable diagnostic.
  server.on("error", (error) => {
    console.error(`permission broker unavailable on ${opts.socketPath}: ${error.message}`);
  });
  server.listen(opts.socketPath);
  const drain = () => {
    for (const p of [...pending.values()]) {
      const { behavior, message } = systemEndedReply(p.ask.kind);
      p.finish(behavior, message, "system");
    }
  };
  return {
    answer(askId: string, behavior: AskBehavior, message?: string): boolean {
      const p = pending.get(askId);
      if (!p) return false;
      if (p.ask.kind === "question" ? behavior !== "answer" : behavior === "answer") return false;
      p.finish(behavior, message, "user");
      return true;
    },
    pause() {
      drain();
    },
    close() {
      closed = true;
      drain();
      try {
        server.close();
      } catch {}
      try {
        unlinkSync(opts.socketPath);
      } catch {}
    },
  };
}

function decodeToolList(value: unknown, field: "tools" | "disallowedTools"): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`claude: ${field} must be an array of non-empty strings`);
  const decoded: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`claude: ${field} must be an array of non-empty strings`);
    }
    const normalized = entry.trim();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    decoded.push(normalized);
  }
  return decoded;
}

function decodeConfig(raw: unknown): ClaudeConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const mode = o.permissionMode;
  if (mode !== undefined && mode !== "acceptEdits" && mode !== "auto" && mode !== "bypassPermissions") {
    throw new Error(`claude: invalid permissionMode ${JSON.stringify(mode)}`);
  }
  const tools = decodeToolList(o.tools, "tools");
  const disallowedTools = decodeToolList(o.disallowedTools, "disallowedTools");
  const cap = claudeSkillDescriptionCap.optional().safeParse(o.skillListingMaxDescChars);
  if (!cap.success) throw new Error("claude: skillListingMaxDescChars must be a positive integer");
  return {
    cli: typeof o.cli === "string" ? o.cli : "claude",
    permissionMode: (mode as ClaudeConfig["permissionMode"]) ?? "acceptEdits",
    ...(tools !== undefined ? { tools } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(cap.data !== undefined ? { skillListingMaxDescChars: cap.data } : {}),
  };
}

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === "text" && b.text)
      .map((b) => b.text)
      .join("");
  }
  return "";
}

type ClaudeContentBlock = { type?: string; text?: string; thinking?: string };

/** Plain reply text, and narration the CLI flagged, kept apart so a summary never joins the real reply. */
function replySegments(content: ClaudeContentBlock[] | string | undefined, narration: number[] | undefined) {
  if (!Array.isArray(content) || !Array.isArray(narration)) {
    const text = firstText(content);
    return text.trim() ? [{ text }] : [];
  }
  const flagged = new Set(narration);
  const segments: Array<{ text: string; summarized?: true }> = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    const summarized = block?.type === "thinking" && flagged.has(i);
    const text = block?.type === "text" ? String(block.text ?? "") : summarized ? String(block.thinking ?? "").trim() : "";
    if (!text) continue;
    const last = segments.at(-1);
    if (last && Boolean(last.summarized) === Boolean(summarized)) last.text += text;
    else segments.push(summarized ? { text, summarized: true } : { text });
  }
  return segments.filter((segment) => segment.text.trim());
}

const NARRATION_NOTICE_MAX = 600;

function narrationNotice(summary: string): string {
  const quoted = summary.slice(0, NARRATION_NOTICE_MAX);
  return `[Wink note, not from the user] Your last message between tool calls was long, so the user sees only this short version of it: "${quoted}". If it left out anything they need (an answer, links, numbers, commands, steps), send just that now in one short line, or put it in your final reply. Otherwise ignore this note and don't mention it.`;
}

const SHOWN_STEER_NOTE = "[Wink note: the user sent this while you were replying and saw what you showed so far; don't repeat it.]";

type TurnUsage = { input: number; output: number; cachedInput?: number };

// cache reads count as input: billed (at the cache rate) and they fill the
// window. Reported separately too, so the UI can show how much of the figure
// was context re-read rather than new text.
function claudeUsage(usage: any): TurnUsage | undefined {
  if (!usage) return undefined;
  return {
    input: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
    output: usage.output_tokens || 0,
    ...(typeof usage.cache_read_input_tokens === "number" ? { cachedInput: usage.cache_read_input_tokens } : {}),
  };
}

function addUsage(a: TurnUsage, b?: TurnUsage): TurnUsage {
  if (!b) return a;
  const cached = a.cachedInput !== undefined || b.cachedInput !== undefined ? { cachedInput: (a.cachedInput ?? 0) + (b.cachedInput ?? 0) } : {};
  return { input: a.input + b.input, output: a.output + b.output, ...cached };
}

function resultModelCost(models: unknown): number | null {
  if (!models || typeof models !== "object") return null;
  let cost: number | null = null;
  for (const model of Object.values(models)) {
    const usd = model?.costUSD;
    if (typeof usd === "number" && Number.isFinite(usd) && usd >= 0) cost = (cost ?? 0) + usd;
  }
  return Number.isFinite(cost) ? cost : null;
}

function addResultCost(previous: number | null | undefined, next: number | null): number | null {
  return previous == null ? next : previous + (next ?? 0);
}

const SUMMARY_MAX = 120;

function displayPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  if (!rel) return "";
  return !rel.startsWith("..") && !isAbsolute(rel) ? rel.replace(/\\/g, "/") : basename(path);
}

const lineCount = (text: string) => (text ? text.replace(/\n$/, "").split("\n").length : 0);

/** What a tool call targeted, for its chip. Never the tool's output or a file's contents. */
export function claudeToolSummary(name: string, input: unknown, cwd: string, result?: string): string | undefined {
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const str = (key: string) => (typeof o[key] === "string" && o[key] ? (o[key] as string) : undefined);
  let out: string | undefined;
  switch (name) {
    case "Read":
    case "Write":
    case "Edit":
    case "NotebookEdit": {
      const path = str("file_path") ?? str("notebook_path");
      if (!path) break;
      out = displayPath(path, cwd);
      if (name === "Edit" && typeof o.new_string === "string" && typeof o.old_string === "string") {
        out += ` +${lineCount(o.new_string)} -${lineCount(o.old_string)}`;
      } else if (name === "Write" && typeof o.content === "string") out += ` +${lineCount(o.content)}`;
      break;
    }
    case "Bash": {
      const command = str("command");
      if (!command) break;
      out = redactSecretsInText(command.replace(/\s+/g, " ").trim()).slice(0, 60);
      const exit = result?.match(/^Exit code (\d+)/);
      if (exit) out += ` · exit ${exit[1]}`;
      break;
    }
    case "Grep":
    case "Glob": {
      const pattern = str("pattern");
      const path = str("path");
      out = [pattern, path && displayPath(path, cwd)].filter(Boolean).join(" in ") || undefined;
      break;
    }
    case "WebFetch": {
      const url = str("url");
      try {
        out = url ? new URL(url).host : undefined;
      } catch {
        out = undefined;
      }
      break;
    }
    case "WebSearch":
      out = str("query");
      break;
    default:
      out = Object.values(o).find((value): value is string => typeof value === "string" && value.trim() !== "");
  }
  if (!out) return undefined;
  const text = redactSecretsInText(out.replace(/\s+/g, " ").trim());
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text;
}

function claudeToolDetail(name: string, input: unknown, output: string, isError: boolean) {
  const o = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const command = typeof o.command === "string" ? o.command : undefined;
  const path = typeof o.file_path === "string" ? o.file_path : typeof o.notebook_path === "string" ? o.notebook_path : undefined;
  const header = command ?? path ?? JSON.stringify(input ?? name);
  const changes = !isError ? name === "Edit" ? [o] : name === "MultiEdit" && Array.isArray(o.edits) ? o.edits : [] : [];
  const edits = changes.flatMap((edit) => {
    if (!edit || typeof edit !== "object" || typeof edit.old_string !== "string" || typeof edit.new_string !== "string") return [];
    return [{ oldText: edit.old_string, newText: edit.new_string }];
  });
  return captureToolDetail({
    name,
    input: header,
    paths: path ? [path] : [],
    command,
    output,
    edits,
    grouped: ["Read", "Grep", "Glob"].includes(name),
    isError,
  });
}

const NATIVE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const NATIVE_IMAGE_MAX_COUNT = 20;
const NATIVE_IMAGE_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const ATTACHED_IMAGE_TAG = /<attached-image\s+path="([^"]*)"(?:\s+[a-z]+="[^"]*")*\s*\/?>/g;

type ClaudeImageBlock = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
type ClaudeUserContent = string | Array<{ type: "text"; text: string } | ClaudeImageBlock>;

const unescapeAttribute = (value: string) =>
  value.replace(/&(amp|quot|lt|gt|#9|#13|#10);/g, (_m, e: string) =>
    ({ amp: "&", quot: '"', lt: "<", gt: ">", "#9": "\t", "#13": "\r", "#10": "\n" })[e]!,
  );

function storeImage(path: string, storeDir: string): { block: ClaudeImageBlock; realPath: string; bytes: number } | null {
  // a network path would make realpathSync open the share, sending the Windows login and blocking the server
  if (/^[\\/]{2}/.test(path)) return null;
  try {
    const file = realpathSync(path);
    if (dirname(file) !== realpathSync(storeDir)) return null;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > NATIVE_IMAGE_MAX_BYTES) return null;
    const bytes = readFileSync(file);
    const mime = sniffImageMime(bytes);
    if (!mime) return null;
    return { block: { type: "image", source: { type: "base64", media_type: mime, data: bytes.toString("base64") } }, realPath: file, bytes: bytes.length };
  } catch {
    return null;
  }
}

/** Attached store images ride along as native blocks; anything else stays the plain string.
 * Newest tags win the 20-image and 20 MiB budgets, so a replayed turn's old history can't
 * starve out the image the user just attached. A replayed turn also marks where history
 * ends and the user's latest message begins (`REPLY_MARKER`); tags before that marker are
 * old history re-attached as text, not something the user just sent, so only tags after it
 * are eligible. */
export function claudeUserContent(text: string, storeDir: string = ATTACHMENTS_DIR): ClaudeUserContent {
  const markerIndex = text.lastIndexOf(REPLY_MARKER);
  const matches = [...text.matchAll(ATTACHED_IMAGE_TAG)].filter((m) => markerIndex === -1 || m.index! > markerIndex);
  const tags = matches.map(([, raw]) => unescapeAttribute(raw!));
  const chosen = new Map<number, ClaudeImageBlock>();
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  for (let i = tags.length - 1; i >= 0 && chosen.size < NATIVE_IMAGE_MAX_COUNT; i--) {
    const stored = storeImage(tags[i]!, storeDir);
    if (!stored || seenPaths.has(stored.realPath)) continue;
    if (totalBytes + stored.bytes > NATIVE_IMAGE_MAX_TOTAL_BYTES) break;
    seenPaths.add(stored.realPath);
    totalBytes += stored.bytes;
    chosen.set(i, stored.block);
  }
  if (!chosen.size) return text;
  const images = tags.map((_, i) => chosen.get(i)).filter((b): b is ClaudeImageBlock => !!b);
  return [{ type: "text", text }, ...images];
}

const elideImageData = (content: ClaudeUserContent) =>
  Array.isArray(content)
    ? content.map((b) => (b.type === "image" ? { ...b, source: { ...b.source, data: `<${b.source.data.length} base64 chars>` } } : b))
    : content;

// macOS 13 is Darwin 22. The install endpoint resolves only the host's command.
const needsNewerMac = os.platform() === "darwin" && Number.parseInt(os.release(), 10) < 22;

export const ClaudeDriver: ProviderDriver<ClaudeConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Claude", supportsMultipleInstances: true },
  // Anthropic's native installers; none needs Node.
  install: {
    command: {
      darwin: needsNewerMac ? undefined : "curl -fsSL https://claude.ai/install.sh | bash",
      linux: "curl -fsSL https://claude.ai/install.sh | bash",
      win32: "irm https://claude.ai/install.ps1 | iex",
    },
    docsUrl: "https://claude.com/claude-code",
    signInCommand: "claude auth login",
    // --claudeai is the CLI's default; BROWSER=true is its own "open nothing" value, so a phone gets the link and paste prompt.
    login: { args: ["auth", "login"], deviceArgs: ["auth", "login", "--claudeai"], deviceEnv: { BROWSER: "true" } },
    logout: ["auth", "logout"],
  },
  models: STATIC_CLAUDE_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<ClaudeConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    const launchPolicy = input.account ? { account: input.account, accountDriver: DRIVER_KIND } : {};
    let cliVersion: string | undefined;
    const probeVersion = (rescan?: boolean, timeout = SIGN_IN_ANSWER_MS) => {
      const env = claudeEnvironment(undefined, { ...process.env, ...input.environment }, input.account);
      return checkCliVersion(config.cli, { timeout, env, ...launchPolicy }, rescan, "all");
    };
    const errorVersion = async () => cliVersion ??= (await probeVersion(false, 8000)).version;
    const baseEnvironment = { ...process.env, ...input.environment };
    const baseHome = input.account ? baseAccount(input.account.of, DRIVER_KIND, baseEnvironment).home : undefined;
    const turnPolicy = input.account ? { ...launchPolicy, accountBaseHome: baseHome } : launchPolicy;
    // the CLI keeps its global config beside the home only when CLAUDE_CONFIG_DIR names it
    const baseConfig = baseEnvironment.CLAUDE_CONFIG_DIR ? join(baseEnvironment.CLAUDE_CONFIG_DIR, ".claude.json") : join(homedir(), ".claude.json");
    let confirmed: ClaudeAuth | undefined;
    let unanswered = false;
    const admit = (status: ClaudeAuth) => {
      unanswered = status.signedIn === undefined;
      if (unanswered) return;
      confirmed = status.signedIn && (!input.account?.identity || input.account.identity === status.identity) ? status : undefined;
    };
    const admitted = () => {
      if (!input.account) return true;
      if (!confirmed) return false;
      if (!unanswered && !checking()) return true;
      return confirmed.identity ? sameClaudeLogin(input.account.home, confirmed.account) : undefined;
    };
    // A sibling's limit check can still be reading the Keychain. Keep the route until sendTurn joins it.
    const matchesLogin = () => confirmed && !unanswered && !lateAuth.overdue() ? true : admitted();
    let accountBlocked = false;
    let helpers = 0;
    const catalogEnv: Record<string, string | undefined> = { ...process.env, ...input.environment };
    let models = STATIC_CLAUDE_MODELS;
    const refreshModels = async () => {
      try {
        const resolved = input.account ? STATIC_CLAUDE_MODELS : await mergeLocalInject(readClaudeModelCatalog(catalogEnv), catalogEnv);
        if (resolved.options.length) models = resolved;
      } catch {
        // Keep the last usable catalog when settings.json is unreadable.
      }
    };
    await refreshModels();
    const listeners = new Set<RuntimeEventListener>();
    // one active turn per thread; a second send while busy is a caller bug
    const active = new Map<string, { stop: () => void; turnId: string; broker?: ReturnType<typeof createPermissionBroker> }>();

    // One live CLI process per thread, kept across turns. Under
    // --input-format stream-json the CLI settles a turn with `result` while
    // stdin stays open, takes the next user message on the same stdin as a
    // new turn, and folds a message that arrives MID-turn into the running
    // one before its next model call (verified against 2.1.221 — that fold
    // is what "steer" is). So a session is spawned once, reused while its
    // spawn contract (args, MCP config, cwd; model and effort switch in place) is unchanged and the
    // harness still names this session, closed after SESSION_IDLE_MS of
    // quiet, and resumed by --resume when a matching cursor must attach
    // to a new process. An omitted cursor never reuses.
    interface Session {
      child: ReturnType<typeof spawnCli>;
      broker?: ReturnType<typeof createPermissionBroker>;
      mcpConfigPath: string | null;
      /** the spawn contract — a different one means a fresh process */
      argsKey: string;
      /** the CLI's session id from `init`, what --resume takes later */
      sessionId: string | null;
      request: SendTurnInput;
      heldSystem: string;
      /** the running turn, or null between turns */
      turn: {
        turnId: string;
        settled: boolean;
        opening?: Promise<boolean>;
        sawStreamDelta: boolean;
        usageFailure?: unknown;
        refusal?: boolean;
        usageReason?: FailureReason | null;
        usageStderr?: string;
        usageWindows?: ReturnType<typeof claudeRateLimitWindows>;
        /** what a retry relaunches; absent on a continuation */
        launch?: { request: SendTurnInput; retry: { attempt: number; cancelled: boolean }; abort: AbortController;
          /** lines the prompt itself carries: a relaunch takes them along, a queue never sends them too */
          steerAcks: Session["steerAcks"] };
        /** the model answered this prompt, so the session holds it */
        promptAccepted?: boolean;
        /** opened by the CLI waking on its own after `result`; never retried */
        continuation?: boolean;
        /** steers written since the CLI last sent a model request */
        unsentSteers?: number;
        /** a line the person typed waits for the next model request */
        lineWaits?: boolean;
        /** summarized narration held until this response calls a tool */
        narrationNotice?: { parts: string[]; messageId?: string };
        /** a notice went out since the user's last message */
        narrationNoticeSent?: boolean;
        /** accounting of a `result` held open for those steers */
        carried?: { cost: number | null; usage?: TurnUsage };
        /** the main agent's first and latest call prompts, and its model */
        prompt?: { first: number; last: number };
        /** the shortening under way: the chat's parts, and which of them each ask still holds */
        shortening?: { parts: string[]; answered: Map<string, number> };
        compactSize?: { id: string; point?: number; pending?: Map<string, () => void> };
        model?: string;
        /** that model's window, from the CLI's `result.modelUsage` */
        contextWindow?: number;
        /** the CLI sent this turn's model request */
        requested?: boolean;
        /** its last text went out as the end of the turn */
        saidLast?: boolean;
        /** reply text or a mid-turn line reached the user */
        shown?: boolean;
        toolStarted?: boolean;
        /** an interrupt is out for a user steer; main-agent output that raced it waits here */
        merging?: { held: unknown[] };
        quietEnd?: "hook" | "interrupt";
        inQuietHook?: boolean;
        hookResults?: Set<string>;
        /** one deadline from the interrupt to the steer's next request */
        mergeGuard?: ReturnType<typeof setTimeout>;
        timer: ReturnType<typeof startTurnTimer>;
        trace?: TurnTrace;
      } | null;
      idleTimer: ReturnType<typeof setTimeout> | null;
      /** when it last went quiet, and the PC's addresses then */
      quiet: { at: number; network: string };
      /** the last turn sendTurn started was in Auto, and attended */
      auto: boolean;
      autoAttended: boolean;
      webhook: boolean;
      /** the main agent's calls since the last shortening */
      callsSinceShortened?: Set<string>;
      /** backgrounded task_id -> start time, and whether the turn that
       * started it was Auto and attended; such tasks die with this process */
      background: Map<string, { at: number; auto: boolean; autoAttended: boolean; webhook: boolean }>;
      /** task_id -> commands moved for a typed line; the turn stays open until each result was told */
      moved: Map<string, { toolUseId: string; ended?: boolean }>;
      closing: boolean;
      /** a task_notification landed between turns; the CLI's wake is due by then */
      wakeDeadline: number | null;
      /** `consumed` of steers no model request has carried yet; an error
       * `result` keeps them, since the CLI then runs them as their own query.
       * `afterReply` marks ones a finished reply overtook. */
      steerAcks: Array<{ ack?: (taken: boolean, afterReply?: boolean) => void; afterReply?: boolean; text?: string; restartText?: string; transferred?: boolean }>;
      /** control requests waiting on their control_response, by request_id */
      replies: Map<string, (ok: boolean) => void>;
      stderr: string;
      /** settle the current turn; set once the spawn handlers exist */
      settleTurn?: (ok: boolean, stopReason: string | null) => void;
      restartTurn?: () => void;
      /** put the running commands in the background when a typed line waits on them */
      moveCommands?: () => void;
      /** started by prepare and no turn has taken it yet */
      prepared?: Lease;
      /** The pool's executable revision at spawn; after an update an idle process is resumed on the new one. */
      revision: number;
      /** started without its system text, the turn that takes it sends it in `initialize`; a resumed one never takes a new session's turn */
      systemDeferred?: "new" | "resumed";
    }
    const sessions = new Map<string, Session>();
    const lastSpawn = new Map<string, ClaudeSpawn>();
    // what prepare re-opens: each thread's last cold spawn, cursor kept current on close
    const plans = new Map<string, SendTurnInput>();
    const preparing = new Set<string>();
    const incarnation = input.incarnation ?? newId();
    const usable = (s: Session | undefined) => Boolean(s && !s.closing && s.child.exitCode === null);
    const unprepare = (s: Session, why: string) => {
      const lease = s.prepared;
      s.prepared = undefined;
      lease?.release(why);
    };
    const configuredIdleMinimum = Number(process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS);
    const sessionIdleMinimum = Number.isFinite(configuredIdleMinimum) && configuredIdleMinimum > 0
      ? configuredIdleMinimum
      : 10_000;
    const SESSION_IDLE_MS = Math.max(sessionIdleMinimum, Number(process.env.OMB_CLAUDE_SESSION_IDLE_MS) || 10 * 60_000);
    const REVIEW_TIMEOUT_MS = Number(process.env.OMB_CLAUDE_REVIEW_TIMEOUT_MS) || 60_000;
    // A summary runs inside the user's send, so this is how long a reply can wait to start.
    const SUMMARY_TIMEOUT_MS = Number(process.env.OMB_CLAUDE_SUMMARY_TIMEOUT_MS) || 90_000;
    const MERGE_GUARD_MS = Number(process.env.OMB_CLAUDE_MERGE_GUARD_MS) || 15_000;
    const EFFORT_REPLY_MS = Number(process.env.OMB_CLAUDE_EFFORT_REPLY_MS) || 3_000;
    // a lost task_notification must not pin a session forever
    const BACKGROUND_TASK_TTL_MS = 2 * 60 * 60_000;
    const liveBackground = (s: Session) =>
      s.closing || s.child.exitCode !== null ? [] : [...s.background.values()].filter(({ at }) => Date.now() - at < BACKGROUND_TASK_TTL_MS);
    const hasLiveBackgroundWork = (s: Session) => liveBackground(s).length > 0;
    const wakeDue = (s: Session) =>
      s.wakeDeadline !== null && !s.closing && s.child.exitCode === null && Date.now() < s.wakeDeadline;
    /** The PC slept or changed its network since: the CLI would wait minutes on its dead connection. */
    const connectionLost = ({ quiet }: Session) =>
      quiet.network !== networkAddresses() || !awakeInterval(quiet.at, Date.now(), 10_000);
    // An ask can't be traced to its task, so every live task must have come
    // from an attended Auto turn.
    const backgroundAutoAttended = (s: Session) => {
      const live = liveBackground(s);
      return live.length > 0 && live.every((task) => task.autoAttended);
    };
    const backgroundAuto = (s: Session) => {
      const live = liveBackground(s);
      return live.length > 0 && live.every((task) => task.auto);
    };
    const backgroundWebhook = (s: Session) => liveBackground(s).some((task) => task.webhook);

    const pendingUserLines = (s: Session) => s.steerAcks.flatMap((line) => line.text === undefined ? [] : [line.text]);

    const ackSteers = (s: Pick<Session, "steerAcks">, taken: boolean) => {
      for (const pending of s.steerAcks.splice(0)) {
        if (taken && pending.afterReply) pending.ack?.(true, true);
        else pending.ack?.(taken);
      }
    };

    /** Mark the session unusable for reuse and start process teardown.
     * Does not close the permission broker — Windows named pipes drop
     * existing clients on server.close()/unlink, and a late ask on a
     * still-open connection must still get "the turn ended". */
    const beginClose = (threadId: string, why: string): Session | undefined => {
      const s = sessions.get(threadId);
      if (!s) return undefined;
      if (s.closing) return s;
      s.closing = true;
      unprepare(s, why);
      // the CLI drops queued messages when it exits
      ackSteers(s, false);
      if (s.idleTimer) clearTimeout(s.idleTimer);
      appendNative(threadId, { dir: "out", source: "claude.session", msg: { close: why } });
      // stdin EOF is the CLI's exit signal; give it a moment, then insist
      try {
        s.child.stdin.end();
      } catch {}
      const kill = setTimeout(() => {
        if (s.child.exitCode === null) killCliTree(s.child);
      }, 5_000);
      kill.unref?.();
      return s;
    };
    const detachBroker = (s: Session) => {
      const broker = s.broker;
      s.broker = undefined;
      broker?.close();
    };
    const closeSession = (threadId: string, why: string) => {
      const s = beginClose(threadId, why);
      if (!s) return;
      // Broker ownership belongs to this session. Detach and close it now,
      // before a replacement can bind the same per-thread socket; the old
      // child's later close event must never unlink a new broker.
      detachBroker(s);
    };
    const armIdle = (threadId: string, ms = SESSION_IDLE_MS) => {
      const s = sessions.get(threadId);
      if (!s) return;
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.idleTimer = setTimeout(() => {
        // closing stdin ends the CLI and every background task it still runs
        if (hasLiveBackgroundWork(s)) armIdle(threadId);
        else if (wakeDue(s)) armIdle(threadId, s.wakeDeadline! - Date.now());
        else closeSession(threadId, "idle");
      }, ms);
      s.idleTimer.unref?.();
    };
    const writeUser = async (s: Session, threadId: string, text: string, attachImages = true, request?: SendTurnInput): Promise<boolean> => {
      if (request?.expectedIdentity) {
        if (await subscriptionIdentity() !== request.expectedIdentity || s.turn?.launch?.request !== request) return false;
      }
      const content = attachImages && !config.bare ? claudeUserContent(text) : text;
      const promptMsg = { type: "user", message: { role: "user", content } };
      if (!s.child.stdin.writable || s.child.stdin.destroyed) return Promise.resolve(false);
      return new Promise((resolve) => {
        try {
          const endDispatch = s.turn?.trace?.span("dispatch", "user-stream-write");
          s.turn?.trace?.delivered("user-stream", () => ({ current_input: text }));
          const line = JSON.stringify(promptMsg) + "\n";
          if (s.sessionId) s.turn?.trace?.identify({ nativeSessionId: s.sessionId });
          s.turn?.trace?.mark("claude_stdin_write");
          if (request?.canContinue && !request.canContinue()) {
            if (s.turn?.launch?.request === request) active.get(threadId)?.stop();
            return resolve(false);
          }
          s.child.stdin.write(line, (error) => {
            endDispatch?.(error ? "error" : "written");
            if (error) return resolve(false);
            const logged = { ...promptMsg, message: { ...promptMsg.message, content: elideImageData(content) } };
            appendNative(threadId, { dir: "out", source: "claude.sdk.message", msg: logged });
            resolve(true);
          });
          request?.onPromptSent?.();
        } catch {
          resolve(false);
        }
      });
    };
    const writeControl = (
      s: Session,
      threadId: string,
      msg:
        | { type: "control_request"; request_id: string; request: { subtype: "interrupt" } | { subtype: "get_context_usage"; detail: "summary" } | { subtype: "background_tasks"; tool_use_id: string } | { subtype: "initialize"; appendSystemPrompt?: string; hooks?: typeof SESSION_HOOKS } }
        | { type: "control_response"; response: { subtype: "success"; request_id: string; response: object } }
        | SwitchRequest,
    ): Promise<boolean> => {
      if (!s.child.stdin.writable || s.child.stdin.destroyed) return Promise.resolve(false);
      return new Promise((resolve) => {
        try {
          s.child.stdin.write(JSON.stringify(msg) + "\n", (error) => {
            if (error) return resolve(false);
            appendNative(threadId, { dir: "out", source: "claude.sdk.message", msg });
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
    };

    // true once the CLI acknowledges the system text; false if it refuses or exits first
    const initialize = (s: Session, threadId: string, hooks?: typeof SESSION_HOOKS, system?: string): Promise<boolean> => {
      const requestId = newId();
      const send = () => writeControl(s, threadId, { type: "control_request", request_id: requestId, request: { subtype: "initialize", appendSystemPrompt: system, hooks } });
      // Hook registration needs no acknowledgement. Without a callback the tool result takes the interrupt path.
      if (!system) {
        if (hooks) void send();
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        const done = (ok: boolean) => {
          s.replies.delete(requestId);
          s.child.off("exit", gone);
          resolve(ok);
        };
        const gone = () => done(false);
        s.replies.set(requestId, done);
        s.child.once("exit", gone);
        if (s.child.exitCode !== null) return done(false);
        void send().then((written) => {
          if (!written) done(false);
        });
      });
    };

    const send = (event: RuntimeEvent) => traceRuntimeEvent(event, () => {
      finishNative(event);
      for (const l of [...listeners]) l(event);
    });
    // a streamed reply waits for its stream's next message, which says whether the turn ends on it
    const heldReplies = new Map<string, Extract<RuntimeEvent, { itemType: "assistant_text" }>>();
    const releaseReply = (threadId: string, last = false) => {
      const reply = heldReplies.get(threadId);
      heldReplies.delete(threadId);
      if (reply) send(last ? { ...reply, last } : reply);
    };
    const emit = (event: RuntimeEvent) => {
      // the frame of a reply carries its usage too, which says nothing about the end
      if (event.type !== "thread.token-usage.updated" && event.type !== "account.rate-limits.updated") releaseReply(event.threadId);
      send(event);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    // retry bookkeeping lives PER THREAD, not per sendTurn call: a relaunch
    // is a fresh sendTurn, and the attempt cap must survive across launches
    const retryState = new Map<string, { attempt: number; cancelled: boolean }>();

    // A relaunch (resume fallback, transient retry) is the same logical turn:
    // the harness holds the first id as live and drops events from any other.
    const sendTurn = async (
      turn: SendTurnInput,
      relaunchOf?: string,
      restart?: { turn?: NonNullable<Session["turn"]>; steerAcks: Session["steerAcks"] },
      prepare?: boolean,
    ) => {
      const { threadId } = turn;
      if (active.has(threadId) && !(restart && active.get(threadId)?.turnId === relaunchOf)) throw new Error("a turn is already running on this thread");
      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      if (controlsHost && config.permissionMode === "bypassPermissions") {
        throw new Error("local computer control requires the interactive approval broker");
      }
      const turnId = relaunchOf ?? newId();
    const trace = prepare ? undefined : restart?.turn?.trace ?? turn.trace ?? startTurnTrace({ engine: "claude", threadId, turnId });
    trace?.identify({ threadId, turnId, engine: "claude" });
    const turnTimer = restart?.turn?.timer ?? startTurnTimer({
      threadId,
      engine: "claude",
      model: turn.model,
      effort: turn.effort ?? null,
      systemPromptChars: typeof turn.system === "string" ? turn.system.length : 0,
    });
    turnTimer.mark("dispatch");
      const retryAbort = new AbortController();
      const retry = retryState.get(threadId) ?? { attempt: 0, cancelled: false };
      retry.cancelled = false;
      retryState.set(threadId, retry);
      // a retry relaunches the whole CLI; the backoff is scaled down in tests
      // so a fake's transient failures don't stall real seconds
      const retryScale = Number(process.env.FAKE_CLAUDE_RETRY_SCALE ?? "1");
      const sessionId = typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
      const newSessionId = sessionId ? null : newId();
      // a read-only turn always asks, so full auto or a user's own defaultMode can't lift it
      const asks = (turn.approval === "ask" && config.permissionMode !== "bypassPermissions") || turn.readOnly === true;
      const auto = turn.approval === "auto" && !turn.readOnly;
      const autoAttended = auto && turn.attended === true;
      const webhook = turn.webhook === true;
      const turnEnvironment: NodeJS.ProcessEnv = { ...process.env, ...input.environment };
      turnEnvironment.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ??= "300000";
      // Wink's acceptEdits default yields to a defaultMode the user set in their own settings;
      // desktop control keeps it, since its guards live in the broker an inherited bypass would skip.
      const ownMode =
        !asks && !controlsHost && config.permissionMode === "acceptEdits" && turn.leanStartup !== true && !config.bare &&
        hasOwnDefaultMode(input.account?.home ?? claudeConfigDir(turnEnvironment), turn.cwd ?? homedir());
      const permissionMode = asks ? "default" : config.permissionMode === "auto" ? "acceptEdits" : config.permissionMode;

      const args = [
        "-p",
        "--output-format", "stream-json",
        "--input-format", "stream-json",
        "--verbose", // required by stream-json output
        // token-level streaming: content_block_delta events between the
        // whole-message frames, so the bubble grows as the model writes
        "--include-partial-messages",
        ...(ownMode ? [] : ["--permission-mode", permissionMode]),
      ];
      // Ask preallows a built-in's read and chat ops by name; its side effects reach the Ask card
      const builtinOps = asks && !turn.readOnly;
      const settings = asks ? askSettings(builtinOps ? BUILTIN_SERVERS.filter((server) => turn.integrations?.[server]).flatMap(claudeAskRules) : [],
        turn.readOnly ? readOnlyReadDeny(turn.cwd ?? homedir(), turnEnvironment, input.account) : []) : undefined;
      let skillListingMaxDescChars = config.skillListingMaxDescChars;
      if (skillListingMaxDescChars !== undefined && !turn.readOnly && hasOwnSkillDescriptionCap(
        turn.cwd ?? homedir(), input.account?.home ?? claudeConfigDir(turnEnvironment),
        !turn.leanStartup, !turn.leanStartup || Boolean(input.account),
      )) skillListingMaxDescChars = undefined;
      if (settings || skillListingMaxDescChars !== undefined) {
        args.push("--settings", JSON.stringify({ ...settings, skillListingMaxDescChars }));
      }
      if (config.tools !== undefined) args.push("--tools", config.tools.join(","));
      // Wink asks through the agents proxy's ask_user; nothing answers the CLI's own question tool.
      // `--tools ""` already removes it, so no deny entry there.
      // a read-only turn on someone else's words: the turn's folder is the host's project, so no tool reads a file
      const guest = guestText(turn);
      const disallowed = [...(config.tools?.length === 0 ? [] : ["AskUserQuestion"]), ...(config.disallowedTools ?? []), ...(turn.readOnly ? WRITE_TOOLS : []), ...(guest ? READ_TOOLS : [])];
      if (disallowed.length) args.push("--disallowedTools", disallowed.join(","));
      const official = input.account || !turnEnvironment.ANTHROPIC_BASE_URL;
      const requested = turn.model && official ? currentPinnedModel(DRIVER_KIND, turn.model) : turn.model;
      let stopped = false;
      // a wait before the prompt is this turn's: Stop ends it unsent, and a second send sees it running
      const holdThread = () => {
        const held = sessions.get(threadId);
        active.set(threadId, {
          stop: () => {
            stopped = true;
            active.delete(threadId);
            retryState.delete(threadId);
            if (restart) ackSteers(restart, false);
            if (held) killCliTree(held.child);
            beginClose(threadId, "interrupted");
            for (const done of held?.replies.values() ?? []) done(false);
            if (!relaunchOf) emit({ ...base(threadId, turnId), type: "turn.started" });
            turnTimer.mark("turnDone");
            turnTimer.finish();
            emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "interrupted", cost: null });
          },
          turnId,
          broker: held?.broker,
        });
      };
      const holds = !prepare && !active.has(threadId);
      if (holds) holdThread();
      try {
        const login = input.waitForLogin?.();
        if (login) await login;
        else if (checking() && !lateAuth.overdue() && !admitted()) await authStatus(true);
        if (stopped || restart?.turn?.settled) return { turnId };
        if (!admitted() || accountBlocked) throw new Error("Sign in to this Claude account before starting a turn");
      } catch (error) {
        if (stopped || restart?.turn?.settled) return { turnId };
        if (holds) active.delete(threadId);
        retryState.delete(threadId);
        turnTimer.finish();
        throw error;
      }
      const turnModel = input.account ? requested : await resolveLocalModel(requested, turnEnvironment) ?? requested;
      if (stopped) return { turnId };
      if (holds) active.delete(threadId);
      if (input.account && turnModel && !models.options.some((model) => model.id === turnModel)) throw new Error("Unsupported subscription model");
      if (restart?.turn?.settled) return { turnId };
      const injected = input.account ? { model: turnModel, injected: false } : applyClaudeInject({ ...turnEnvironment }, turnModel);
      const exact = turn.exactModel && official ? currentPinnedModel(DRIVER_KIND, turn.exactModel) : turn.exactModel;
      if (turn.canContinue && (injected.injected || (exact && turnModel !== exact))) throw new Error("Subscription model changed");
      if (turn.ephemeral) args.push("--no-session-persistence");
      if (injected.model) args.push("--model", injected.model);
      if (turn.effort) args.push("--effort", turn.effort);
      // read-only: no user, project or local settings, so none of their hooks or enabled plugins run; --settings still applies
      if (turn.readOnly || config.bare) args.push("--setting-sources", "");
      else if (turn.leanStartup === true) args.push("--setting-sources", "project");
      else if (baseHome) args.push(...userSetupArgs(baseHome, baseConfig));
      if (turn.readOnly || config.bare) args.push("--strict-mcp-config", "--no-chrome");
      if (turn.system) args.push("--append-system-prompt", turn.system);

      // integrations → MCP servers; pre-allow their tools (a headless
      // acceptEdits run silently denies anything unlisted)
      const mcpServers: Record<string, unknown> = {};
      const allowed: string[] = [];
      const builtinAllowed = (server: BuiltinServer) =>
        builtinOps ? askPreallowedOps(server).map((op) => `mcp__${server}__${op}`) : [`mcp__${server}`];
      // Orbit's own servers skip ToolSearch deferral; a fresh CLI session
      // would otherwise re-fetch their schemas every time. A tool can still
      // opt out with _meta "anthropic/alwaysLoad": false (deferOptional).
      const orbitOwned = { alwaysLoad: true, timeout: 1_800_000 };
      if (turn.integrations?.composio) {
        mcpServers.composio = { ...turn.integrations.composio };
        // Ask cards every connected-app call: a mail or chat send is a side effect
        if (!asks) allowed.push("mcp__composio");
      }
      if (turn.integrations?.computer) {
        mcpServers.computer = {
          command: process.execPath,
          args: [PROXY_PATH],
          env: { ...NODE_ENV_FLAG, ...computerProxyEnv(turn.integrations.computer) },
          ...orbitOwned,
        };
        allowed.push("mcp__computer");
      } else if (turn.integrations?.localComputer) {
        const local = turn.integrations.localComputer;
        mcpServers.computer = {
          command: local.command,
          args: local.args,
          env: local.env,
          timeout: 1_800_000,
        };
        // The isolated Local VM preserves the established pre-allow behavior.
        // Host tools always route through OpenMausBot's permission broker.
        if (!controlsHost) allowed.push("mcp__computer");
      }
      // peer-agent comms (list_bots/ask_bot) — the harness builds the whole
      // spawn contract (command/args/env incl. the boot token) in
      // agentsIntegration(); pre-allowing matters doubly here, or the CLI's
      // own ListAgents look-alike shadows it and "@Bot" asks go nowhere
      if (turn.integrations?.agents) {
        const agents = experimentalAgents(turn.integrations.agents);
        mcpServers.agents = { ...agents, env: { ...agents.env, OMB_WINK_TOOL_DEFER: "1" }, ...orbitOwned };
        allowed.push(...builtinAllowed("agents"));
      }
      if (turn.integrations?.phone) {
        mcpServers.phone = { ...turn.integrations.phone, ...orbitOwned };
        allowed.push(...builtinAllowed("phone"));
      }
      if (turn.integrations?.browser) {
        mcpServers.browser = { ...turn.integrations.browser, ...orbitOwned };
        allowed.push(...builtinAllowed("browser"));
      }
      if (turn.integrations?.terminal) {
        mcpServers.terminal = { ...turn.integrations.terminal, ...orbitOwned };
        allowed.push(...askPreallowedOps("terminal").map((op) => `mcp__terminal__${op}`));
      }
      // dweb network daemon (status / repo / opencode model access) via
      // server/drivers/dweb-proxy.ts — points at the configured dweb instance
      if (turn.integrations?.dweb) {
        mcpServers.dweb = {
          command: process.execPath,
          args: [DWEB_PROXY_PATH],
          env: {
            ...NODE_ENV_FLAG,
            DWEB_URL: turn.integrations.dweb.url,
          },
          ...orbitOwned,
        };
        allowed.push("mcp__dweb");
      }
      // permission broker: anything acceptEdits would silently deny becomes
      // an Allow/Deny card in chat. Questions go through the agents proxy's
      // ask_user, which never waits. Skipped in bypassPermissions (fullAuto),
      // where nothing would ever ask.
      let broker: ReturnType<typeof createPermissionBroker> | undefined;
      let socketPath: string | null = null;
      const ogbArgs = [PERM_PROXY_PATH, ""];
      if (permissionMode !== "bypassPermissions") {
        socketPath = permissionSocketPath(threadId);
        ogbArgs[1] = socketPath;
        args.push("--permission-prompt-tool", "mcp__ogb__approve");
        mcpServers.ogb = { command: process.execPath, args: ogbArgs, env: { ...NODE_ENV_FLAG }, ...orbitOwned };
        allowed.push("mcp__ogb");
      }
      if (turn.readOnly) {
        for (const name of Object.keys(mcpServers)) if (name !== "agents" && name !== "ogb") delete mcpServers[name];
        allowed.splice(0, allowed.length, ...allowed.filter((tool) => tool === "mcp__agents" || tool === "mcp__ogb"));
      }
      const mcpConfigArg = Object.keys(mcpServers).length ? args.length + 1 : null;
      if (mcpConfigArg !== null) args.push("--mcp-config", "", "--allowedTools", allowed.join(","));

      const env = claudeEnvironment(turnModel, turnEnvironment, input.account);
      // the CLI attaches any typed @path with no ask, so a guest's text could name any file on the PC
      if (guest) env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = "1";
      // the CLI skips its "no visible output" nudge when a turn ends on a listed tool
      if (mcpServers.agents) env.CLAUDE_CODE_TERMINAL_MCP_TOOLS = QUIET_TOOL;
      else delete env.CLAUDE_CODE_TERMINAL_MCP_TOOLS;
      const cwd = turn.cwd ?? homedir();
      const hooks = mcpServers.agents && ![
        join(input.account?.home ?? claudeConfigDir(turnEnvironment), "settings.json"),
        join(cwd, ".claude", "settings.json"),
        join(cwd, ".claude", "settings.local.json"),
      ].some((file) => readSetting(file, hooksDisabled)) ? SESSION_HOOKS : undefined;
      // everything that shapes the process, minus session/turn specifics
      // (the --mcp-config path is assigned at spawn; its CONTENT
      // is what matters and mcpServers carries that). The system text is
      // left out too: a resumed session keeps the one it started with, and
      // the harness sends later changes in the turn text.
      const unkeyed = new Set(["--mcp-config", "--append-system-prompt"]);
      const keyArgs = args.filter((a, i) => !unkeyed.has(a) && !unkeyed.has(args[i - 1] ?? ""));
      // injected credentials live in env, so leaving or entering them is a contract change
      const argsKey = JSON.stringify({ args: keyArgs, mcpServers, hooks, cwd, model: injected.model ?? null, base: env.ANTHROPIC_BASE_URL ?? null, ...(injected.injected && { injected: true }), ...(guest && { noMentions: guest }) });

      // Reuse the live process only when it is idle, unchanged, and the
      // harness named that same session. An omitted cursor (Orbit recycled
      // after compaction or a pre-compact soak) must spawn a fresh
      // --session-id — otherwise summary+tail appends onto the fat CLI
      // history and defeats the bound.
      // A matching cursor still reuses (Stop / Continuity on uncompacted
      // threads) or --resumes after a contract change.
      // Callbacks below take a block's own `held`: one that used `live` would keep each replaced process in memory for as long as its successor.
      const sendFirst = async (s: Session, deferred = false) => {
        const current = s.turn!;
        let ready!: (written: boolean) => void;
        current.opening = new Promise<boolean>(resolve => { ready = resolve; });
        let written = false;
        try {
          if (!relaunchOf) emit({ ...base(threadId, turnId), type: "turn.started" });
          const initialized = !deferred || await initialize(s, threadId, hooks, turn.system);
          if (s.turn !== current || current.settled || s.closing) return false;
          if (!initialized) {
            active.delete(threadId);
            s.turn = null;
            closeSession(threadId, "initialize refused");
            throw new Error("claude session did not accept its system prompt");
          }
          written = await writeUser(s, threadId, turn.text, true, turn);
          return written;
        } finally {
          delete current.opening;
          ready(written);
        }
      };
      const live = sessions.get(threadId);
      const idle = !prepare && !turn.ephemeral && live && !live.turn && !live.closing && live.child.exitCode === null &&
        (sessionId === null ? live.systemDeferred === "new" : sessionId === live.sessionId) &&
        (hasLiveBackgroundWork(live) || (live.revision === warmPool.revision(DRIVER_KIND) && (wakeDue(live) || !connectionLost(live))));
      let switched = false;
      if (idle && live.argsKey !== argsKey && !injected.injected) {
        const held = live;
        holdThread();
        switched = await switchIdle(live, argsKey, (request) => writeControl(held, threadId, request), EFFORT_REPLY_MS);
        if (stopped) return { turnId };
        active.delete(threadId);
      }
      let lease: Lease | undefined;
      if (prepare) {
        const key = { engine: DRIVER_KIND, instanceId, threadId };
        const reserved = usable(live) || active.has(threadId)
          ? "busy"
          : warmPool.reserve(key, argsKey, { generation: warmPool.generation(key), incarnation, identity: "" }, "speculative");
        if (typeof reserved === "string") return { turnId };
        lease = reserved;
      } else if (idle && (live.argsKey === argsKey || switched)) {
        const held = live;
        if (live.idleTimer) clearTimeout(live.idleTimer);
        unprepare(live, "adopted");
        const deferred = live.systemDeferred !== undefined;
        turnTimer.setMeta({ reusedSession: true });
        turnTimer.mark("spawnOrReuse");
        trace?.span("spawn", deferred ? "prepared" : "reused")();
        trace?.span("initialize", deferred ? "prepared" : "reused")();
        trace?.span(deferred ? "start" : "resume", deferred ? "prepared-session" : "loaded-session")();
        const prior = lastSpawn.get(threadId);
        if (switched && !deferred && prior) {
          // Quick Helper forks this spawn, so it takes the switch's model and effort
          const at = (flag: string) => args[args.indexOf(flag) + 1]!;
          lastSpawn.set(threadId, { ...prior, args: prior.args.map((arg, i) => (prior.args[i - 1] === "--model" || prior.args[i - 1] === "--effort" ? at(prior.args[i - 1]!) : arg)) });
        }
        if (deferred) {
          live.systemDeferred = undefined;
          live.heldSystem = turn.system ?? "";
          if (prior) lastSpawn.set(threadId, { ...prior, args: [...args], cursor: live.sessionId! });
          plans.delete(threadId);
          plans.set(threadId, { ...turn, text: "", trace: undefined, transcript: undefined, chatBack: undefined, wakeChatBack: undefined, noteBack: undefined, resumeFallback: undefined, systemUpdate: undefined, resumeCursor: live.sessionId! });
          if (plans.size > 64) plans.delete(plans.keys().next().value!);
          trace?.delivered("start", () => ({ system: turn.system ?? "" }));
        }
        turnTimer.mark("cliReady");
        live.turn = { turnId, settled: false, sawStreamDelta: false, timer: turnTimer, trace, launch: { request: turn, retry, abort: retryAbort, steerAcks: restart?.steerAcks ?? [] } };
        live.request = turn;
        live.auto = auto;
        live.autoAttended = autoAttended;
        live.webhook = webhook;
        active.set(threadId, {
          stop: () => {
            retry.cancelled = true;
            retryAbort.abort();
            killCliTree(held.child);
            beginClose(threadId, "interrupted");
            held.settleTurn?.(false, "interrupted");
          },
          turnId,
          broker: live.broker,
        });
        const written = await sendFirst(live, deferred);
        if (live.turn?.turnId !== turnId) return { turnId };
        if (!written) {
          active.delete(threadId);
          live.turn = null;
          closeSession(threadId, "stdin write failed");
          throw new Error("claude session stdin is not writable");
        }
        return { turnId };
      }
      if (live) {
        closeSession(
          threadId,
          sessionId === null
            ? "fresh session required"
            : sessionId === live.sessionId
              ? "spawn contract changed"
              : "session cursor mismatch",
        );
      }

      // Only create a broker for a new process. A compatible retained process
      // keeps its existing proxy connection and broker across turns.
      if (socketPath) {
        const generation = (brokerGeneration.get(threadId) ?? 0) + 1;
        brokerGeneration.set(threadId, generation);
        socketPath = permissionSocketPath(threadId, generation);
        ogbArgs[1] = socketPath;
        // remembers which tool each pending ask came from, so the resolved
        // event can scope approvals to real desktop-control tools only
        const askTools = new Map<string, string | undefined>();
        // the one desktop rule: autoVerdict reads this scope, so the background check must too
        const askScope = (tool: unknown) =>
          controlsHost && typeof tool === "string" && tool.startsWith("mcp__computer") ? ("local-computer" as const) : undefined;
        broker = createPermissionBroker({
          socketPath,
          isActive: () => Boolean(sessions.get(threadId)?.turn),
          backgroundAsks: (tool) => {
            const s = sessions.get(threadId);
            if (!s || !hasLiveBackgroundWork(s)) return null;
            // Auto covers unattended work, but not the desktop
            const desktop = askScope(tool) === "local-computer";
            return (desktop ? backgroundAutoAttended(s) : backgroundAuto(s)) ? "auto" : "denied";
          },
          onAsk: (ask) => {
            const s = sessions.get(threadId);
            const eventTurnId = s?.turn?.turnId ?? turnId;
            // a helper keeps the origin of the turn that started it
            const unattended = s ? (ask.background ? !backgroundAutoAttended(s) : s.auto && !s.autoAttended) : true;
            const fromWebhook = Boolean(s && (ask.background ? backgroundWebhook(s) : s.webhook));
            askTools.set(ask.id, typeof ask.tool === "string" ? ask.tool : undefined);
            const approvalScope = askScope(ask.tool);
            const origin: Pick<Extract<RuntimeEvent, { type: "request.opened" }>, "background" | "unattended" | "webhook"> = {};
            if (ask.background) {
              origin.background = true;
              origin.unattended = unattended;
              if (fromWebhook) origin.webhook = true;
            } else if (unattended) {
              origin.unattended = true;
              if (fromWebhook) origin.webhook = true;
            }
            emit({
              ...base(threadId, eventTurnId),
              type: "request.opened",
              requestId: ask.id,
              requestType: ask.kind,
              tool: ask.tool,
              summary: askSummary(ask),
              ...(ask.kind === "permission" ? wholeAsk(askArgs(ask)) : {}),
              inputDigest: inputDigest(ask.input ?? askArgs(ask)),
              approvalScope,
              ...guardInput(ask.input),
              choices: Array.isArray(ask.input?.choices) ? (ask.input.choices as string[]).slice(0, 5) : undefined,
              ...origin,
            });
          },
          onResolve: (resolved) => {
            const eventTurnId = sessions.get(threadId)?.turn?.turnId ?? turnId;
            emit({
              ...base(threadId, eventTurnId),
              type: "request.resolved",
              requestId: resolved.id,
              behavior: resolved.behavior,
              source: resolved.source,
              approvalScope: askScope(askTools.get(resolved.id)),
            });
            askTools.delete(resolved.id);
          },
        });
      }
      lastSpawn.set(threadId, { cli: config.cli, args: [...args], mcpServers: structuredClone(mcpServers), cwd, env, policy: turn.leanStartup === true ? launchPolicy : turnPolicy, cursor: sessionId ?? newSessionId! });
      if (!prepare && !webhook) {
        plans.delete(threadId);
        plans.set(threadId, { ...turn, text: "", trace: undefined, transcript: undefined, chatBack: undefined, wakeChatBack: undefined, noteBack: undefined, resumeFallback: undefined, systemUpdate: undefined, resumeCursor: sessionId ?? newSessionId! });
        if (plans.size > 64) plans.delete(plans.keys().next().value!);
      }
      if (sessionId) args.push("--resume", sessionId);
      else args.push("--session-id", newSessionId!);

      let child: ReturnType<typeof spawnCli>;
      let launching = false;
      let mcpConfigPath: string | null = null;
      const revision = warmPool.revision(DRIVER_KIND);
      try {
        if (mcpConfigArg !== null || turn.system) {
          mcpConfigPath = join(mkdtempSync(join(tmpdir(), "omb-mcp-")), "mcp.json");
          // MCP credentials belong in a private file because other processes can read argv.
          writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
          if (mcpConfigArg !== null) args[mcpConfigArg] = mcpConfigPath;
        }
        turnTimer.mark("spawnOrReuse");
        if (turn.system && mcpConfigPath) {
          const systemPromptPath = join(dirname(mcpConfigPath), "system.txt");
          writeFileSync(systemPromptPath, turn.system, { mode: 0o600 });
          args.splice(args.indexOf("--append-system-prompt"), 2, "--append-system-prompt-file", systemPromptPath);
        }
        const endSpawn = trace?.span("spawn", "cold", retry.attempt);
        launching = true;
        child = spawnCli(config.cli, args, {
          ...(turn.leanStartup === true ? launchPolicy : turnPolicy),
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.once("spawn", () => endSpawn?.("spawned"));
        child.once("error", () => endSpawn?.("error"));
        trace?.unknown("initialize", "CLI-owned/unobservable");
        trace?.unknown(sessionId ? "resume" : "start", "CLI-owned/unobservable");
        trace?.delivered(sessionId ? "resume-launch" : "start", () => ({ system: turn.system ?? "" }));
      } catch (error) {
        lease?.release("spawn failed");
        broker?.close();
        if (mcpConfigPath) {
          try {
            rmSync(dirname(mcpConfigPath), { recursive: true, force: true });
          } catch {}
        }
        if (!launching || prepare) throw error;
        if (restart) ackSteers(restart, false);
        retryState.delete(threadId);
        active.delete(threadId);
        if (!relaunchOf) emit({ ...base(threadId, turnId), type: "turn.started" });
        emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(error instanceof Error ? error : new Error(String(error)), config.cli, cwd) });
        turnTimer.mark("turnDone");
        turnTimer.finish();
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "spawn_error", cost: null });
        return { turnId };
      }
      turnTimer.mark("cliReady");
      const session: Session = {
        child,
        broker,
        mcpConfigPath,
        argsKey,
        sessionId: sessionId ?? newSessionId,
        request: turn,
        heldSystem: turn.system ?? "",
        prepared: lease,
        revision,
        systemDeferred: !prepare || turn.system ? undefined : sessionId === null ? "new" : "resumed",
        turn: prepare ? null : {
          ...restart?.turn,
          merging: undefined,
          mergeGuard: undefined,
          unsentSteers: 0,
          shortening: undefined,
          compactSize: undefined,
          requested: false,
          turnId,
          settled: false,
          sawStreamDelta: false,
          timer: turnTimer,
          trace,
          launch: { request: turn, retry, abort: retryAbort, steerAcks: restart?.steerAcks ?? [] },
        },
        idleTimer: null,
        quiet: { at: Date.now(), network: networkAddresses() },
        auto,
        autoAttended,
        webhook,
        background: new Map(),
        moved: new Map(),
        closing: false,
        wakeDeadline: null,
        stderr: "",
        steerAcks: [],
        replies: new Map(),
      };
      sessions.set(threadId, session);
      // Legacy CLI totals may include earlier processes on resume. First observe
      // that process's baseline before using a delta.
      let previousTotalCost: number | null = sessionId ? null : 0;

      // settles the TURN, not the process: the CLI stays for the next
      // message until it has been quiet for SESSION_IDLE_MS
      const settle = (
        ok: boolean,
        stopReason: string | null,
        cost: number | null = null,
        usage?: TurnUsage,
        t = session.turn,
      ) => {
        if (!t || t.settled) return;
        const limit = !ok && !session.closing && !t.launch?.retry.cancelled && stopReason !== "interrupted" && stopReason !== "refusal"
          ? chatUsageLimit("claude", t.usageFailure, t.usageWindows, !injected.injected, Date.now(), t.usageReason) : null;
        if (limit) {
          emit({ ...base(threadId, t.turnId), type: "runtime.error", ...limit });
          stopReason = "usage_limit";
        }
        t.narrationNotice = undefined;
        clearTimeout(t.mergeGuard);
        t.settled = true;
        if (t.launch) ackSteers(t.launch, ok);
        // A wake resumes the latest settings but must never resend the finished prompt.
        session.request = { ...session.request, text: "", trace: undefined, transcript: undefined, resumeFallback: undefined, systemUpdate: undefined,
          chatBack: session.request.wakeChatBack, onPromptSent: undefined, canContinue: undefined };
        // the handlers below keep the first turn for as long as the process lives
        turn.chatBack = undefined;
        turn.noteBack = undefined;
        // a held `result` already spent; keep it even when this turn ends
        // without one (interrupt, exit)
        if (t.carried) {
          cost = addResultCost(t.carried.cost, cost);
          usage = t.carried.usage ? addUsage(t.carried.usage, usage) : usage;
        }
        // Resolve any ask still open for this turn, but keep the broker
        // listening for the next turn on the retained process. Between turns
        // isActive() rejects late background asks without creating cards.
        session.broker?.pause();
        // the config file holds live credentials — the CLI read it at start;
        // it must not sit on disk for the life of the session
        if (session.mcpConfigPath) {
          try {
            rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
          } catch {}
          session.mcpConfigPath = null;
        }
        // Only drop *this* turn. A replacement sendTurn after interrupt may
        // already own `active`; a late close must not steal it.
        if (active.get(threadId)?.turnId === t.turnId) active.delete(threadId);
        session.turn = null;
        // A settled turn owns no retry budget. Retained CLI sessions may run
        // many later turns on this thread, and each must start fresh.
        retryState.delete(threadId);
        t.timer.mark("turnDone");
        t.timer.finish();
        emit({
          ...base(threadId, t.turnId),
          type: "turn.completed",
          ok,
          stopReason,
          cost,
          ...(usage ? { usage } : {}),
          prompt: t.prompt,
          contextWindow: t.contextWindow,
          ...(t.promptAccepted ? { promptAccepted: true } : {}),
        });
        session.wakeDeadline = null;
        session.quiet = { at: Date.now(), network: networkAddresses() };
        if (session.webhook && !hasLiveBackgroundWork(session)) closeSession(threadId, "webhook finished");
        else if (session.child.exitCode === null && !session.closing) armIdle(threadId);
      };
      session.settleTurn = settle;
      // the attempt failed but the TURN continues: keep the thread busy, emit
      // no terminal event, and relaunch after the backoff. The `active` entry
      // STAYS so an interrupt during the backoff reaches stop() and cancels.
      const retryTurn = (t: NonNullable<Session["turn"]>, launch: NonNullable<NonNullable<Session["turn"]>["launch"]>, reason: string, cursor: () => string | undefined) => {
        t.narrationNotice = undefined;
        launch.retry.attempt++;
        const delayMs = computeBackoff(launch.retry.attempt - 1, Math.random, reason);
        emit({
          ...base(threadId, t.turnId),
          type: "turn.retrying",
          attempt: launch.retry.attempt,
          delayMs,
          reason,
          maxAttempts: retryAttempts(reason),
        });
        void (async () => {
          const wait = interruptibleDelay(delayMs * retryScale, launch.abort.signal);
          await wait.promise;
          // an interrupt during the backoff landed here via stop(); the
          // turn settles as interrupted and no zombie relaunch happens
          if (launch.retry.cancelled) {
            ackSteers(launch, false);
            active.delete(threadId);
            retryState.delete(threadId);
            t.timer.mark("turnDone");
            t.timer.finish();
            emit({ ...base(threadId, t.turnId), type: "turn.completed",
              ok: false,
              stopReason: "interrupted",
              cost: null,
            });
            return;
          }
          // hand the thread back before recursing — the relaunch's own
          // guard would otherwise reject it as "already running"
          active.delete(threadId);
          try {
            await sendTurn({ ...launch.request, resumeCursor: cursor() }, t.turnId, { steerAcks: launch.steerAcks });
          } catch (e) {
            ackSteers(launch, false);
            retryState.delete(threadId);
            emit({
              ...base(threadId, t.turnId),
              type: "runtime.error",
              message: e instanceof Error ? e.message : String(e),
            });
            t.timer.mark("turnDone");
            t.timer.finish();
            emit({ ...base(threadId, t.turnId), type: "turn.completed",
              ok: false,
              stopReason: "exit_before_result",
              cost: null,
            });
          }
        })();
      };
      session.restartTurn = () => {
        const t = session.turn;
        if (!t || t.settled || session.closing || !t.mergeGuard) return;
        const request = session.request;
        const steerAcks = session.steerAcks.splice(0);
        for (const line of steerAcks) line.transferred = true;
        const text = steerAcks.flatMap((line) => line.restartText === undefined ? [] : [line.restartText]).join("\n\n");
        closeSession(threadId, "steer restart timed out");
        killCliTree(session.child);
        clearTimeout(t.mergeGuard);
        if (!text) {
          ackSteers({ ...session, steerAcks }, false);
          settle(false, "interrupted");
          return;
        }
        session.turn = null;
        // Keep Stop available while sendTurn prepares the replacement.
        active.set(threadId, {
          turnId: t.turnId,
          stop: () => {
            if (t.settled) return;
            ackSteers({ ...session, steerAcks }, false);
            settle(false, "interrupted", null, undefined, t);
          },
        });
        emit({ ...base(threadId, t.turnId), type: "turn.retrying", attempt: 1, delayMs: 0, reason: "timeout" });
        if (t.settled) return;
        void sendTurn({
          ...request,
          text,
          resumeCursor: session.sessionId ?? undefined,
          resumeFallback: { ...request.resumeFallback, text: [request.resumeFallback?.text ?? request.text, text].filter(Boolean).join("\n\n") },
        }, t.turnId, { turn: t, steerAcks }).catch((error) => {
          if (t.settled) return;
          ackSteers({ ...session, steerAcks }, false);
          emit({ ...base(threadId, t.turnId), type: "runtime.error", message: error instanceof Error ? error.message : String(error) });
          settle(false, "exit_before_result", null, undefined, t);
        });
      };
      // A retained process can wake after `result` on its own: a background
      // Bash task's notification restarts the agent loop. That is real work,
      // so it gets a turn of its own instead of every ask being denied.
      const openContinuation = () => {
        if (session.turn || session.closing || session.child.exitCode !== null) return;
        if (sessions.get(threadId) !== session || active.has(threadId)) return;
        if (session.idleTimer) clearTimeout(session.idleTimer);
        session.idleTimer = null;
        session.wakeDeadline = null;
        const continuationId = newId();
        const timer = startTurnTimer({ engine: "claude", model: session.request.model, effort: session.request.effort ?? null });
        session.turn = { turnId: continuationId, settled: false, sawStreamDelta: false, continuation: true, timer };
        active.set(threadId, {
          stop: () => {
            killCliTree(session.child);
            beginClose(threadId, "interrupted");
            settle(false, "interrupted");
          },
          turnId: continuationId,
          broker: session.broker,
        });
        emit({ ...base(threadId, continuationId), type: "turn.started" });
      };
      const currentTurnId = () => session.turn?.turnId ?? turnId;
      const toolCalls = new Map<string, { at: number; name: string; input: unknown; summary?: string; messageId?: string; command?: "running" | "moved"; taskId?: string }>();
      let streaming = false;
      let callingId: string | undefined;
      session.moveCommands = () => {
        if (!session.turn?.lineWaits || streaming) return;
        const open = [...toolCalls].filter(([, call]) => call.messageId && call.messageId === callingId);
        // any other open call still holds the turn, or needs this command's result
        if (open.some(([, call]) => !call.command)) return;
        for (const [id, call] of open) {
          if (call.command === "moved") continue;
          call.command = "moved";
          void writeControl(session, threadId, { type: "control_request", request_id: newId(), request: { subtype: "background_tasks", tool_use_id: id } });
        }
      };
      let droppedLate = false;

      const handleLine = (line: string) => {
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          return;
        }
        appendNative(threadId, { dir: "in", source: "claude.sdk.message", msg: o });
        const merging = session.turn?.merging;
        if (o.type === "stream_event" && !o.parent_tool_use_id && o.event?.type !== "content_block_stop") {
          // a moved command or a line not read yet keeps the turn open
          const last = o.event?.delta?.stop_reason === "end_turn" && !merging && !session.moved.size && !session.turn?.unsentSteers;
          if (last && session.turn) session.turn.saidLast = heldReplies.has(threadId);
          releaseReply(threadId, last);
        }
        if (merging && !o.parent_tool_use_id && (o.type === "stream_event" || o.type === "assistant")) {
          merging.held.push(o);
          return;
        }
        if (session.turn?.quietEnd === "interrupt" && !o.parent_tool_use_id && (o.type === "stream_event" || o.type === "assistant" || o.type === "user")) return;
        dispatch(o);
      };

      const resumeRejected = (t: NonNullable<Session["turn"]>, diagnostic: string) => Boolean(
        t.launch &&
        sessionId &&
        t.launch.request.resumeFallback &&
        !t.sawStreamDelta && !t.shown && !t.toolStarted &&
        isResumeCursorRejected(diagnostic),
      );

      const startFresh = (t: NonNullable<Session["turn"]>) => {
        const launch = t.launch!;
        session.broker?.pause();
        session.broker?.close();
        if (session.mcpConfigPath) {
          try {
            rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
          } catch {}
          session.mcpConfigPath = null;
        }
        sessions.delete(threadId);
        t.narrationNotice = undefined;
        session.turn = null;
        active.delete(threadId);
        retryState.delete(threadId);
        emit({ ...base(threadId, t.turnId), type: "turn.retrying", attempt: 1, delayMs: 0, reason: "resume_cursor" });
        void sendTurn({
          ...launch.request,
          text: launch.request.resumeFallback!.text,
          system: launch.request.resumeFallback!.freshSystem?.() ?? launch.request.system,
          resumeCursor: undefined,
          resumeFallback: undefined,
        }, t.turnId, { steerAcks: launch.steerAcks }).catch((error) => {
          ackSteers(launch, false);
          emit({
            ...base(threadId, t.turnId),
            type: "runtime.error",
            message: error instanceof Error ? error.message : String(error),
          });
          t.timer.mark("turnDone");
          t.timer.finish();
          emit({ ...base(threadId, t.turnId), type: "turn.completed",
            ok: false,
            stopReason: "resume_fallback_failed",
            cost: null,
          });
        });
      };

      const dispatch = (o: any) => {
        // a closed or replaced process outlives its turns; its output belongs to none
        if (session.closing || sessions.get(threadId) !== session) {
          if (!droppedLate) console.warn(`claude session for ${threadId} closed; dropping its late output`);
          droppedLate = true;
          return;
        }
        // a prepared process belongs to no turn until one takes it; a model or effort switch's reply still lands
        if (session.prepared && o.type !== "control_response") return;
        // a subagent's output belongs to the turn that spawned it, and a replayed echo (set_model's) to none; neither opens one
        if (
          !session.turn &&
          !o.parent_tool_use_id &&
          ((o.type === "system" && o.subtype === "init") || o.type === "stream_event" || o.type === "assistant" || (o.type === "user" && !o.isReplay))
        ) {
          openContinuation();
        }
        if (session.turn?.promptAccepted && !o.parent_tool_use_id && o.type !== "system") session.turn.trace?.mark("first_event");
        switch (o.type) {
          case "system":
            if (o.subtype === "init") {
              if (typeof o.claude_code_version === "string") cliVersion = o.claude_code_version;
              if (o.parent_tool_use_id) break;
              if (typeof o.session_id === "string") session.sessionId = o.session_id;
              emit({ ...base(threadId, currentTurnId()), type: "session.started", sessionId: o.session_id, model: o.model });
            } else if (o.subtype === "compact_boundary") {
              if (o.parent_tool_use_id || (o.session_id ?? session.sessionId) !== session.sessionId) break;
              const { prompt, shortening } = session.turn ?? {};
              const chatBack = shortening?.answered.size ? shortening.answered.size === shortening.parts.length : undefined;
              emit({ ...base(threadId, currentTurnId()), type: "session.compacted", sessionId: session.sessionId, prompt, point: o.compact_metadata?.pre_tokens, chatBack });
              if (session.turn) {
                session.turn.shortening = undefined;
                session.turn.compactSize = undefined;
              }
              session.callsSinceShortened = new Set();
            } else if (o.subtype === "thinking_tokens") {
              emit({ ...base(threadId, currentTurnId()), type: "item.updated", itemType: "reasoning", tokens: o.estimated_tokens });
            } else if (o.subtype === "status" && o.status === "requesting") {
              if (o.parent_tool_use_id) break;
              if (session.turn) {
                const launch = session.turn.launch;
                const taken = pendingUserLines(session);
                if (taken.length) {
                  const request = launch?.request ?? session.request;
                  const { text, resumeFallback } = request;
                  session.request = {
                    ...request,
                    text: [text, ...taken].filter(Boolean).join("\n\n"),
                    resumeFallback: { ...resumeFallback, text: [resumeFallback?.text ?? text, ...taken].filter(Boolean).join("\n\n") },
                  };
                  if (launch) launch.request = session.request;
                }
                session.turn.unsentSteers = 0;
                session.turn.lineWaits = false;
                session.turn.requested = true;
                clearTimeout(session.turn.mergeGuard);
                session.turn.mergeGuard = undefined;
                // a Stop hook sent it back to work, and no token says so yet
                if (session.turn.saidLast) emit({ ...base(threadId, currentTurnId()), type: "turn.stage", stage: "prompt-sent" });
                session.turn.saidLast = false;
              }
              for (const [taskId, { ended }] of session.moved) if (ended) session.moved.delete(taskId);
              if (session.turn?.launch) ackSteers(session.turn.launch, true);
              ackSteers(session, true);
            } else if (o.subtype === "task_started" && o.is_backgrounded === false) {
              // the CLI can move a command only from here on
              const call = toolCalls.get(o.tool_use_id);
              if (call?.name === "Bash" || call?.name === "PowerShell") {
                call.command = "running";
                call.taskId = o.task_id;
                session.moveCommands?.();
              }
            } else if (((o.subtype === "task_started" && o.is_backgrounded === true) || (o.subtype === "task_updated" && o.patch?.is_backgrounded === true)) && typeof o.task_id === "string") {
              // between turns only background work starts tasks; inherit from it
              session.background.set(o.task_id, {
                at: Date.now(),
                auto: session.turn ? session.auto : backgroundAuto(session),
                autoAttended: session.turn ? session.autoAttended : backgroundAutoAttended(session),
                webhook: session.turn ? session.webhook : backgroundWebhook(session),
              });
              const moved = [...toolCalls].find(([, call]) => call.command === "moved" && call.taskId === o.task_id);
              if (moved) session.moved.set(o.task_id, { toolUseId: moved[0] });
            } else if (o.subtype === "task_notification" && typeof o.task_id === "string") {
              const tracked = session.background.delete(o.task_id);
              const moved = session.moved.get(o.task_id);
              if (moved && !moved.ended) {
                moved.ended = true;
                const exit = /exit code (\d+)\)?$/.exec(String(o.summary ?? ""))?.[1];
                const failed = o.status !== "completed";
                dispatch({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: moved.toolUseId, is_error: failed, content: failed && exit ? `Exit code ${exit}` : "" }] } });
              }
              // a duplicate never renews the deadline; a later task's completion may
              if (!session.turn && !session.closing && !wakeDue(session) && (tracked || session.wakeDeadline === null)) {
                session.wakeDeadline = Date.now() + SESSION_IDLE_MS;
              }
            }
            break;
          case "stream_event": {
            if (session.turn) session.turn.promptAccepted = true;
            // subagent narration is dropped — N parallel Tasks would
            // interleave their prose into one bubble (upstream-verified bug)
            if (o.parent_tool_use_id) break;
            session.turn?.trace?.mark("first_event");
            const ev = o.event ?? {};
            if (session.turn && ev.type === "message_start") session.turn.refusal = false;
            if (session.turn && ev.type === "message_delta" && ev.delta?.stop_reason === "refusal") session.turn.refusal = true;
            if (ev.type === "message_start") session.turn?.trace?.mark("claude_message_start");
            if (ev.type === "message_start") streaming = true;
            if (ev.type === "message_stop") {
              streaming = false;
              session.moveCommands?.();
            }
            if (ev.type === "content_block_start" && String(ev.content_block?.type ?? "").endsWith("tool_use") && session.turn) {
              session.turn.toolStarted = true;
            }
            // thinking can stream redacted (every delta empty), so the block start is the only sign of it
            if (ev.type === "content_block_start" && ev.content_block?.type === "thinking") {
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "reasoning_text", delta: "" });
            }
            if (ev.type !== "content_block_delta") break;
            const d = ev.delta ?? {};
            if (d.type === "text_delta" && typeof d.text === "string" && d.text) {
              session.turn?.trace?.mark("claude_stdout_text");
              if (session.turn) {
                session.turn.sawStreamDelta = true;
                session.turn.shown = true;
              }
              session.turn?.timer.mark("firstVisible");
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "assistant_text", delta: d.text });
            } else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) {
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "reasoning_text", delta: d.thinking });
            }
            break;
          }
          case "assistant": {
            if (o.error && !o.parent_tool_use_id && session.turn) session.turn.usageFailure = o;
            if (session.turn && o.error !== "authentication_failed") session.turn.promptAccepted = true;
            if (!o.parent_tool_use_id) session.turn?.trace?.mark("first_event");
            const msg = o.message ?? {};
            if (session.turn && !o.parent_tool_use_id && msg.stop_reason) session.turn.refusal = msg.stop_reason === "refusal";
            // a subagent's final report is the main agent's input, not a reply
            if (!o.parent_tool_use_id && !o.error) {
              const turn = session.turn;
              const messageId: string | undefined = msg.id || undefined;
              // A later assistant message is a new response unless it carries this id.
              if (turn?.narrationNotice && (turn.narrationNotice.messageId === undefined || turn.narrationNotice.messageId !== messageId)) {
                turn.narrationNotice = undefined;
              }
              const streamed = Boolean(turn?.sawStreamDelta);
              let sawPlain = false;
              for (const segment of replySegments(msg.content, o.narration_block_indexes)) {
                if (turn) turn.shown = true;
                if (segment.summarized) {
                  // no delta: a summary must not flash as an unlabeled reply
                  turn?.timer.mark("firstVisible");
                  emit({
                    ...base(threadId, currentTurnId()),
                    type: "item.completed",
                    itemType: "assistant_text",
                    text: segment.text,
                    summarized: true,
                  });
                  if (turn && !turn.settled) {
                    const pending = turn.narrationNotice ?? { parts: [], messageId };
                    pending.parts.push(segment.text);
                    turn.narrationNotice = pending;
                  }
                  continue;
                }
                sawPlain = true;
                // fallback delta for CLIs/paths that never streamed the block
                if (!streamed) {
                  turn?.timer.mark("firstVisible");
                  emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "assistant_text", delta: segment.text });
                }
                releaseReply(threadId);
                heldReplies.set(threadId, { ...base(threadId, currentTurnId()), type: "item.completed", itemType: "assistant_text", text: segment.text });
                if (!streaming) releaseReply(threadId);
              }
              if (turn && sawPlain) turn.sawStreamDelta = false;
              const blocks = Array.isArray(msg.content) ? msg.content : [];
              let callsTool = false;
              for (const block of blocks) {
                if (block?.type === "tool_use") callsTool = true;
              }
              if (turn && callsTool) turn.toolStarted = true;
              if (turn && !turn.settled && callsTool && turn.narrationNotice?.parts.length) {
                const summary = turn.narrationNotice.parts.join(" / ");
                turn.narrationNotice = undefined;
                // Quoted summary of prose the CLI hid between tool calls; one per user message.
                if (!turn.narrationNoticeSent) {
                  turn.narrationNoticeSent = true;
                  void deliverSteer(session, threadId, narrationNotice(summary), false);
                }
              }
            }
            for (const b of Array.isArray(msg.content) ? msg.content : []) {
              if (b?.type === "tool_use") {
                const call = originalCatalogCall(b.name, b.input);
                const summary = claudeToolSummary(call.name, call.input, cwd);
                const messageId = o.parent_tool_use_id ? undefined : msg.id;
                if (messageId) callingId = messageId;
                toolCalls.set(b.id, { at: Date.now(), name: call.name, input: call.input, summary, messageId });
                emit({
                  ...base(threadId, currentTurnId()),
                  type: "item.started",
                  itemType: "tool",
                  itemId: b.id,
                  title: call.name,
                  ...(summary ? { summary } : {}),
                });
              }
            }
            if (msg.usage) {
              session.turn?.trace?.request(msg.id ?? o.request_id ?? o.uuid, { ...claudeUsage(msg.usage)!, cacheCreation: msg.usage.cache_creation_input_tokens }, Boolean(o.parent_tool_use_id));
              // this call's whole prompt: cache reads and writes fill the window too
              const prompt = (msg.usage.input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0);
              // a subagent's calls carry its own context, not this session's
              if (!o.parent_tool_use_id) session.callsSinceShortened?.add(msg.id ?? o.request_id ?? o.uuid);
              if (session.turn && !o.parent_tool_use_id) {
                session.turn.shortening = undefined;
                if (!session.turn.compactSize?.pending) session.turn.compactSize = undefined;
                session.turn.prompt = { first: session.turn.prompt?.first ?? prompt, last: prompt };
                if (msg.model) session.turn.model = msg.model;
              }
              emit({
                ...base(threadId, currentTurnId()),
                type: "thread.token-usage.updated",
                input: prompt,
                output: msg.usage.output_tokens || 0,
                ...(typeof msg.usage.cache_read_input_tokens === "number"
                  ? { cachedInput: msg.usage.cache_read_input_tokens }
                  : {}),
              });
            }
            break;
          }
          case "control_cancel_request": {
            const t = session.turn;
            const pending = t?.compactSize?.pending;
            if (t && pending?.delete(o.request_id) && !pending.size) t.compactSize = undefined;
            t?.shortening?.answered.delete(o.request_id);
            break;
          }
          case "control_request": {
            const request = o.request;
            if (request?.subtype !== "hook_callback") break;
            const hook = request.input;
            const part = CHAT_HOOKS.indexOf(request.callback_id);
            if (part >= 0) {
              // a session that fills up again this fast would end its turn on "Autocompact is thrashing"
              const refilled = session.callsSinceShortened !== undefined && session.callsSinceShortened.size <= 3;
              const t = session.turn;
              let text: string | undefined;
              if (t && !hook?.agent_id && hook?.hook_event_name === "SessionStart" && hook.source === "compact" && (hook.session_id ?? session.sessionId) === session.sessionId) {
                // SessionStart precedes compact_boundary and can arrive without a compacting status.
                if (!refilled && !t.shortening && !t.compactSize && session.request.chatBack && tidyQuarter()) {
                  const id = newId();
                  t.compactSize = { id, pending: new Map() };
                  void writeControl(session, threadId, { type: "control_request", request_id: id, request: { subtype: "get_context_usage", detail: "summary" } })
                    .then((written) => {
                      if (!written && t.compactSize?.id === id && session.turn === t) dispatch({ type: "control_response", response: { request_id: id, subtype: "error" } });
                    });
                }
                if (t.compactSize?.pending) {
                  t.compactSize.pending.set(o.request_id, () => dispatch(o));
                  break;
                }
                const { parts, answered } = t.shortening ??= { parts: refilled ? [] : session.request.chatBack?.(t.prompt, t.compactSize?.point) ?? [], answered: new Map() };
                if (![...answered.values()].includes(part)) text = parts[part];
                if (text) answered.set(o.request_id, part);
              }
              const response = text ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } } : {};
              void writeControl(session, threadId, { type: "control_response", response: { subtype: "success", request_id: o.request_id, response } })
                .then((written) => { if (!written) t?.shortening?.answered.delete(o.request_id); });
              break;
            }
            if (request.callback_id === NOTE_HOOK) {
              // the turn ends on the quiet tool, and a helper's own call is not the chat
              const back = !session.turn || hook?.agent_id || hook?.tool_name === QUIET_TOOL || (hook?.session_id ?? session.sessionId) !== session.sessionId ? undefined : session.request.noteBack?.();
              const missed = back?.given();
              const response = back ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: back.text } } : {};
              void writeControl(session, threadId, { type: "control_response", response: { subtype: "success", request_id: o.request_id, response } })
                .then((written) => { if (!written) missed?.(); });
              break;
            }
            if (request.callback_id !== QUIET_HOOK) break;
            const id = hook?.tool_use_id;
            const t = session.turn;
            // PostToolUse carries the result before the CLI sends its user frame.
            // Publish it once so the usual user-in-turn check decides the callback.
            const quiet = !hook?.agent_id && hook?.hook_event_name === "PostToolUse" && hook.tool_name === QUIET_TOOL && toolCalls.get(id)?.name === QUIET_TOOL;
            if (t && quiet) {
              t.inQuietHook = true;
              dispatch({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: hook.tool_response }] } });
              t.inQuietHook = false;
              (t.hookResults ??= new Set()).add(id);
            }
            const response = quiet && t?.quietEnd === "hook" ? { continue: false, stopReason: "No reply needed." } : {};
            void writeControl(session, threadId, { type: "control_response", response: { subtype: "success", request_id: o.request_id, response } });
            break;
          }
          case "user":
            for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
              if (b.type === "tool_result") {
                if (session.turn?.hookResults?.delete(b.tool_use_id)) continue;
                session.turn?.trace?.delivered("tool-result", () => ({ tool_output: firstText(b.content) }));
                // this result only says the command moved; its row ends with the task
                if ([...session.moved.values()].some(({ toolUseId, ended }) => toolUseId === b.tool_use_id && !ended)) continue;
                const call = toolCalls.get(b.tool_use_id);
                toolCalls.delete(b.tool_use_id);
                const outputText = firstText(b.content);
                const summary = call?.name === "Bash" ? claudeToolSummary(call.name, call.input, cwd, outputText.slice(0, 40)) : undefined;
                const detail = call
                  ? claudeToolDetail(call.name, call.input, outputText, Boolean(b.is_error))
                  : undefined;
                const errorCode = b.is_error ? safeToolErrorCode({ toolName: call?.name, text: outputText }) : undefined;
                const input = call?.input && typeof call.input === "object" ? call.input as Record<string, unknown> : {};
                const path = input.file_path ?? input.notebook_path;
                emit({
                  ...base(threadId, currentTurnId()),
                  type: "item.completed",
                  itemType: "tool",
                  itemId: b.tool_use_id,
                  ok: !b.is_error,
                  ...(!b.is_error && call && ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(call.name) && typeof path === "string" ? { writes: [path] } : {}),
                  ...(summary && summary !== call?.summary ? { summary } : {}),
                  ...(call ? { durationMs: Date.now() - call.at } : {}),
                  ...(call ? claudeShell(call.name, call.input, Boolean(b.is_error), firstText(b.content)) : {}),
                  ...(detail ? { detail } : {}),
                  ...(errorCode ? { errorCode } : {}),
                });
              }
            }
            session.moveCommands?.();
            break;
          case "rate_limit_event": {
            // the account's subscription windows, read by the CLI from the
            // API's rate-limit headers. Per account, so the harness keeps
            // the newest per instance rather than banking it on the task
            const windows = claudeRateLimitWindows(o.rate_limit_info);
            if (session.turn && windows.length > 0) {
              const relevant = windows.filter((w) => appliesToModel(w.id, session.request.model ?? ""));
              session.turn.usageWindows = [...new Map([...(session.turn.usageWindows ?? []), ...relevant].map((w) => [w.id, w])).values()];
            }
            if (windows.length > 0) emit({ ...base(threadId, currentTurnId()), type: "account.rate-limits.updated", windows });
            break;
          }
          case "control_response": {
            const size = session.turn?.compactSize;
            if (size?.pending && size.id === o.response?.request_id) {
              const usage = o.response.subtype === "success" ? o.response.response : undefined;
              if (usage?.isAutoCompactEnabled === true && Number.isSafeInteger(usage.autoCompactThreshold) && usage.autoCompactThreshold > 0) size.point = usage.autoCompactThreshold;
              const hooks = size.pending;
              size.pending = undefined;
              for (const answer of hooks.values()) answer();
              break;
            }
            session.replies.get(o.response?.request_id)?.(o.response?.subtype === "success");
            break;
          }
          case "result": {
            const total = typeof o.total_cost_usd === "number" && Number.isFinite(o.total_cost_usd) && o.total_cost_usd >= 0
              ? o.total_cost_usd : null;
            const cost = resultModelCost(o.model_usage_since_last_result) ??
              (total !== null && previousTotalCost !== null && total >= previousTotalCost ? total - previousTotalCost : null);
            previousTotalCost = total;
            const usage = claudeUsage(o.usage);
            session.turn?.trace?.mark("native_completion");
            const assistant = session.turn?.usageFailure;
            const reason = engineFailure("claude", { source: "result", result: o, assistant }, cliVersion ?? errorVersion);
            if (session.turn && (reason === "safety" || (session.turn.refusal && !o.stop_reason && !o.parent_tool_use_id))) {
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", safetyRefusal: "Claude", message: typeof o.result === "string" ? o.result : "" });
              settle(false, "refusal", cost, usage);
              break;
            }
            if (o.is_error === true && session.turn) {
              session.turn.usageReason = reason;
              session.turn.usageFailure = reason === "limit" || reason === "model-limit" ? claudeLimitResult(o, assistant) : o;
            }
            const interrupted = Boolean(session.turn?.merging);
            if (session.turn?.merging) {
              const t = session.turn;
              const { held } = t.merging!;
              t.merging = undefined;
              if (o.is_error === true && t.unsentSteers) {
                // the interrupt landed; the CLI answers the steer next, the first message still in its history
                t.requested = false;
                t.carried = {
                  cost: addResultCost(t.carried?.cost, cost),
                  usage: t.carried?.usage ? addUsage(t.carried.usage, usage) : usage,
                };
                break;
              }
              // the reply finished before the CLI read the interrupt
              if (o.is_error !== true) for (const line of held) dispatch(line);
              // otherwise the run aborted: its held events stay dropped and the turn settles below
            }
            if (session.turn?.quietEnd === "interrupt" && o.is_error === true) {
              const t = session.turn;
              t.quietEnd = undefined;
              if (!t.unsentSteers && !session.moved.size) {
                settle(true, "end_turn", cost, usage);
                break;
              }
              // a steer raced the interrupt; the CLI answers it next
              t.requested = false;
              t.carried = { cost: addResultCost(t.carried?.cost, cost), usage: t.carried?.usage ? addUsage(t.carried.usage, usage) : usage };
              break;
            }
            if (session.turn) session.turn.narrationNotice = undefined;
            // a local host's window is the catalog's; the CLI only guesses it
            if (session.turn && !injected.injected) {
              const window = o.modelUsage?.[session.turn.model ?? ""]?.contextWindow;
              if (Number.isSafeInteger(window) && window > 0) session.turn.contextWindow = window;
            }
            // A steer that missed the last request is answered as its own
            // query right after this `result`. Settling here frees the thread
            // under it, so a queued send races the CLI and lands out of order.
            if (o.is_error !== true && session.turn?.unsentSteers) {
              const t = session.turn;
              t.quietEnd = undefined;
              t.unsentSteers = 0;
              // the reply overtook them; the next request reports that
              for (const pending of session.steerAcks) pending.afterReply = true;
              t.carried = {
                cost: addResultCost(t.carried?.cost, cost),
                usage: t.carried?.usage ? addUsage(t.carried.usage, usage) : usage,
              };
              break;
            }
            // result.usage is for this result. Settle adds any held result.
            if (o.is_error === true) {
              const errors = Array.isArray(o.errors) ? o.errors.filter((error: unknown) => typeof error === "string") : [];
              const text = [typeof o.result === "string" ? o.result : "", ...errors].join("\n");
              // the CLI reports a missing session here, before it exits
              if (session.turn && resumeRejected(session.turn, text)) {
                startFresh(session.turn);
                killCliTree(child);
                break;
              }
              if (!injected.injected && reason === "signed-out") {
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: "Claude is not signed in.", setup: true, signIn: true, signedOut: true });
                if (!hasLiveBackgroundWork(session)) closeSession(threadId, "authentication failed");
              } else if (text.trim() && session.turn && !interrupted && !session.closing
                && !chatUsageLimit("claude", session.turn.usageFailure, session.turn.usageWindows, !injected.injected, Date.now(), reason)) {
                const t = session.turn;
                const verdict = classifyError({ text: typeof o.result === "string" ? o.result : "" });
                // the CLI retries 5xx and 529 itself but not an edge page (a
                // Cloudflare 403): resend on this live process, unless the
                // turn already showed or did work
                if (t.launch && !t.launch.retry.cancelled && verdict.reason === "edge_error" && !t.sawStreamDelta && !t.shown && !t.toolStarted
                  && !t.unsentSteers && t.launch.retry.attempt < retryAttempts(verdict.reason) - 1) {
                  clearTimeout(t.mergeGuard);
                  session.broker?.pause();
                  session.turn = null;
                  retryTurn(t, t.launch, verdict.reason, () => session.sessionId ?? undefined);
                  break;
                }
                // the CLI already retried; a limit gets its own row from settle, and a size its code, however it is worded
                const code = [o.stop_reason, o.terminal_reason].find((reason) => typeof reason === "string" && saysTooLong(reason));
                const denied = !injected.injected && !t.promptAccepted && !t.sawStreamDelta && !t.shown && !t.toolStarted &&
                  o.api_error_status === 403 && o.api_error === "permission_error" && o.result === "Your organization does not allow Claude Code for this account.";
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: code ?? text.trim(),
                  ...(denied && { permissionDenied: true as const }), ...(!injected.injected && reason === "payment" ? { paymentDue: true } : {}) });
              }
            }
            if (session.turn && session.moved.size && o.is_error !== true) {
              const t = session.turn;
              t.launch = undefined;
              t.quietEnd = undefined;
              t.requested = false;
              t.shown = false;
              t.carried = { cost: addResultCost(t.carried?.cost, cost), usage: t.carried?.usage ? addUsage(t.carried.usage, usage) : usage };
              break;
            }
            session.turn?.trace?.reconcile(usage);
            const quiet = session.turn?.quietEnd === "hook" && o.is_error !== true;
            settle(o.is_error !== true, quiet ? "end_turn" : o.stop_reason ?? o.terminal_reason ?? null, cost, usage);
            break;
          }
        }
      };

      let buf = "";
      readCliText(child.stdout, (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) handleLine(line);
        }
      });

      readCliText(child.stderr, (c) => {
        if (session.turn) session.turn.usageStderr = ((session.turn.usageStderr ?? "") + c).slice(-8192);
        session.stderr += c;
        if (session.stderr.length > 8192) session.stderr = session.stderr.slice(-8192);
      });

      child.on("error", (e) => {
        if (!session.turn || session.closing || session.turn.settled) return;
        emit({ ...base(threadId, currentTurnId()), type: "runtime.error", ...describeSpawnFailure(e, config.cli, cwd) });
        settle(false, "spawn_error");
      });

      child.on("close", (code) => {
        ackSteers(session, false);
        // a turn still running when the process died is a failed turn; a
        // process that exited between turns (idle close, contract change)
        // is just a session ending
        // A retained process may be on a later turn than the one that
        // spawned it: retry, cancel and relaunch THAT turn, not this
        // closure's, or the harness sees a settled id and stays busy.
        const t = session.turn;
        const launch = t?.launch;
        if (t && !t.settled) {
          const message = `claude exited ${code} before result${session.stderr ? `: ${session.stderr.trim().slice(-300)}` : ""}`;
          if (code !== 0 && !t.usageFailure) {
            t.usageFailure = t.usageStderr?.trim();
            t.usageReason = engineFailure("claude", { source: "exit", code, stderr: t.usageStderr ?? "" }, cliVersion ?? errorVersion);
          }
          const limit = chatUsageLimit("claude", t.usageFailure, t.usageWindows, !injected.injected, Date.now(), t.usageReason);
          if (resumeRejected(t, session.stderr)) {
            startFresh(t);
            return;
          }
          const verdict = classifyError({ exitCode: code, stderr: message });
          if (
            launch &&
            !launch.retry.cancelled &&
            !limit &&
            code !== 0 &&
            verdict.transient &&
            !t.sawStreamDelta && !t.shown && !t.toolStarted &&
            launch.retry.attempt < retryAttempts(verdict.reason) - 1
          ) {
            // the CLI is gone; drop it before the relaunch spawns another
            const failedBroker = session.broker;
            session.broker = undefined;
            failedBroker?.pause();
            failedBroker?.close();
            if (session.mcpConfigPath) {
              try {
                rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
              } catch {}
              session.mcpConfigPath = null;
            }
            sessions.delete(threadId);
            session.turn = null;
            retryTurn(t, launch, verdict.reason, () => session.sessionId ?? sessionId ?? undefined);
            return;
          }
          retryState.delete(threadId);
          if (!limit) emit({
            ...base(threadId, currentTurnId()),
            type: "runtime.error",
            message,
            ...(!injected.injected && t.usageReason === "signed-out" && { setup: true, signIn: true, signedOut: true }),
            ...(!injected.injected && t.usageReason === "payment" && { paymentDue: true }),
          });
          settle(false, "exit_before_result");
        }
        if (session.idleTimer) clearTimeout(session.idleTimer);
        unprepare(session, "exited");
        session.broker?.close();
        if (session.mcpConfigPath) {
          try {
            rmSync(dirname(session.mcpConfigPath), { recursive: true, force: true });
          } catch {}
        }
        if (sessions.get(threadId) === session) {
          sessions.delete(threadId);
          lastSpawn.delete(threadId);
          if (session.webhook) {
            brokerGeneration.delete(threadId);
            emit({ ...base(threadId, currentTurnId()), type: "session.exited", reason: code === 0 ? undefined : "exit_before_result" });
          }
          const plan = plans.get(threadId);
          if (plan && session.sessionId) plan.resumeCursor = session.sessionId;
        }
      });

      if (hooks && !session.systemDeferred && child.pid !== undefined) void initialize(session, threadId, hooks);
      if (lease) {
        const prepared = lease;
        lease.attach({
          session: { kind: "loaded", id: session.sessionId! },
          alive: () => usable(session),
          close: async (why) => {
            if (session.prepared !== prepared && !session.closing) return;
            if (sessions.get(threadId) === session) closeSession(threadId, `prepared ${why}`);
            killCliTree(child);
            if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once("close", resolve));
          },
        });
        lease.ready();
        armIdle(threadId);
        return { turnId };
      }

      const stop = () => {
        retry.cancelled = true;
        retryAbort.abort();
        killCliTree(child);
        // Release the thread now. On Windows killCliTree is async taskkill, so
        // waiting for `close` before active.delete rejects Resume-after-Stop
        // with "a turn is already running on this thread". Keep the broker
        // listening until the child exits (or a replacement sendTurn binds).
        beginClose(threadId, "interrupted");
        settle(false, "interrupted");
        if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
      };
      active.set(threadId, { stop, turnId, broker });

      // prompt over stdin as a stream-json message — never argv (ARG_MAX).
      // stdin stays OPEN: that is what keeps the session alive for a
      // mid-turn steer or the next turn; closeSession() ends it.
      if (!(await sendFirst(session))) {
        if (session.turn?.turnId !== turnId) return { turnId };
        settle(false, "stdin_write_failed");
        closeSession(threadId, "stdin write failed");
      }

      return { turnId };
    };

    /** Same stdin write and unsent-steer count as a user steer. */
    const deliverSteer = async (
      s: Session,
      threadId: string,
      text: string,
      attachImages = true,
      consumed?: (taken: boolean, afterReply?: boolean) => void,
      userText?: string,
    ): Promise<boolean> => {
      const turn = s.turn;
      if (turn?.opening && (!await turn.opening || s.turn !== turn)) return false;
      if (!turn || turn.settled || s.closing || s.child.exitCode !== null) return false;
      turn.unsentSteers = (turn.unsentSteers ?? 0) + 1;
      const pending: Session["steerAcks"][number] = { ack: consumed, text: userText, restartText: turn.mergeGuard ? text : userText };
      if (consumed || pending.restartText !== undefined) s.steerAcks.push(pending);
      return writeUser(s, threadId, text, attachImages).then((written) => {
        if (pending.transferred) return true;
        if (!written && turn.unsentSteers) turn.unsentSteers -= 1;
        if (!written) s.steerAcks = s.steerAcks.filter((line) => line !== pending);
        return written;
      });
    };

    /** A user message into the running turn: the CLI delivers it before its
     * next model call. False when nothing is running here to steer. */
    const steer = (
      threadId: string,
      text: string,
      consumed?: (taken: boolean, afterReply?: boolean) => void,
      opts?: { fromUser?: boolean; peerTurn?: boolean; typed?: boolean; approval?: "ask" | "auto" },
    ): Promise<boolean> => {
      const s = sessions.get(threadId);
      if (!s || (opts?.approval && (opts.approval === "auto") !== s.auto && (s.auto || s.moved.size))) return Promise.resolve(false);
      const turn = s.turn;
      const userText = opts?.fromUser || opts?.typed ? text : undefined;
      if (turn) turn.narrationNoticeSent = false;
      if (opts?.fromUser && turn && !turn.settled && !s.closing && s.child.exitCode === null) {
        if (opts.typed && !s.request.hosted) turn.lineWaits = true;
        // a peer turn keeps its in-flight reply; the steer follows it
        if (turn.requested && !turn.shown && !turn.toolStarted && !turn.merging && !opts?.peerTurn) {
          // A running reply never sees a line written after its request; the CLI reads the interrupt first.
          turn.merging = { held: [] };
          void writeControl(s, threadId, { type: "control_request", request_id: newId(), request: { subtype: "interrupt" } }).then((written) => {
            if (!written) console.warn(`claude steer interrupt for ${threadId} failed to send; keeping the steer as a follow-up`);
          });
          turn.mergeGuard = setTimeout(() => s.restartTurn?.(), MERGE_GUARD_MS);
          turn.mergeGuard.unref?.();
        } else if (turn.shown) text = `${SHOWN_STEER_NOTE}\n\n${text}`;
      }
      const sent = deliverSteer(s, threadId, text, true, consumed, userText);
      if (!turn?.mergeGuard) s.moveCommands?.();
      return sent;
    };

    const lateAuth = lateClaudeAuth();
    // The row's deadline can expire while the added account's CLI is still reading its login.
    const checking = () => lateAuth.pending() || Boolean(confirmed && input.account && authLines.get(`${config.cli}\n${input.account.home}`)?.check);
    const authStatus = cachedSignIn(async () => {
      const status = await claudeAuthStatus(config.cli, claudeEnvironment(undefined, { ...process.env, ...input.environment }, input.account), execCli, input.account, AUTH_STATUS_MS, lateAuth);
      if (status.signedIn !== undefined || !checking()) admit(status);
      return status;
    }, (status) => status.signedIn === true);
    lateAuth.onLate((status) => {
      if (status.signedIn === undefined && checking()) return;
      if (status.signedIn !== undefined) authStatus.keep(status);
      admit(status);
    });
    const signInAnswer = (status: ClaudeAuth) => ({ authenticated: status.signedIn, account: status.account, reason: status.reason, accountIdentity: status.identity, ...(input.account && { accountAuthenticated: status.engineSignedIn }) });
    // An answer read in the sign-out's line is the newest one: it replaces the kept answer, as a check through snapshot() does.
    const afterSignInCheck = <T,>(work: (answer: Pick<ProviderSnapshot, "authenticated" | "account" | "accountIdentity" | "accountAuthenticated" | "reason">) => Promise<T>, opts?: { fresh?: boolean; signal?: AbortSignal }) =>
      claudeAfterAuthCheck(config.cli, claudeEnvironment(undefined, { ...process.env, ...input.environment }, input.account), execCli, input.account, (status) => {
        opts?.signal?.throwIfAborted();
        authStatus.keep(status);
        if (status.signedIn !== undefined) lateAuth.record(status);
        admit(status);
        return work(signInAnswer(status));
      }, opts);
    const subscriptionIdentity = async () => {
      const status = lateAuth.overdue() ? undefined : await authStatus(true);
      if (status?.signedIn !== undefined) return status.identity;
      if (accountBlocked || !confirmed?.identity) return;
      const matches = input.account ? admitted() : sameClaudeLogin(claudeConfigDir(baseEnvironment), confirmed.account, baseConfig);
      return matches ? confirmed.identity : undefined;
    };
    const snapshot = async (opts?: { rescan?: boolean; refresh?: boolean }): Promise<ProviderSnapshot> => {
      unanswered = true;
      const { version, failure } = await probeVersion(opts?.rescan);
      cliVersion = version;
      if (failure) return failure;
      const status = await authStatus(opts?.rescan || opts?.refresh);
      unanswered = status.signedIn === undefined;
      // claudeEnvironment strips ANTHROPIC_API_KEY, so turns run on the
      // CLI's own login (Pro/Max): the cost it reports is what the call
      // WOULD bill, not a charge
      return { state: "available", version, ...signInAnswer(status), ...(status.signedIn === undefined && checking() && { signInPending: true }), billing: "subscription" };
    };

    const keptText = createKeptText<{ child: ReturnType<typeof spawnHelper> }>(DRIVER_KIND, instanceId, incarnation);
    const quickKey = (quick: QuickText, system?: string) => JSON.stringify([quick, system]);
    const spawnHelper = (opts: { effort?: string; ephemeral?: boolean; lean?: boolean; system?: string; quick?: QuickText }) => {
      const wanted = opts.quick?.model ?? "claude-haiku-5-5";
      const childEnv = claudeEnvironment(wanted, { ...process.env, ...input.environment }, input.account);
      const model = opts.quick && !input.account ? applyClaudeInject(childEnv, wanted).model ?? wanted : wanted;
      const effort = opts.quick ? opts.quick.effort : opts.effort;
      if (opts.lean) mkdirSync(HELPER_DIR, { recursive: true });
      return spawnCli(
        config.cli,
        [
          "-p", "--model", model,
          // plain text input gives up after 3 s without a prompt, so a helper started ahead takes it as JSON
          ...(opts.quick ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", ""] : ["--output-format", "json"]),
          ...(opts.lean ? ["--safe-mode", "--tools", "", "--strict-mcp-config"] : []),
          ...(effort ? ["--effort", effort] : []),
          ...(opts.ephemeral ? ["--no-session-persistence"] : []),
          ...(opts.system ? ["--system-prompt", opts.system] : []),
        ],
        {
          ...launchPolicy,
          ...(opts.lean ? { cwd: HELPER_DIR } : {}),
          stdio: ["pipe", "pipe", "pipe"],
          // a helper prompt carries other people's words: no typed @path may attach a file
          env: { ...childEnv, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" },
        },
      );
    };

    /** Prompts go on stdin, never argv, since they can hold secrets.
     * `lean` drops customizations, tools, MCP and the repo cwd but keeps subscription auth. */
    const runHelper = (
      prompt: string,
      signal?: AbortSignal,
      timeoutMs = REVIEW_TIMEOUT_MS,
      effort?: "low",
      ephemeral = false,
      lean = false,
      onUsage?: UsageObserver,
      system?: string,
      quick?: QuickText,
    ): Promise<string> =>
      new Promise((resolve, reject) => {
        if (!admitted() || accountBlocked) return reject(new SignInRequired("Sign in to this Claude account before using helpers"));
        const kept = quick && keptText.take(quickKey(quick, system));
        const child = kept?.helper.child ?? spawnHelper({ effort, ephemeral, lean, system, quick });
        helpers += 1;
        let stdout = "";
        let stderr = "";
        let answered = false;
        let settled = false;
        const answer = (text: string, usage?: Parameters<UsageObserver>[0]) => {
          if (answered) return;
          answered = true;
          try { onUsage?.(usage); } catch {}
          resolve(text.trim());
        };
        const finish = (error?: Error, text = "", usage?: Parameters<UsageObserver>[0]) => {
          if (settled) return;
          settled = true;
          helpers -= 1;
          kept?.release();
          if (error && !answered) try { onUsage?.(usage); } catch {}
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else answer(text, usage);
        };
        const onAbort = () => {
          killCliTree(child);
          finish(new Error("Claude review aborted"));
        };
        const timer = setTimeout(() => {
          killCliTree(child);
          finish(new Error("Claude review timed out"));
        }, timeoutMs);
        timer.unref?.();
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        /** The one result line, or undefined while it is not whole. */
        const readReply = (): z.infer<typeof helperReplySchema> | undefined => {
          try {
            const reply = JSON.parse(quick ? `[${stdout.trim().split("\n").join()}]` : stdout);
            // with "verbose" on in the CLI's config, json mode prints every message as an array
            return helperReplySchema.safeParse(Array.isArray(reply) ? reply.findLast((item) => item?.type === "result") : reply).data ?? {};
          } catch {
            return undefined;
          }
        };
        const usageOf = (usage: any) => usage ? { ...claudeUsage(usage)!, cacheCreation: usage.cache_creation_input_tokens } : undefined;
        const deliver = (reply: z.infer<typeof helperReplySchema>, closed: boolean) => {
          const usage = usageOf(reply.usage);
          if (reply.result === undefined) return finish(new Error("Claude review returned no result"));
          if ((reply.stop_reason === "max_tokens" || reply.terminal_reason === "max_tokens") && reply.result.trimStart().startsWith("SUMMARY")) {
            return finish(new Error("Summary reached its output limit"), "", usage);
          }
          if (closed) finish(undefined, reply.result, usage);
          else answer(reply.result, usage);
        };
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.length > 1_000_000) {
            killCliTree(child);
            finish(new Error("Claude review output exceeded 1 MB"));
          } else if (!settled && chunk.endsWith("\n")) {
            // The CLI needs most of a second to exit after its answer; only that answer is waited for.
            const reply = readReply();
            if (reply?.is_error === false && reply.result !== undefined) deliver(reply, false);
          }
        });
        child.stderr.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-8_192);
        });
        child.on("error", (error) => finish(error));
        child.on("close", (code) => {
          const reply = readReply();
          if (code !== 0 || reply?.is_error) {
            const message = stderr.trim() || `Claude review exited ${code}`;
            const reason = reply?.is_error !== undefined ? engineFailure("claude", { source: "result", result: reply }, cliVersion ?? errorVersion)
              : engineFailure("claude", { source: "exit", code, stderr }, cliVersion ?? errorVersion);
            if (reason === "option") return finish(Object.assign(new Error(message), { unsupportedOption: unsupportedClaudeOption(stderr) }));
            if (reason === "signed-out") return finish(new SignInRequired(message));
            if (reason === "plan-model") return finish(new PlanModelError(message));
            if (reason === "payment") return finish(new PaymentRequired(message));
            const limit = chatUsageLimit("claude", reply ?? stderr, [], true, Date.now(), reason);
            return finish(limit ? textUsageError(limit.usageLimit) : new Error(message));
          }
          if (!reply) return finish(new Error("Claude review returned no JSON"));
          deliver(reply, true);
        });
        if (signal?.aborted) onAbort();
        else {
          signal?.addEventListener("abort", onAbort, { once: true });
          child.stdin.end(quick ? `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n` : prompt);
        }
      });

    // a CLI before 2.1.169 has no --safe-mode: helpers then run as they did before lean
    let leanRejected = false;
    const generateReview = async (
      prompt: string,
      signal?: AbortSignal,
      timeoutMs = REVIEW_TIMEOUT_MS,
      effort?: "low",
      ephemeral = false,
      lean = false,
      onUsage?: UsageObserver,
      system?: string,
      quick?: QuickText,
    ): Promise<string> => {
      const login = quick && input.waitForLogin?.();
      if (login) await login;
      signal?.throwIfAborted();
      if (quick && leanRejected) return Promise.reject(new NeedsTurn("this CLI has no answer without tools"));
      if (!lean || leanRejected) return runHelper(prompt, signal, timeoutMs, effort, ephemeral, false, onUsage, system, quick);
      const deadline = Date.now() + timeoutMs;
      return runHelper(prompt, signal, timeoutMs, effort, ephemeral, true, onUsage, system, quick).catch((error: unknown) => {
        const flag = error instanceof Error && "unsupportedOption" in error ? error.unsupportedOption : undefined;
        if (!flag) throw error;
        if (!leanRejected) console.warn(`${config.cli} rejects ${flag}; running notes and approval reviews without lean flags`);
        leanRejected = true;
        if (quick) throw new NeedsTurn("this CLI has no answer without tools");
        return runHelper(prompt, signal, Math.max(0, deadline - Date.now()), effort, ephemeral, false, onUsage, system, quick);
      });
    };

    if (input.account && !input.deferAccountAuth) await authStatus(true);
    return {
      instanceId,
      ...(input.account ? { account: input.account } : {}),
      ...(input.account ? { invalidateAccount: () => { confirmed = undefined; listeners.clear(); } } : {}),
      ...(input.account ? { accountBusy: () => active.size > 0 || helpers > 0, matchesLogin } : {}),
      setAccountBlocked: (blocked: boolean) => { accountBlocked = blocked; },
      afterSignInCheck,
      onSignInChanged: (listener) => lateAuth.onLate((status) => {
        if (status.signedIn !== undefined || !checking()) listener(signInAnswer(status));
      }),
      async joinSignInCheck(signal) {
        const check = verifications.get(signal);
        if (!check) return {};
        const status = await waitForClaudeAuth(check, input.account, AUTH_STATUS_MS);
        return { authenticated: status.signedIn, account: status.account, reason: status.reason };
      },
      subscriptionIdentity,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() {
        return models;
      },
      refreshModels,
      resolveLocalModel: input.account ? undefined : (model) => resolveLocalModel(model, catalogEnv, models),
      snapshot,
      loginConfig: () => ({ cli: config.cli, env: claudeEnvironment(undefined, { ...process.env, ...input.environment }, input.account) }),
      adapter: {
        provider: DRIVER_KIND,
        capabilities: {
          sessionModelSwitch: "in-session",
          agentsMcp: true,
          computerMcp: true,
          composioMcp: true,
          phoneMcp: true,
          browserMcp: true,
          images: true,
          effortLevels: ["low", "medium", "high", "xhigh", "max"],
          queueing: true,
          steerConsumed: true,
          readOnlyTurns: true,
          pinnedSystem: true,
          localComputerMcp: config.permissionMode !== "bypassPermissions",
          askApproval: config.permissionMode !== "bypassPermissions",
          rateLimits: true,
        },
        sendTurn,
        // same test as sendTurn's ownMode: the user's own defaultMode replaces Wink's acceptEdits
        access: (turn) => claudeAccess(config, turn,
          turn.approval !== "ask" && turn.integrations?.localComputer?.scope !== "local-computer" && config.permissionMode === "acceptEdits" && turn.leanStartup !== true && !config.bare &&
          hasOwnDefaultMode(input.account?.home ?? claudeConfigDir({ ...process.env, ...input.environment }), turn.cwd ?? homedir())),
        steer,
        releaseReply,
        applyEffort: async (threadId, effort) => {
          const s = sessions.get(threadId);
          if (!s?.turn || s.turn.settled || s.closing || s.child.exitCode !== null) return false;
          return switchEffort(s, effort, (request) => writeControl(s, threadId, request), EFFORT_REPLY_MS);
        },
        endTurn: async (threadId, turnId) => {
          const s = sessions.get(threadId);
          const t = s?.turn;
          if (!s || !t || t.settled || t.turnId !== turnId || t.merging || t.quietEnd || s.closing || s.child.exitCode !== null) return;
          if (t.inQuietHook) {
            t.quietEnd = "hook";
            return;
          }
          t.quietEnd = "interrupt";
          const written = await writeControl(s, threadId, { type: "control_request", request_id: newId(), request: { subtype: "interrupt" } });
          if (!written) t.quietEnd = undefined;
        },
        interruptTurn: async (threadId, _turnId, reason) => {
          // the waiting line starts when the command it would kill is done
          if (reason === "sendNow" && sessions.get(threadId)?.moved.size) return;
          const turn = active.get(threadId);
          if (turn) return turn.stop();
          const s = sessions.get(threadId);
          // expired, not cleared: a duplicate notification must not re-arm it
          if (s) s.wakeDeadline = 0;
          if (s?.prepared) closeSession(threadId, "interrupted");
        },
        respondToRequest: async (threadId, requestId, decision) => {
          // fail-closed by construction: no broker, or an ask that already
          // timed out / settled, is `unavailable` — the caller denies
          const broker = sessions.get(threadId)?.broker ?? active.get(threadId)?.broker;
          if (!broker) return "unavailable";
          const behavior = decision.behavior === "answer" ? "answer" : decision.behavior;
          if (!broker.answer(requestId, behavior, decision.message)) return "unavailable";
          return behavior === "allow" ? "allowed-once" : behavior === "answer" ? "answered" : "rejected";
        },
        hasSession: (threadId) => active.has(threadId),
        sessionSystem: (threadId, sessionId) => {
          const session = sessions.get(threadId);
          return session?.sessionId === sessionId ? session.heldSystem : undefined;
        },
        hasBackgroundWork: (threadId) => {
          const s = sessions.get(threadId);
          return Boolean(s && (hasLiveBackgroundWork(s) || wakeDue(s)));
        },
        hasWebhookBackgroundWork: (threadId) => {
          const s = sessions.get(threadId);
          return Boolean(s && backgroundWebhook(s));
        },
        stopAll: async () => {
          for (const { stop } of active.values()) stop();
          for (const threadId of [...sessions.keys()]) closeSession(threadId, "stopAll");
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      generateText: (prompt, opts) =>
        traceHelperCall("claude", opts?.onUsage, (onUsage) => generateReview(prompt, opts?.signal, opts?.timeoutMs ?? SUMMARY_TIMEOUT_MS, "low", opts?.ephemeral, opts?.lean, onUsage, opts?.system, opts?.quick)),
      keepText: ({ quick, system }) => {
        if (admitted() && !accountBlocked && !leanRejected) keptText.keep(quickKey(quick, system), () => ({ child: spawnHelper({ ephemeral: true, lean: true, system, quick }) }));
      },
      fork: (side) => {
        const spawn = lastSpawn.get(side.threadId);
        return spawn && admitted() && !accountBlocked ? forkClaude({ ...spawn, cursor: sessions.get(side.threadId)?.sessionId ?? spawn.cursor }, side) : null;
      },
      prepare: async (_shape?: PrepareTurn, focus?: PrepareFocus) => {
        if (!focus) return;
        let moved = false;
        for (const [threadId, s] of sessions) {
          if (threadId === focus.threadId || !s.prepared) continue;
          closeSession(threadId, "prepare moved");
          moved = true;
        }
        if (!admitted() || accountBlocked || preparing.has(focus.threadId) || active.has(focus.threadId)) return;
        const live = sessions.get(focus.threadId);
        if (live && usable(live)) {
          if (live.turn || hasLiveBackgroundWork(live) || wakeDue(live) || !connectionLost(live)) return;
          closeSession(focus.threadId, "network changed");
        }
        const { fresh, resume, ...settings } = focus;
        // a thread whose next turn starts a new session gets that session now, its system text at Send; so does a stored one this run never opened
        const plan = fresh ? { ...settings, ...fresh, text: "" } : plans.get(focus.threadId) ?? (resume && { ...settings, ...resume, text: "" });
        if (!plan || (!fresh && !plan.resumeCursor)) return;
        if (plan.approval !== focus.approval) return;
        preparing.add(focus.threadId);
        try {
          // let completed closes release their pool slots
          if (moved) await new Promise((resolve) => setImmediate(resolve));
          await sendTurn({ ...plan, model: focus.model, effort: focus.effort }, undefined, undefined, true);
        } finally {
          preparing.delete(focus.threadId);
        }
      },
      textModel: "claude-haiku-5-5",
      textTimeoutMs: SUMMARY_TIMEOUT_MS,
      reviewPermission: (prompt, signal) => traceHelperCall("claude", undefined, (onUsage) => generateReview(prompt, signal, undefined, undefined, true, true, onUsage)),
      dispose: async () => {
        for (const { stop } of active.values()) stop();
        for (const threadId of [...sessions.keys()]) closeSession(threadId, "dispose");
        listeners.clear();
      },
    };
  },
};
