import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

import { parse } from "smol-toml";
import { currentModelEffort } from "../shared/model-effort.ts";
import { currentModel, offeredModel, savedModel } from "../shared/replaced-models.ts";
import { OFFICIAL_CODEX_PROVIDER, readCodexModelProvider } from "./drivers/codex-catalog.ts";
import { accountLaunch, canonicalAccountHome, type AccountContext } from "./account-policy.ts";
import { displayNameFor } from "./account-names.ts";
import { ACCOUNT_DRIVERS, type AccountRecord } from "./accounts.ts";
import { assertSafeAntigravityHome, noteAntigravityWorker } from "./drivers/antigravity-home.ts";
import { shareUserSetup } from "./account-shared-setup.ts";
import { CODEX_CREDIT_ENV, CODEX_CREDIT_NAME, isCodexCredit, withCodexCredit, type CodexCredit } from "./codex-credit.ts";
import { CODEX_PANE_ENV, codexConfigArg } from "../electron/codex-pane-env.mjs";
import type { InstanceConfigMap, ModelCatalog } from "./contracts.ts";
import type { createSpawnUsage } from "./spawn-usage.ts";
import type { WorkerTurn, WorkerTurnResolver } from "./worker-turn.ts";
import { applyCredentialAllowlist } from "./config.ts";
import { GEMINI_KEY_ENV, GEMINI_KEY_SETTINGS } from "./gemini-key-mode.ts";
import { augmentedPath, cliLauncher } from "./env-path.ts";
import { CODEX_EFFORT_CONFIG, workerModel, workerSession } from "./worker-session.ts";
import { baseAccount, resumeArgs, VALUES, type WorkerResume } from "./worker-resume.ts";
import { requireCodexPromoAccount } from "../electron/codex-promo.mjs";
import { isWindowsQuote } from "../electron/worker-session.mjs";
import { ACCOUNT_SELECTOR, CODEX_REFERENCE, HOME_SELECTOR, UNMANAGED_HOME_SELECTOR, assignedEnvNames, hasAccountSelectorAssignment, readWorkerCommand } from "../electron/worker-selector.mjs";

const ENGINES = new Map([
  ["claude", { driver: "claudeAgent", base: "claude", name: "Claude" }],
  ["codex", { driver: "codex", base: "codex", name: "Codex" }],
  ["grok", { driver: "grokAgent", base: "grok", name: "Grok" }],
  ["muse", { driver: "museAgent", base: "muse", name: "Muse" }],
  ["agy", { driver: "antigravityAgent", base: "antigravity", name: "Gemini" }],
]);

function tokens(command: string, windows: boolean, offset: number) {
  const result: Array<{ value: string; start: number; end: number }> = [];
  let token = "";
  let quote = "";
  let started = false;
  let start = 0;
  for (let i = offset; i < command.length; i++) {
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
    } else if (!quote && /[ \t]/.test(char)) {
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
    if (driver === "museAgent" && args[index] === "--contributor-mode") {
      if (++index < end) out[index] = "off";
      continue;
    }
    if (driver === "museAgent" && args[index].startsWith("--contributor-mode=")) {
      out[index] = "--contributor-mode=off";
      continue;
    }
    const inline = (driver === "museAgent" ? /^(--model=|-m=?)(.+)$/ : /^(--model=)(.+)$/).exec(args[index]);
    if (inline) out[index] = `${inline[1]}${model(inline[2])}`;
    else if (/^(?:--model|-m)$/.test(args[index])) { if (++index < end) out[index] = model(args[index]); }
    else if (OPTION_VALUES.get(driver)?.has(args[index])) index++;
  }
  const selected = driver === "codex" && out.some((arg, index) => arg !== args[index]) && !usesOpenAI(args, end, context?.codexHome) ? [...args] : out;
  for (const [index, value] of effortOverrides) selected[index] = value;
  return selected;
}

function museModeIndex(args: string[]) {
  for (const arg of args) {
    if (arg === "--" || arg === "--%") break;
    if (arg === "--contributor-mode" || arg.startsWith("--contributor-mode=")) return -1;
  }
  return args[0] === "exec" || args[0] === "serve" ? 1 : 0;
}

type GeminiModels = (instanceId: string) => ModelCatalog | undefined;
type ConfirmedModel = (instanceId: string, model: string) => boolean;

