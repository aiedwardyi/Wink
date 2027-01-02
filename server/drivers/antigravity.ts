// Antigravity driver — Google's `agy` CLI in headless one-shot print mode
// (`agy --print --output-format stream-json`), modeled on claude.ts but fully
// self-contained. Per-turn CLI process; the conversation continues across
// turns via `--conversation <id>` (the resumeCursor is agy's conversation_id)
// until Orbit compaction, when the harness starts a fresh conversation and
// injects the bounded transcript. Verified against agy 1.1.12 for event shapes.
// Prompt transport re-verified against agy 1.2.4: --input-format stream-json
// (since 1.1.15) carries the prompt on stdin as {"event":"user",...} NDJSON —
// not --print argv (mutually exclusive with stream-json input) and not Claude's
// {"type":"user"} shape.
//
// Unlike claude, print mode has NO interactive permission hook: there is no
// per-action broker here. `--mode accept-edits` allows file edits but
// auto-denies shell (`run_command` comes back as a tool ERROR); the default
// `request-review` auto-denies; `--dangerously-skip-permissions` (fullAuto)
// approves everything. Real per-action approval cards are a future path via
// native ACP, which would reuse acp/core.ts like grok/gemini.
//
// MCP: agy has no per-turn MCP flag, so Wink's servers (agents, terminal, and
// the bot's computer: cloud box / Local VM / VPS) are mounted into the global
// `~/.gemini/config/mcp_config.json` around each child - see
// ensureAntigravityComputerMcp below. Computer use is full-auto instances
// only; the host desktop stays off (no approval channel in print mode, ever).
import { readCliText } from "./cli-output.ts";
import { cliRevision, describeSpawnFailure, killCliTree, spawnCli } from "../procs.ts";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { renameRetrying, writeFileAtomic } from "../atomic.ts";
import { accountLaunch } from "../account-policy.ts";
import { applyCredentialAllowlist, DATA_DIR } from "../config.ts";
import { computerProxyEnv } from "../container-computer.ts";
import { augmentedPath } from "../env-path.ts";
import { isWslCommand, wslProbeAllowed } from "../wsl-gate.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { injectedApiModel, mergeLocalInject } from "./local-inject.ts";
import { experimentalAgents, originalCatalogCall } from "./tool-catalog.ts";

import type { ChildProcess } from "node:child_process";
import type {
  DriverCreateInput,
  ModelCatalog,
  PrepareFocus,
  PrepareTurn,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
type ModelOption = ModelCatalog["options"][number];
import { checkCliVersion } from "./cli-version.ts";
import { SIGN_IN_ANSWER_MS } from "./auth-status.ts";
import { NeedsTurn, newEventId, newId } from "../contracts.ts";
import { safeToolErrorCode } from "../forum-use.ts";
import { currentModel } from "../../shared/replaced-models.ts";
import { appendNative, finishNative } from "./native.ts";
import { AGY_TEXT_MODEL, AGY_TEXT_MODEL_FALLBACKS, quotaReached, textUsageError } from "./rate-limits.ts";
import { BUSY_RESUME_DELAYS_MS, interruptibleDelay, isResumeCursorRejected } from "./retry.ts";
import { systemLedger } from "./system-ledger.ts";
import { AGY_SIGN_IN_UNFINISHED, agyFailure, engineFailure, geminiModelDenied, PaymentRequired, PlanModelError, planModelLimit, SignInRequired } from "./engine-errors.ts";
import { GEMINI_SIGNED_OUT, antigravityCredentialStore, antigravityKeyringSignOut, antigravitySignIn, antigravitySignInHold, forgetAntigravitySignIn, readAntigravityAccount, readAntigravityKeyring, readAntigravityLogSignIn, readAntigravitySignedInAt, signedOutMarkFile } from "./antigravity-auth.ts";
import { antigravityFileStore, antigravityHelperHome, antigravityIdentity, assertSafeAntigravityHome, dropAntigravityHelperToken, helperHome, trackAntigravityHome } from "./antigravity-home.ts";
import { AGY_INLINE_BYTES, makePromptDir, writePromptOverflow } from "./antigravity-prompt.ts";
import { removeWorkspaceDir } from "../workspace.ts";
import { QUIET_TOOL } from "../quiet-turn.ts";
import { koreanTurn } from "../turn-context.ts";
import { ko } from "../../src/lib/i18n-catalog.ts";
import { unrestated } from "../turn-reply.ts";
import { voiceTurn } from "../voice-answer.ts";
import { GEMINI_KEY_ENV, GEMINI_KEY_MODEL, GEMINI_KEY_REJECTED, GEMINI_KEY_SETTINGS, geminiFreeTierQuota, geminiKeyRuns, geminiModelsMatch } from "../gemini-key-mode.ts";
import { FREE_ACCESS, guestText, type TurnAccess } from "./turn-access.ts";
import { createKeptText } from "./kept-text.ts";
import { warmPool, type Lease } from "./warm-pool.ts";

const DRIVER_KIND = "antigravityAgent";
const AGY_SUMMARY_TIMEOUT_MS = 120_000;
const AGY_STOPPED_NOTE = "The bot stopped before finishing.";
const AGY_BUSY_RESUME_PROMPT = "continue";
const AGY_STILL_BUSY = "Gemini is still busy after 3 tries. Try another model.";
const AGY_SYSTEM_NOTICE = /(?:The following is a )?<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>\s*/gi;
const AGY_CONTEXT_CANCELLATION = /^(?:error:\s*|rpc error: code = cancel(?:ed|led) desc = )?context\s+cancel(?:ed|led)\.?$/i;
export function agyAccountError(line: string): "refused" | "sign-in" | null {
  const kind = agyFailure(line);
  return kind === "refused" ? kind : kind === "signed-out" || kind === "sign-in" ? "sign-in" : null;
}

export function isAgyAccountError(text: string): boolean {
  return agyAccountError(text) !== null;
}

function stripAntigravitySystemNotices(text: string): string {
  return text.replace(AGY_SYSTEM_NOTICE, "");
}

const AGY_NOTICE_HEADS = ["the following is a <system_message>", "<system_message>"];

/** Where a notice that has not fully streamed in yet begins (text.length if none). */
function unfinishedNoticeStart(text: string): number {
  const open = text.search(/(?:The following is a )?<SYSTEM_MESSAGE>/i);
  if (open !== -1) return open;
  const lower = text.toLowerCase();
  for (let i = Math.max(0, lower.length - AGY_NOTICE_HEADS[0].length); i < lower.length; i++) {
    if (AGY_NOTICE_HEADS.some((head) => head.startsWith(lower.slice(i)))) return i;
  }
  return text.length;
}

export interface AntigravityConfig {
  cli: string;
  fullAuto: boolean;
  /** "key": runs on the saved Gemini API key, with no Google sign-in. */
  auth?: "key";
}

// model catalog from `agy models` (agy 1.6.0)
export const STATIC_ANTIGRAVITY_MODELS: ModelCatalog = {
  default: "gemini-4-carbon-high",
  options: [
    // Carbon, Neon, Helium and Hydrogen ids confirmed against `agy models` on agy 1.6.0
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", contextWindow: 1_048_576 },
    { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", contextWindow: 1_048_576 },
    { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)", contextWindow: 1_048_576 },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", contextWindow: 1_048_576 },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", contextWindow: 1_048_576 },
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", contextWindow: 1_048_576 },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", contextWindow: 1_048_576 },
    { id: "gemini-helium-high", label: "Gemini Helium (High)", contextWindow: 1_048_576 },
    { id: "gemini-helium-medium", label: "Gemini Helium (Medium)", contextWindow: 1_048_576 },
    { id: "gemini-helium-low", label: "Gemini Helium (Low)", contextWindow: 1_048_576 },
    { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)", contextWindow: 1_048_576 },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", contextWindow: 1_048_576 },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", contextWindow: 1_048_576 },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", contextWindow: 1_048_576 },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", contextWindow: 1_048_576 },
  ],
};

function antigravityEnvironment(overrides: NodeJS.ProcessEnv = {}, keyMode = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath(), ...overrides };
  // Antigravity uses its own login, so it is granted no credential at all —
  // not the workspace secrets the desktop shell injects, not another
  // provider's key, in any of its turn, snapshot, or helper children.
  // Key mode grants the one Gemini key, and only the instance's own copy of it.
  applyCredentialAllowlist(env, keyMode ? [GEMINI_KEY_ENV] : []);
  if (keyMode && !overrides[GEMINI_KEY_ENV]) delete env[GEMINI_KEY_ENV];
  // agy's detached --bg-updater (15+ min after its last check) opens a visible console on Windows.
  if (process.platform === "win32") env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

const AGY_MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/i;
const AGY_ORCHESTRATOR_ID = /^gemini-pro-orchestrator\b/;
const AGY_FAMILY_ORDER = ["gemini-4-carbon", "gemini-4-neon", "gemini-helium", "gemini-4-hydrogen"];
const AGY_TIER_ORDER = ["high", "medium", "low", "xhigh"];
const AGY_DEFAULT_ORDER = ["gemini-4-carbon-high", "gemini-4-neon-high", "gemini-helium-high", "gemini-4-hydrogen-high"];
const LIVE_MODELS_CACHE_MAX = 32;
const liveModelsCache = new Map<string, ModelCatalog>();
const liveModelsInFlight = new Map<string, Promise<ModelCatalog | null>>();

export function clearAntigravityModelsCache(): void {
  liveModelsCache.clear();
  liveModelsInFlight.clear();
}

function agyOptionRank(id: string): [number, number] {
  const match = id.match(/^(.+)-(xhigh|high|medium|low)$/);
  const family = match?.[1] ?? id;
  const tier = match?.[2] ?? "";
  const known = AGY_FAMILY_ORDER.indexOf(family);
  const familyRank = known !== -1 ? known : id.startsWith("gemini-") ? AGY_FAMILY_ORDER.length : AGY_FAMILY_ORDER.length + 1;
  const tierRank = AGY_TIER_ORDER.indexOf(tier);
  return [familyRank, tierRank === -1 ? AGY_TIER_ORDER.length : tierRank];
}

/** Parse tab-separated `agy models` stdout into a ModelCatalog, dropping internal orchestrator aliases. */
export function parseAgyModelsOutput(stdout: string): ModelCatalog | null {
  const seen = new Set<string>();
  const parsed: Array<{ option: ModelOption; index: number }> = [];
  let listed = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const id = line.slice(0, tab).trim();
    if (!AGY_MODEL_ID.test(id) || AGY_ORCHESTRATOR_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    listed = true;
    if (currentModel(DRIVER_KIND, id) !== id) continue;
    const label = line.slice(tab + 1).trim() || id;
    const contextWindow = id.startsWith("gemini-") ? 1_048_576 : id.startsWith("claude-") ? 1_000_000 : undefined;
    parsed.push({ option: contextWindow ? { id, label, contextWindow } : { id, label }, index: parsed.length });
  }
  // a listing of only retired ids is still an answer: nothing on it runs
  if (!parsed.length) return listed ? { default: "", options: [] } : null;
  parsed.sort((a, b) => {
    const [af, at] = agyOptionRank(a.option.id);
    const [bf, bt] = agyOptionRank(b.option.id);
    return af - bf || (af < AGY_FAMILY_ORDER.length ? at - bt : 0) || a.index - b.index;
  });
  const options = parsed.map(({ option }) => option);
  const ids = new Set(options.map((option) => option.id));
  const preferred = AGY_DEFAULT_ORDER.find((id) => ids.has(id))
    ?? options.find((option) => option.id.startsWith("gemini-"))?.id
    ?? options[0]!.id;
  return { default: preferred, options };
}

