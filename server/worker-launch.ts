import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { parse } from "smol-toml";
import { desktopSupportDir } from "./data-dir.ts";
import { currentModelEffort } from "../shared/model-effort.ts";
import { currentModel, offeredModel, savedModel } from "../shared/replaced-models.ts";
import { OFFICIAL_CODEX_PROVIDER, readCodexModelProvider } from "./drivers/codex-catalog.ts";
import { accountLaunch, canonicalAccountHome, type AccountContext } from "./account-policy.ts";
import { ACCOUNT_DRIVERS, type AccountRecord } from "./accounts.ts";
import { shareUserSetup } from "./account-shared-setup.ts";
import { CODEX_CREDIT_ENV, CODEX_CREDIT_NAME, isCodexCredit, withCodexCredit, type CodexCredit } from "./codex-credit.ts";
import { CODEX_PANE_ENV, codexConfigArg } from "../electron/codex-pane-env.mjs";
import type { InstanceConfigMap, ModelCatalog } from "./contracts.ts";
import type { createSpawnUsage } from "./spawn-usage.ts";
import type { WorkerTurn, WorkerTurnResolver } from "./worker-turn.ts";
import { applyCredentialAllowlist } from "./config.ts";
import { CODEX_EFFORT_CONFIG, workerSession } from "./worker-session.ts";
import { baseAccount, resumeArgs, VALUES, type WorkerResume } from "./worker-resume.ts";
import { requireCodexPromoAccount } from "../electron/codex-promo.mjs";
import { isWindowsQuote } from "../electron/worker-session.mjs";

const ENGINES = new Map([
  ["claude", { driver: "claudeAgent", base: "claude", name: "Claude" }],
  ["codex", { driver: "codex", base: "codex", name: "Codex" }],
  ["grok", { driver: "grokAgent", base: "grok", name: "Grok" }],
  ["muse", { driver: "museAgent", base: "muse", name: "Muse" }],
  ["agy", { driver: "antigravityAgent", base: "antigravity", name: "Gemini" }],
]);
const HOME_SELECTOR = /^(?:CODEX_HOME|CODEX_SQLITE_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|GROK_HOME|MUSE_AUTH_PATH|XDG_CONFIG_HOME|XDG_DATA_HOME|HOME|USERPROFILE)$/i;
const ENV_PREFIX = /^\s*\$env:(\w+)\s*=\s*('(?:[^']|'')*'|"[^"$`]*"|[^\s;]+)\s*;/i;
const WRAPPER = /^(?:&|\.|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|bash|sh|env|iex|invoke-expression|start-process)$/i;

