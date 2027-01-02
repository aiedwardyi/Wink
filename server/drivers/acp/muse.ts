// Meta Muse harness — Meta's `muse` CLI over stdio (`muse serve`),
// on the Meta developer login (`muse login` OIDC device-code flow,
// ~/.config/muse/auth.json) or META_API_KEY. The generic protocol runtime
// lives in acp/core.ts; this file is only the per-harness quirks.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { ModelCatalog, ProviderErrorCode } from "../../contracts.ts";
import { augmentedPath, resolveCliSpawn, splitCliString } from "../../env-path.ts";
import { isWslCommand, wslProbeAllowed } from "../../wsl-gate.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { accountLabel, SIGN_IN_ANSWER_MS, storedAccount, storedSignIn } from "../auth-status.ts";

export const STATIC_MUSE_MODELS: ModelCatalog = {
  default: "muse-ember-1.1",
  options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }],
};

const nonBlank = (value: string | undefined): boolean => Boolean(value?.trim());
const museAuthSchema = z.object({
  providers: z.object({
    meta: z.object({ user_email: z.unknown().optional(), access_token: z.string().optional(), api_key: z.string().optional(), storage: z.string().optional() }),
  }),
});

function museConfigDir(env: Record<string, string | undefined>): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  return env.XDG_CONFIG_HOME || join(home, ".config", "muse");
}

export function museAuthPath(env: Record<string, string | undefined>): string {
  if (env.MUSE_AUTH_PATH) return env.MUSE_AUTH_PATH;
  const dir = museConfigDir(env);
  // XDG_CONFIG_HOME names the config root only; the muse segment is appended
  // here, while the HOME fallback already includes it.
  return env.XDG_CONFIG_HOME ? join(dir, "muse", "auth.json") : join(dir, "auth.json");
}

/** A META_API_KEY bills instead of the login, so the account is unknown then. */
export function museAccount(env: Record<string, string | undefined>): string | undefined {
  if (nonBlank(env.META_API_KEY)) return undefined;
  return storedAccount(museAuthPath(env), (auth) => {
    const parsed = z.object({ providers: z.object({ meta: z.object({ user_email: z.unknown().optional(), user_full_name: z.unknown().optional() }) }) }).safeParse(auth);
    return parsed.success ? accountLabel(parsed.data.providers.meta.user_email, parsed.data.providers.meta.user_full_name) : undefined;
  });
}

export function museSubscription(env: Record<string, string | undefined>) {
  if (nonBlank(env.META_API_KEY)) return;
  try {
    const meta = museAuthSchema.parse(JSON.parse(readFileSync(museAuthPath(env), "utf8"))).providers.meta;
    if (!nonBlank(meta.api_key) && (nonBlank(meta.access_token) || meta.storage === "keychain")) return accountLabel(meta.user_email);
  } catch { return; }
}

/** Spawn command for this platform. The native Windows launcher is preferred;
 * the ACP/MSP runtimes keep their WSL fallback when the native probe fails. */
export function museDefaultCli(_platform: NodeJS.Platform = process.platform): string {
  return "muse";
}

/** Share META_API_KEY across the WSL boundary. wsl.exe forwards only
 * WSLENV-listed names into Linux, so without this the key advertised in
 * credentialEnv would silently never reach muse on Windows. */
export function withWslKeySharing(env: Record<string, string | undefined>): void {
  if (!nonBlank(env.META_API_KEY)) return;
  const current = env.WSLENV?.split(":").filter(Boolean) ?? [];
  if (!current.includes("META_API_KEY")) env.WSLENV = [...current, "META_API_KEY"].join(":");
}

/** Interactive sign-in for this platform. Native Windows Muse owns its own
 * config; an explicit `wsl muse` override still uses the WSL login. */
export function museSignInCommand(_platform: NodeJS.Platform = process.platform): string {
  return "muse login";
}

/** win32 fallback for a bare CLI when the native launcher is unavailable. An
 * already-wrapped CLI yields null (nothing to fall back to). */
export function museWslFallbackCli(cli: string): string | null {
  return isWslCommand(cli) ? null : `wsl ${cli.trim()}`;
}

/** The WSL-side bare name this resolver understands. Only exactly `muse`,
 * bare or behind the `wsl` wrapper: a custom path or wrapper string is the
 * user's explicit spelling and is probed as-is, never reinterpreted. */
function wslMuseName(cli: string): string | null {
  if (/^muse$/i.test(cli.trim())) return "muse";
  const [, target, ...args] = splitCliString(cli);
  return isWslCommand(cli) && target?.toLowerCase() === "muse" && args.length === 0 ? "muse" : null;
}

