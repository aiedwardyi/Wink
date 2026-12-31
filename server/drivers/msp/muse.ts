// Meta Muse over MSP (`muse serve` stdio). Same driverKind as the ACP
// muse driver it replaces — stored configs key on the kind, so the fleet
// swap is one import change in drivers/builtIn.ts. WSL plumbing is shared
// with the ACP driver by import, never duplicated.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { DATA_DIR } from "../../config.ts";
import { NeedsTurn, type ModelCatalog, type QuickText } from "../../contracts.ts";
import { resolveCliSpawn, toWslPath } from "../../env-path.ts";
import { isWslCommand } from "../../wsl-gate.ts";
import { killCliTree, spawnCli } from "../../procs.ts";
import { createCliText, type CliText, type CliTextContext } from "../cli-text.ts";
import { createKeptText } from "../kept-text.ts";
import { textUsageError } from "../rate-limits.ts";
import { engineFailure, museLimit, PaymentRequired, PlanModelError, SignInRequired, type CliBuild } from "../engine-errors.ts";
import {
  classifyMuseError,
  MuseAgentDriver,
  STATIC_MUSE_MODELS,
  museAccount,
  museDefaultCli,
  museIsAuthenticated,
  museSignInCommand,
  museWslFallbackCli,
  resolveWslMuseCli,
  withWslKeySharing,
} from "../acp/muse.ts";
import { createMspChannel, MspRpcError, uuidv7 } from "./protocol.ts";
import { createMspDriver, initializeHost, textStreamFor } from "./runtime.ts";

/** Static catalog keeps model discovery off the boot path. */
export const MSP_MUSE_MODELS: ModelCatalog = STATIC_MUSE_MODELS;

/** Matches the CLI /effort picker exactly: minimal–max. none/ultra are
 * intentionally not offered — none duplicates unset (no other driver
 * offers it) and ultra behaves as max over the wire. */
export const MSP_MUSE_EFFORT_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const MUSE_TEXT_TIMEOUT_MS = 90_000;

const museTerminalSchema = z.object({
  payload_type: z.literal("run.terminal.completed"),
  payload: z.object({ terminal: z.string(), text: z.string().nullish() }),
});

function parseMuseText(stdout: string): string {
  let text = "";
  for (const line of stdout.split(/\r?\n/)) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    const terminal = museTerminalSchema.safeParse(record);
    if (terminal.success) text = terminal.data.payload.terminal === "completed" ? terminal.data.payload.text?.trim() ?? "" : "";
  }
  if (!text) throw new Error("Muse text returned no text");
  return text;
}

const museVersion = (version: string | null) => /(\d+)\.(\d+)\.(\d+)/.exec(version ?? "")?.slice(1).map(Number) ?? [];

/** From 1.4.15 Muse starts no session MCP server, Wink's tools included, in an untrusted workspace.
 * Muse's goal and verify judges re-read the chat after every turn. An unknown -c key refuses the run and `wsl` hands argv to a shell, so only native 1.4.15+ gets the -c switch.
 * Contributor mode from the user's settings is host-wide and asks for `<model>-contributor`, which only Spark has. */
export function museServeArgs(version: string | null, wsl: boolean, _model?: string | null): string[] {
  const [major = 0, minor = 0, patch = 0] = museVersion(version);
  const recent = major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 15)));
  const args = !recent ? [] : wsl ? ["--trust-workspace"] : ["--trust-workspace", "-c", "run.reminder_roster.agents=[]"];
  return [...args, "--contributor-mode", "off"];
}

/** Muse's Windows sandbox runs nothing until an administrator sets it up. 1.5.5 is the first build checked for the option and the asking profile. */
export function museNoSandbox(version: string | null, wsl: boolean): boolean {
  const [major = 0, minor = 0, patch = 0] = museVersion(version);
  return process.platform === "win32" && !wsl && (major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 5))));
}

const MUSE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+-R[0-9]+(\.[0-9]+)?$/;
const MUSE_URGENCY = ["none", "encouraged", "must_download"];

const readText = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
};

/** PowerShell's property lookup is case-insensitive. */
const jsonProp = (o: unknown, name: string): unknown => {
  if (!o || typeof o !== "object") return undefined;
  const key = Object.keys(o).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : (o as Record<string, unknown>)[key];
};
const jsonText = (o: unknown, name: string) => String(jsonProp(o, name) ?? "");

/** The launcher's Parse-ChannelManifest, reduced to the version it names. */
function releaseVersion(content: string, channel: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(content);
  } catch {
    return null;
  }
  const version = jsonText(doc, "version");
  const url = jsonText(doc, "manifest_url");
  if (jsonText(doc, "channel") !== channel || !MUSE_VERSION.test(version)) return null;
  if (!url || /[\t\r\n\x1f]/.test(url) || !/^https:\/\//i.test(url)) return null;
  if (!MUSE_URGENCY.includes(jsonText(doc, "urgency")) || jsonProp(doc, "notification_text") == null) return null;
  return version;
}