/** Pick the fast low-effort Gemini model the current catalog actually offers, falling back across known ids then any live Gemini tier. */
export function selectAntigravityTextModel(options: readonly ModelOption[]): string {
  const live = options
    .filter((option) => !option.custom && option.id.startsWith("gemini-") && !AGY_ORCHESTRATOR_ID.test(option.id))
    .map((option) => option.id);
  const liveSet = new Set(live);
  for (const candidate of [...AGY_TEXT_MODEL_FALLBACKS, "gemini-4-carbon-low"]) {
    if (liveSet.has(candidate)) return candidate;
  }
  return live.find((id) => id.endsWith("-low"))
    ?? live.find((id) => id.endsWith("-medium"))
    ?? live[0]
    ?? AGY_TEXT_MODEL;
}

/** Read `agy models` once per binary/account and cache the live catalog; returns null when agy is missing or fails. */
export function readAntigravityLiveModels(
  cli: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { force?: boolean; timeoutMs?: number },
): Promise<ModelCatalog | null> {
  const key = JSON.stringify([cliRevision(cli) ?? cli, env.HOME || env.USERPROFILE, readAntigravityAccount(env) ?? "", Boolean(env[GEMINI_KEY_ENV]), env.FAKE_AGY_MODELS_FILE ?? ""]);
  if (!opts?.force) {
    const cached = liveModelsCache.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = liveModelsInFlight.get(key);
    if (pending) return pending;
  }
  const probe = new Promise<ModelCatalog | null>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnCli(cli, ["models"], { env, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      return resolve(null);
    }
    let settled = false;
    let stdout = "";
    const done = (catalog: ModelCatalog | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (catalog) {
        if (liveModelsCache.size >= LIVE_MODELS_CACHE_MAX) liveModelsCache.clear();
        liveModelsCache.set(key, catalog);
      }
      resolve(catalog);
    };
    const timer = setTimeout(() => {
      killCliTree(child);
      done(null);
    }, opts?.timeoutMs ?? 8_000);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 131_072) stdout += chunk;
    });
    child.stderr?.resume();
    child.on("error", () => done(null));
    child.on("close", (code) => done(code === 0 ? parseAgyModelsOutput(stdout) : null));
    child.stdin?.end();
  }).finally(() => {
    if (liveModelsInFlight.get(key) === probe) liveModelsInFlight.delete(key);
  });
  liveModelsInFlight.set(key, probe);
  return probe;
}

function extrasFromUnknown(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") return AGY_MODEL_ID.test(item) ? [{ id: item, label: item }] : [];
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; model?: unknown; name?: unknown; displayName?: unknown };
    const id = typeof row.id === "string" ? row.id : typeof row.model === "string" ? row.model : "";
    if (!AGY_MODEL_ID.test(id)) return [];
    const label = typeof row.name === "string" ? row.name : typeof row.displayName === "string" ? row.displayName : id;
    return [{ id, label }];
  });
}

/** Extra ids from ~/.gemini/antigravity-cli/settings.json, if the user added any. */
export function readAntigravityModelCatalog(
  env: Record<string, string | undefined> = process.env,
  base: ModelCatalog = STATIC_ANTIGRAVITY_MODELS,
) {
  const home = env.HOME || env.USERPROFILE || homedir();
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(
      readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
  } catch {
    return base;
  }
  const extras = [
    ...extrasFromUnknown(settings.availableModels),
    ...extrasFromUnknown(settings.customModels),
    ...extrasFromUnknown(settings.extraModels),
  ];
  if (typeof settings.model === "string") extras.push(...extrasFromUnknown([settings.model]));
  const options = base.options.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    if (seen.has(extra.id) || currentModel(DRIVER_KIND, extra.id) !== extra.id) continue;
    seen.add(extra.id);
    options.push({ id: extra.id, label: extra.label, custom: true });
  }
  return { default: base.default, options };
}

// ── computer MCP mount ──────────────────────────────────────────────────
// agy has no per-session MCP flag and no project-level MCP config: verified
// against agy 1.1.19, whose embedded docs list exactly two locations — the
// global `~/.gemini/config/mcp_config.json` and per-plugin files — and whose
// `agy mcp list` ignores `.gemini/{settings,mcp_config}.json` in the cwd.
// So Wink's servers are mounted into the global file for each child's
// lifetime: every other byte of the user's config is preserved, and a
// malformed file starts from a fresh object instead of failing the turn (the
// ensureOpenCodeInjectModel discipline). The agents and terminal entries are
// static: each MCP child inherits its agy process's env (verified agy
// 1.2.16), so a turn's identity rides there, never in the shared file.
export const ANTIGRAVITY_COMPUTER_MCP_KEY = "openmausbot-computer";
const ANTIGRAVITY_AGENTS_MCP_KEY = "openmausbot-agents";
const ANTIGRAVITY_TERMINAL_MCP_KEY = "openmausbot-terminal";

type TurnUsage = { input: number; output: number; cachedInput?: number };
type TurnPrompt = { first: number; last: number };

function antigravityToolTitle(toolName: unknown, parameters: unknown): string | undefined {
  if (typeof toolName !== "string" || !toolName) return undefined;
  if (
    toolName === "call_mcp_tool" &&
    parameters !== null &&
    typeof parameters === "object" &&
    !Array.isArray(parameters)
  ) {
    const { ServerName, ToolName, Arguments } = parameters as Record<string, unknown>;
    if (ServerName === ANTIGRAVITY_AGENTS_MCP_KEY && typeof ToolName === "string" && ToolName.trim().length > 0) {
      return originalCatalogCall(ToolName, Arguments, "agents").name;
    }
  }
  return originalCatalogCall(toolName, parameters, "agents").name;
}

export interface AntigravityComputerMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

// agy's MCP file is machine-global. Computer-less turns share it; a computer
// turn's entry carries its box token, so that turn holds the file alone.
// FIFO with writer preference: once a computer turn waits, later turns queue
// behind it.
let mcpSharedHolders = 0;
let mcpExclusiveHeld = false;
const mcpWaiters: Array<{ exclusive: boolean; grant: () => void }> = [];
const mcpExclusiveWanted = () => mcpExclusiveHeld || mcpWaiters.some((waiter) => waiter.exclusive);

function pumpAntigravityMcpLock() {
  while (mcpWaiters.length && !mcpExclusiveHeld && !(mcpWaiters[0].exclusive && mcpSharedHolders > 0)) {
    const waiter = mcpWaiters.shift()!;
    if (waiter.exclusive) mcpExclusiveHeld = true;
    else mcpSharedHolders += 1;
    waiter.grant();
  }
}

/** Resolves with the release once granted; cancel() drops a waiter that was never granted. */
function acquireAntigravityMcpLock(exclusive: boolean) {
  // a standby holds the shared mount until it exits
  if (exclusive) warmPool.invalidate({ engine: DRIVER_KIND }, "computer turn");
  let cancel = () => {};
  const granted = new Promise<() => void>((resolve) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (exclusive) mcpExclusiveHeld = false;
      else mcpSharedHolders -= 1;
      pumpAntigravityMcpLock();
    };
    const waiter = {
      exclusive,
      grant: () => resolve(release),
    };
    cancel = () => {
      const index = mcpWaiters.indexOf(waiter);
      if (index === -1) return;
      mcpWaiters.splice(index, 1);
      resolve(() => {});
      pumpAntigravityMcpLock();
    };
    mcpWaiters.push(waiter);
    pumpAntigravityMcpLock();
  });
  return { granted, cancel };
}

// One mount per config file for all computer-less holders: the first mounts,
// the last restores.
const sharedMcpMounts = new Map<string, { holders: number; restore: () => void }>();

/** Mount for one child under the lock; a computer turn's mount is its own. */
function mountAntigravityMcp(
  computer: AntigravityComputerMcpServer | null,
  env: Record<string, string | undefined>,
): () => void {
  if (computer) return ensureAntigravityComputerMcp(computer, env);
  const path = antigravityMcpConfigPath(env);
  const mount = sharedMcpMounts.get(path) ?? { holders: 0, restore: ensureAntigravityComputerMcp(null, env) };
  mount.holders += 1;
  sharedMcpMounts.set(path, mount);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    mount.holders -= 1;
    if (mount.holders > 0) return;
    sharedMcpMounts.delete(path);
    mount.restore();
  };
}

function antigravityMcpConfigPath(env: Record<string, string | undefined>): string {
  return join(env.HOME || env.USERPROFILE || homedir(), ".gemini", "config", "mcp_config.json");
}

function withoutWinkMcpServers(servers: z.infer<typeof mcpConfigFileSchema>["mcpServers"] = {}, owned: Iterable<string>) {
  const keys = new Set(owned);
  return Object.fromEntries(Object.entries(servers).filter(([key]) => !keys.has(key)));
}

// Per config file, the keys Wink mounted and has not yet restored. Only these are Wink's: a user's own
// openmausbot-* server is theirs, and a crash leaves the record for the next run to clean.
const OWNED_MCP_RECORD = join(DATA_DIR, "gemini-mcp-owned.json");
const ownedMcpRecordSchema = z.record(z.string(), z.array(z.string()));

function readOwnedMcpRecord(): z.infer<typeof ownedMcpRecordSchema> {
  try {
    return ownedMcpRecordSchema.parse(JSON.parse(readFileSync(OWNED_MCP_RECORD, "utf8")));
  } catch {
    return {};
  }
}

function ownedMcpKeys(path: string): string[] {
  return readOwnedMcpRecord()[path] ?? [];
}

function recordOwnedMcpKeys(path: string, keys: string[], keep?: string): void {
  const record = readOwnedMcpRecord();
  if (keys.length) record[path] = keys;
  else if (path in record) delete record[path];
  else return;
  mkdirSync(dirname(OWNED_MCP_RECORD), { recursive: true });
  writeFileAtomic(OWNED_MCP_RECORD, JSON.stringify(record), { mode: 0o600, keep });
}

/** agy's MCP config without Wink's keys: a standby started on other servers is not this turn's launch. */
function userMcpConfig(env: Record<string, string | undefined>): string {
  const path = antigravityMcpConfigPath(env);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  try {
    const config = mcpConfigFileSchema.parse(JSON.parse(text));
    return JSON.stringify({ ...config, mcpServers: withoutWinkMcpServers(config.mcpServers, ownedMcpKeys(path)) });
  } catch {
    return text;
  }
}

function winkProxyMcpServer(proxy: string): AntigravityComputerMcpServer {
  return { command: process.execPath, args: [proxy], env: { ELECTRON_RUN_AS_NODE: "1" } };
}

// Lenient by design: keep every unknown key the user put in the file. A
// present-but-wrong mcpServers (e.g. an array) fails the parse and is
// rebuilt fresh — that file was already unusable to agy itself.
const mcpConfigFileSchema = z.looseObject({
  mcpServers: z.looseObject({}).optional(),
});

/** The computer MCP server for this turn, or null when the turn has none.
 * Cloud boxes go through OpenMausBot's REST-to-MCP adapter (the same spec
 * claude.ts and codex.ts build); Local VM and VPS connections arrive as a
 * ready-made Cua Driver stdio command and pass through unchanged. */
export function antigravityComputerMcpServer(
  integrations: SendTurnInput["integrations"],
): AntigravityComputerMcpServer | null {
  const computer = integrations?.computer;
  if (computer) {
    const proxyEnv = computerProxyEnv(computer);
    return {
      command: process.execPath,
      args: [SPAWNED_PROXIES.computer],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        OGB_BOX_ID: proxyEnv.OGB_BOX_ID ?? "",
        OGB_BOX_TOKEN: proxyEnv.OGB_BOX_TOKEN ?? "",
        // who-is-driving endpoint, so a person taking the wheel in the
        // panel pauses this bot's hands mid-turn
        OMB_CONTROL_URL: proxyEnv.OMB_CONTROL_URL ?? "",
        OMB_CONTROL_TOKEN: proxyEnv.OMB_CONTROL_TOKEN ?? "",
      },
    };
  }
  const local = integrations?.localComputer;
  if (local) return { command: local.command, args: local.args, env: { ...local.env } };
  return null;
}

