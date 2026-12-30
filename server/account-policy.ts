import { resolve, join } from "node:path";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { z } from "zod";

import { CODEX_CREDIT_ARGS, CODEX_CREDIT_ENV, isCodexCredit } from "./codex-credit.ts";
import { applyCredentialAllowlist } from "./config.ts";

export interface AccountContext {
  readonly id: string;
  readonly of: string;
  readonly home: string;
  readonly generation: number;
  readonly identity?: string;
}

export function canonicalAccountHome(home: string): string {
  const path = resolve(home);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

type ClaudeStatus = { loggedIn: boolean; email?: unknown; authMethod?: string; configDirectory?: string; orgId?: unknown; subscriptionType?: unknown; planTier?: unknown };

function freeClaudePlan(status: ClaudeStatus, dir?: string) {
  if (status.authMethod !== "claude.ai") return false;
  if (status.subscriptionType === "free") return status.planTier == null || status.planTier === "other" || status.planTier === "free";
  // A null subscription and "other" tier also occur when the CLI couldn't establish a paid plan.
  if (status.subscriptionType !== null || status.planTier !== "other") return false;
  if (typeof status.orgId !== "string" || !status.orgId || typeof status.email !== "string" || !status.email) return false;
  try {
    const file = join(dir || homedir(), ".claude.json");
    const { oauthAccount } = JSON.parse(readFileSync(file, "utf8"));
    return oauthAccount?.organizationType === "claude_free" && oauthAccount.organizationUuid === status.orgId && oauthAccount.emailAddress === status.email;
  } catch {
    return false;
  }
}

export function claudeAccountAdmission(status: ClaudeStatus, account?: AccountContext, configDir?: string) {
  const admitted = !account || (status.authMethod === "claude.ai" && Boolean(status.configDirectory) && canonicalAccountHome(status.configDirectory!) === canonicalAccountHome(account.home));
  const signedIn = status.loggedIn && admitted;
  const email = typeof status.email === "string" ? status.email.trim() : "";
  return { signedIn, ...(account ? { engineSignedIn: status.loggedIn } : {}),
    ...(signedIn && freeClaudePlan(status, account?.home ?? configDir) && { reason: "inactive_subscription" as const }),
    ...(signedIn && status.authMethod === "claude.ai" && email && { identity: createHash("sha256").update(email.toLowerCase()).digest("hex") }),
  };
}

const SELECTOR = /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_|CODEX_|OPENAI_|AZURE_|AWS_|BEDROCK_|VERTEX_|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_|GOOGLE_GENAI_|CLOUD_ML_|CLAUDE_CONFIG_DIR$|CLAUDE_PROFILE$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|GROK_HOME$|GROK_AUTH|XAI_|OMB_|OGB_|ORBIT_|COMMS_)/;

const VALUE_FLAGS = new Map<string, ReadonlySet<string>>([
  ["antigravityAgent", new Set(["--add-dir", "--agent", "--conversation", "-r", "--resume", "--effort", "-i", "--prompt-interactive",
    "--input-format", "--json-schema", "--log-file", "--mode", "--model", "-m", "--output-format", "-p", "--print", "--prompt",
    "--print-timeout", "--project", "--settings", "--gemini_dir", "--app_data_dir"])],
  ["claudeAgent", new Set(["-p", "--print", "--model", "-m", "--effort", "--settings", "--setting-sources", "--permission-mode",
    "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools", "--add-dir", "--mcp-config",
    "--system-prompt", "--append-system-prompt", "--agent", "--agents", "--betas", "--fallback-model", "--max-budget-usd",
    "--output-format", "--input-format", "--session-id", "--resume", "-r"])],
  ["grokAgent", new Set(["-m", "--model", "--effort", "-p", "--prompt"])],
]);

function hasConflictingSelector(driver: string, args: string[]): boolean {
  const values = VALUE_FLAGS.get(driver);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" || arg === "--%") break;
    if (driver === "codex" && /^(?:--profile(?:=|$)|-p$|--with-api-key$|--api-key(?:=|$)|--oss$|--local-provider(?:=|$))/.test(arg)) return true;
    if (driver === "antigravityAgent" && /^(?:--gemini_dir(?:=|$)|--app_data_dir(?:=|$))/.test(arg)) return true;
    if ((driver === "claudeAgent" || driver === "grokAgent") && /^--api-key(?:=|$)/.test(arg)) return true;
    if (values?.has(arg)) i++;
  }
  return false;
}