/** Mirrors `.muse-launcher.ps1` for a host start: the active `muse-bin-<version>.exe`
 * and the env the launcher would hand it. Ignores `.muse-update-checked-at` so Wink
 * drives Muse updates itself; null whenever the launcher must still run (sync update,
 * channel switch, missing binary). */
export function museDirectHost(
  cli: string,
  env: Record<string, string | undefined>,
): { command: string; version: string; env: Record<string, string | undefined> } | null {
  if (process.platform !== "win32") return null;
  const launch = resolveCliSpawn(cli, []);
  const at = launch.args.indexOf("-File");
  const script = at === -1 ? undefined : launch.args[at + 1];
  if (!script || basename(script).toLowerCase() !== ".muse-launcher.ps1") return null;
  // Fixed args from the configured CLI ride after the script; the launcher keeps them.
  if (launch.args.length > at + 2) return null;
  if (env.MUSE_LAUNCHER_INSTALL === "1" || env.MUSE_INTERNAL_UPDATE === "1") return null;
  const dir = dirname(script);
  const channel = env.MUSE_CHANNEL?.trim() ? env.MUSE_CHANNEL : "muse-stable";
  if (channel !== "muse-stable" && channel !== "muse-canary") return null;
  if ((readText(join(dir, ".muse-channel"))?.trim() ?? "muse-stable") !== channel) return null;
  const version = readText(join(dir, ".muse-version"))?.trim();
  if (!version || !MUSE_VERSION.test(version)) return null;
  const exe = join(dir, `muse-bin-${version}.exe`);
  try {
    const stat = statSync(exe);
    if (!stat.isFile() || stat.size === 0) return null;
  } catch {
    return null;
  }
  if (env.MUSE_NO_AUTO_UPDATE !== "1" && env.MUSE_SYNC_UPDATE === "1") return null;
  // powershell.exe -ExecutionPolicy Bypass exports this to every child; shell tools inherit it.
  const out: Record<string, string | undefined> = { ...env, PSExecutionPolicyPreference: "Bypass" };
  const info = readText(join(dir, ".muse-release-info.json"));
  if (info !== null && releaseVersion(info, channel) === version) out.MUSE_RELEASE_INFO = info;
  else delete out.MUSE_RELEASE_INFO;
  return { command: exe, version, env: out };
}

const QUICK_CALL_MS = 60_000;

/** A `muse serve` host with its session open, waiting for one prompt. No trust: it starts no MCP server. Only the empty preset takes its read and web tools; a tool call still ends it. */
function openQuickHost(command: string, baseEnv: Record<string, string | undefined>, model: string, version?: CliBuild) {
  const direct = museDirectHost(command, baseEnv);
  const cwd = join(DATA_DIR, "helpers", "muse-text");
  mkdirSync(cwd, { recursive: true });
  const serve = museServeArgs(direct?.version ?? null, false).filter((arg) => arg !== "--trust-workspace");
  const child = spawnCli(direct?.command ?? command, ["serve", ...serve, "--no-session-log", "--preset", "empty", "--disable-write", "--disable-shell", "--disable-request-user-input"],
    { cwd, env: direct?.env ?? baseEnv, stdio: ["pipe", "pipe", "pipe"] });
  const channel = createMspChannel(child);
  let ask!: (prompt: string, effort?: string, signal?: AbortSignal) => void;
  const answer = new Promise<string>((resolve, reject) => {
    const kinds = new Map<string, string>();
    let text = "";
    channel.onExit(() => reject(new Error("Muse text host exited before its answer")));
    child.on("error", reject);
    const refuse = () => {
      reject(new NeedsTurn("Muse text wanted a tool"));
      killCliTree(child);
    };
    channel.onServerRequest(refuse);
    channel.onNotification((method, p) => {
      if (method === "item/started") {
        kinds.set(p.item?.itemId ?? p.item?.id, p.item?.kind);
        if (p.item?.kind === "toolCall") refuse();
      } else if (method === "item/delta" && typeof p.delta === "string" && textStreamFor(kinds, p.itemId, p.field) === "assistant_text") text += p.delta;
      else if (method === "turn/completed") {
        const message = p.error?.message ?? p.reason;
        if (p.terminal === "completed" && text.trim()) resolve(text.trim());
        else {
          const label = `Muse text failed${message ? `: ${message}` : ""}`;
          const reason = engineFailure("muse", { source: "turn", status: p.terminal, error: p.error }, direct?.version ?? version);
          if (reason === "signed-out") reject(new SignInRequired(label));
          else if (reason === "plan-model") reject(new PlanModelError(label));
          else if (reason === "payment") reject(new PaymentRequired(label));
          else if (reason === "limit") reject(textUsageError(museLimit(p.error, reason) ?? { resetsAt: null }));
          else reject(new Error(label));
        }
      }
    });
    const session = initializeHost(channel).then(() => channel.request("session/start", { commandId: uuidv7(), workspaceRoot: cwd, modelId: model }, QUICK_CALL_MS));
    const failed = (error: unknown) => reject(error instanceof MspRpcError && engineFailure("muse", { source: "rpc", error }, version) === "plan-model"
      ? new PlanModelError(error.message) : error);
    session.catch(failed);
    // stopped while the session opened: the host may outlive the kill long enough to run the prompt
    ask = (prompt, effort, signal) => void session.then(({ session: { sessionId } }) => signal?.aborted ? undefined : channel.request("turn/start", {
      commandId: uuidv7(), sessionId, input: [{ type: "text", text: prompt }], ...(effort ? { reasoningEffort: effort } : {}),
    }, QUICK_CALL_MS)).catch(failed);
  });
  answer.catch(() => {});
  return { child, answer, ask };
}