/** Resolve `muse` inside WSL to an absolute Linux path (`wsl /abs/path`).
 *
 * `wsl muse` runs without a login shell, so ~/.profile never applies and
 * ~/.local/bin — the installer default — is missing: the probe AND every
 * turn fail with `muse: command not found` while the user's interactive
 * terminal works fine. A login shell sees the real PATH, so `command -v`
 * through `bash -lc` finds it (verified live: 0.14s warm). The absolute
 * path is then used for both the --version probe and turn spawns — no shell
 * at spawn, so no rc-file echo can pollute the ACP stdio stream and no
 * per-turn shell startup is paid. Exactly one absolute line is accepted;
 * anything else (missing binary, chatty profile, broken shell) fails closed
 * to null and the engine reads as unavailable, same as before. `run` is
 * injectable so the parsing is unit-testable off Windows. */
export function resolveWslMuseCli(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execFile = execFile,
): Promise<string | null> {
  const name = wslMuseName(cli);
  if (!name) return Promise.resolve(null);
  const { command, args } = resolveCliSpawn("wsl", ["bash", "-lc", `command -v ${name}`]);
  return new Promise((resolve) => {
    run(command, args, { timeout: 15_000, windowsHide: true, encoding: "utf8", env }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const hits = String(stdout ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^\/[^\s]+$/.test(line));
      resolve(hits.length === 1 ? `wsl ${hits[0]}` : null);
    });
  });
}

/** Absolute wsl.exe: a GUI-launched process can inherit a PATH without
 * System32, in which case no PATH search — augmented or otherwise — finds
 * it. Off win32 the name is left bare; the spawn fails and reads as logged
 * out, same as before. */
function wslExePath(): string {
  return process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe") : "wsl.exe";
}

/** Probe the WSL-side login on win32. wsl.exe forwards almost nothing from
 * the Windows environment, so the Linux `muse` process reads the Linux
 * home — where a WSL-side `muse login` wrote auth.json — while orbit's own
 * check reads the Windows HOME. Exit 0 from `test -f` is the whole answer;
 * anything else (no WSL, cold-boot timeout, missing file) reads as logged
 * out. The spawn env carries the augmented PATH (System32 first) rather
 * than the inherited GUI one. */
async function probeWslMuseAuth(env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
  // A passive probe must not boot WSL just to read a file inside it.
  if (!await wslProbeAllowed()) return false;
  return new Promise((resolve) => {
    execFile(wslExePath(), ["sh", "-c", 'test -f "${XDG_CONFIG_HOME:-$HOME/.config}/muse/auth.json"'], {
      timeout: SIGN_IN_ANSWER_MS,
      windowsHide: true,
      env,
    }, (error) => resolve(!error ? true : error.killed || error.code === "ETIMEDOUT" ? undefined : false));
  });
}

/** The credential check as a named function, so the support entry and the
 * exported test surface are the same implementation, not a self-call. */
export function museIsAuthenticated(
  env: Record<string, string | undefined>,
  _config?: unknown,
  overrides?: { nativeOnly?: boolean; platform?: NodeJS.Platform; probeWslAuth?: (probeEnv: NodeJS.ProcessEnv) => boolean | undefined | Promise<boolean | undefined> },
): boolean | undefined | Promise<boolean | undefined> {
  if (nonBlank(env.META_API_KEY)) return true;
  const signedIn = () => storedSignIn(museAuthPath(env), (text) => {
    const parsed = museAuthSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return false;
    const meta = parsed.data.providers.meta;
    // macOS Muse keeps the tokens in Keychain and leaves only this descriptor.
    return nonBlank(meta.access_token) || nonBlank(meta.api_key) || meta.storage === "keychain";
  });
  // A resolved native CLI cannot use a WSL login. Keep the fallback for
  // unresolved and WSL configurations.
  if (!overrides?.nativeOnly && (overrides?.platform ?? process.platform) === "win32") {
    let native: boolean | undefined = false;
    try {
      native = signedIn();
      if (native) return true;
    } catch {
      // Try the WSL-side login below.
    }
    // An unreadable native file stays unknown unless WSL is signed in.
    try {
      const probe = (overrides?.probeWslAuth ?? probeWslMuseAuth)({ ...env, PATH: augmentedPath() });
      const merge = (ready: boolean | undefined) => (ready === true ? true : ready === undefined ? undefined : native);
      return probe instanceof Promise ? probe.then(merge, () => native) : merge(probe);
    } catch {
      return native;
    }
  }
  try {
    return signedIn();
  } catch {
    return false;
  }
}