export const claudeSkillDescriptionCap = z.int().positive();

type AccountLaunch = { args: string[]; env: NodeJS.ProcessEnv };

export function accountLaunch(
  account: AccountContext | undefined,
  driver: string,
  args: string[],
  source: NodeJS.ProcessEnv,
  userSetup = false,
  creditKey?: string,
): AccountLaunch {
  if (!account) return { args, env: source };
  if (driver !== "claudeAgent" && driver !== "codex" && driver !== "grokAgent" && driver !== "antigravityAgent") throw new Error("Unsupported account engine");
  if (hasConflictingSelector(driver, args)) throw new Error("Conflicting account launch selector");
  const env = { ...source };
  const grants = Object.keys(env).filter((key) => /^WINK_MCP_[A-Z0-9_]+$/.test(key));
  applyCredentialAllowlist(env, grants);
  for (const key of Object.keys(env)) if (SELECTOR.test(key.toUpperCase())) delete env[key];
  if (driver === "antigravityAgent") {
    if (userSetup) {
      for (const key of Object.keys(env)) if (/^(?:AGY_HOME|AGY_ACCOUNT|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|AGY_ENABLE_SHARED_SERVER|AGY_ADC_AUTH)$/i.test(key)) delete env[key];
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
      return { env, args: ["--gemini_dir", join(account.home, ".gemini"), ...args] };
    }
    for (const key of Object.keys(env)) if (/^(?:HOME|USERPROFILE|AGY_HOME|AGY_ACCOUNT|AGY_CLI_FORCE_FILE_TOKEN_STORAGE|AGY_ENABLE_SHARED_SERVER|AGY_ADC_AUTH)$/i.test(key)) delete env[key];
    env.HOME = account.home;
    env.USERPROFILE = account.home;
    if (account.generation > 0) env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
    return { env, args };
  }
  if (driver === "grokAgent") {
    env.GROK_HOME = account.home;
    return { env, args };
  }
  if (driver === "claudeAgent") {
    for (let i = 0; i < args.length; i++) {
      const settings = args[i] === "--settings" ? args[++i] : args[i].startsWith("--settings=") ? args[i].slice(11) : undefined;
      if (settings !== undefined) {
        let value;
        try { value = JSON.parse(settings); } catch { throw new Error("Conflicting account settings"); }
        if (!value || typeof value !== "object" || Object.keys(value).some((key) =>
          key === "skillListingMaxDescChars" ? !claudeSkillDescriptionCap.safeParse(value[key]).success
            : key !== "permissions" && key !== "sandbox" && key !== "hooks"
        )) throw new Error("Conflicting account settings");
      }
    }
    env.CLAUDE_CONFIG_DIR = account.home;
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    // the CLI takes the last --setting-sources, so a turn that asked for none must stay last
    const none = args.some((arg, i) => arg === "--setting-sources" && args[i + 1] === "");
    return { env, args: args[0] === "auth" || args[0] === "--version" || none ? args : [...args, "--setting-sources", userSetup ? "user,project,local" : "project,local"] };
  }
  env.CODEX_HOME = account.home;
  env.CODEX_SQLITE_HOME = join(account.home, "state");
  // Windows PowerShell 5.1 strips double quotes from native arguments; a ''' string also keeps a ' in the path.
  const sqliteHome = `sqlite_home='''${env.CODEX_SQLITE_HOME}'''`;
  if (isCodexCredit(account)) {
    if (!creditKey) throw new Error("OpenAI credit needs a saved OpenAI key");
    env[CODEX_CREDIT_ENV] = creditKey;
    return { env, args: [...args, "-c", sqliteHome, ...CODEX_CREDIT_ARGS] };
  }
  return { env, args: [...args,
    "-c", sqliteHome,
    "-c", "forced_login_method='chatgpt'",
    "-c", "model_provider='openai'",
  ] };
}
