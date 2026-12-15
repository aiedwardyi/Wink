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
}

export function canonicalAccountHome(home: string): string {
  const path = resolve(home);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export const claudeAuthSchema = z.object({
  loggedIn: z.boolean(), email: z.unknown().optional(), orgName: z.unknown().optional(), authMethod: z.string().optional(), configDirectory: z.string().optional(),
  orgId: z.unknown().optional(), subscriptionType: z.unknown().optional(), planTier: z.unknown().optional(),
});
type ClaudeStatus = z.infer<typeof claudeAuthSchema>;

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
    ...(signedIn && freeClaudePlan(status, account?.home ?? configDir) ? { reason: "inactive_subscription" as const } : {}),
    ...(account && signedIn && email ? { identity: createHash("sha256").update(email.toLowerCase()).digest("hex") } : {}),
  };
}

const SELECTOR = /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_|CODEX_|OPENAI_|AZURE_|AWS_|BEDROCK_|VERTEX_|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_|GOOGLE_GENAI_|CLOUD_ML_|CLAUDE_CONFIG_DIR$|CLAUDE_PROFILE$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|GROK_HOME$|GROK_AUTH|XAI_|OMB_|OGB_|ORBIT_|COMMS_)/;

export const claudeSkillDescriptionCap = z.int().positive();

export function accountLaunch(
  account: AccountContext | undefined,
  driver: string,
  args: string[],
  source: NodeJS.ProcessEnv,
  userSetup = false,
  creditKey?: string,
): { args: string[]; env: NodeJS.ProcessEnv } {
  if (!account) return { args, env: source };
  if (driver !== "claudeAgent" && driver !== "codex" && driver !== "grokAgent") throw new Error("Unsupported account engine");
  if (args.some((arg) => /^(?:--profile(?:=|$)|--with-api-key$|--api-key(?:=|$)|--oss$|--local-provider(?:=|$))/.test(arg) || (driver === "codex" && arg === "-p"))) throw new Error("Conflicting account launch selector");
  const env = { ...source };
  const grants = Object.keys(env).filter((key) => /^WINK_MCP_[A-Z0-9_]+$/.test(key));
  applyCredentialAllowlist(env, grants);
  for (const key of Object.keys(env)) if (SELECTOR.test(key.toUpperCase())) delete env[key];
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