function classifyMuseCode(code: string | undefined): ProviderErrorCode | undefined {
  if (code === "AUTH_REQUIRED" || code === "INVALID_API_KEY" || code === "UNAUTHORIZED") {
    return "invalid_credentials";
  }
  if (code === "SUBSCRIPTION_INACTIVE") return "inactive_subscription";
  if (code === "QUOTA_EXCEEDED" || code === "REGION_RESTRICTED") return "quota_or_region_restriction";
  if (code === "UPSTREAM_UNAVAILABLE" || code === "SERVICE_UNAVAILABLE") return "upstream_outage";
  if (code === "MODEL_CATALOG_UNAVAILABLE") return "model_catalog_outage";
  return undefined;
}

/** The provider's own code rides inside the -32000 envelope (data.code or
 * data.error.code); read it before falling back, so a quota envelope never
 * reads as bad credentials. */
function providerCodeFromEnvelope(data: unknown): string | undefined {
  const outer = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  if (!outer) return undefined;
  if (typeof outer.code === "string" && outer.code) return outer.code;
  const nested = outer.error;
  if (nested && typeof nested === "object") {
    const record = nested as Record<string, unknown>;
    const code = record.code ?? record.type;
    if (typeof code === "string" && code) return code;
  }
  return undefined;
}

export function classifyMuseError(error: unknown): ProviderErrorCode | undefined {
  const value = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  // MSP turn/completed failures arrive as {kind, message} (TurnError), not
  // the ACP envelope: only the auth kind maps, the rest stay generic.
  if (typeof value.kind === "string") {
    return value.kind === "authRequired" ? "invalid_credentials" : undefined;
  }
  const code = value.code;
  if (code === -32000) {
    return classifyMuseCode(providerCodeFromEnvelope(value.data)) ?? "invalid_credentials";
  }
  return classifyMuseCode(typeof code === "string" ? code : undefined);
}

const support: AcpSupport = {
  driverKind: "museAgent",
  displayName: "Meta Muse",
  rateLimits: true,
  // Fixed subscription catalog, like Gemini: no resolveModels, so boot never
  // pays for live local-inject probes for this engine.
  models: STATIC_MUSE_MODELS,
  effortLevels: ["low", "medium", "high", "xhigh", "max"],
  defaultCli: museDefaultCli(),
  nativeSource: "muse.acp",
  loginNote: `Muse CLI is not signed in — run \`${museSignInCommand()}\` in a terminal and complete the browser sign-in`,
  install: {
    command: {
      darwin: "curl -fsSL https://dev.meta.ai/install.sh | bash",
      linux: "curl -fsSL https://dev.meta.ai/install.sh | bash",
      win32: 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://dev.meta.ai/install.ps1 | iex"',
    },
    docsUrl: "https://developer.meta.com/ai/products/muse-code/",
    signInCommand: museSignInCommand(),
    login: { args: ["login"], deviceArgs: ["login"], env: { MUSE_LOGIN: "0" }, authHosts: ["auth.meta.com"] },
    logout: ["logout"],
  },
  transformEnv: (env) => {
    if (process.platform === "win32") withWslKeySharing(env);
  },
  // `muse serve` takes no --model/--reasoning-effort (1.2.1 serve --help:
  // sandbox + --no-session-log only); they exit 2. Model/effort ride MSP
  // session/start + turn/start, unreachable from this ACP core: drop flags.
  spawnArgs: () => ["serve", "--contributor-mode", "off"],
  credentialEnv: ["META_API_KEY"],
  // The harness advertises no ACP authMethods (verified against live `muse
  // serve` initialize), so there is no method to pick: the META_API_KEY /
  // stored login is the whole credential. "continue" lets an ambiently
  // authenticated session reach session/new; "fail" would throw loginNote
  // on every turn even with a valid login.
  pickAuthMethod: () => null,
  authFailure: "continue",
  wslProbeWrapper: museWslFallbackCli,
  wslResolveCli: resolveWslMuseCli,
  // Session cwd and MCP server commands cross into WSL as Linux paths. Known
  // limit: MCP server env beyond META_API_KEY and non-command paths do not
  // cross, so integrations depending on them are unavailable to
  // WSL-crossing Meta turns on Windows; normal turns are unaffected.
  wslPathTranslation: true,
  isAuthenticated: museIsAuthenticated,
  account: museAccount,
  requireAuthenticationBeforeSpawn: true,
  classifyError: classifyMuseError,
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const MuseAgentDriver = createAcpDriver(support);