const sweptMcpConfigs = new Set<string>();

/** Once per run, before any mount: drops the keys a crash or kill left in agy's config (a standby keeps them there while it idles). */
function sweepAntigravityMcpLeftover(env: Record<string, string | undefined>): void {
  const path = antigravityMcpConfigPath(env);
  if (sweptMcpConfigs.has(path) || sharedMcpMounts.has(path) || mcpExclusiveHeld) return;
  sweptMcpConfigs.add(path);
  const owned = new Set(ownedMcpKeys(path));
  if (!owned.size) return;
  let config: z.infer<typeof mcpConfigFileSchema>;
  try {
    config = mcpConfigFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return;
  }
  if (Object.keys(config.mcpServers ?? {}).some((key) => owned.has(key))) {
    writeFileAtomic(path, `${JSON.stringify({ ...config, mcpServers: withoutWinkMcpServers(config.mcpServers, owned) }, null, 2)}\n`, { mode: 0o600, followSymlinks: true });
  }
  recordOwnedMcpKeys(path, []);
}

/** Mount Wink's static agents and terminal entries, plus the computer entry
 * when given, into the global mcp_config.json. A key a crash left, or one Wink
 * writes over, is Wink's: left out of the restore. */
export function ensureAntigravityComputerMcp(
  server: AntigravityComputerMcpServer | null,
  env: Record<string, string | undefined> = process.env,
): () => void {
  const path = antigravityMcpConfigPath(env);
  const existed = existsSync(path);
  const original = existed ? readFileSync(path, "utf8") : null;
  let config: z.infer<typeof mcpConfigFileSchema> = {};
  try {
    const parsed = mcpConfigFileSchema.safeParse(JSON.parse(original ?? ""));
    if (parsed.success) config = parsed.data;
  } catch {
    // Missing or malformed user config — rebuild only what the mount needs.
  }
  const keys = [ANTIGRAVITY_AGENTS_MCP_KEY, ANTIGRAVITY_TERMINAL_MCP_KEY, ...(server ? [ANTIGRAVITY_COMPUTER_MCP_KEY] : [])];
  const owned = new Set([...ownedMcpKeys(path), ...keys]);
  const userServers = withoutWinkMcpServers(config.mcpServers, owned);
  const servers = {
    ...userServers,
    [ANTIGRAVITY_AGENTS_MCP_KEY]: { ...winkProxyMcpServer(SPAWNED_PROXIES.agents), timeoutSeconds: 300 },
    [ANTIGRAVITY_TERMINAL_MCP_KEY]: winkProxyMcpServer(SPAWNED_PROXIES.terminal),
    ...(server ? { [ANTIGRAVITY_COMPUTER_MCP_KEY]: { command: server.command, args: server.args, env: server.env } } : {}),
  };
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (existed) chmodSync(path, 0o600);
  const mounted = `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`;
  // Keep the old record linked until the mount lands. A full disk can prevent writing it back.
  const previous = existsSync(OWNED_MCP_RECORD) ? `${OWNED_MCP_RECORD}.${randomUUID()}.tmp` : undefined;
  recordOwnedMcpKeys(path, keys, previous);
  try {
    writeFileAtomic(path, mounted, { mode: 0o600, followSymlinks: true });
  } catch (error) {
    if (previous) renameRetrying(previous, OWNED_MCP_RECORD);
    else unlinkSync(OWNED_MCP_RECORD);
    throw error;
  }
  if (previous) unlinkSync(previous);
  chmodSync(path, 0o600);

  const hadLeftover = Object.keys(config.mcpServers ?? {}).some((key) => owned.has(key));
  const restoreTo =
    original !== null && hadLeftover ? `${JSON.stringify({ ...config, mcpServers: userServers }, null, 2)}\n` : original;

  // Restore what was present before the mount when nobody else touched the
  // file. A user's own agy process is outside our module-wide lock, so if it
  // edited the config concurrently, preserve that edit and drop only Wink's
  // keys instead of replacing (or deleting) the whole file.
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    let current: string;
    try {
      current = readFileSync(path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return recordOwnedMcpKeys(path, []);
      throw error;
    }
    if (current === mounted) {
      if (restoreTo === null) unlinkSync(path);
      else {
        writeFileAtomic(path, restoreTo, { mode: 0o600, followSymlinks: true });
        chmodSync(path, 0o600);
      }
      recordOwnedMcpKeys(path, []);
      return;
    }

    // A malformed concurrent edit is not safe to rewrite. Leaving a stale
    // OpenMausBot entry is preferable to destroying bytes we cannot interpret.
    let currentJson: unknown;
    try {
      currentJson = JSON.parse(current);
    } catch {
      return;
    }
    const parsed = mcpConfigFileSchema.safeParse(currentJson);
    if (!parsed.success) return;
    const currentConfig = parsed.data;
    writeFileAtomic(
      path,
      `${JSON.stringify({ ...currentConfig, mcpServers: withoutWinkMcpServers(currentConfig.mcpServers, owned) }, null, 2)}\n`,
      { mode: 0o600, followSymlinks: true },
    );
    chmodSync(path, 0o600);
    recordOwnedMcpKeys(path, []);
  };
}

function decodeConfig(raw: unknown): AntigravityConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (o.cli !== undefined && typeof o.cli !== "string") {
    throw new Error(`antigravity: invalid cli ${JSON.stringify(o.cli)}`);
  }
  if (o.fullAuto !== undefined && typeof o.fullAuto !== "boolean") {
    throw new Error(`antigravity: invalid fullAuto ${JSON.stringify(o.fullAuto)}`);
  }
  return {
    ...(o.auth === "key" && { auth: "key" as const }),
    cli: typeof o.cli === "string" ? o.cli : "agy",
    // Default fullAuto to TRUE: agy's headless print harness invokes tools even
    // for trivial prompts and, with no interactive approval channel, auto-denies
    // them — producing no output, so a non-fullAuto bot's turns frequently fail.
    // Default to fullAuto for a usable bot; per-action consent returns with the
    // ACP v2 path. Still throws above on a non-boolean fullAuto.
    fullAuto: o.fullAuto === undefined ? true : o.fullAuto === true,
  };
}


/** Windows CreateProcess lpCommandLine ceiling (characters), including the exe path. */
export const WIN32_CREATEPROCESS_CMDLINE_MAX = 32_767;

/** Compose persona/system + user text the same way --print argv used to. Continuity
 * injected by the harness into system/text is preserved verbatim — never stripped. */
export function composeAntigravityPrompt(system: string | null | undefined, text: string): string {
  return system ? `${system}\n\n${text}` : text;
}

/** One NDJSON stdin line for `--input-format stream-json` (agy 1.1.15+). The CLI
 * requires an `event` key — Claude's `type` key is rejected. */
export function antigravityStreamUserLine(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
}

/** Quote one argv token the way Node approximates CreateProcess on win32. */
function quoteWin32ArgvToken(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** Estimated CreateProcess command-line length for command + args on Windows. */
export function estimateWin32CmdlineLength(command: string, args: string[]): number {
  return [command, ...args].map(quoteWin32ArgvToken).join(" ").length;
}

/** Print mode never asks: skip-permissions runs everything, accept-edits denies run_command, the default denies both. */
export function antigravityAccess(argv: readonly string[]): TurnAccess {
  if (argv.includes("--mode") && argv[argv.indexOf("--mode") + 1] === "plan") return { edits: "off", commands: "off" };
  if (argv.includes("--dangerously-skip-permissions")) return FREE_ACCESS;
  return { edits: argv.includes("accept-edits") ? "free" : "off", commands: "off" };
}

export interface AntigravityTurnArgvInput {
  fullAuto: boolean;
  cwd: string;
  model?: string | null;
  resumeCursor?: string | null;
  readOnly?: boolean;
  /** A read-only turn on someone else's words */
  guestText?: boolean;
  keyMode?: boolean;
}

const NO_FILES = ["read_file(*)"];
const NO_TOOLS = ["read_file", "write_file", "command", "read_url", "execute_url", "mcp"].map((action) => `${action}(*)`);

function planArgs(keyMode?: boolean, deny?: string[]): string[] {
  return ["--mode", "plan", "--settings", JSON.stringify({
    allowNonWorkspaceAccess: false,
    ...(deny && { permissions: { deny } }),
    ...(keyMode && GEMINI_KEY_SETTINGS),
  })];
}

/** Print-mode argv with the prompt on stdin — never on --print. */
export function buildAntigravityTurnArgv(input: AntigravityTurnArgvInput): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--print-timeout",
    "60m",
    "--add-dir",
    input.cwd,
  ];
  // plan, never agy's default mode: the user's own agy settings can make the default edit and run commands
  // plan reads outside the workspace only with Non-Workspace Access, which the owner may have turned on for themselves
  // and reads the workspace, the host's project, unasked: someone else's words read no file at all
  const keySettings = input.keyMode ? GEMINI_KEY_SETTINGS : undefined;
  if (input.readOnly) args.push(...planArgs(input.keyMode, input.guestText ? NO_FILES : undefined));
  else if (input.fullAuto) args.push("--dangerously-skip-permissions");
  else {
    args.push("--mode", "accept-edits");
  }
  if (keySettings && !input.readOnly) args.push("--settings", JSON.stringify(keySettings));
  if (input.model) {
    const model = currentModel(DRIVER_KIND, input.model);
    args.push("--model", injectedApiModel(model) ?? model);
  }
  if (input.resumeCursor) args.push("--conversation", input.resumeCursor);
  return args;
}

/** Length-only accounting for spawn budgets. Never logs private text or credentials. */
export function measureAntigravityTransportLengths(opts: {
  userText: string;
  system?: string | null;
  continuity?: string | null;
  toolMcpConfigJson?: string | null;
  cli: string;
  argv: string[];
  stdinLine: string;
}): {
  userTextChars: number;
  systemChars: number;
  continuityChars: number;
  toolMcpConfigChars: number;
  totalArgvChars: number;
  stdinBytes: number;
  promptBytes: number;
} {
  const prompt = composeAntigravityPrompt(opts.system, opts.userText);
  return {
    userTextChars: opts.userText.length,
    systemChars: (opts.system ?? "").length,
    continuityChars: (opts.continuity ?? "").length,
    toolMcpConfigChars: (opts.toolMcpConfigJson ?? "").length,
    totalArgvChars: estimateWin32CmdlineLength(opts.cli, opts.argv),
    stdinBytes: Buffer.byteLength(opts.stdinLine),
    promptBytes: Buffer.byteLength(prompt),
  };
}

/** A one-shot agy started on the thread's conversation once a turn's child exits, or for a new chat when it opens: it signs in,
 * starts its MCP servers and loads the conversation while the user reads, then serves exactly one turn the way a cold spawn would. */
type Standby = {
  child: ReturnType<typeof spawnCli>;
  /** stdout lines (only init) and stderr from before the turn took it */
  lines: string[];
  partial: string;
  stderr: string;
  closed: boolean;
  broken: boolean;
  exited: Promise<void>;
  restoreMcp: () => void;
  releaseMcpLock: () => void;
  detach: () => void;
  lease: Lease;
  runFailed: () => Promise<void>;
  /** agy's account as its logs named it at launch */
  account: string | undefined;
};

const standbyExits = new Map<Promise<void>, { instanceId: string; isolated?: string }>();