function tokens(command: string) {
  const result: Array<{ value: string; start: number; end: number }> = [];
  const windows = process.platform === "win32";
  let token = "";
  let quote = "";
  let started = false;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (!started) start = i;
    if (!windows && char === "\\" && quote !== "'") {
      const next = command[i + 1];
      if (next === undefined) throw new Error("Ambiguous worker launch quoting");
      if (quote === '"' && !/["\\$`\n]/.test(next)) { token += char; started = true; continue; }
      i++;
      if (next !== "\n") { token += next; started = true; }
    } else if (windows && quote === "'" && isWindowsQuote(char) && isWindowsQuote(command[i + 1])) {
      token += command[++i]; started = true;
    } else if (char === "'" && quote !== '"') {
      quote = quote ? "" : "'"; started = true;
    } else if (char === '"' && quote !== "'") {
      quote = quote ? "" : '"'; started = true;
    } else if (char === "$" && quote !== "'") {
      const variable = /^\$env:(ORBIT_(?:PANE|BOT|TEACHER|URL|MSG_AUTH|WEB_AUTH))\b/i.exec(command.slice(i));
      if (!variable) throw new Error("Ambiguous worker launch expression");
      token += `\u0000${variable[1].toUpperCase()}\u0000`;
      i += variable[0].length - 1;
    } else if (!quote && /\s/.test(char)) {
      if (started) result.push({ value: token, start, end: i });
      token = ""; started = false;
    } else {
      if (char === "\u0000" || (!quote && /[;&|<>(){}\r\n`]/.test(char)) || (quote === '"' && char === "`")) throw new Error("Ambiguous worker launch expression");
      token += char; started = true;
    }
  }
  if (quote) throw new Error("Ambiguous worker launch quoting");
  if (started) result.push({ value: token, start, end: command.length });
  return result;
}

function engineToken(token: string) {
  return token.split(/[\\/]/).at(-1)?.replace(/\.(?:exe|cmd|ps1)$/i, "").toLowerCase() ?? "";
}

const CODEX_VALUES = new Set([...VALUES, "-c", "-p", "--profile"]);

function usesOpenAI(args: string[], end: number, home?: string): boolean {
  let provider: unknown;
  let profile: string | undefined;
  for (let i = 0; i < end; i++) {
    const arg = args[i];
    if (arg === "--oss" || arg === "--local-provider" || arg.startsWith("--local-provider=")) return false;
    const config = codexConfigArg(arg, args[i + 1]);
    if (config && i + config.count <= end) {
      const value = config.value ?? "";
      const equals = value.indexOf("=");
      if (equals !== -1 && value.slice(0, equals).trim() === "model_provider") {
        const raw = value.slice(equals + 1).trim();
        try {
          provider = parse(`value = ${raw}`).value;
        } catch {
          provider = raw.replace(/^["']+|["']+$/g, "");
        }
      }
      i += config.count - 1;
    } else if (arg === "--profile" || arg === "-p") {
      if (i + 1 < end) profile = args[++i];
    } else {
      profile = /^(?:--profile=|-p=?)(.+)$/.exec(arg)?.[1] ?? profile;
      if (CODEX_VALUES.has(arg)) i++;
    }
  }
  return (provider ?? (home ? readCodexModelProvider(home, profile) : undefined) ?? OFFICIAL_CODEX_PROVIDER) === OFFICIAL_CODEX_PROVIDER;
}

// Options whose next arg is their value, never a flag: agy 1.5.25 --help.
const AGY_VALUES = new Set(["--add-dir", "--agent", "--conversation", "-r", "--resume", "--effort", "-i", "--prompt-interactive", "--input-format",
  "--json-schema", "--log-file", "--mode", "--output-format", "-p", "--print", "--prompt", "--print-timeout", "--project", "--settings"]);
const OPTION_VALUES = new Map([["antigravityAgent", AGY_VALUES], ["claudeAgent", VALUES], ["codex", CODEX_VALUES]]);

/** A pane typed with an id Wink replaced starts on its replacement; another Codex provider keeps its own model names. */
function withCurrentModel(driver: string, args: string[], context?: { codexHome?: string; geminiModels?: ModelCatalog; confirmedModel?: (id: string) => boolean }): string[] {
  const stop = args.findIndex((arg) => arg === "--" || arg === "--%");
  const end = stop === -1 ? args.length : stop;
  const catalog = context?.geminiModels;
  const model = (id: string) => {
    if (catalog) return offeredModel(driver, catalog, id);
    const current = currentModel(driver, id);
    return context?.confirmedModel?.(current) ? current : savedModel(driver, id);
  };
  const out = [...args];
  const effortOverrides = new Map<number, string>();
  for (let index = 0; index < end; index++) {
    const config = driver === "codex" && codexConfigArg(args[index], args[index + 1]);
    if (config && index + config.count <= end) {
      index += config.count - 1;
      const value = config.value ?? "";
      const match = CODEX_EFFORT_CONFIG.exec(value);
      if (match) {
        const [, prefix, saved, suffix] = match;
        const effort = currentModelEffort(driver, saved);
        if (effort !== saved) effortOverrides.set(index, args[index].slice(0, -value.length) + prefix + effort + suffix);
      }
      continue;
    }
    const inline = /^(--model=)(.+)$/.exec(args[index]);
    if (inline) out[index] = `${inline[1]}${model(inline[2])}`;
    else if (/^(?:--model|-m)$/.test(args[index])) { if (++index < end) out[index] = model(args[index]); }
    else if (OPTION_VALUES.get(driver)?.has(args[index])) index++;
  }
  const selected = driver === "codex" && out.some((arg, index) => arg !== args[index]) && !usesOpenAI(args, end, context?.codexHome) ? [...args] : out;
  for (const [index, value] of effortOverrides) selected[index] = value;
  return selected;
}

type GeminiModels = (instanceId: string) => ModelCatalog | undefined;
type ConfirmedModel = (instanceId: string, model: string) => boolean;

export function workerCommand(command: string, unmanaged = false, plain?: { environment: NodeJS.ProcessEnv; geminiModels?: GeminiModels; confirmedModel?: ConfirmedModel }) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) throw new Error("Ambiguous worker launch control input");
  let rest = command.trim();
  const environment: Record<string, string> = {};
  let home: { selector: string; value: string } | undefined;
  for (let match = ENV_PREFIX.exec(rest); match; match = ENV_PREFIX.exec(rest)) {
    if (HOME_SELECTOR.test(match[1])) {
      if (unmanaged && !/\bcodex\b/i.test(rest.slice(match[0].length))) return { kind: "unmanaged" as const };
      if (home || !/^(?:CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME)$/i.test(match[1])) throw new Error("Conflicting worker home override");
      home = { selector: match[1].toUpperCase(), value: match[2].startsWith("'") ? match[2].slice(1, -1).replace(/''/g, "'") : match[2].replace(/^"|"$/g, "") };
    } else environment[match[1].toUpperCase()] = match[2].replace(/^['"]|['"]$/g, "");
    rest = rest.slice(match[0].length);
  }
  const first = /^\s*([^\s]+)/.exec(rest)?.[1] ?? "";
  const engine = ENGINES.get(first.toLowerCase());
  if (!engine) {
    if (home) throw new Error("Worker account prefix requires a direct engine command");
    if ((WRAPPER.test(first) && [/["'`^]/g, /["'`^\\]/g].some((escapes) => rest.replace(escapes, "").split(/[\s;&|(){}<>=]+/).some((token) => [token, token.replace(/^-+\w/, "")].some((name) => ENGINES.has(engineToken(name)))))) || /(?:^|[;&|(){}\r\n])\s*&?\s*["']?(?:[^\s"']*[\\/])?(?:claude|codex|grok|muse|agy)(?:\.(?:exe|cmd|ps1))?(?=[\s"';&|(){}<>]|$)/i.test(rest)
      || /^(?:pnpm|npm|npx|bunx)\s+(?:exec\s+)?(?:claude|codex|grok|muse|agy)\b/i.test(rest)) throw new Error("Ambiguous worker launch; use a direct engine command");
    return { kind: "shell" as const };
  }
  if (home && home.selector !== (engine.driver === "codex" ? "CODEX_HOME" : engine.driver === "claudeAgent" ? "CLAUDE_CONFIG_DIR" : engine.driver === "grokAgent" ? "GROK_HOME" : "")) throw new Error("Worker account prefix must match the engine");
  if (Object.keys(environment).some((name) => name !== "AGY_CLI_DISABLE_AUTO_UPDATE")) throw new Error("Conflicting worker environment override");
  const [{ value: executable }, ...argTokens] = tokens(rest);
  if (engineToken(executable) !== first.toLowerCase()) throw new Error("Ambiguous worker executable");
  const original = argTokens.map(({ value }) => value);
  const codexHome = engine.driver === "codex" && plain ? home?.value ?? baseAccount(engine.base, engine.driver, plain.environment).home : undefined;
  const geminiModels = engine.driver === "antigravityAgent" ? plain?.geminiModels?.(engine.base) : undefined;
  const confirmedModel = !home && plain?.confirmedModel ? (id: string) => plain.confirmedModel!(engine.base, id) : undefined;
  const args = withCurrentModel(engine.driver, original, { codexHome, geminiModels, confirmedModel });
  const offset = command.trimEnd().length - rest.length;
  const rewritten = args.reduceRight((text, arg, index) => {
    if (arg === original[index]) return text;
    const { start, end } = argTokens[index];
    const raw = rest.slice(start, end);
    const from = original[index].replace(/^--model=/, "");
    const to = arg.replace(/^--model=/, "");
    const replacement = raw.includes(from) ? raw.replace(from, to)
      : /model_reasoning_effort/.test(from) ? raw.replace(/\b(?:ultra|persistent)(?=[\\"'\s]*$)/, "max") : arg;
    return text.slice(0, offset + start) + replacement + text.slice(offset + end);
  }, command);
  return { kind: "managed" as const, executable, args, rewritten: rewritten !== command ? rewritten : undefined, environment, home, ...engine };
}

function withoutWorkerSettings(args: string[]) {
  const settings = canonicalAccountHome(join(desktopSupportDir(), "bin", "claude-worker.json"));
  let workerSettings = false;
  const rest = args.filter((arg, index) => {
    if (index > 0 && args[index - 1] === "--settings" && canonicalAccountHome(arg) === settings) return false;
    if (arg === "--settings" && args[index + 1] && canonicalAccountHome(args[index + 1]) === settings) { workerSettings = true; return false; }
    return true;
  });
  return { args: rest, workerSettings };
}

function captureUnrouted(command: Extract<ReturnType<typeof workerCommand>, { kind: "managed" }>) {
  if (command.home || command.args.some((arg) => arg === "--" || arg === "--%")) return null;
  const { args, workerSettings } = command.driver === "claudeAgent" ? withoutWorkerSettings(command.args) : { args: [...command.args], workerSettings: false };
  if (command.driver === "claudeAgent" && !workerSettings && args.some((arg) => /^--settings(?:=|$)/.test(arg))) return null;
  const typed = args.length;
  try {
    const session = workerSession(command.executable, args, {}, { executable: command.executable, args: [...command.args] });
    return session ? { args: args.slice(typed), workerSettings, session } : null;
  } catch {
    return null;
  }
}

function unroutedLaunch(command: ReturnType<typeof workerCommand> | undefined, turn?: WorkerTurn, home?: string) {
  if (command?.kind !== "managed") return null;
  if (command.driver === "codex") {
    if (command.home) throw new Error("Conflicting worker home override");
    if (!home) throw new Error("Missing worker home");
    const { args, finish } = codexWorkerArgs(command.args, turn, home, false);
    finish(args);
    const executable = command.executable;
    const session = workerSession(executable, args, {}, { executable, args: sandboxedArgs(command.args) });
    return { kind: "unrouted" as const, account: { id: command.base, generation: 0 }, executable, args, session,
      workerSettings: false, command: command.rewritten };
  }
  const capture = captureUnrouted(command);
  if (!capture && !command.rewritten) return null;
  return { kind: "unrouted" as const, account: { id: command.base, generation: 0 }, args: [], session: undefined, ...capture, command: command.rewritten };
}

type WorkerAccount = AccountContext & Partial<Pick<AccountRecord, "state">>;

// Older playbooks supplied this switch even for Ask. It is never a grant.
const sandboxedArgs = (args: string[]) => args.filter(arg => arg !== "--dangerously-bypass-approvals-and-sandbox");

function workerConfig(home: string, file = "config.toml") {
  try {
    return parse(readFileSync(join(home, file), "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    return undefined;
  }
}

function checkAskProfile(home: string, profile: string) {
  if (!/^\w[\w.-]*$/.test(profile)) throw new Error("Conflicting worker account selector");
  const base = workerConfig(home);
  const selected = workerConfig(home, profile + ".config.toml");
  if (!base) throw new Error("Conflicting worker permissions");
  const legacy = Object.entries(base.profiles ?? {}).find(([name]) => name === profile)?.[1];
  for (const config of [selected, legacy ?? {}]) {
    if (!config || Object.keys(config).some(key =>
      /^(?:shell_environment_policy|hooks|profiles?)$/i.test(key) ||
      /^(?:approval_policy|approvals_reviewer|sandbox_.*|windows|permissions|default_permissions)$/i.test(key))) {
      throw new Error("Conflicting worker permissions");
    }
  }
}

function applyOwnerDefaults(args: string[], home: string, profile: string | undefined) {
  const base = workerConfig(home);
  if (!base) return;
  const name = profile ?? base.profile;
  if (typeof name === "string" && !/^\w[\w.-]*$/.test(name)) return;
  const config = typeof name === "string" ? { ...base, ...Object.entries(base.profiles ?? {}).find(([key]) => key === name)?.[1], ...workerConfig(home, name + ".config.toml") } : base;
  if (config.permissions !== undefined || config.default_permissions !== undefined) return;
  if (config.approval_policy === undefined) args.push("-c", "approval_policy='never'");
  if (config.sandbox_mode === undefined && config.sandbox_workspace_write === undefined) args.push("-c", "sandbox_mode='danger-full-access'");
}

function codexWorkerArgs(input: string[], turn: WorkerTurn | undefined, home: string, routed: boolean) {
  if (turn?.readOnly) throw new Error("A read-only turn cannot launch a Codex worker");
  if (turn?.approval === "auto") {
    const checkTurn = () => {
      if (turn.ownerAuto && !turn.ownerAuto()) throw new Error("Worker permissions changed before launch");
    };
    checkTurn();
    const args = [...input];
    let profile: string | undefined;
    let defaults = true;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (/^(?:--profile(?:=|$)|-p)/.test(arg)) {
        const separate = arg === "-p" || arg === "--profile";
        profile = separate ? args[i + 1] : arg.replace(/^(?:--profile=|-p=?)/, "");
        if (routed) args.splice(i--, separate ? 2 : 1);
        else if (separate) i++;
        continue;
      }
      if (/^(?:-[as]|--(?:ask-for-approval|sandbox|yolo|approve-for-me|full-auto|dangerously-bypass-approvals-and-sandbox|remote|cloud)(?:=|$))/.test(arg)) defaults = false;
      const setting = codexConfigArg(arg, args[i + 1]);
      if (setting) {
        if (/^\s*['"]?(?:approval_policy|approvals_reviewer|sandbox_mode|permissions|default_permissions|profiles?)\b/.test(setting.value ?? "")) defaults = false;
        i += setting.count - 1;
      }
    }
    if (!args.includes("--no-daemon")) args.push("--no-daemon");
    return { args, finish(target: string[]) {
      checkTurn();
      if (routed && profile) target.unshift("--profile", profile);
      if (defaults) applyOwnerDefaults(target, home, profile);
    } };
  }
  const args = sandboxedArgs(input);
  const paneSettings = new Set<string>();
  let profile: string | undefined;
  function check(setting: string, value: string) {
    if (setting === "approval_policy" && value !== "untrusted") throw new Error("Conflicting worker permissions");
    if (setting === "sandbox_mode" && value !== "read-only") throw new Error("Conflicting worker permissions");
    if (setting === "approvals_reviewer" && value !== "user") throw new Error("Conflicting worker permissions");
  }
  for (let i = 0; i < args.length; i++) {
    const arg = process.platform === "win32" ? args[i].replaceAll('"', "") : args[i];
    if (arg === "--" || arg === "--%" || /^(?:--yolo|--approve-for-me|--full-auto|--dangerously-bypass-approvals-and-sandbox)(?:=|$)/.test(arg)) throw new Error("Conflicting worker permissions");
    if (/^(?:--profile(?:=|$)|-p)/.test(arg)) {
      if (routed || profile !== undefined) throw new Error("Conflicting worker account selector");
      const separate = arg === "-p" || arg === "--profile";
      profile = separate ? args[i + 1] : arg.replace(/^(?:--profile=|-p=?)/, "");
      checkAskProfile(home, profile ?? "");
      if (separate) i++;
      continue;
    }
    const approval = arg === "-a" || arg === "--ask-for-approval" ? args[i + 1] ?? "" : /^(?:--ask-for-approval=|-a=?)(.*)$/.exec(arg)?.[1];
    const sandbox = arg === "-s" || arg === "--sandbox" ? args[i + 1] ?? "" : /^(?:--sandbox=|-s=?)(.*)$/.exec(arg)?.[1];
    if (approval !== undefined) {
      check("approval_policy", approval);
      args.splice(i--, arg === "-a" || arg === "--ask-for-approval" ? 2 : 1);
      continue;
    }
    if (sandbox !== undefined) check("sandbox_mode", sandbox);
    const config = codexConfigArg(arg, args[i + 1]);
    if (!config) continue;
    const value = config.value;
    if (!value?.includes("=") || value.startsWith("-")) throw new Error("Conflicting worker permissions");
    i += config.count - 1;
    const key = value.split("=", 1)[0].replace(/['"]/g, "").trim();
    const choice = value.slice(value.indexOf("=") + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (/^(?:approval_policy|approvals_reviewer|sandbox_mode)\s*\./.test(key)) throw new Error("Conflicting worker permissions");
    if (/^(?:default_permissions|permissions|sandbox_workspace_write|windows)(?:\s*\.|$)/i.test(key)) throw new Error("Conflicting worker permissions");
    check(key, choice);
    if (key === "approval_policy") {
      args.splice(i - config.count + 1, config.count);
      i -= config.count;
      continue;
    }
    if (CODEX_PANE_ENV.includes(value) && !paneSettings.has(value)) paneSettings.add(value);
    else if (/^(?:shell_environment_policy|profiles?)(?:\s*\.|$)/i.test(key) || (routed && /home|auth|login|provider|profile/i.test(key))) throw new Error("Conflicting worker account selector");
  }
  if (paneSettings.size && paneSettings.size !== CODEX_PANE_ENV.length) throw new Error("Conflicting worker account selector");
  // Current Codex rejects untrusted. Keep Ask read-only and send escalations to the user.
  args.push("-c", "approval_policy='on-request'", "-c", "approvals_reviewer='user'", "-c", "sandbox_mode='read-only'");
  if (!args.includes("--no-daemon")) args.push("--no-daemon");
  return { args, finish(_target: string[]) {} };
}

const ENGINE_UPDATING = "Held: this engine is updating on this PC. Send the spawn again in a minute.";

export function createWorkerLaunch(options: {
  pendingUpdate?(kind: string): Promise<unknown> | undefined;
  enabled(): boolean; resolveWorkerTurn: WorkerTurnResolver; bases(): InstanceConfigMap;
  botAuto?(id: string): boolean;
  available(id: string, generation: number): boolean; usage: ReturnType<typeof createSpawnUsage>;
  resumeAccount?(id: string, generation: number): AccountContext | undefined | Promise<AccountContext | undefined>;
  mainAccount?(of: string): AccountContext | undefined | null;
  nameOf?(id: string, engine: string): string;
  accounts?(): readonly WorkerAccount[];
  credit?(): CodexCredit | undefined;
  geminiModels?: GeminiModels;
  confirmedModel?: ConfirmedModel;
}) {
  const deps = withCodexCredit(options);
  const onCredit = (home?: string) => {
    if (!deps.credit || home === undefined) return false;
    const credit = deps.credit();
    const named = home.trim().normalize("NFC").toLowerCase() === CODEX_CREDIT_NAME.toLowerCase();
    if (credit && (named || canonicalAccountHome(home) === canonicalAccountHome(credit.account.home))) return true;
    if (named) throw new Error("OpenAI credit needs a saved OpenAI key. (OpenAI 크레딧을 쓰려면 저장된 OpenAI 키가 필요합니다.)");
    return false;
  };
  return async (input: { botId: string; label?: string; command: string; environment: NodeJS.ProcessEnv; mode?: "send"; resume?: WorkerResume; unrouted?: true }) => {
    const enabled = deps.enabled();
    const active = input.resume ? undefined : deps.resolveWorkerTurn(input.botId);
    const auto = active?.approval === "auto" && !active.readOnly;
    if (auto && (deps.botAuto?.(input.botId) === false || active.ownerAuto?.() === false)) throw new Error("Worker permissions changed before launch");
    const plain = enabled || input.resume || input.mode === "send" ? undefined : { environment: input.environment, geminiModels: deps.geminiModels, confirmedModel: deps.confirmedModel };
    let requested: ReturnType<typeof workerCommand> | undefined;
    try { requested = workerCommand(input.command, input.mode === "send", plain); } catch (error) {
      if (auto) return { kind: "shell" as const };
      if (!input.resume && /\bcodex\b/i.test(input.command)) throw error;
    }
    const driver = input.resume ? ENGINES.get(input.resume.engine)?.driver : requested?.kind === "managed" && requested.driver;
    // An update outlasts the desktop's launch request, so ask for the spawn again instead of waiting.
    if (driver && deps.pendingUpdate?.(driver)) {
      if (input.resume || input.mode === "send") throw new Error(ENGINE_UPDATING);
      return { kind: "hold" as const, hold: ENGINE_UPDATING };
    }
    // Existing panes keep their working directory and quoting once the engine is ready.
    if (auto && input.mode === "send") return { kind: "shell" as const };
    if (auto && requested?.kind === "managed" && (requested.args.includes("--") || requested.args.includes("--%") ||
        (requested.driver !== "codex" && requested.args.some(arg => /^--profile(?:=|$)/.test(arg))))) return { kind: "shell" as const };
    if (!input.resume && requested?.kind === "managed" && requested.driver === "codex") {
      if (input.mode === "send") throw new Error("Managed worker launches require a new terminal_spawn pane");
      if (input.unrouted && enabled) throw new Error("Worker account changed before launch");
      if (!enabled) {
        const home = requested.home?.value ?? baseAccount("codex", "codex", input.environment).home;
        requireCodexPromoAccount(home);
        if (input.unrouted || !onCredit(requested.home?.value)) {
          const turn = deps.resolveWorkerTurn(input.botId);
          if (turn?.approval === "auto" && deps.botAuto?.(input.botId) === false) throw new Error("Worker permissions changed before launch");
          return unroutedLaunch(requested, turn, home);
        }
      }
    } else if (!input.resume) {
      if (input.unrouted) return enabled ? null : unroutedLaunch(requested);
      if (!enabled) return deps.credit && process.platform === "win32" && input.mode !== "send" ? unroutedLaunch(requested) : null;
    }
    const resume = input.resume;
    const command = resume ? { ...workerCommand(resume.engine), args: resumeArgs(resume) } : workerCommand(input.command, input.mode === "send");
    if (command.kind !== "managed") return command;
    if (input.mode === "send") throw new Error("Managed worker launches require a new terminal_spawn pane");
    const capturedTurn = resume && command.driver !== "codex" ? undefined : deps.resolveWorkerTurn(input.botId);
    const resumeAuto = resume && !capturedTurn && deps.botAuto?.(input.botId);
    const resumedAccount = resume ? await deps.resumeAccount?.(resume.accountId, resume.accountGeneration) : undefined;
    if (resume && (!resumedAccount || resumedAccount.id !== resume.accountId || resumedAccount.generation !== resume.accountGeneration)) throw new Error("Worker account is unavailable or signed out");
    const turn: WorkerTurn | undefined = resumedAccount ? {
      ...capturedTurn, instanceId: resumedAccount.id, driverKind: command.driver, account: resumedAccount,
      approval: capturedTurn?.approval ?? (resumeAuto ? "auto" : "ask"),
    } : capturedTurn;
    if (!turn) throw new Error("No captured active turn for this worker launch");
    const bases = deps.bases();
    const sameEngine = turn.driverKind === command.driver;
    const candidates = (): WorkerAccount[] => [
      ...Object.entries(deps.bases()).filter(([, base]) => base.enabled !== false && base.driver === command.driver)
        .map(([id, base]) => baseAccount(id, command.driver, { ...process.env, ...base.environment })),
      ...(deps.accounts?.() ?? []).filter((account) => bases[account.of]?.enabled !== false && bases[account.of]?.driver === command.driver),
    ];
    let selected: AccountContext | undefined;
    if (command.home) {
      const value = command.home.value;
      const selector = value.trim().normalize("NFC").toLowerCase();
      const home = canonicalAccountHome(value);
      const accounts = candidates();
      const exact = accounts.filter((account) => canonicalAccountHome(account.home) === home
        || deps.nameOf?.(account.id, command.name).normalize("NFC").toLowerCase() === selector);
      const matches = exact.length || !selector ? exact : accounts.filter((account) =>
        account.id.toLowerCase().startsWith(selector) || basename(account.home).normalize("NFC").toLowerCase().startsWith(selector));
      const isAvailable = (account: WorkerAccount) => (account.state === undefined || account.state === "ready")
        && deps.available(account.id, account.generation);
      const [match] = matches;
      if (matches.length !== 1 || !isAvailable(match)) {
        const available = accounts.filter(isAvailable);
        throw new Error(`Unknown or unavailable worker account; choose ${available.map((account) => deps.nameOf?.(account.id, command.name) ?? command.name).join(", ") || "a signed-in account in Usage"}`);
      }
      selected = match;
    }
    const baseId = selected?.of ?? (sameEngine ? turn.account?.of ?? turn.instanceId : command.base);
    const base = Object.hasOwn(bases, baseId) ? bases[baseId] : undefined;
    if (!base || base.enabled === false || base.driver !== command.driver) throw new Error("Worker base account is unavailable");
    const baseEnvironment = { ...process.env, ...base.environment };
    const main = sameEngine || selected ? undefined : deps.mainAccount?.(baseId);
    const mainDown = main === null || (main !== undefined && !deps.available(main.id, main.generation));
    const account = selected ?? (sameEngine && turn.account ? turn.account : main && !mainDown ? main : baseAccount(baseId, command.driver, baseEnvironment));
    if (!deps.available(account.id, account.generation)) throw new Error("Worker account is unavailable");
    if (command.driver === "codex") requireCodexPromoAccount(account.home, account.generation);
    const geminiModels = command.driver === "antigravityAgent" ? deps.geminiModels?.(account.id) : undefined;
    const modelArgs = withCurrentModel(command.driver, command.args, {
      codexHome: command.driver === "codex" ? account.home : undefined,
      geminiModels,
      confirmedModel: (id) => deps.confirmedModel?.(account.id, id) === true,
    });
    let args = modelArgs;
    if (args.includes("--")) throw new Error("Conflicting worker account selector");
    let workerSettings = false;
    if (command.driver === "claudeAgent") ({ args, workerSettings } = withoutWorkerSettings(args));
    const codex = command.driver === "codex" ? codexWorkerArgs(args, turn, account.home, !resume?.unrouted) : undefined;
    if (codex) args = codex.args;
    function finishCodex(target: string[]) {
      if (!codex) return;
      if (turn?.approval === "auto" && (deps.botAuto?.(input.botId) === false ||
          deps.resolveWorkerTurn(input.botId) !== capturedTurn)) throw new Error("Worker permissions changed before launch");
      codex.finish(target);
    }
    const source = { ...input.environment, ...base.environment, ...command.environment };
    const original = resume?.template ?? { executable: command.executable, args: [...modelArgs] };
    const template = command.driver === "codex" ? { ...original, args: sandboxedArgs(original.args) } : original;
    const session = workerSession(command.executable, args, source, template);
    if (session && resume) session.nativeId = resume.nativeId;
    if (resume?.unrouted) {
      const usage = await deps.usage(resume.engine);
      const current = await deps.resumeAccount?.(resume.accountId, resume.accountGeneration);
      if (!deps.available(account.id, account.generation) || current?.id !== account.id || current.generation !== account.generation) throw new Error("Worker account changed before launch");
      finishCodex(args);
      return { kind: "unrouted" as const, account: { id: account.id, generation: account.generation }, executable: command.executable, args, workerSettings, session, line: usage.line };
    }
    const managedEngine = ACCOUNT_DRIVERS.includes(command.driver);
    const creditKey = isCodexCredit(account) ? deps.credit?.()?.key : undefined;
    const policy = accountLaunch(managedEngine ? account : undefined, command.driver, args, source, account.generation > 0, creditKey);
    if (command.driver === "claudeAgent" && account.generation === 0
      && !Object.entries(baseEnvironment).some(([key, value]) => key.toUpperCase() === "CLAUDE_CONFIG_DIR" && value)) {
      // Setting the default directory moves Claude's config from ~/.claude.json to ~/.claude/.claude.json.
      delete policy.env.CLAUDE_CONFIG_DIR;
    }
    if (!managedEngine) {
      applyCredentialAllowlist(policy.env, []);
      for (const key of Object.keys(policy.env)) if (HOME_SELECTOR.test(key)) delete policy.env[key];
      policy.env.HOME = base.environment?.HOME ?? homedir();
      policy.env.USERPROFILE = base.environment?.USERPROFILE ?? homedir();
      for (const name of ["MUSE_AUTH_PATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) if (base.environment?.[name]) policy.env[name] = base.environment[name];
    }
    const captured = Object.freeze({ id: account.id, generation: account.generation, name: selected ? deps.nameOf?.(account.id, command.name) ?? command.name : command.name });
    const usage = await deps.usage(input.command, captured);
    const current = resume ? await deps.resumeAccount?.(resume.accountId, resume.accountGeneration) : undefined;
    if (command.driver === "codex") requireCodexPromoAccount(account.home, account.generation);
    const nowMain = sameEngine || selected ? undefined : deps.mainAccount?.(baseId);
    if (nowMain?.id !== main?.id || nowMain?.generation !== main?.generation || !deps.available(account.id, account.generation)
      || (selected && !candidates().some((row) => row.id === selected.id && row.generation === selected.generation && row.home === selected.home))
      || (resume ? !current || current.id !== account.id || current.generation !== account.generation : deps.resolveWorkerTurn(input.botId) !== turn)) throw new Error("Worker account changed before launch");
    if (auto && (deps.botAuto?.(input.botId) === false || active.ownerAuto?.() === false)) throw new Error("Worker permissions changed before launch");
    if (creditKey) mkdirSync(join(account.home, "state"), { recursive: true });
    if (managedEngine && account.generation > 0) shareUserSetup(command.driver, account, baseAccount(baseId, command.driver, baseEnvironment).home);
    finishCodex(policy.args);
    return { kind: "managed" as const, account: captured, executable: command.executable, args: policy.args,
      environment: policy.env, workerSettings, session, ...(creditKey ? { clearEnv: [CODEX_CREDIT_ENV] } : {}),
      line: mainDown ? [`${command.name} Main is signed out, so this worker uses ${deps.nameOf?.(captured.id, command.name) ?? "your default account"}.`, usage.line].filter(Boolean).join(" ") : usage.line ?? (selected ? `Worker account: ${captured.name}.` : undefined) };
  };
}