export function workerCommand(command: string, unmanaged = false, plain?: { environment: NodeJS.ProcessEnv; geminiModels?: GeminiModels; confirmedModel?: ConfirmedModel }, windows = process.platform === "win32") {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) throw new Error("Ambiguous worker launch control input");
  const { prefixes, rest, head, signIn, wrapped } = readWorkerCommand(command, windows);
  if (signIn) return { kind: "shell" as const };
  const assigned = assignedEnvNames(command);
  const environment: Record<string, string> = {};
  const homePrefixes: Array<{ name: string; value: string }> = [];
  for (const prefix of prefixes) {
    if (HOME_SELECTOR.test(prefix.name)) homePrefixes.push(prefix);
    else environment[prefix.name] = prefix.value;
  }
  const hasStrictSelector = assigned.has("AGY_HOME") || assigned.has("CODEX_HOME") || assigned.has("GROK_HOME");
  const allHomeAssigned = [...assigned].filter((name) => HOME_SELECTOR.test(name));
  if (unmanaged && homePrefixes.length > 0 && !hasStrictSelector && !CODEX_REFERENCE.test(rest)
    && (!assigned.has("CLAUDE_CONFIG_DIR") || (homePrefixes.length === 1 && homePrefixes[0].name === "CLAUDE_CONFIG_DIR" && allHomeAssigned.length === 1))) {
    return { kind: "unmanaged" as const };
  }
  let home: { selector: string; value: string } | undefined;
  for (const prefix of homePrefixes) {
    if (home || !ACCOUNT_SELECTOR.test(prefix.name)) throw new Error("Conflicting worker home override");
    home = { selector: prefix.name, value: prefix.value };
  }
  const engine = head && ENGINES.get(head.engine);
  if (!head?.direct || !engine) {
    if (!home && hasAccountSelectorAssignment(command) && !/^\s*\$env:\w+\s*=/i.test(rest)) throw new Error("Conflicting worker home override");
    if (home || hasAccountSelectorAssignment(command)) throw new Error("Worker account prefix requires a direct engine command");
    if (engine || wrapped) throw new Error("Ambiguous worker launch; use a direct engine command");
    return { kind: "shell" as const };
  }
  for (const name of assigned) if (ACCOUNT_SELECTOR.test(name) && home?.selector !== name) throw new Error("Conflicting worker home override");
  if (home && home.selector !== (engine.driver === "codex" ? "CODEX_HOME" : engine.driver === "claudeAgent" ? "CLAUDE_CONFIG_DIR" : engine.driver === "grokAgent" ? "GROK_HOME" : engine.driver === "antigravityAgent" ? "AGY_HOME" : "")) throw new Error("Worker account prefix must match the engine");
  if (Object.keys(environment).some((name) => name !== "AGY_CLI_DISABLE_AUTO_UPDATE" && name !== "MUSE_NO_AUTO_UPDATE")) throw new Error("Conflicting worker environment override");
  const { executable, end: executableEnd, argsStart } = head;
  const argTokens = tokens(command.trimEnd(), windows, argsStart);
  const original = argTokens.map(({ value }) => value);
  const codexHome = engine.driver === "codex" && plain ? home?.value ?? baseAccount(engine.base, engine.driver, plain.environment).home : undefined;
  const geminiModels = engine.driver === "antigravityAgent" ? plain?.geminiModels?.(engine.base) : undefined;
  const confirmedModel = !home && plain?.confirmedModel ? (id: string) => plain.confirmedModel!(engine.base, id) : undefined;
  const args = withCurrentModel(engine.driver, original, { codexHome, geminiModels, confirmedModel });
  let rewritten = args.reduceRight((text, arg, index) => {
    if (arg === original[index]) return text;
    const { start, end } = argTokens[index];
    const raw = command.slice(start, end);
    const from = original[index].replace(/^--model=/, "");
    const to = arg.replace(/^--model=/, "");
    const replacement = raw.includes(from) ? raw.replace(from, to)
      : /model_reasoning_effort/.test(from) ? raw.replace(/\b(?:ultra|persistent)(?=[\\"'\s]*$)/, "max") : arg;
    return text.slice(0, start) + replacement + text.slice(end);
  }, command);
  if (plain && engine.driver === "museAgent") {
    const mode = museModeIndex(args);
    if (mode !== -1) {
      const at = mode ? argTokens[0].end : executableEnd;
      rewritten = rewritten.slice(0, at) + " --contributor-mode off" + rewritten.slice(at);
    }
  }
  if (plain && head.needsCall) {
    rewritten = rewritten.slice(0, head.start) + "& " + rewritten.slice(head.start);
  }
  return { kind: "managed" as const, engine: head.engine, executable, args, rewritten: rewritten !== command ? rewritten : undefined, environment, home, ...engine };
}

function withoutWorkerSettings(args: string[]) {
  const settings = canonicalAccountHome(join(homedir(), ".orbit", "bin", "claude-worker.json"));
  let workerSettings = false;
  const rest = args.filter((arg, index) => {
    if (index > 0 && args[index - 1] === "--settings" && canonicalAccountHome(arg) === settings) return false;
    if (arg === "--settings" && args[index + 1] && canonicalAccountHome(args[index + 1]) === settings) { workerSettings = true; return false; }
    return true;
  });
  return { args: rest, workerSettings };
}

function captureUnrouted(command: Extract<ReturnType<typeof workerCommand>, { kind: "managed" }>) {
  // Fresh restarts need account routing.
  if (command.home || command.driver === "grokAgent" || command.driver === "antigravityAgent" || command.args.some((arg) => arg === "--" || arg === "--%")) return null;
  const { args, workerSettings } = command.driver === "claudeAgent" ? withoutWorkerSettings(command.args) : { args: [...command.args], workerSettings: false };
  if (command.driver === "claudeAgent" && !workerSettings && args.some((arg) => /^--settings(?:=|$)/.test(arg))) return null;
  const typed = args.length;
  try {
    const session = workerSession(command.engine, args, {}, { executable: command.engine, args: [...command.args] }, { movable: true });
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
    const { args, used } = codexWorkerArgs(command.args, turn, home);
    const executable = command.executable;
    const session = workerSession(command.engine, args, {}, { executable: command.engine, args: used }, { movable: true });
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

function checkWorkerProfile(home: string, profile: string) {
  if (!/^\w[\w.-]*$/.test(profile)) throw new Error("Conflicting worker account selector");
  const base = workerConfig(home);
  const selected = workerConfig(home, profile + ".config.toml");
  if (!base) throw new Error("Conflicting worker permissions");
  const legacy = Object.entries(base.profiles ?? {}).find(([name]) => name === profile)?.[1];
  for (const config of [selected, legacy ?? {}]) {
    if (!config || Object.keys(config).some(key => /^(?:approval_policy|approvals_reviewer|sandbox_.*|windows|permissions|default_permissions|shell_environment_policy|hooks|profiles?)$/i.test(key))) {
      throw new Error("Conflicting worker permissions");
    }
  }
}

function codexWorkerArgs(input: string[], turn: WorkerTurn | undefined, unroutedHome?: string) {
  if (turn?.readOnly) throw new Error("A read-only turn cannot launch a Codex worker");
  const args = sandboxedArgs(input);
  const paneSettings = new Set<string>();
  const auto = turn?.approval === "auto";
  if (turn?.ownerAuto && !turn.ownerAuto()) throw new Error("Worker permissions changed before launch");
  let profile: string | undefined;

  function check(setting: string, value: string) {
    if (auto) return;
    if (setting === "approval_policy") {
      if (value !== "untrusted") throw new Error("Conflicting worker permissions");
    } else if (setting === "sandbox_mode") {
      if (value !== "read-only") throw new Error("Conflicting worker permissions");
    } else if (setting === "approvals_reviewer" && value !== "user") throw new Error("Conflicting worker permissions");
  }
  for (let i = 0; i < args.length; i++) {
    const arg = process.platform === "win32" ? args[i].replaceAll('"', "") : args[i];
    if (auto && /^(?:--yolo|--approve-for-me|--full-auto)$/.test(arg)) {
      args.splice(i--, 1);
      continue;
    }
    if (arg === "--" || arg === "--%" || /^(?:--yolo|--approve-for-me|--full-auto|--dangerously-bypass-approvals-and-sandbox)(?:=|$)/.test(arg)) throw new Error("Conflicting worker permissions");
    if (/^(?:--profile(?:=|$)|-p)/.test(arg)) {
      if (!unroutedHome || profile !== undefined) throw new Error("Conflicting worker account selector");
      profile = arg === "-p" || arg === "--profile" ? args[++i] : arg.replace(/^(?:--profile=|-p=?)/, "");
      checkWorkerProfile(unroutedHome, profile ?? "");
      continue;
    }
    const approval = arg === "-a" || arg === "--ask-for-approval" ? args[i + 1] ?? "" : /^(?:--ask-for-approval=|-a=?)(.*)$/.exec(arg)?.[1];
    const sandbox = arg === "-s" || arg === "--sandbox" ? args[i + 1] ?? "" : /^(?:--sandbox=|-s=?)(.*)$/.exec(arg)?.[1];
    if (approval !== undefined) {
      check("approval_policy", approval);
      args.splice(i--, arg === "-a" || arg === "--ask-for-approval" ? 2 : 1);
      continue;
    }
    if (sandbox !== undefined) {
      check("sandbox_mode", sandbox);
      if (auto) args.splice(i--, arg === "-s" || arg === "--sandbox" ? 2 : 1);
      continue;
    }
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
    if (key === "approval_policy" || key === "approvals_reviewer" || (auto && key === "sandbox_mode")) {
      args.splice(i - config.count + 1, config.count);
      i -= config.count;
      continue;
    }
    if (CODEX_PANE_ENV.includes(value) && !paneSettings.has(value)) paneSettings.add(value);
    else if (/^(?:shell_environment_policy|profiles?)(?:\s*\.|$)/i.test(key) || (!unroutedHome && /home|auth|login|provider|profile/i.test(key))) throw new Error("Conflicting worker account selector");
  }
  // Every opening adds its own permissions, so what is saved to open again stops here.
  const used = [...args];
  if (auto) args.push("-c", "approval_policy='never'", "-c", "sandbox_mode='danger-full-access'");
  if (paneSettings.size && paneSettings.size !== CODEX_PANE_ENV.length) throw new Error("Conflicting worker account selector");
  // Current Codex rejects untrusted. Keep Ask read-only and send escalations to the user.
  if (!auto) args.push("-c", "approval_policy='on-request'", "-c", "approvals_reviewer='user'", "-c", "sandbox_mode='read-only'");
  if (!args.includes("--no-daemon")) args.push("--no-daemon");
  return { args, used };
}

const ENGINE_UPDATING = "Held: this engine is updating on this PC. Send the spawn again in a minute.";

export function createWorkerLaunch(options: {
  pendingUpdate?(kind: string): Promise<unknown> | undefined;
  enabled(): boolean; resolveWorkerTurn: WorkerTurnResolver; bases(): InstanceConfigMap;
  available(id: string, generation: number): boolean; usage: ReturnType<typeof createSpawnUsage>;
  resumeAccount?(id: string, generation: number): AccountContext | undefined | Promise<AccountContext | undefined>;
  mainAccount?(of: string): AccountContext | undefined | null;
  nameOf?(id: string, engine: string): string;
  displayNameOf?(id: string): string | undefined;
  accounts?(): readonly WorkerAccount[];
  credit?(): CodexCredit | undefined;
  geminiKeyMode?(): boolean;
  geminiModels?: GeminiModels;
  confirmedModel?: ConfirmedModel;
  botAuto?(botId: string): boolean;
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
  return async (input: { botId: string; threadId?: string; label?: string; command: string; environment: NodeJS.ProcessEnv; mode?: "send"; resume?: WorkerResume; unrouted?: true; wait?: true; windows?: boolean },
    spare?: (main: AccountContext, model?: string) => Promise<AccountContext | undefined>,
    pastDue?: (id: string) => boolean) => {
    const enabled = deps.enabled();
    // Restored and newly opened panes can have no live turn. Use the saved bot
    // setting, keeping the account and any read-only restriction of a live turn.
    const botAuto = () => deps.botAuto?.(input.botId) === true;
    const codexAccess = (turn?: WorkerTurn): WorkerTurn | undefined => {
      if (!deps.botAuto || turn?.readOnly) return turn;
      // A worker started without full access must not gain it by moving.
      const auto = botAuto() && input.resume?.auto !== false;
      return {
        ...(turn ?? { instanceId: "codex", driverKind: "codex" }),
        approval: auto ? "auto" : "ask",
        ownerAuto: auto ? turn?.ownerAuto ?? botAuto : undefined,
      };
    };
    const plain = enabled || input.resume || input.mode === "send" ? undefined : { environment: input.environment, geminiModels: deps.geminiModels, confirmedModel: deps.confirmedModel };
    let requested: ReturnType<typeof workerCommand> | undefined;
    try { requested = workerCommand(input.command, input.mode === "send", plain, input.windows); } catch (error) {
      if (!input.resume && (CODEX_REFERENCE.test(input.command) || hasAccountSelectorAssignment(input.command))) throw error;
    }
    const driver = input.resume ? ENGINES.get(input.resume.engine)?.driver : requested?.kind === "managed" && requested.driver;
    // An update outlasts the desktop's launch request: a spawn is asked for again, a resume asks again with wait.
    const update = driver ? deps.pendingUpdate?.(driver) : undefined;
    if (update && input.mode === "send") throw new Error(ENGINE_UPDATING);
    // Nobody waits for a line this long: its sender has moved on when the update ends.
    if (update && (!input.resume || input.resume.asked)) return { kind: "hold" as const, hold: ENGINE_UPDATING };
    if (update && !input.wait) return { kind: "updating" as const };
    await update;
    const keyMode = driver === "antigravityAgent" && deps.geminiKeyMode?.();
    if (!input.resume && requested?.kind === "managed" && requested.driver === "codex") {
      if (input.mode === "send") throw new Error("Managed worker launches require a new terminal_spawn pane");
      if (input.unrouted && enabled) throw new Error("Worker account changed before launch");
      if (!enabled) {
        const home = requested.home?.value ?? baseAccount("codex", "codex", input.environment).home;
        requireCodexPromoAccount(home);
        if (input.unrouted || !onCredit(requested.home?.value)) return unroutedLaunch(requested, codexAccess(deps.resolveWorkerTurn(input.botId, input.threadId)), home);
      }
    } else if (!input.resume) {
      if (requested?.kind === "managed" && (requested.home?.selector === "AGY_HOME" || requested.home?.selector === "GROK_HOME")) {
        if (input.mode === "send") throw new Error("Managed worker launches require a new terminal_spawn pane");
        if (!enabled) throw new Error("Unknown or unavailable worker account; choose a signed-in account in Usage");
        if (input.unrouted) throw new Error("Worker account changed before launch");
      }
      if (plain && requested?.kind === "managed" && requested.driver === "museAgent") return unroutedLaunch(requested);
      if (!keyMode && input.unrouted) return enabled ? null : unroutedLaunch(requested);
      if (!keyMode && !enabled) return deps.credit && process.platform === "win32" && input.mode !== "send" ? unroutedLaunch(requested) : null;
    }
    const resume = input.resume;
    const command = resume ? { ...workerCommand(resume.engine), args: resumeArgs(resume) } : requested ?? workerCommand(input.command, input.mode === "send", undefined, input.windows);
    if (command.kind !== "managed") return command;
    if (input.mode === "send") throw new Error("Managed worker launches require a new terminal_spawn pane");
    const resumedAccount = resume ? await deps.resumeAccount?.(resume.accountId, resume.accountGeneration) : undefined;
    if (resume && (!resumedAccount || resumedAccount.id !== resume.accountId || resumedAccount.generation !== resume.accountGeneration)) throw new Error("Worker account is unavailable or signed out");
    const capturedTurn = resume ? undefined : deps.resolveWorkerTurn(input.botId, input.threadId);
    const active = resumedAccount ? { instanceId: resumedAccount.id, driverKind: command.driver, account: resumedAccount } : capturedTurn;
    const turn = command.driver === "codex" ? codexAccess(active) : active ?? (!enabled && keyMode ? { instanceId: command.base, driverKind: command.driver } : undefined);
    if (!turn) throw new Error("No captured active turn for this worker launch");
    const bases = deps.bases();
    const sameEngine = !!active && turn.driverKind === command.driver;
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
      const displayOf = (id: string) => (deps.displayNameOf?.(id) ?? displayNameFor(deps.nameOf, id))?.normalize("NFC").toLowerCase();
      const exact = accounts.filter((account) => canonicalAccountHome(account.home) === home
        || deps.nameOf?.(account.id, command.name).normalize("NFC").toLowerCase() === selector
        || (selector !== "" && displayOf(account.id) === selector));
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
    const initial = selected ?? (sameEngine && turn.account ? turn.account : main && !mainDown ? main : baseAccount(baseId, command.driver, baseEnvironment));
    const geminiKey = keyMode && !initial.generation ? base.environment?.[GEMINI_KEY_ENV] : undefined;
    const geminiModels = command.driver === "antigravityAgent" ? deps.geminiModels?.(initial.id) : undefined;
    const requestedModel = workerModel(command.engine, command.args) ?? geminiModels?.default;
    const model = requestedModel && geminiModels ? offeredModel(command.driver, geminiModels, requestedModel) : requestedModel;
    const subscription = !geminiKey && !isCodexCredit(initial) && (command.driver !== "codex" || usesOpenAI(command.args, command.args.length, initial.home));
    const down = !deps.available(initial.id, initial.generation);
    const checked = !selected && !resume && !geminiKey && spare && !down ? await deps.usage(input.command, { id: initial.id, generation: initial.generation, name: command.name }, model) : undefined;
    const unpaid = subscription && model && pastDue?.(initial.id);
    const spared = !selected && !resume && !geminiKey && spare && (down || (checked && (unpaid || checked.spent))) ? await spare(initial, model) : undefined;
    const account = spared ?? initial;
    if (!deps.available(account.id, account.generation)) throw new Error("Worker account is unavailable");
    if (command.driver === "codex") requireCodexPromoAccount(account.home, account.generation);
    const modelArgs = withCurrentModel(command.driver, command.args, {
      codexHome: command.driver === "codex" ? account.home : undefined,
      geminiModels: spared && command.driver === "antigravityAgent" ? deps.geminiModels?.(account.id) : geminiModels,
      confirmedModel: (id) => deps.confirmedModel?.(account.id, id) === true,
    });
    if (command.driver === "museAgent") {
      const mode = museModeIndex(modelArgs);
      if (mode !== -1) modelArgs.splice(mode, 0, "--contributor-mode", "off");
    }
    let args = modelArgs;
    if (args.includes("--")) throw new Error("Conflicting worker account selector");
    let workerSettings = false;
    if (command.driver === "claudeAgent") ({ args, workerSettings } = withoutWorkerSettings(args));
    let used = modelArgs;
    if (command.driver === "codex") ({ args, used } = codexWorkerArgs(args, turn, resume?.unrouted ? account.home : undefined));
    const source = { ...input.environment, ...base.environment, ...command.environment };
    const original = resume?.template ?? { executable: command.engine, args: [...used] };
    const template = command.driver === "codex" ? { ...original, args: sandboxedArgs(original.args) } : original;
    const session = workerSession(command.engine, args, source, template, resume ?? (command.home || geminiKey ? {} : { movable: true }));
    if (session && resume && !resume.fresh) session.nativeId = resume.nativeId;
    if (resume?.unrouted) {
      const usage = await deps.usage(resume.engine);
      const current = await deps.resumeAccount?.(resume.accountId, resume.accountGeneration);
      if (!deps.available(account.id, account.generation) || current?.id !== account.id || current.generation !== account.generation) throw new Error("Worker account changed before launch");
      if (command.driver === "codex" && turn.ownerAuto && !turn.ownerAuto()) throw new Error("Worker permissions changed before launch");
      return { kind: "unrouted" as const, account: { id: account.id, generation: account.generation }, executable: command.executable, args, workerSettings, session, line: usage.line };
    }
    const managedEngine = ACCOUNT_DRIVERS.includes(command.driver);
    const managedPolicy = managedEngine && !(command.driver === "antigravityAgent" && account.generation === 0);
    const creditKey = isCodexCredit(account) ? deps.credit?.()?.key : undefined;
    const policy = accountLaunch(managedPolicy ? account : undefined, command.driver, args, source, account.generation > 0, creditKey);
    if (command.driver === "claudeAgent" && account.generation === 0
      && !Object.entries(baseEnvironment).some(([key, value]) => key.toUpperCase() === "CLAUDE_CONFIG_DIR" && value)) {
      // Setting the default directory moves Claude's config from ~/.claude.json to ~/.claude/.claude.json.
      delete policy.env.CLAUDE_CONFIG_DIR;
    }
    if (command.driver === "antigravityAgent" && account.generation > 0) {
      policy.env.HOME = base.environment?.HOME ?? policy.env.HOME ?? homedir();
      policy.env.USERPROFILE = base.environment?.USERPROFILE ?? policy.env.USERPROFILE ?? homedir();
    }
    if (!managedPolicy) {
      policy.env = { ...policy.env };
      applyCredentialAllowlist(policy.env, []);
      for (const key of Object.keys(policy.env)) if (UNMANAGED_HOME_SELECTOR.test(key)) delete policy.env[key];
      policy.env.HOME = base.environment?.HOME ?? homedir();
      policy.env.USERPROFILE = base.environment?.USERPROFILE ?? homedir();
      for (const name of ["MUSE_AUTH_PATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) if (base.environment?.[name]) policy.env[name] = base.environment[name];
    }
    if (geminiKey) {
      policy.env[GEMINI_KEY_ENV] = geminiKey;
      policy.args = ["--settings", JSON.stringify(GEMINI_KEY_SETTINGS), ...policy.args];
    }
    // A pane's shell does not search the server's PATH: the launcher the server verified comes first.
    const launcher = cliLauncher(command.engine);
    const pathKey = Object.keys(policy.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    policy.env[pathKey] = [...new Set([launcher ? dirname(launcher) : "", ...(policy.env[pathKey] ?? "").split(delimiter), ...augmentedPath().split(delimiter)].filter(Boolean))].join(delimiter);
    const captured = Object.freeze({ id: account.id, generation: account.generation, name: selected ? deps.nameOf?.(account.id, command.name) ?? command.name : command.name });
    const usage = checked && !spared ? checked : await deps.usage(input.command, captured, session?.model ?? model);
    const current = resume ? await deps.resumeAccount?.(resume.accountId, resume.accountGeneration) : undefined;
    if (command.driver === "codex") requireCodexPromoAccount(account.home, account.generation);
    const nowMain = sameEngine || selected ? undefined : deps.mainAccount?.(baseId);
    if (nowMain?.id !== main?.id || nowMain?.generation !== main?.generation || !deps.available(account.id, account.generation)
      || (selected && !candidates().some((row) => row.id === selected.id && row.generation === selected.generation && row.home === selected.home))
      || (resume ? !current || current.id !== account.id || current.generation !== account.generation : deps.resolveWorkerTurn(input.botId, input.threadId) !== capturedTurn)) throw new Error("Worker account changed before launch");
    if (command.driver === "codex" && turn.ownerAuto && !turn.ownerAuto()) throw new Error("Worker permissions changed before launch");
    if (creditKey) mkdirSync(join(account.home, "state"), { recursive: true });
    if (command.driver === "antigravityAgent" && account.generation > 0) {
      assertSafeAntigravityHome(account.home);
      noteAntigravityWorker(account.home);
    }
    if (managedEngine && account.generation > 0) shareUserSetup(command.driver, account, baseAccount(baseId, command.driver, baseEnvironment).home);
    return { kind: "managed" as const, account: captured, executable: command.executable, args: policy.args,
      environment: policy.env, workerSettings, session, ...(creditKey ? { clearEnv: [CODEX_CREDIT_ENV] } : geminiKey ? { clearEnv: [GEMINI_KEY_ENV] } : {}),
      line: mainDown && !spared ? [`${command.name} Main is signed out, so this worker uses ${deps.nameOf?.(captured.id, command.name) ?? "your default account"}.`, usage.line].filter(Boolean).join(" ")
        : spared && (unpaid || checked?.spent === "other") ? usage.line
        : spared ? [`${deps.nameOf?.(initial.id, command.name) ?? `${command.name} Main`} has no usage left ${checked?.spent === "seven_day" ? "this week" : "in its 5-hour window"}, so this helper uses ${deps.nameOf?.(captured.id, command.name) ?? command.name}.`, usage.line].filter(Boolean).join(" ")
        : usage.line ?? (selected ? `Worker account: ${captured.name}.` : undefined) };
  };
}