async function retireStandbys(reason: string, isolated?: string): Promise<void> {
  const matching = [...standbyExits].filter(([, owner]) => owner.isolated === isolated);
  for (const instanceId of new Set(matching.map(([, owner]) => owner.instanceId))) warmPool.invalidate({ instanceId }, reason);
  if (!matching.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(matching.map(([exit]) => exit)), new Promise<void>((done) => { timer = setTimeout(done, 5_000); })]);
  clearTimeout(timer);
}

/** Everything fixed at spawn; a turn runs on a standby only when its own launch hashes the same. */
function launchFingerprint(cli: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, turn: SendTurnInput): string {
  return createHash("sha256")
    .update(JSON.stringify([cli, args, cwd, Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)), turn.model ?? "", turn.effort ?? "", turn.approval ?? "", userMcpConfig(env)]))
    .digest("hex");
}

const credentialStore = (env = antigravityEnvironment()) => antigravityCredentialStore(env, {
  read: (timeout) => readAntigravityKeyring(undefined, undefined, timeout),
  forget: forgetAntigravitySignIn,
});

const sharedSignOut = antigravityKeyringSignOut(async () => {
  await retireStandbys("sign-out");
  return credentialStore().clear();
}, {
  present: () => credentialStore().has(),
  mark: signedOutMarkFile(join(DATA_DIR, "gemini-signed-out")),
});