const withQuickHost = (helper: (ctx: CliTextContext) => CliText) => (ctx: CliTextContext): CliText => {
  const text = helper(ctx);
  const { owner } = ctx;
  if (!owner) return text;
  const kept = createKeptText<ReturnType<typeof openQuickHost>>(owner.engine, owner.instanceId, owner.incarnation);
  const modelOf = (quick: QuickText) => quick.model ?? MSP_MUSE_MODELS.default;
  return {
    ...text,
    keepText: ({ quick }) => void ctx.cli().then((command) => {
      if (!isWslCommand(command)) kept.keep(modelOf(quick), () => openQuickHost(command, ctx.env(), modelOf(quick), ctx.version?.()));
    }).catch(() => {}),
    generateText: async (prompt, opts) => {
      const command = opts?.quick && await ctx.cli();
      if (!command) return text.generateText(prompt, opts);
      // only the host started here is known to have no tools
      if (isWslCommand(command)) throw new NeedsTurn("Muse in WSL has no start without tools");
      const waiting = kept.take(modelOf(opts.quick!));
      const host = waiting?.helper ?? openQuickHost(command, ctx.env(), modelOf(opts.quick!), ctx.version?.());
      let stop!: (error: Error) => void;
      const stopped = new Promise<never>((_, reject) => { stop = reject; });
      const onAbort = () => stop(new Error("Muse text aborted"));
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
      const timer = setTimeout(() => stop(new Error("Muse text timed out")), opts.timeoutMs ?? MUSE_TEXT_TIMEOUT_MS);
      if (!opts.signal?.aborted) host.ask(prompt, opts.quick!.effort, opts.signal);
      try {
        return await Promise.race([host.answer, stopped]);
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        if (waiting) waiting.release();
        else killCliTree(host.child);
      }
    },
  };
};

export const MspMuseAgentDriver = createMspDriver({
  driverKind: "museAgent",
  displayName: "Meta Muse",
  models: MSP_MUSE_MODELS,
  effortLevels: MSP_MUSE_EFFORT_LEVELS,
  defaultCli: museDefaultCli(),
  nativeSource: "muse.msp",
  loginNote: `Muse CLI is not signed in — run \`${museSignInCommand()}\` in a terminal and complete the browser sign-in`,
  install: MuseAgentDriver.install,
  credentialEnv: ["META_API_KEY"],
  transformEnv: (env) => {
    if (process.platform === "win32") withWslKeySharing(env);
  },
  isAuthenticated: museIsAuthenticated,
  account: museAccount,
  requireAuthenticationBeforeSpawn: true,
  classifyError: classifyMuseError,
  wslProbeWrapper: museWslFallbackCli,
  wslResolveCli: resolveWslMuseCli,
  serveArgs: museServeArgs,
  noSandbox: museNoSandbox,
  directHost: museDirectHost,
  text: withQuickHost(({ cli, env, version }) => createCliText({
    version,
    name: "Muse",
    model: MSP_MUSE_MODELS.default,
    timeoutMs: MUSE_TEXT_TIMEOUT_MS,
    command: async (promptFile) => {
      const command = await cli();
      const baseEnv = env();
      return {
        cli: command,
        args: [
          "exec", "--json", "--prompt-file", isWslCommand(command) ? toWslPath(promptFile) : promptFile, "--no-session-log",
          "--model", MSP_MUSE_MODELS.default, "--reasoning-effort", "low", "--max-model-steps", "1",
          "--disable-web-tools", "--disable-shell", "--disable-write", "--disable-request-user-input",
          "--disable-reminders", "--no-foreign-personal-context", "--approval-judge", "off", "--contributor-mode", "off",
        ],
        env: museDirectHost(command, baseEnv) ? { ...baseEnv, MUSE_NO_AUTO_UPDATE: "1" } : baseEnv,
      };
    },
    parse: parseMuseText,
  })),
});