export const AntigravityDriver: ProviderDriver<AntigravityConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Gemini (Antigravity)", supportsMultipleInstances: true },
  install: {
    command: {
      darwin: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      win32: "irm https://antigravity.google/cli/install.ps1 | iex",
    },
    docsUrl: "https://github.com/google-antigravity/antigravity-cli#installation",
    // Bare agy waits on an arrow-key login menu, then a color-scheme picker; --login signs in with Google and exits.
    signInCommand: "agy acp --login",
    // agy has no login or logout subcommand: a helper runs them over agy's ACP server (see loginConfig).
    // agy opens no browser over SSH, so a phone gets the link and paste prompt.
    login: { args: ["login"], deviceArgs: ["login", "--paste"], deviceEnv: { SSH_CONNECTION: "127.0.0.1 50000 127.0.0.1 22" }, authHosts: ["accounts.google.com"] },
    logout: ["logout"],
  },
  models: STATIC_ANTIGRAVITY_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<AntigravityConfig>): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    // Per call, so agy installed after Wink started is on PATH without a restart.
    const keyMode = !input.account && config.auth === "key";
    // a new key is a new instance, so a refusal holds only for the key it was about
    let keyRefused = false;
    let cliVersion: string | undefined;
    const env = () => accountLaunch(input.account, DRIVER_KIND, [], antigravityEnvironment(input.environment, keyMode)).env;
    const probeVersion = (rescan?: boolean) => checkCliVersion(config.cli, { timeout: SIGN_IN_ANSWER_MS, env: env() }, rescan);
    const errorVersion = async () => cliVersion ??= (await probeVersion()).version;
    sweepAntigravityMcpLeftover(env());
    const files = input.account && antigravityFileStore(input.account.home, input.account.identity);
    const credentials = () => files ?? credentialStore(env());
    const keyringSignOut = files ? antigravityKeyringSignOut(files.clear) : sharedSignOut;
    const signIn = antigravitySignIn(() => credentials().has(), () => readAntigravityLogSignIn(env()), () => readAntigravitySignedInAt(env()), Date.now,
      signedOutMarkFile(join(input.account?.home ?? DATA_DIR, "gemini-sign-in-refused")));
    // A key, a Cloud login or a gateway neither needs the Google sign-in nor says anything about it.
    const hold = antigravitySignInHold(join(helperHome(env(), DATA_DIR), "gemini-sign-in-hold"), env, () => {
      const launch = env();
      return !keyMode && !launch.AGY_ADC_AUTH && !launch.AGY_LLM_GATEWAY_URL;
    }, async () => files ? [] : (await readAntigravityKeyring()).found);
    const signInWorked = () => {
      signIn.record(true);
      hold.worked();
    };
    const forgetSignedOut = keyringSignOut.onSignedOut(() => {
      files?.clearStatus();
      dropAntigravityHelperToken(env());
      signIn.record(false);
      hold.signedOut();
      void retireStandbys("signed out", input.account?.id);
    });
    keyringSignOut.attach();
    let disposed = false;
    const catalog = (models: ModelCatalog): ModelCatalog => {
      if (!keyMode) return models;
      const options = models.options.filter((option) => geminiKeyRuns(option.id));
      return { ...models, default: options.some((option) => option.id === GEMINI_KEY_MODEL) ? GEMINI_KEY_MODEL : options[0]?.id ?? GEMINI_KEY_MODEL, options };
    };
    let models = catalog(STATIC_ANTIGRAVITY_MODELS);
    const applyCatalog = async (base: ModelCatalog) => {
      const catalogEnv: Record<string, string | undefined> = env();
      const resolved = await mergeLocalInject(readAntigravityModelCatalog(catalogEnv, base), catalogEnv);
      if (!disposed) models = catalog(resolved);
    };
    try {
      await applyCatalog(STATIC_ANTIGRAVITY_MODELS);
    } catch {
      // Keep the static catalog when settings.json is unreadable.
    }
    let lastLive: ModelCatalog | null = null;
    let liveChecked = false;
    let liveInFlight: Promise<void> | null = null;
    const refreshLive = (force: boolean) => {
      if (!force && liveChecked) return Promise.resolve();
      if (!force && liveInFlight) return liveInFlight;
      let run!: Promise<void>;
      run = (async () => {
        try {
          const live = await readAntigravityLiveModels(config.cli, env(), { force });
          if (live) lastLive = live;
          await applyCatalog(lastLive ?? STATIC_ANTIGRAVITY_MODELS);
        } catch {
          // Keep the last usable catalog when agy models or settings.json fails.
        } finally {
          liveChecked = true;
          if (liveInFlight === run) liveInFlight = null;
        }
      })();
      liveInFlight = run;
      return run;
    };
    const refreshModels = async () => {
      if (!isWslCommand(config.cli) || await wslProbeAllowed()) await refreshLive(true);
    };
    const listeners = new Set<RuntimeEventListener>();
    // one active turn per thread; a second send while busy is a caller bug
    const active = new Map<string, { stop: () => void; interrupt: (reason?: "sendNow") => void; end?: () => void; turnId: string }>();
    const systemHeld = systemLedger(true, instanceId);
    // A busy resume continues the same prompt and still needs its files.
    const promptDirs = new Map<string, { dir: string; hasSystem: boolean }>();
    const clearPrompt = (turnId: string) => {
      const dir = promptDirs.get(turnId)?.dir;
      if (!dir) return;
      promptDirs.delete(turnId);
      try {
        removeWorkspaceDir(dir);
      } catch {
        console.warn("Could not remove a temporary Gemini prompt folder.");
      }
    };
    // every live agy child, tracked independently of `active`: a child can
    // hang AFTER emitting `result` (so it's already removed from `active`), and
    // dispose()/stopAll() must still be able to reap it. Removed on process exit.
    const children = new Set<ChildProcess>();
    const untrack = trackAntigravityHome(env(), children);

    const emit = (event: RuntimeEvent, confirmed = false) => {
      // A key's answer says nothing about agy's own sign-in. Google refusing the account means agy signed in.
      if (!keyMode && event.type === "turn.completed" && event.ok) signInWorked();
      else if (!keyMode && event.type === "runtime.error" && event.signIn) {
        confirmed ||= event.signedOut === true;
        if (!input.account || confirmed) signIn.refuse(confirmed);
      } else if (!keyMode && event.type === "runtime.error" && event.accountRefused) signInWorked();
      if (event.type === "turn.started") keyringSignOut.turnStarted(`${incarnation}\0${event.turnId}`);
      else if (event.type === "turn.completed") {
        if (event.turnId) clearPrompt(event.turnId);
        keyringSignOut.turnEnded(`${incarnation}\0${event.turnId}`);
      }
      finishNative(event);
      for (const l of [...listeners]) l(event);
    };

    // Reap every tracked child's tree (mirrors the per-turn stop()) — POSIX
    // process group on mac/linux, taskkill /T on Windows. When escalate is
    // set a SIGKILL follows after a grace for anything that ignored the term;
    // on Windows killCliTree is already a force kill, so the retry is a no-op.
    const reapChildren = (escalate: boolean) => {
      for (const child of children) {
        killCliTree(child);
        if (escalate && process.platform !== "win32") {
          setTimeout(() => {
            try {
              process.kill(-child.pid!, "SIGKILL");
            } catch {}
          }, 2000).unref?.();
        }
      }
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });

    const incarnation = input.incarnation ?? newId();
    const warmKey = (threadId: string) => ({ engine: DRIVER_KIND, instanceId, threadId });
    const captured = (threadId: string) => ({ generation: warmPool.generation(warmKey(threadId)), incarnation, identity: "" });
    const keptText = createKeptText<{ child: ReturnType<typeof spawnCli> }>(DRIVER_KIND, instanceId, incarnation);
    const textLaunch = async () => {
      if (input.account) assertSafeAntigravityHome(input.account.home);
      const helperEnv = env();
      const home = antigravityHelperHome(helperEnv);
      Object.assign(helperEnv, { HOME: home, USERPROFILE: home });
      const dir = mkdtempSync(join(tmpdir(), "omb-agy-summary-"));
      const { failed: runFailed, account } = await hold.watch(helperEnv, basename(dir));
      return { helperEnv, dir, runFailed, account };
    };
    const spawnText = (model: string, access: string[], cwd: string, childEnv: NodeJS.ProcessEnv) => spawnCli(
      config.cli,
      ["--input-format", "stream-json", "--output-format", "stream-json", "--model", model, ...access],
      { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] },
    );
    const standbys = new WeakMap<Lease, Standby>();
    const standbyOf = new Map<string, Standby>();
    const refusedStandby = new Map<string, { conversation: string; turn: SendTurnInput; cwd: string; childEnv: NodeJS.ProcessEnv; epoch: number }>();

    /** The folder and env a turn's agy runs with; a standby launched otherwise never serves it. */
    const launchOf = (turn: SendTurnInput) => {
      // Default cwd to a per-thread workspace under DATA_DIR — deliberately
      // NOT homedir(): a bot running unattended should not get the whole home
      // as its default sandbox. `--add-dir` grants agy access to that dir.
      // strip filesystem-unsafe chars only — never truncate: a 36-char UUID
      // sliced to 32 would collide two threads sharing the first 32 chars onto
      // one workspace dir. replace() already keeps a UUID unique and safe.
      const tag = turn.threadId.replace(/[^\w-]/g, "");
      const workspace = join(DATA_DIR, "workspaces", tag);
      mkdirSync(workspace, { recursive: true });
      // The static agents and terminal entries read this turn's identity from
      // agy's env. Added after the credential allowlist, which strips *_TOKEN;
      // the node flag would leak into every shell command the agent runs.
      const { ELECTRON_RUN_AS_NODE: _nodeFlag, ...identity } = {
        ...turn.integrations?.terminal?.env,
        ...(turn.integrations?.agents && experimentalAgents(turn.integrations.agents, true).env),
      };
      return { cwd: turn.cwd ?? workspace, childEnv: { ...env(), ...identity } };
    };

    /** Takes over the exiting turn's shared mount and lock, so agy's config is not rewritten between the two. */
    const startStandby = async (
      threadId: string,
      conversation: string | null,
      turn: SendTurnInput,
      cwd: string,
      childEnv: NodeJS.ProcessEnv,
      mcp: { restoreMcp: () => void; releaseMcpLock: () => void },
    ) => {
      let held = true;
      const finalizeMcp = () => {
        if (!held) return;
        held = false;
        try {
          mcp.restoreMcp();
        } catch (error) {
          console.warn("[antigravity] could not restore Antigravity's MCP config", error);
        } finally {
          mcp.releaseMcpLock();
        }
      };
      // a standby started beside a running turn would load the conversation before that turn's messages
      if (disposed || active.has(threadId) || keyringSignOut.pending || mcpExclusiveWanted()) return finalizeMcp();
      const epoch = warmPool.generation(warmKey(threadId));
      const { failed: runFailed, account } = await hold.watch(childEnv);
      if (disposed || active.has(threadId) || keyringSignOut.pending || mcpExclusiveWanted() || epoch !== warmPool.generation(warmKey(threadId))) return finalizeMcp();
      const args = buildAntigravityTurnArgv({ fullAuto: config.fullAuto, cwd, model: turn.model, resumeCursor: conversation, readOnly: turn.readOnly, guestText: guestText(turn), keyMode });
      const lease = warmPool.reserve(warmKey(threadId), launchFingerprint(config.cli, args, cwd, childEnv, turn), captured(threadId), "speculative", { evict: true });
      if (lease === "denied" && conversation) refusedStandby.set(threadId, { conversation, turn, cwd, childEnv, epoch: warmPool.generation(warmKey(threadId)) });
      if (typeof lease !== "object" || standbys.has(lease)) return finalizeMcp();
      let child: ReturnType<typeof spawnCli>;
      try {
        if (input.account) assertSafeAntigravityHome(input.account.home, { config: true });
        child = spawnCli(config.cli, args, { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
      } catch {
        finalizeMcp();
        lease.release("spawn failed");
        return;
      }
      children.add(child);
      let exited!: () => void;
      const standby: Standby = {
        child, lines: [], partial: "", stderr: "", closed: false, broken: false,
        exited: new Promise((done) => { exited = done; }),
        restoreMcp: mcp.restoreMcp, releaseMcpLock: mcp.releaseMcpLock, detach: () => {}, lease, runFailed, account,
      };
      const unusable = (reason: string) => {
        standby.broken = true;
        lease.release(reason);
      };
      const onData = (chunk: string) => {
        standby.partial += chunk;
        let nl;
        while ((nl = standby.partial.indexOf("\n")) !== -1) {
          const line = standby.partial.slice(0, nl);
          standby.partial = standby.partial.slice(nl + 1);
          if (!line.trim()) continue;
          standby.lines.push(line);
          let event: unknown;
          try {
            event = JSON.parse(line).event;
          } catch {}
          // agy prints only init before its first prompt
          if (event !== "init") unusable("output before prompt");
        }
      };
      const onStderr = (chunk: string) => {
        standby.stderr = (standby.stderr + chunk).slice(-8192);
      };
      const onError = () => unusable("spawn error");
      const onClose = () => {
        finalizeMcp();
        void runFailed();
        lease.release("exit");
      };
      child.once("close", () => {
        standby.closed = true;
        children.delete(child);
        standbyExits.delete(standby.exited);
        if (standbyOf.get(threadId) === standby) standbyOf.delete(threadId);
        exited();
      });
      readCliText(child.stdout, onData);
      readCliText(child.stderr, onStderr);
      child.on("error", onError);
      child.on("close", onClose);
      standby.detach = () => {
        child.stdout.off("data", onData);
        child.stderr.off("data", onStderr);
        child.off("error", onError);
        child.off("close", onClose);
        standbyExits.delete(standby.exited);
      };
      standbyExits.set(standby.exited, { instanceId, isolated: input.account?.id });
      standbys.set(lease, standby);
      standbyOf.set(threadId, standby);
      lease.attach({
        session: conversation ? { kind: "loaded", id: conversation } : { kind: "fresh" },
        alive: () => !standby.closed && !standby.broken,
        close: async () => {
          if (!standby.closed) killCliTree(child);
          await standby.exited;
        },
      });
      lease.ready();
    };

    /** The thread's standby when this launch matches it; otherwise a dying one to wait out, so two agy never share a conversation. */
    const takeStandby = (threadId: string, fingerprint: string, resumeCursor: string | null): { standby?: Standby; dying?: Promise<void> } => {
      const taken = warmPool.take(warmKey(threadId), fingerprint, captured(threadId), resumeCursor);
      if (typeof taken === "object") {
        const standby = "hit" in taken ? standbys.get(taken.hit) : undefined;
        if (standby && !standby.closed && !standby.broken) {
          standby.detach();
          return { standby };
        }
        ("hit" in taken ? taken.hit : taken.pending).release("unusable");
      }
      const dying = standbyOf.get(threadId);
      if (!dying || dying.closed) return {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      return { dying: Promise.race([dying.exited, new Promise<void>((done) => { timer = setTimeout(done, 2_000); })]).finally(() => clearTimeout(timer)) };
    };

    // A resume fallback relaunch is the same logical turn: the harness holds
    // the first id as live and drops events from any other.
    const sendTurn = async (
      turn: SendTurnInput,
      relaunchOf?: string,
      busyResumes = 0,
      priorUsage?: TurnUsage,
      shownResponses = new Set<string>(),
      priorPrompt?: TurnPrompt,
    ) => {
      const { threadId } = turn;
      if (active.has(threadId)) throw new Error("a turn is already running on this thread");
      const turnId = relaunchOf ?? newId();
      let stopped = false;
      // Reserve the thread across the sign-in waits so a Stop lands here.
      active.set(threadId, {
        stop: () => {},
        interrupt: () => {
          stopped = true;
          active.delete(threadId);
          emit({ ...base(threadId, turnId), type: "turn.started" });
          emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "interrupted", cost: null });
        },
        turnId,
      });
      const pendingSignOut = !relaunchOf && keyringSignOut.pending;
      const signedOut = pendingSignOut && await pendingSignOut.catch(() => false);
      const refusal = !relaunchOf && turn.attended === false && hold.refused();
      const held = refusal && await refusal;
      if (stopped) return { turnId };
      active.delete(threadId);
      if (disposed) throw new Error("Antigravity instance is disposed");
      const epoch = warmPool.generation(warmKey(threadId));
      refusedStandby.delete(threadId);
      if (signedOut || (files && !files.matchesLogin())) {
        emit({ ...base(threadId, turnId), type: "turn.started" });
        emit({ ...base(threadId, turnId), type: "runtime.error", message: "Gemini is not signed in.", setup: true, signIn: true, signedOut: true });
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "signed_out", cost: null });
        return { turnId };
      }
      if (held) {
        emit({ ...base(threadId, turnId), type: "turn.started" });
        emit({ ...base(threadId, turnId), type: "runtime.error", message: AGY_SIGN_IN_UNFINISHED, signIn: true });
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "no_final_text", cost: null });
        return { turnId };
      }

      const { cwd, childEnv } = launchOf(turn);

      // Prompt travels on stdin via --input-format stream-json (agy 1.1.15+;
      // verified 1.2.4). --print <prompt> is mutually exclusive with that
      // transport and is what blew Windows CreateProcess (~32k) with long
      // pastes / injected continuity. Continuity stays in system/text.
      const resumeCursor = typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
      let promptDir = promptDirs.get(turnId);
      const system = promptDir ? undefined : systemHeld.prompt(resumeCursor, turn.system, turn.savedNotes);
      let prompt = composeAntigravityPrompt(system, turn.text);
      if (Buffer.byteLength(prompt) > AGY_INLINE_BYTES) {
        try {
          if (guestText(turn)) throw new Error("This Gemini prompt is too large for a read-only turn that cannot read files.");
          if (promptDir) clearPrompt(turnId);
          promptDir = { dir: makePromptDir(cwd), hasSystem: Boolean(system) };
          promptDirs.set(turnId, promptDir);
          prompt = writePromptOverflow(promptDir.dir, system, turn.text);
        } catch (error) {
          emit({ ...base(threadId, turnId), type: "turn.started" });
          emit({ ...base(threadId, turnId), type: "runtime.error", message: error instanceof Error ? error.message : String(error) });
          emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "prompt_overflow", cost: null, ...(priorUsage && { usage: priorUsage }) });
          return { turnId };
        }
      }
      if (system && resumeCursor) systemHeld.forget(resumeCursor);
      else if (resumeCursor) systemHeld.begin(resumeCursor);

      let settled = false;
      // per-call prompt sizes from agent_response steps (first and latest call)
      let turnPrompt: TurnPrompt | undefined = priorPrompt;
      let usage = priorUsage;
      // the model answered this prompt, so the session holds it
      let promptAccepted = false;
      // conversation_id from the init event → the resumeCursor (session.started
      // is what the harness persists as the cursor). Also seeds tool item ids.
      let conversationId: string | null = null;
      // agy's checkpoint step summarizes the conversation; a later turn can drop
      // everything before it, so the next prompt re-sends the system text
      let checkpointed = false;
      let checkpointing = false;
      // backstop watchdog: if agy hangs without emitting `result` and without
      // exiting, the bot would stay busy forever (agy's own --print-timeout 60m
      // is the only other net). Assigned just below; settle() always clears it.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      // Assigned once the child exists. A child can emit `result` and then
      // hang, so settling must still arrange for process and MCP cleanup.
      let armPostSettleCleanup = () => {};
      // A conversation agy cannot continue: the same logical turn starts a new
      // one seeded with the harness's transcript fallback.
      const relaunchFresh = (abandoned: string | null) => {
        settled = true;
        clearTimeout(watchdog);
        if (abandoned) systemHeld.forget(abandoned);
        clearPrompt(turnId);
        armPostSettleCleanup();
        active.delete(threadId);
        emit({ ...base(threadId, turnId), type: "turn.retrying", attempt: 1, delayMs: 0, reason: "resume_cursor" });
        void sendTurn({
          ...turn,
          text: turn.resumeFallback!.text,
          system: turn.resumeFallback!.freshSystem?.() ?? turn.system,
          resumeCursor: undefined,
          resumeFallback: undefined,
        }, turnId, 0, usage).catch((error) => {
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: error instanceof Error ? error.message : String(error),
          });
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            ok: false,
            stopReason: "resume_fallback_failed",
            cost: null,
            ...(usage && { usage }),
          });
        });
      };
      const endAttempt = (ok: boolean) => {
        if (settled) return false;
        settled = true;
        const conversation = conversationId ?? resumeCursor;
        // A busy retry sends only "continue" but can finish the original system prompt.
        const hasSpilledSystem = promptDir?.hasSystem;
        if (conversation && (checkpointed || (hasSpilledSystem && !ok))) systemHeld.forget(conversation);
        else if (conversation && (system || hasSpilledSystem) && promptAccepted && (!hasSpilledSystem || ok)) systemHeld.record(conversation, turn.system!);
        else if (conversation) systemHeld.keep(conversation);
        clearTimeout(watchdog);
        armPostSettleCleanup();
        return true;
      };
      const settle = (ok: boolean, stopReason: string | null) => {
        if (!endAttempt(ok)) return;
        active.delete(threadId);
        emit({
          ...base(threadId, turnId),
          type: "turn.completed",
          ok,
          stopReason,
          cost: null,
          ...(usage && { usage }),
          ...(turnPrompt ? { prompt: turnPrompt } : {}),
          ...(promptAccepted ? { promptAccepted: true } : {}),
        });
      };

      // Set only by a user Stop; the watchdog and post-settle reaper kill the
      // child without it.
      let interrupted = false;
      // Set by endTurn after no_reply_needed; agy exits cleanly on its own.
      let quietEnd = false;
      const end = () => {
        quietEnd = true;
      };
      // agy's config is global, so every turn holds the MCP lock for its
      // complete child lifetime; only a computer turn holds it alone.
      const computer = antigravityComputerMcpServer(turn.integrations);
      const args = buildAntigravityTurnArgv({
        fullAuto: config.fullAuto,
        cwd,
        model: turn.model,
        resumeCursor,
        readOnly: turn.readOnly,
        guestText: guestText(turn),
        keyMode,
      });
      if (promptDir) args.push("--add-dir", promptDir.dir);
      // a computer turn's mount carries its box token, so it never runs on or leaves a standby
      const ordinary = computer === null;
      const taken = ordinary && !relaunchOf
        ? takeStandby(threadId, launchFingerprint(config.cli, args, cwd, childEnv, turn), resumeCursor)
        : {};
      const standby = taken.standby;
      const mcpLock = standby ? undefined : acquireAntigravityMcpLock(computer !== null);
      // Reserve the thread across the lock wait so a Stop lands here.
      active.set(threadId, {
        stop: () => {},
        interrupt: () => {
          interrupted = true;
          mcpLock?.cancel();
        },
        end,
        turnId,
      });
      emit({ ...base(threadId, turnId), type: "turn.started" });
      if (taken.dying) await taken.dying;
      let releaseMcpLock: () => void;
      let restoreMcp = () => {};
      let mcpFinalized = false;
      const finalizeMcp = () => {
        if (mcpFinalized) return;
        mcpFinalized = true;
        try {
          restoreMcp();
        } catch (error) {
          if (interrupted || settled) return;
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: `could not restore Antigravity's MCP config: ${error instanceof Error ? error.message : String(error)}`,
          });
        } finally {
          releaseMcpLock();
        }
      };
      let child: ReturnType<typeof spawnCli>;
      const runFailed = turn.attended === false ? standby?.runFailed ?? (await hold.watch(childEnv)).failed : undefined;
      if (standby) {
        ({ releaseMcpLock, restoreMcp, child } = standby);
      } else {
        releaseMcpLock = await mcpLock!.granted;
        if (interrupted) {
          releaseMcpLock();
          settle(false, "interrupted");
          return { turnId };
        }
        if (disposed) {
          releaseMcpLock();
          settle(false, "disposed");
          return { turnId };
        }
        try {
          if (input.account) assertSafeAntigravityHome(input.account.home, { config: true });
          restoreMcp = mountAntigravityMcp(computer, env());
        } catch (error) {
          releaseMcpLock();
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: `could not update Antigravity's MCP config (${join(".gemini", "config", "mcp_config.json")}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
          settle(false, "mcp_config_error");
          return { turnId };
        }

        // Remaining argv (paths, model, conversation id) can still blow the
        // Windows CreateProcess ceiling even with the prompt on stdin.
        if (process.platform === "win32" && estimateWin32CmdlineLength(config.cli, args) > WIN32_CREATEPROCESS_CMDLINE_MAX) {
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: `spawn failed: command line too long for Windows (${estimateWin32CmdlineLength(config.cli, args)} chars > ${WIN32_CREATEPROCESS_CMDLINE_MAX})`,
            setup: false,
          });
          settle(false, "spawn_error");
          finalizeMcp();
          return { turnId };
        }

        // spawnCli resolves npm .cmd shims / shebang scripts on Windows and
        // owns the process-group vs windowsHide difference (see procs.ts)
        try {
          child = spawnCli(config.cli, args, {
            cwd,
            env: childEnv,
            stdio: ["pipe", "pipe", "pipe"], // prompt on stdin as stream-json NDJSON
          });
        } catch (error) {
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            ...describeSpawnFailure(error instanceof Error ? error : new Error(String(error)), config.cli, cwd),
          });
          settle(false, "spawn_error");
          finalizeMcp();
          return { turnId };
        }
        children.add(child);
      }

      let childClosed = false;
      // the conversation a clean reply leaves, for the thread's next standby
      let next: string | null = null;
      let postSettleReaper: ReturnType<typeof setTimeout> | undefined;
      let terminationEscalation: ReturnType<typeof setTimeout> | undefined;
      const armTerminationEscalation = () => {
        if (childClosed || terminationEscalation) return;
        terminationEscalation = setTimeout(() => {
          if (childClosed) return;
          if (process.platform === "win32") {
            killCliTree(child); // taskkill /T /F is already forceful
            return;
          }
          try {
            const pid = child.pid;
            if (pid) process.kill(-pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }, 3_000);
        terminationEscalation.unref?.();
      };
      const stop = () => {
        killCliTree(child); // process groups are POSIX-only
        armTerminationEscalation();
      };
      armPostSettleCleanup = () => {
        if (childClosed || postSettleReaper) return;
        // A normal agy process exits immediately after `result`. Give it a
        // short grace, then reap a zombie. Explicit stops use the same bounded
        // SIGKILL escalation so an uncooperative child cannot retain the lock.
        postSettleReaper = setTimeout(stop, 2_000);
        postSettleReaper.unref?.();
      };

      let cancelledTool = false;
      let toolRan = false;
      let lastStepType: string | undefined;
      let lastStepState: string | undefined;
      let textAfterTool = false;
      // every text_delta so far, and the shown text already streamed from it
      let deltaText = "";
      let streamed = "";
      const steps = new Map<number, string>();
      const quietSteps = new Set<number>();
      const activeQuietTools = new Set<string>();
      const streamDelta = (delta: string) => {
        deltaText += delta;
        if (cancelledTool) return;
        const shown = stripAntigravitySystemNotices(deltaText);
        const ready = shown.slice(0, unfinishedNoticeStart(shown));
        if (ready.length <= streamed.length || !ready.trim() || !ready.startsWith(streamed)) return;
        // a busy resume repeating text already shown holds until it differs
        if ([...shownResponses].some((text) => text.startsWith(ready))) return;
        emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: ready.slice(streamed.length) });
        streamed = ready;
      };

      // A result replaces this attempt's step reading. Only previous attempts add to it.
      const reportUsage = (reading: { input_tokens?: number; cache_read_tokens?: number; output_tokens?: number }) => {
        usage = {
          input: (priorUsage?.input ?? 0) + (reading.input_tokens || 0) + (reading.cache_read_tokens || 0),
          output: (priorUsage?.output ?? 0) + (reading.output_tokens || 0),
          ...(typeof reading.cache_read_tokens === "number" || priorUsage?.cachedInput !== undefined
            ? { cachedInput: (priorUsage?.cachedInput ?? 0) + (reading.cache_read_tokens || 0) }
            : {}),
        };
        emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", ...usage });
      };

      // The thread stays held through the wait so Stop or Send now can cancel it.
      const resumeWhenFree = (conversation: string, reason: string) => {
        endAttempt(false);
        const abort = new AbortController();
        active.set(threadId, { stop: () => abort.abort(), interrupt: () => abort.abort(), turnId });
        const delayMs = BUSY_RESUME_DELAYS_MS[busyResumes];
        emit({ ...base(threadId, turnId), type: "turn.retrying", attempt: busyResumes + 1, delayMs, reason });
        void interruptibleDelay(delayMs, abort.signal).promise.then(async (outcome) => {
          active.delete(threadId);
          if (outcome === "cancelled" || disposed) {
            emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "interrupted", cost: null, promptAccepted: true, ...(usage && { usage }) });
            return;
          }
          await sendTurn(
            { ...turn, text: AGY_BUSY_RESUME_PROMPT, resumeCursor: conversation, resumeFallback: undefined },
            turnId,
            busyResumes + 1,
            usage,
            shownResponses,
            turnPrompt,
          );
        }).catch((error) => {
          emit({ ...base(threadId, turnId), type: "runtime.error", message: error instanceof Error ? error.message : String(error) });
          emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: "busy_resume_failed", cost: null, ...(usage && { usage }) });
        });
      };

      const handleLine = (line: string) => {
        if (interrupted || settled) return;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          return;
        }
        appendNative(threadId, { dir: "in", source: "agy.stream", msg: o });
        const payload = o[o.event] ?? {};
        switch (o.event) {
          case "init": {
            conversationId = o.conversation_id ?? null;
            emit({
              ...base(threadId, turnId),
              type: "session.started",
              sessionId: conversationId,
              model: turn.model ?? null,
            });
            break;
          }
          case "step_update": {
            promptAccepted = true;
            lastStepType = payload.step_type;
            lastStepState = payload.state;
            if (payload.step_type === "checkpoint") {
              checkpointed = true;
              checkpointing = payload.state === "ACTIVE";
            }
            if (payload.step_type === "system_message") {
              // A background-task wake keeps the same agy turn alive; disarm quietEnd so a real report lands.
              quietEnd = false;
              emit({ ...base(threadId, turnId), type: "turn.stage", stage: "system" });
            } else if (payload.step_type === "tool") {
              toolRan = true;
              textAfterTool = false;
              const itemId = `${conversationId ?? o.conversation_id ?? "conv"}:${payload.step_index}`;
              if (payload.state === "ACTIVE") {
                const title = antigravityToolTitle(payload.tool_name, payload.tool_info?.parameters);
                if (QUIET_TOOL.test(title ?? "")) activeQuietTools.add(itemId);
                else if (activeQuietTools.size === 0) quietEnd = false;
                emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", itemId, title });
              } else if (payload.state === "DONE") {
                activeQuietTools.delete(itemId);
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: true });
              } else if (payload.state === "ERROR") {
                activeQuietTools.delete(itemId);
                const toolText = typeof payload.tool_info === "string"
                  ? payload.tool_info
                  : typeof payload.tool_info?.output === "string"
                    ? payload.tool_info.output
                    : undefined;
                cancelledTool ||= AGY_CONTEXT_CANCELLATION.test(toolText?.trim() ?? "");
                const errorCode = safeToolErrorCode({
                  toolName: typeof payload.tool_name === "string" ? payload.tool_name : undefined,
                  text: toolText,
                });
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: false, ...(errorCode ? { errorCode } : {}) });
              }
            } else if (payload.step_type === "agent_response") {
              if (typeof payload.text_delta === "string") {
                steps.set(payload.step_index, (steps.get(payload.step_index) ?? "") + payload.text_delta);
                textAfterTool = true;
                if (quietEnd) quietSteps.add(payload.step_index);
                else streamDelta(payload.text_delta);
              }
              if (payload.usage) {
                if (!(o.conversation_id != null && conversationId != null && o.conversation_id !== conversationId)) {
                  const callPrompt = (payload.usage.input_tokens || 0) + (payload.usage.cache_read_tokens || 0);
                  if (Number.isFinite(callPrompt) && callPrompt > 0) {
                    turnPrompt = { first: turnPrompt?.first ?? callPrompt, last: callPrompt };
                  }
                }
                reportUsage(payload.usage);
              }
            }
            break;
          }
          case "result": {
            promptAccepted = true;
            // result.response is every text_delta joined; a later step restating an earlier one drops it
            const joined = typeof payload.response === "string" ? payload.response : "";
            const parts = [...steps.values()];
            const rawParts = parts.join("");
            let responseText: string;
            if (quietSteps.size === 0) {
              responseText = rawParts === joined ? unrestated(parts).join("") : joined;
            } else {
              const audible = [...steps.entries()].filter(([index]) => !quietSteps.has(index)).map(([, text]) => text);
              if (joined === rawParts) responseText = unrestated(audible).join("");
              else if (joined.startsWith(rawParts)) responseText = unrestated(quietEnd ? audible : [...audible, joined.slice(rawParts.length)]).join("");
              else responseText = unrestated(audible).join("") || (quietEnd ? "" : joined);
            }
            const response = stripAntigravitySystemNotices(responseText);
            const realResponse = Boolean(response.trim()) && !cancelledTool;
            const parsedError = z.string().safeParse(payload.error);
            const agyError = parsedError.success ? parsedError.data : "";
            const agyResultError = payload.status === "ERROR" && agyError.length > 0;
            const kind = !keyMode && agyResultError && geminiModelDenied(agyError) ? "plan-model"
              : engineFailure("gemini", { source: "result", result: payload }, cliVersion ?? errorVersion);
            const freeQuota = keyMode && kind === "quota" && !cancelledTool && !interrupted
              ? geminiFreeTierQuota(agyError)
              : null;
            const busyReason = cancelledTool || interrupted ? null
              : freeQuota?.kind === "minute" ? "rate_limited"
              : kind === "rate_limited" || kind === "server_error" ? kind : null;
            const keyModelUnavailable = freeQuota?.kind === "model_unavailable" && turn.model &&
              currentModel(DRIVER_KIND, turn.model) !== GEMINI_KEY_MODEL &&
              (!freeQuota.model || geminiModelsMatch(turn.model, freeQuota.model))
              ? (freeQuota.model || turn.model)
              : undefined;
            if (keyModelUnavailable && !realResponse) promptAccepted = false;
            if (
              agyResultError && !realResponse && !toolRan && !interrupted &&
              resumeCursor && turn.resumeFallback && kind === "signature"
            ) {
              if (payload.usage) reportUsage(payload.usage);
              relaunchFresh(conversationId ?? resumeCursor);
              break;
            }
            const recoveredTransient = agyResultError && realResponse && lastStepType === "agent_response" && lastStepState === "DONE"
              && (busyReason !== null || kind === "transient");
            if (realResponse && !shownResponses.has(response)) {
              shownResponses.add(response);
              // item.completed carries the reply; a result that disagrees with the stream adds no delta
              const rest = response.startsWith(streamed) ? response.slice(streamed.length) : "";
              if (rest) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: rest });
              // the lines said before a tool are in the same text: a voice call reads only the last step
              const last = stripAntigravitySystemNotices(parts.at(-1) ?? "");
              const final = !toolRan && parts.length < 2 ? undefined : textAfterTool && last.trim() && response.endsWith(last) ? last : null;
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text: response, ...(turn[voiceTurn] && { final }), ...(payload.status === "SUCCESS" && !busyReason && { last: true }) });
            }
            if (payload.usage) reportUsage(payload.usage);
            const conversation = conversationId ?? resumeCursor;
            if (busyReason && !recoveredTransient && !quietEnd && conversation && busyResumes < BUSY_RESUME_DELAYS_MS.length) {
              resumeWhenFree(conversation, busyReason);
              break;
            }
            const cleanQuiet = quietEnd && payload.status === "SUCCESS" && !cancelledTool && !agyResultError && !interrupted;
            if (ordinary && kind !== "safety" && ((payload.status === "SUCCESS" && realResponse && !interrupted) || cleanQuiet)) next = conversation;
            if (kind === "safety") {
              emit({ ...base(threadId, turnId), type: "runtime.error", safetyRefusal: "Gemini", message: agyError });
            } else if (agyResultError && !recoveredTransient) {
              const signIn = kind === "sign-in" || kind === "signed-out";
              if (keyMode && (kind === "key" || kind === "refused" || signIn)) {
                keyRefused = true;
                emit({ ...base(threadId, turnId), type: "runtime.error", message: GEMINI_KEY_REJECTED, signIn: true });
              } else if (signIn) {
                emit({ ...base(threadId, turnId), type: "runtime.error", message: agyError, signIn: true }, kind === "signed-out");
              } else if (!keyMode && kind === "plan-model") {
                emit({ ...base(threadId, turnId), type: "runtime.error", message: agyError, usageLimit: planModelLimit });
              } else if (kind === "refused") {
                emit({ ...base(threadId, turnId), type: "runtime.error", message: agyError.trim(), accountRefused: true });
              } else if (keyModelUnavailable) {
                emit({ ...base(threadId, turnId), type: "runtime.error", message: agyError, keyModelUnavailable, usageLimit: { resetsAt: freeQuota!.resetsAt } });
              } else if (freeQuota?.kind === "daily" || freeQuota?.kind === "model_unavailable") {
                emit({ ...base(threadId, turnId), type: "runtime.error", message: agyError, planSpent: true, usageLimit: { resetsAt: freeQuota.resetsAt } });
              } else {
                const quota = keyMode ? null : quotaReached(agyError, Date.now(), kind);
                emit({ ...base(threadId, turnId), type: "runtime.error", message: agyError, ...(!keyMode && kind === "payment" && { paymentDue: true }), planSpent: (!keyMode && (kind === "plan" || quota !== null)) || undefined, ...(quota && { usageLimit: quota }) });
              }
              if (busyReason && busyResumes > 0) emit({ ...base(threadId, turnId), type: "runtime.error", message: AGY_STILL_BUSY });
            }
            if (kind !== "safety" && !realResponse && !agyResultError && !cleanQuiet) {
              const text = koreanTurn(turn.text) ? ko["errors.engine"] : AGY_STOPPED_NOTE;
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
            }
            settle(
              kind !== "safety" && ((payload.status === "SUCCESS" && realResponse) || recoveredTransient || cleanQuiet),
              kind === "safety" ? "refusal" : cancelledTool
                ? "cancelled_tool"
                : recoveredTransient
                  ? "recovered_transient_error"
                  : cleanQuiet
                    ? null
                    : realResponse
                      ? payload.status ?? null
                      : "no_final_text",
            );
            break;
          }
        }
      };

      let buf = standby?.partial ?? "";
      readCliText(child.stdout, (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) handleLine(line);
        }
      });

      let stderr = standby?.stderr ?? "";
      readCliText(child.stderr, (c) => {
        stderr += c;
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
      });

      child.on("error", (e) => {
        if (settled) return;
        if (interrupted) return settle(false, "interrupted");
        emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(e, config.cli, cwd) });
        settle(false, "spawn_error");
      });

      child.on("close", (code) => {
        childClosed = true;
        void runFailed?.();
        children.delete(child); // close is the true process-exit signal
        clearTimeout(postSettleReaper);
        clearTimeout(terminationEscalation);
        standby?.lease.release("used");
        // agy has saved the turn once it exits
        // a room's next turn sends no cursor, so a loaded standby could never serve it
        if (next && !turn.hosted && !mcpFinalized && epoch === warmPool.generation(warmKey(threadId))) {
          mcpFinalized = true;
          void startStandby(threadId, next, turn, cwd, childEnv, { restoreMcp, releaseMcpLock });
        } else finalizeMcp();
        if (!settled) {
          if (interrupted) {
            settle(false, "interrupted");
            return;
          }
          const resumeRejected = Boolean(
            resumeCursor &&
            turn.resumeFallback &&
            !conversationId &&
            isResumeCursorRejected(stderr),
          );
          if (resumeRejected) {
            relaunchFresh(resumeCursor);
            return;
          }
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: `agy exited ${code} before result${stderr ? `: ${stderr.trim().slice(-300)}` : ""}`,
          });
          settle(false, "exit_before_result");
        }
      });

      active.set(threadId, {
        stop,
        interrupt: (reason) => {
          if (reason === "sendNow" && (checkpointing || interrupted)) return;
          interrupted = true;
          stop();
        },
        end,
        turnId,
      });

      // 61 min - just above agy's own 60m --print-timeout, so agy normally
      // settles first; this is the backstop for a fully wedged child.
      watchdog = setTimeout(() => {
        if (!settled) {
          if (interrupted) return settle(false, "interrupted");
          emit({ ...base(threadId, turnId), type: "runtime.error", message: "agy watchdog timeout" });
          stop();
          settle(false, "timeout");
        }
      }, 61 * 60_000);
      watchdog.unref?.();

      // Deliver the full prompt (system/persona + user text, continuity included)
      // as one stream-json user event, then close stdin so one-shot print exits
      // after the turn — same lifecycle as the old --print argv path.
      const stdinLine = antigravityStreamUserLine(prompt);
      const writeFailed = (error: unknown) => {
        if (settled) return;
        if (interrupted || (error instanceof Error && error.message === "turn setup cancelled")) {
          settle(false, "interrupted");
        } else {
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: `failed to write Antigravity prompt to stdin: ${error instanceof Error ? error.message : String(error)}`,
          });
          settle(false, "stdin_write_failed");
        }
        stop();
      };
      try {
        if (interrupted || (turn.canContinue && !turn.canContinue())) {
          stop();
          settle(false, "interrupted");
          return { turnId };
        }
        const stdin = child.stdin;
        if (!stdin || stdin.destroyed || !stdin.writable) throw new Error("agy stdin is not writable");
        stdin.write(stdinLine, (error) => {
          if (error) writeFailed(error);
        });
        turn.onPromptSent?.();
        stdin.end();
      } catch (error) {
        writeFailed(error);
      }
      for (const line of standby?.lines ?? []) handleLine(line);

      return { turnId };
    };

    const snapshot = async (opts?: { rescan?: boolean; refresh?: boolean }): Promise<ProviderSnapshot> => {
      const { version, failure } = await probeVersion(opts?.rescan);
      cliVersion = version;
      if (failure) return failure;
      if (keyMode) return { state: "available", version, authenticated: Boolean(env()[GEMINI_KEY_ENV]) && !keyRefused };
      const authenticated = await signIn.check(opts?.rescan || opts?.refresh);
      const account = authenticated ? (files ? await files.currentAccount(config.cli, env(), Boolean(opts?.refresh || opts?.rescan)) : credentials().account()) : undefined;
      // a sign-in made outside Wink changes agy's account under the idle standbys
      if ([...standbyOf.values()].some((standby) => standby.account !== account)) void retireStandbys("account changed", input.account?.id);
      return { state: "available", version, authenticated, account, ...(signIn.pending() && { signInPending: true }),
        ...(account && files?.consumer() === account && { billing: "subscription" }),
        ...(input.account && { accountAuthenticated: authenticated, accountIdentity: account && antigravityIdentity(account) }) };
    };

    const textModelDenied = new Set<string>();

    return {
      instanceId,
      account: input.account,
      ...(files ? { matchesLogin: files.matchesLogin } : {}),
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() {
        return models;
      },
      // undefined once agy denies this account the text model: notes then run on the bot's own model
      get textModel() {
        return textModelDenied.size && textModelDenied.has(readAntigravityAccount(env()) ?? "") ? undefined : selectAntigravityTextModel(models.options);
      },
      textTimeoutMs: AGY_SUMMARY_TIMEOUT_MS,
      refreshModels,
      snapshot,
      canRecoverSignOut: () => !keyMode && signIn.canRecoverSignOut(),
      loginConfig: () => files ? { cli: config.cli, env: env() } : ({
        cli: `"${process.execPath}" "${SPAWNED_PROXIES.antigravityAuth}"`,
        env: { ...env(), ELECTRON_RUN_AS_NODE: "1", OMB_AGY_CLI: config.cli },
      }),
      // agy older than 1.5 has no ACP logout, and could not update to get one: delete its saved sign-in instead.
      signOutWithoutCli: async (failure) => {
        if (!files && failure !== "update_offline" && failure !== "update_failed") return false;
        await retireStandbys("sign-out", input.account?.id);
        return keyringSignOut.signOut();
      },
      signingIn: async () => {
        await retireStandbys("sign-in", input.account?.id);
        const ended = await keyringSignOut.signingIn();
        return (succeeded) => {
          if (succeeded) { files?.markSignedIn(); signInWorked(); }
          ended(succeeded);
        };
      },
      onSignInChanged: (listener) => signIn.onChange((authenticated) => listener({ authenticated, account: authenticated ? (files ? files.cachedAccount() : credentials().account()) : undefined })),
      signedOutByCli: () => {
        dropAntigravityHelperToken(env());
        hold.signedOut();
        void retireStandbys("signed out", input.account?.id);
        keyringSignOut.signedOutByAgy();
      },
      // a chat with a conversation gets its standby when its last turn exits, or when next opened if the pool was full then
      prepare: async (_shape?: PrepareTurn, focus?: PrepareFocus) => {
        if (!focus) return;
        warmPool.open(warmKey(focus.threadId));
        const refused = refusedStandby.get(focus.threadId);
        refusedStandby.delete(focus.threadId);
        if (disposed || active.has(focus.threadId) || keyringSignOut.pending || mcpExclusiveWanted()) return;
        const { fresh, ...settings } = focus;
        const turn: SendTurnInput = { ...settings, ...fresh, text: "" };
        const launch = fresh
          ? antigravityComputerMcpServer(turn.integrations) === null && { conversation: null, turn, ...launchOf(turn) }
          : refused?.epoch === warmPool.generation(warmKey(focus.threadId)) && refused;
        if (!launch || await hold.refused()) return;
        const releaseMcpLock = await acquireAntigravityMcpLock(false).granted;
        let restoreMcp: () => void;
        try {
          if (input.account) assertSafeAntigravityHome(input.account.home, { config: true });
          restoreMcp = mountAntigravityMcp(null, env());
        } catch {
          releaseMcpLock();
          return;
        }
        await startStandby(focus.threadId, launch.conversation, launch.turn, launch.cwd, launch.childEnv, { restoreMcp, releaseMcpLock });
      },
      adapter: {
        provider: DRIVER_KIND,
        capabilities: {
          sessionModelSwitch: "in-session",
          interruptOnSend: true,
          images: true,
          // Usage refresh polls the local agy quota server, so the engine
          // reports subscription windows instead of sitting unreported.
          rateLimits: !keyMode,
          // Cloud box, Local VM, and VPS computers all mount through the
          // global mcp_config.json above. Only full-auto instances advertise
          // it: print mode has no interactive approval channel, and outside
          // --dangerously-skip-permissions agy auto-denies tools that would
          // prompt (the accept-edits shell behavior in the header comment),
          // so a non-fullAuto mount could never fire. localComputerMcp stays
          // unset on purpose — the host desktop requires per-action human
          // approval (see contracts.ts), which print mode cannot deliver in
          // any mode; that returns with the native ACP path.
          computerMcp: config.fullAuto,
          // The static agents entry above; each turn's identity rides on its
          // own agy child's env.
          agentsMcp: true,
          // nothing in print mode can ask, so Ask for approval would be a no-op
          askApproval: false,
          readOnlyTurns: true,
        },
        sendTurn,
        access: (turn) => antigravityAccess(buildAntigravityTurnArgv({ fullAuto: config.fullAuto, cwd: "", readOnly: turn.readOnly, keyMode })),
        interruptTurn: async (threadId, _turnId, reason) => {
          // a Stop or a bot delete ends the chat's idle standby too
          warmPool.invalidate({ instanceId, threadId }, "stopped");
          refusedStandby.delete(threadId);
          active.get(threadId)?.interrupt(reason);
        },
        endTurn: async (threadId, turnId) => {
          const turn = active.get(threadId);
          if (turn?.turnId === turnId) turn.end?.();
        },
        respondToRequest: async () => "unavailable" as const, // this engine has no asks to answer
        hasSession: (threadId) => active.has(threadId),
        stopAll: async () => {
          for (const { stop } of active.values()) stop();
          reapChildren(false); // also reap children that hung post-result
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      keepText: async ({ quick }) => {
        if (disposed || keyringSignOut.pending || (input.account && !antigravityFileStore(input.account.home).has())) return;
        const model = quick.model ?? selectAntigravityTextModel(models.options);
        const generation = keptText.generation(model);
        let unused: string | undefined;
        try {
          const { helperEnv, dir, runFailed } = await textLaunch();
          unused = dir;
          if (disposed || keyringSignOut.pending || generation !== keptText.generation(model)) return;
          keptText.keep(model, () => {
            assertSafeAntigravityHome(helperEnv.HOME!, { config: true });
            const child = spawnText(model, planArgs(keyMode, NO_TOOLS), dir, helperEnv);
            unused = undefined;
            child.once("close", () => {
              void runFailed();
              try { removeWorkspaceDir(dir); } catch {}
            });
            return { child };
          });
        } catch {
          // A prompt without a kept helper starts its own.
        } finally {
          if (unused) try { removeWorkspaceDir(unused); } catch {}
        }
      },
      generateText: async (prompt, opts) => {
        const quick = opts?.quick;
        const stopped = opts?.signal ?? new AbortController().signal;
        stopped.throwIfAborted();
        const pendingSignOut = keyringSignOut.pending;
        if (pendingSignOut) {
          if (await pendingSignOut) throw new SignInRequired(GEMINI_SIGNED_OUT);
          stopped.throwIfAborted();
        }
        if (await hold.refused()) throw new SignInRequired(GEMINI_SIGNED_OUT);
        if (files && !files.matchesLogin()) throw new SignInRequired(GEMINI_SIGNED_OUT);
        stopped.throwIfAborted();
        let runFailed = async () => {};
        let cwd: string | null = null;
        try {
          const launch = await textLaunch();
          const { helperEnv, dir } = launch;
          cwd = dir;
          stopped.throwIfAborted();
          if (disposed || keyringSignOut.pending) throw new SignInRequired(GEMINI_SIGNED_OUT);
          assertSafeAntigravityHome(helperEnv.HOME!, { config: true });
          runFailed = launch.runFailed;
          const overflow = Buffer.byteLength(prompt) > AGY_INLINE_BYTES;
          if (quick && overflow) throw new NeedsTurn("agy would have to read this prompt from a file");
          const inline = overflow ? writePromptOverflow(dir, undefined, prompt) : prompt;
          const access = overflow
            ? ["--add-dir", dir, ...planArgs(keyMode)]
            : quick ? planArgs(keyMode, NO_TOOLS) : keyMode ? ["--settings", JSON.stringify(GEMINI_KEY_SETTINGS)] : [];
          let denied = false;
          // stdin like a turn: a summary prompt on argv blows the Windows command line
          const run = (model: string) => new Promise<string>((resolve, reject) => {
            const kept = quick && !overflow ? keptText.take(model) : undefined;
            const child = kept?.helper.child ?? spawnText(model, access, dir, helperEnv);
            let result: { status?: unknown; response?: unknown; error?: unknown; finished_reason?: unknown; finishReason?: unknown; finish_reason?: unknown; usage?: { input_tokens?: number; cache_read_tokens?: number; output_tokens?: number } } | null = null;
            let failure: Error | null = null;
            const stop = (error: Error) => {
              failure ??= error;
              killCliTree(child);
            };
            const abort = () => stop(new Error("agy summary aborted"));
            stopped.addEventListener("abort", abort, { once: true });
            const timer = setTimeout(() => stop(new Error("agy summary timed out")), opts?.timeoutMs ?? AGY_SUMMARY_TIMEOUT_MS);
            timer.unref?.();
            let buf = "";
            readCliText(child.stdout, (chunk) => {
              buf += chunk;
              let nl;
              while ((nl = buf.indexOf("\n")) !== -1) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                try {
                  const o = JSON.parse(line);
                  if (o.event === "result") result = o.result ?? {};
                  if (quick && o.event === "step_update" && o.step_update?.step_type === "tool") stop(new NeedsTurn("agy wanted a tool"));
                } catch {}
              }
              if (quick && result) {
                settle(null);
                if (kept) kept.release();
                else killCliTree(child);
              }
            });
            let stderr = "";
            readCliText(child.stderr, (c) => {
              stderr = (stderr + c).slice(-300);
            });
            child.on("error", (error) => {
              failure ??= error;
            });
            const settle = (code: number | null) => {
              clearTimeout(timer);
              stopped.removeEventListener("abort", abort);
              const response = typeof result?.response === "string" ? result.response.trim() : "";
              const finish = result?.finished_reason ?? result?.finishReason ?? result?.finish_reason;
              const error = typeof result?.error === "string" ? result.error : "";
              const kind = engineFailure("gemini", { source: "result", result }, cliVersion ?? errorVersion);
              denied = !failure && !response && (kind === "model" || (!keyMode && geminiModelDenied(error)));
              if (failure) reject(failure);
              else if (!result) reject(new Error(`agy exited ${code} before result${stderr ? `: ${stderr.trim()}` : ""}`));
              else if (response.startsWith("SUMMARY") && typeof finish === "string" && /^(?:FINISH_REASON_)?MAX_TOKENS$/i.test(finish)) reject(new Error("agy summary truncated"));
              else if (result.status !== "SUCCESS" || !response) {
                const label = `agy summary failed (${String(result.status)})`;
                if (kind === "sign-in" || kind === "signed-out") reject(new SignInRequired(`${label}: ${error}`));
                else if (!keyMode && (kind === "plan-model" || geminiModelDenied(error))) reject(new PlanModelError(label));
                else if (kind === "payment") reject(new PaymentRequired(label));
                else if (kind === "quota" || kind === "rate_limited" || kind === "plan" || kind === "individual") reject(textUsageError(quotaReached(error, Date.now(), kind) ?? { resetsAt: null }));
                else reject(new Error(label));
              }
              else {
                const usage = result.usage;
                if (usage) opts?.onUsage?.({ input: (usage.input_tokens || 0) + (usage.cache_read_tokens || 0), output: usage.output_tokens || 0 });
                resolve(response);
              }
            };
            child.on("close", (code) => {
              kept?.release();
              settle(code);
            });
            child.stdin.end(antigravityStreamUserLine(inline));
          });
          // a caller that names its model gets that model or an error, never a stand-in
          if (opts?.model) return await run(opts.model);
          if (quick) return await run(quick.model ?? selectAntigravityTextModel(models.options));
          await new Promise<void>((resolve) => {
            if (stopped.aborted) return resolve();
            const onAbort = () => resolve();
            stopped.addEventListener("abort", onAbort, { once: true });
            void refreshLive(false).finally(() => {
              stopped.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          stopped.throwIfAborted();
          const textModel = selectAntigravityTextModel(models.options);
          // an account denied the text model writes notes on the bot's own chat model
          const fallbackModel = opts?.fallbackModel ? currentModel(DRIVER_KIND, opts.fallbackModel) : undefined;
          const fallback = fallbackModel && fallbackModel !== textModel ? fallbackModel : undefined;
          const account = launch.account ?? "";
          if (fallback && textModelDenied.has(account)) return await run(fallback);
          try {
            return await run(textModel);
          } catch (error) {
            if (!fallback || !denied || stopped.aborted) throw error;
            textModelDenied.add(account);
            return await run(fallback);
          }
        } catch (error) {
          await runFailed();
          throw error;
        } finally {
          try {
            if (cwd) removeWorkspaceDir(cwd);
          } catch {}
        }
      },
      unattended: async (run) => {
        if (await hold.refused()) throw new SignInRequired(GEMINI_SIGNED_OUT);
        const { failed: runFailed } = await hold.watch(env());
        try {
          return await run();
        } catch (error) {
          await runFailed();
          throw error;
        }
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        forgetSignedOut();
        untrack();
        warmPool.invalidate({ instanceId, incarnation }, "dispose");
        for (const { stop } of active.values()) stop();
        reapChildren(true); // escalate to SIGKILL — disposal must reap every child
        for (const turnId of promptDirs.keys()) clearPrompt(turnId);
        listeners.clear();
        // Its turns are stopped: a delete waiting on them lands before Wink exits.
        await keyringSignOut.release((turn) => turn.startsWith(`${incarnation}\0`));
      },
    };
  },
};
