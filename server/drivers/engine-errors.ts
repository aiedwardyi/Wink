import { codexPolicyRefusal } from "../../shared/safety-refusal.mjs";
import { redactSecretsInText } from "../redact.ts";

export const EXHAUSTED_TYPES = new Set(["quota_exceeded", "insufficient_quota", "usage_limit_reached", "usage_limit_exceeded", "usage_pool_exhausted", "credits_exhausted"]);
export const THROTTLE_TYPES = new Set(["rate_limit_exceeded", "rate_limit", "too_many_requests", "rate_limited", "429"]);

export class SignInRequired extends Error {}
export class PaymentRequired extends Error {}
export class PlanModelError extends Error {
  override name = "PlanModelError";
}

export const planModelLimit = { resetsAt: null, planModel: true } as const;

export const providerErrors = {
  edge: /\bcloudflare\b|\battention required!|\bjust a moment\b|\bcf-ray\b/i,
  throttle: /\b(?:429|rate.?limit|too many requests)\b/i,
  overloaded: /\boverloaded\b|\bcapacity\b/i,
  busy: /\b5\d{2}\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b/i,
};

export const AGY_SIGN_IN_UNFINISHED = "authentication failed or timed out";

// Whole diagnostics for versions that omit a more specific code. Only the named error channel can supply one.
const lines = {
  // Claude 2.1.351, 2.1.358 and Codex 0.178.0, failed subscription results.
  payment: new Set([
    "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)",
    "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members",
    "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead",
    "Claude Code can't use your Claude subscription, usually because your organization's payment is past due, its plan has ended, or you don't have a seat that includes Claude Code · Ask an owner of your organization to check the plan at https://claude.ai/admin-settings/billing and your seat at https://claude.ai/admin-settings/members · Or use an Anthropic API key instead",
    "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
  ]),
  // Claude 2.1.316, 2.1.328 and 2.1.358, failed JSON result.
  claudeOption: /^error: unknown option '(--safe-mode|--tools|--strict-mcp-config)'$/,
  claude: new Set([
    "Not logged in · Please run /login",
    "Authentication required",
    "Session expired. Please run /login to sign in again.",
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
    "Failed to authenticate: this login reached its time limit · Sign in again to continue",
    "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
    "Login expired · Please run /login",
    "OAuth token revoked · Please run /login",
    "Login reached its time limit · Please run /login",
    "OAuth refresh token is no longer valid; run /login to re-authenticate",
    "Your Claude session has expired. Sign in again to continue (claude auth login).",
  ]),
  claudeOrg: /^Failed to authenticate: your claude\.ai login expired\. Claude Code tried [^\r\n]+ instead, but it doesn't have enough credit\. Run `claude auth login` to sign in again, or add funds: https:\/\/platform\.claude\.com\/settings\/billing$/,
  claudeHttp: /^Failed to authenticate\. API Error: 401 (\{.+\})$/,
  claudeLimit: /^(?:API Error: )?You['’]ve hit your (?:(?:usage|session|weekly) )?limit(?: · resets [\dA-Za-z,: ]+(?: \([\w/+.-]+\))?(?: \(error type rate_limit, HTTP 429\))?|\. Send Continue after it resets\.)?$/,
  claudeModel: /^You['’]ve reached your (?:Opus|Sonnet|Haiku|Fable|Mythos) limit(?:\. Switch to another model, or manage usage credits at https:\/\/claude\.ai\/settings\/usage\?from=cc_cli_limit_message, to continue\.)?$/,
  // Codex 0.180.0, RPC error.message without codexErrorInfo.
  codex: new Set([
    "unexpected status 401 Unauthorized",
    "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header",
  ]),
  codexLimit: /^You(?:['’]ve| have) hit your usage limit(?:\. (?:Visit https:\/\/chatgpt\.com\/codex\/settings\/usage to purchase more credits or |Upgrade to Pro \(https:\/\/openai\.com\/chatgpt\/pricing\) or )?[Tt]ry again (?:later|(?:at|in) [\w ,:]+)\.)?$/,
  codexModel: /^You['’]ve hit your (?:GPT-[\w.-]+|Astra) limit\.?$/,
  // Grok 1.0.116, failed --output-format json command on stderr.
  grokPrefix: /^Error: /,
  grokOption: /^error: unexpected argument '--(?:tools|disallowed-tools)' found$/,
  Grok: new Set([
    "Error: Not signed in. To authenticate without a browser, run:\n  grok login --device-code",
    "Error: Session expired. Run `grok login` to re-authenticate.",
    "Error: Authentication failed. Run `grok login`, set XAI_API_KEY, or add api_key to ~/.grok/config.toml.",
    "Not logged in. Run `grok login`.",
    "Token expired. Run `grok login` to re-authenticate.",
    "HTTP 401 Unauthorized: session expired",
  ]),
  // Muse 1.5.5-R11585.1, failed exec --json on stderr.
  Muse: new Set([
    "run ended with Failed: your API key from META_API_KEY was rejected \u2014 update or unset it",
    "run ended with Failed: your saved API key was rejected \u2014 run `muse login` or add a new key",
    "run ended with Failed: still unauthorized after a token refresh; run `muse login` again",
    "missing meta credentials: run `muse login` or set META_API_KEY",
  ]),
  // Antigravity 1.3.0 ACP and 1.5.12 /usage, stderr on exit 2 and 1 respectively.
  agyNoAcp: 'Error: unexpected argument "acp".\nPrompts are read only from -p/--print, -i/--prompt-interactive, or stdin, so this argument would have been ignored.',
  agyNoPlan: /^Error: authentication required\. Run 'agy(?:\.exe)?' to log in\.\nerror: authentication failed or timed out$/,
  // Antigravity 1.5.10 (recorded), 1.5.29 and 1.6.4, result.error on status ERROR.
  agyDenied: /^PERMISSION_DENIED \(code 403\): /,
  agyPrefix: /^(?:agent executor error: generating and executing: |API error \(attempt \d+\): )/,
  agyRpc: /^([A-Z_]+) \(code (\d{3})\)(?:: (.*))?$/,
  agyApi: /^Error (\d{3}), Message: (.*), Status: ([A-Z_]+), Details: (.*)$/,
  agyQuotaFailure: /(?:^|\[| )map\[@type:type\.googleapis\.com\/google\.rpc\.QuotaFailure[ \]]/,
  agySignedOut: new Set([
    "Authentication expired. Please log back in.", "authentication expired; please sign in again",
    "You are not logged into Antigravity.", "HTTP 401", "Unauthorized (code 401)",
    "Request failed with status 401: UNAUTHENTICATED", "UNAUTHENTICATED", "UNAUTHENTICATED: Request had invalid authentication credentials",
  ]),
  agyRefused: new Set([
    "This account is not eligible for Antigravity.", "Your account is not eligible for this service.",
    "Verification required. Please complete verification in your browser to continue.", "Verify your account to continue.",
    "Account ineligible: Verify your account to continue.", "Eligibility check failed: account ineligible. Please log out (/logout) and log back in (/login).",
    "PERMISSION_DENIED", "HTTP 403",
  ]),
  agyVerify: /^This account is not eligible for Antigravity\. Please verify your account in your browser to continue: https:\/\/\S+$/,
  agyDisabled: /^Agent Platform API has not been used in project [\w.-]+ before or it is disabled\.(?: Enable it by visiting https:\/\/console\.developers\.google\.com\/apis\/api\/aiplatform\.googleapis\.com\/overview\?project=[\w.-]+ then retry\. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry\.)?$/,
  agyModel: /^Permission 'aiplatform\.endpoints\.predict' denied on resource '[\w./-]+\/models\/[\w.-]+' \(or it may not exist\)\.$/,
  agyPlan: /^(?:You have exhausted your quota on this model\.|You've reached your (?:Gemini [\w. -]+ )?quota limit\.(?: Resets in (?:\d+ (?:hours?|minutes?|seconds?|days?)|(?:\d+[dhms])+)\.)?)$/,
  agyIndividual: /^Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in (?:\d+[dhms])+\.)?$/,
  agyQuota: /^Quota exceeded for quota metric (?:'[^'\n]+'|Generate requests)\.$/,
  agyTimeout: /^request failed: stream idle timeout \([\dhms.]+\): context deadline exceeded$/,
  agyBusy: new Set([
    "429", "429 rate limit exceeded; try again later", "Resource exhausted (429)",
    "Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.",
    "https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429",
  ]),
  agyUnavailable: new Set(["503", "503: Please try again later.", "https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-503"]),
  agyKey: new Set(["API key not valid. Please pass a valid API key.", "API key not valid.", "API_KEY_INVALID", "API_KEY_EXPIRED"]),
  agySignature: "Corrupted thought signature.",
  agyBilling: "billing account required. Please try again later.",
  // Muse 1.4, MSP modelError before quota.limitKind.
  musePlanPrefix: /^(?:run ended with Failed: |API error 403 \[request_id=[\w-]+\]: )/,
  musePlanSuffix: / \(permission_error\)$/,
  museQuota: /^API error 429 \[request_id=[\w-]+\]: Subscription quota exhausted\.(?: Your usage window resets at ([\dT:.\-]+Z)\.)? \(rate_limit_error\)$/,
};

export function agyMissingAcp(exit: number | null, stderr: string): boolean {
  return engineFailure("gemini", { source: "exit", code: exit, command: "acp", stderr }) === "no-acp";
}

export function agyNoPlan(exit: unknown, stderr: string, version?: CliBuild): boolean {
  return engineFailure("gemini", { source: "exit", code: exit, command: "usage", stderr }, version) === "no-plan";
}

function geminiDiagnostic(line: string) {
  const raw = line.trim().replace(lines.agyPrefix, "");
  const rpc = lines.agyRpc.exec(raw);
  const api = lines.agyApi.exec(raw);
  const code = rpc?.[2] ?? api?.[1];
  const status = rpc?.[1] ?? api?.[3];
  const detail = rpc?.[3] ?? api?.[2] ?? raw;
  if (code === "401" && status === "UNAUTHENTICATED") return "signed-out";
  if (code === "403" && status === "PERMISSION_DENIED") return "refused";
  if (code === "503" && status === "UNAVAILABLE") return "server_error";
  if (code === "429" && status === "RESOURCE_EXHAUSTED") {
    if (lines.agyQuota.test(detail) || detail === lines.agyBilling || (api && lines.agyQuotaFailure.test(api[4]))) return "quota";
    return "exhausted";
  }
  if (code === "400" && status === "INVALID_ARGUMENT") {
    if (lines.agyKey.has(detail)) return "key";
    if (detail === lines.agySignature) return "signature";
    return "invalid-argument";
  }
  if (code) return null;
  if (lines.agySignedOut.has(raw)) return "signed-out";
  if (raw === AGY_SIGN_IN_UNFINISHED) return "sign-in";
  if (lines.agyRefused.has(raw) || lines.agyVerify.test(raw) || lines.agyDisabled.test(raw)) return "refused";
  if (lines.agyModel.test(raw)) return "model";
  if (lines.agyIndividual.test(raw)) return "individual";
  if (lines.agyPlan.test(raw)) return "plan";
  if (lines.agyBusy.has(raw)) return "rate_limited";
  if (lines.agyUnavailable.has(raw)) return "server_error";
  if (lines.agyTimeout.test(raw)) return "transient";
  return undefined;
}

function geminiModelLine(line: string) {
  return line.replace(lines.agyPrefix, "").replace(lines.agyDenied, "");
}

export function geminiModelDenied(line: string) {
  return lines.agyModel.test(geminiModelLine(line.trim()));
}

export function agyFailure(line: string) {
  const reason = geminiDiagnostic(line);
  return reason === "exhausted" ? "rate_limited" : reason === "invalid-argument" ? null : reason ?? null;
}

export function limitLine(provider: "claude" | "codex", line: string) {
  if (provider === "claude") return lines.claudeModel.test(line) ? "model" : lines.claudeLimit.test(line) ? "plan" : null;
  return lines.codexModel.test(line) ? "model" : lines.codexLimit.test(line) ? "plan" : null;
}

export function isPaymentDue(message: string): boolean {
  return lines.payment.has(message.trim()) || message.trim() === "Your Pro trial has expired.";
}

export function unsupportedClaudeOption(stderr: string) {
  return lines.claudeOption.exec(stderr.trim())?.[1] ?? old.claudeOption.exec(stderr)?.[1];
}

export function isSignOut(line: unknown): boolean {
  if (typeof line !== "string") return false;
  if (lines.claude.has(line) || lines.claudeOrg.test(line)) return true;
  const body = lines.claudeHttp.exec(line)?.[1];
  if (!body) return false;
  try { return JSON.parse(body)?.error?.type === "authentication_error"; } catch { return false; }
}

export function claudeSignedOut(result: unknown, assistant?: unknown, version?: string): boolean {
  return engineFailure("claude", { source: "result", result, assistant }, version) === "signed-out";
}

export function codexSignedOut(error: unknown, version?: string): boolean {
  return engineFailure("codex", { source: "rpc", error }, version) === "signed-out";
}

export function museLimit(error: unknown, reason?: FailureReason | null): { resetsAt: number | null } | null {
  if (!error || typeof error !== "object") return null;
  if ("quota" in error && error.quota && typeof error.quota === "object" && "limitKind" in error.quota) {
    const at = "resetsAtMs" in error.quota ? error.quota.resetsAtMs : undefined;
    return error.quota.limitKind === "tierLimit" ? { resetsAt: typeof at === "number" ? at : null } : null;
  }
  if (!("message" in error) || typeof error.message !== "string") return null;
  const match = lines.museQuota.exec(error.message);
  if (!match && reason !== "limit") return null;
  const reset = match?.[1] ?? old.museReset.exec(error.message)?.[1];
  const at = Date.parse(reset ?? "");
  return { resetsAt: Number.isFinite(at) ? at : null };
}

export type Engine = "claude" | "codex" | "gemini" | "grok" | "muse";
export type FailureReason = "signed-out" | "sign-in" | "refused" | "safety" | "payment" | "limit" | "model-limit" | "plan-model"
  | "server_error" | "rate_limited" | "overloaded" | "transient" | "plan" | "individual" | "quota"
  | "key" | "signature" | "model" | "no-plan" | "no-acp" | "option";

type Failure =
  | { source: "result"; result: unknown; assistant?: unknown }
  | { source: "rpc"; error: unknown }
  | { source: "turn"; status: unknown; error: unknown }
  | { source: "exit"; code: unknown; stderr: string; command?: "acp" | "usage" | "quick" };

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
export const resetKeys = ["resetsAt", "resets_at", "resetAt", "reset_at"];
const namesReset = (frame: unknown) => record(frame) && resetKeys.some((key) => Number(frame[key]) > 0);

/** The words of a Claude assistant frame, block by block. */
export function assistantTexts(frame: unknown): string[] {
  const content = record(frame) && frame.type === "assistant" && record(frame.message) && Array.isArray(frame.message.content) ? frame.message.content : [];
  return content.flatMap((block: unknown) => record(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []);
}

const planLine = /^(?:This model|(?:The )?model ['"]?[\w.-]+['"]?) (?:is not (?:available|included|supported) (?:on|in|for|with) your (?:current )?(?:plan|subscription)|requires (?:a )?(?:paid |higher )?subscription)\.?$/i;
const planDiagnostics = {
  claude: (line) => planLine.test(line) || /^Your (?:current )?plan does not include access to (?:Claude )?[\w. -]+\.$/.test(line),
  codex: (line) => /^The '[\w.-]+' model is not supported when using Codex with a ChatGPT account\.?$/.test(line) || planLine.test(line),
  gemini: (line) => planLine.test(geminiModelLine(line)),
  grok: (line) => planLine.test(line.replace(lines.grokPrefix, "")),
  muse: (line) => line === "model_not_found" || planLine.test(line.replace(lines.musePlanPrefix, "").replace(lines.musePlanSuffix, "")),
} satisfies Record<Engine, (line: string) => boolean>;

const geminiFilters = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT"]);
const LOG_PREFIX = "[engine-error] ";
const reported = new Set<string>();
export type CliBuild = string | null | (() => Promise<string | null | undefined>);

function report(engine: Engine, version: CliBuild | undefined, diagnostic: string) {
  const sentence = redactSecretsInText(diagnostic).replace(/[^\s@]+@[^\s@]+/g, "[email]").replace(/(https?:\/\/[^?\s]+)\?[^\s]+/g, "$1");
  const key = JSON.stringify([engine, sentence]);
  if (reported.has(key)) return;
  reported.add(key);
  const log = (value?: string | null) => {
    const build = value?.match(/\d+\.\d+(?:\.\d+)*(?:-[\w.]+)?/)?.[0] ?? "unknown";
    console.warn(LOG_PREFIX + JSON.stringify({ engine, version: build, sentence }));
  };
  if (typeof version === "function") void version().then(log, () => log());
  else log(version);
}

// The login helper exits after each attempt. Only the server knows which notices have already been logged.
export function relayAgyDiagnostic(line: string, version: CliBuild): boolean {
  if (!line.startsWith(LOG_PREFIX)) return false;
  let entry: unknown;
  try { entry = JSON.parse(line.slice(LOG_PREFIX.length)); } catch { return false; }
  if (!record(entry) || entry.engine !== "gemini" || typeof entry.sentence !== "string") return false;
  report("gemini", version, entry.sentence);
  return true;
}

export function codexErrorInfo(failure: unknown) {
  if (!record(failure)) return;
  const data = record(failure.data) ? failure.data : {};
  const info = failure.codexErrorInfo ?? failure.codex_error_info ?? data.codexErrorInfo ?? data.codex_error_info;
  return info === "other" ? undefined : info;
}

// Missing or generic transport codes leave the provider's diagnostic in charge. A specific negative code is final.
function typed(engine: Engine, failure: Record<string, unknown>, assistant?: unknown): FailureReason | null | undefined {
  const data = record(failure.data) ? failure.data : {};
  const inner = record(data.error) ? data.error : {};
  if (engine === "claude") {
    const status = failure.api_error_status;
    if (status === 401) return "signed-out";
    if (status === 402) return "payment";
    if (status === 529) return "overloaded";
    if (status === 403 && typeof failure.result === "string") {
      if (isPaymentDue(failure.result)) return "payment";
      if (planDiagnostics.claude(failure.result.trim())) return "plan-model";
    }
    if (typeof status === "number" && status >= 500) return "server_error";
    if (status != null && status !== 429) return null;
    const api = record(assistant) && !assistant.parent_tool_use_id &&
      (assistant.is_api_error_message === true || assistant.error === "rate_limit" || assistant.error === "usage_limit_reached") ? assistant.error : undefined;
    const kind = failure.api_error ?? failure.api_error_type ?? api;
    if (kind === "usage_limit_reached" || kind === "usage_limit_exceeded") return "limit";
    // A short throttle on a plan with room has this kind too. Only the plan's own line or its reset makes it a limit.
    if (kind === "rate_limit" || kind === "rate_limit_error") return [failure, assistant].some(namesReset) ? "limit" : "rate_limited";
    if (status === 429) return "rate_limited";
    if (kind === "authentication_error" || kind === "no_credential" || kind === "authentication_failed") return "signed-out";
    if (kind === "overloaded_error") return "overloaded";
    if (kind === "server_error") return "server_error";
    if (kind != null && kind !== "api_error" && kind !== "unknown") return null;
  }
  if (engine === "codex") {
    const info = codexErrorInfo(failure);
    if (codexPolicyRefusal(info)) return "safety";
    if (info === "unauthorized" || (record(info) && "unauthorized" in info)) return "signed-out";
    if (info === "usageLimitExceeded" || (record(info) && "usageLimitExceeded" in info)) return "limit";
    const message = inner.message ?? failure.message;
    const status = record(info) && record(info.httpConnectionFailed) ? info.httpConnectionFailed.httpStatusCode : undefined;
    if (status === 402) return "payment";
    if (info === "badRequest" && typeof message === "string" && isPaymentDue(message)) return "payment";
    const absent = info === "modelNotFound" || info === "model_not_found" || (record(info) && ("modelNotFound" in info || "model_not_found" in info));
    if (absent || (info == null && (failure.code === "model_not_found" || failure.code === "usage_not_included"))) return "plan-model";
    if (info === "badRequest" || status === 400 || status === 403) {
      return typeof message === "string" && planDiagnostics.codex(message.trim()) ? "plan-model" : null;
    }
    if (info === "serverOverloaded") return "overloaded";
    if (info === "internalServerError") return "server_error";
    if (status === 401) return "signed-out";
    if (status === 429) return "rate_limited";
    if (typeof status === "number" && status >= 500) return "server_error";
    if (info != null) return null;
  }
  if (engine === "muse") {
    if (failure.kind === "authRequired") return "signed-out";
    if (record(failure.quota) && failure.quota.limitKind != null) return failure.quota.limitKind === "tierLimit" ? "limit" : null;
    if (failure.kind != null && failure.kind !== "modelError") return null;
  }
  const code = failure.code;
  if ([-32700, -32600, -32601, -32602].includes(Number(code))) return null;
  const kind = inner.type ?? inner.code ?? data.code ?? (engine === "claude" ? undefined : failure.type) ?? code;
  if (kind === "model_not_in_plan" || kind === "model_not_in_subscription") return "plan-model";
  if (kind === "UsageLimitReached" || kind === "usageLimitExceeded") return "limit";
  if (kind == null || kind === -32603 || kind === "-32603" || kind === -32000) return;
  if (kind === 401 || kind === "401" || kind === "unauthorized" || kind === "invalid_credentials") return "signed-out";
  if (kind === 503 || kind === 502) return "server_error";
  if (kind === 529 || kind === "overloaded") return "overloaded";
  if (kind === 402 || kind === "payment_required") return "payment";
  if (kind === 429 || kind === "429") return engine === "gemini" ? "rate_limited" : "limit";
  if (typeof kind === "string" && (EXHAUSTED_TYPES.has(kind) || THROTTLE_TYPES.has(kind))) return "limit";
  return null;
}

function exact(engine: Engine, line: string): FailureReason | undefined {
  if (engine === "claude" || engine === "codex") {
    if (isPaymentDue(line)) return "payment";
    if (engine === "claude" ? isSignOut(line) : lines.codex.has(line)) return "signed-out";
    const limit = limitLine(engine, line);
    if (limit) return limit === "model" ? "model-limit" : "limit";
  }
  if (engine === "grok" && lines.Grok.has(line)) return "signed-out";
  if (engine === "muse") {
    if (lines.Muse.has(line)) return "signed-out";
    if (line === "subscription_quota_exceeded" || museLimit({ message: line })) return "limit";
  }
  return undefined;
}

// Only failed provider diagnostics reach these older formats. Keep arbitrary payloads and quoted file errors out.
const foreign = [
  /(?:^|\s)(?:file(?:name)?|path|tool(?:[_ -](?:call|result|output))?|stdout|user|human|assistant|prompt|input|output|quoted|quote|hook|shell|command|reply|answer|(?:assistant|bot) response)\s*(?:[:=]|(?:error|said|says|wrote|contains|returned|failed|refused)\b)/i,
  /\b(?:cannot|could not|failed to|unable to) (?:open|read|write|load|access)\b|\b(?:ENOENT|EACCES|EPERM|ENOTDIR)\b/i,
  /(?:[a-z]:\\|\/(?:home|users|tmp|var|mnt)\/)|\.(?:txt|md|log|json|csv|ts|js|py|pdf|png|docx?)\b/i,
];
const old = {
  signedOut: /\bstatus\s*:?\s*401\b|\bHTTP(?:\/[\d.]+)?\s+401\b|\b401\s+unauthorized\b|\bmissing bearer\b|(?<!\bproxy[\s-])\bauthentication required\b|\bnot (?:logged|signed) in\b|\bAPI Error:\s*401\s*\{[^\n]*"type"\s*:\s*"authentication_error"|\bOAuth session expired\b|\blogin (?:has )?expired\b|\blogin reached its time limit\b|\bOAuth token (?:has been )?revoked\b|\bClaude session has expired\b|\brun \/login\b|\bunauthori[sz]ed\s*\(code\s*401\)|\bstill unauthorized after a token refresh\b|\bAPI key\b[^\n]{0,40}\bwas rejected\b|\brun .?(?:muse|grok) login\b/i,
  payment: /Claude Code can't use your Claude subscription, usually because (?:your organization's payment is past due, its plan has ended|(?:your plan has ended or )?a payment is past due)|To use Codex with your ChatGPT plan, upgrade to Plus|\bpayment (?:is )?past due\b|\bsubscription (?:is )?unpaid\b/i,
  excluded: /invalid.?api.?key|not logged in|authentication|unauthorized|billing|insufficient.?quota|out of credits|credits exhausted|overloaded|capacity unavailable|codex with your chatgpt plan|spend cap/i,
  limit: /(?:usage|weekly|session|daily|\d+[- ]hour) limit (?:reached|exceeded)|(?:you(?:'ve| have)? (?:hit|reached)|you(?:'re| are) (?:at|out of)) your (?:(?:usage|session|weekly|daily|\d+[- ]hour) )?limit\b/i,
  model: /(?:you(?:'ve| have)? (?:hit|reached)|you(?:'re| are) (?:at|out of)) your (?!(?:usage|session|weekly|daily) )[a-z][\w.-]* limit\b/i,
  museReset: /\bresets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i,
  spent: /usage limit|out of credits|(?:credits?|quotas?) (?:exhausted|exceeded|reached|used up)|(?:exhausted|exceeded|reached|used up|ran out of) (?:your )?[^"]{0,24}(?:quota|credits?)/i,
  throttle: /\b429\b|rate[_ -]?limit|too many requests/i,
  agyRefused: /\b(?:in)?eligib(?:le|ility)\b|\bverify your (?:account|identity)\b|\bverification\b[^.\n]{0,40}\b(?:required|browser)\b|\bterms of service\b|\bappeal\b|\bforbidden\b|(?<![\w-])403(?![\w-])|permission_denied|permission denied|has not been used in project|\bapi\b[^.\n]{0,120}\bdisabled\b/i,
  agyAuth: /unauthorized|unauthenticated|(?<![\w-])401(?![\w-])|not logged in|\bsign[\s-]?in\b|\blog back in\b|authentication (?:failed|required|expired)/i,
  agyExpired: /\b(?:authentication expired|not logged into Antigravity)\b|^(?:(?:Gemini|Antigravity) )?(?:session (?:has )?expired|token (?:has been )?revoked)\b/i,
  agyOther: /\brate[\s-]?limit\b|(?<![\w-])429(?![\w-])|\berror-code-(?:429|5\d\d)\b|\btoo many requests\b|resource[ _]exhausted|quota exceeded|exceeded[^.\n]{0,40}\bquota\b|(?<![\w-])5\d\d(?![\w-])|\b5xx\b/i,
  agyPlan: /\bYou(?:'ve reached your (?:.+ )?quota limit| have exhausted your quota on this model)\b/i,
  agyBusy: /\b(?:resource[ _]exhausted|unavailable|overloaded|try again later|error-code-(?:429|503))\b|(?<![\w-])(?:429|503)(?![\w-])/i,
  agyBilling: /\b(?:quota|upgrade|billing)\b|\b(?:usage|weekly|daily|monthly|plan|spending)\s+limits?\b/i,
  agyKey: /\bAPI[_ ]key[_ ](?:not[_ ]valid|invalid|expired)\b|\bAPI_KEY_(?:INVALID|EXPIRED)\b|\breported as leaked\b/i,
  agyModel: /\bpermission\b[^\n]{0,80}\bdenied\b[^\n]{0,200}\bmodels\/|\bmodels\/[^\n]{0,200}\b(?:permission[_ ]denied|not[_ ]found|(?:may|does) not exist)\b/i,
  agySignature: /\bthought[_ ]signature\b/i,
  agyTimeout: /\b(?:watchdog timeout|timed out|time-out|timeout)\b/i,
  claudeOption: /unknown option '(--safe-mode|--tools|--strict-mcp-config)'/,
};

function wording(engine: Engine, diagnostic: string, failure: Failure, code?: FailureReason): FailureReason | null {
  const s = diagnostic.replace(/[‘’]/g, "'").replace(/[\u2010-\u2015]/g, "-").replace(/\s+/g, " ");
  if (failure.source === "exit") {
    if (failure.command === "acp") return /unexpected argument "acp"/.test(s) ? "no-acp" : null;
    if (failure.command === "usage") return /authentication required/i.test(s) ? "no-plan" : null;
    if (engine === "claude" && old.claudeOption.test(s)) return "option";
    if (engine === "grok" && failure.command === "quick" && /unexpected argument/.test(s)) return "option";
  }
  if (old.payment.test(s)) return "payment";
  if (engine === "gemini") {
    if (old.agyKey.test(s)) return "key";
    if (old.agySignature.test(s)) return "signature";
    if (old.agyModel.test(s)) return "model";
    if (!old.agyOther.test(s)) {
      if (old.agyRefused.test(s)) return "refused";
      if (!old.agyTimeout.test(s) && !/\b(?:409|conflict|already in progress)\b/i.test(s) && (old.signedOut.test(s) || old.agyExpired.test(s))) return "signed-out";
      if (old.agyAuth.test(s)) return "sign-in";
    }
    if (/\bquota reached\b/i.test(s)) return "individual";
    if (old.agyPlan.test(s) || old.limit.test(s)) return "plan";
    if (/\bquota exceeded\b|\bbilling account required\b/i.test(s)) return "quota";
    if (old.agyBusy.test(s) && !old.agyBilling.test(s)) {
      if (old.throttle.test(s) || /resource[ _]exhausted/i.test(s)) return "rate_limited";
      if (providerErrors.busy.test(s) || providerErrors.overloaded.test(s)) return "server_error";
    }
    if (old.agyOther.test(s) || old.agyTimeout.test(s)) return "transient";
    return null;
  }
  if (providerErrors.edge.test(s)) return "server_error";
  if (old.signedOut.test(s)) return "signed-out";
  if (engine === "grok" || engine === "muse") {
    if (old.spent.test(s) || old.throttle.test(s) || old.limit.test(s)) return "limit";
  } else if (!old.excluded.test(s)) {
    const model = engine === "claude" || (code === "limit" && /\b(?:gpt-[\w.-]+|astra) limit\b/i.test(s));
    if (model && old.model.test(s)) return "model-limit";
    if (old.limit.test(s)) return "limit";
  }
  if (providerErrors.overloaded.test(s) || /\boverloaded_error\b/i.test(s)) return "overloaded";
  if (providerErrors.busy.test(s)) return "server_error";
  if (old.throttle.test(s) || providerErrors.throttle.test(s)) return "rate_limited";
  return null;
}

export function engineFailure(engine: Engine, failure: Failure, version?: CliBuild): FailureReason | null {
  let diagnostic: unknown;
  let code: FailureReason | null | undefined;
  if (failure.source === "exit") {
    if (typeof failure.code !== "number" || failure.code <= 0) return null;
    const stderr = failure.stderr.trim().replaceAll("\r\n", "\n");
    if (failure.command === "acp") {
      if (failure.code !== 2) return null;
      if (stderr === lines.agyNoAcp) return "no-acp";
    } else if (failure.command === "usage") {
      if (failure.code === 2) return "no-plan";
      if (failure.code !== 1) return null;
      if (lines.agyNoPlan.test(stderr)) return "no-plan";
    } else if (engine === "claude" && lines.claudeOption.test(stderr)) return "option";
    else if (engine === "grok" && failure.command === "quick" && lines.grokOption.test(stderr)) return "option";
    diagnostic = stderr;
  } else if (failure.source === "result") {
    const result = failure.result;
    if (!record(result) || result.parent_tool_use_id || result.tool_use_id) return null;
    if (engine === "claude" && (result.type == null || result.type === "result") && (result.stop_reason ?? result.terminal_reason) === "refusal") return "safety";
    if (engine === "gemini") {
      const finish = result.finished_reason ?? result.finishReason ?? result.finish_reason;
      if (typeof finish === "string" && geminiFilters.has(finish.toUpperCase().replace(/^FINISH_REASON_/, ""))) return "safety";
      if (record(result.promptFeedback) && typeof result.promptFeedback.blockReason === "string" && geminiFilters.has(result.promptFeedback.blockReason)) return "safety";
    }
    if (engine === "claude" && result.is_error === true && (result.type == null || result.type === "result")) {
      code = typed(engine, result, failure.assistant);
      diagnostic = result.result;
      if (code === "rate_limited" && !(typeof diagnostic === "string" && diagnostic.trim())) diagnostic = assistantTexts(failure.assistant).join("");
    } else if (engine === "gemini" && result.status === "ERROR") {
      diagnostic = result.error;
    } else return null;
  } else {
    if (failure.source === "turn" && failure.status !== "failed") return null;
    const error = failure.error;
    if (!record(error)) return null;
    code = typed(engine, error);
    const data = record(error.data) ? error.data : {};
    const inner = record(data.error) ? data.error : {};
    diagnostic = inner.message ?? error.message;
  }

  // A limit code alone does not distinguish a model cap or a required upgrade.
  const broad = (code === "limit" || code === "rate_limited") && (engine === "claude" || engine === "codex");
  if (code !== undefined && !broad) return code;
  if (typeof diagnostic !== "string" || !diagnostic.trim()) return code ?? null;
  const line = diagnostic.trim().replaceAll("\r\n", "\n");
  if (!broad && planDiagnostics[engine](line)) return "plan-model";
  const known = engine === "gemini" ? geminiDiagnostic(line) : exact(engine, line);
  const compatible = (reason: FailureReason | null) => {
    if (broad) return reason === "limit" || reason === "model-limit" || (code === "limit" && engine === "codex" && reason === "payment");
    if (known === "invalid-argument") return reason === "key" || reason === "signature";
    if (known === "exhausted") return reason === "individual" || reason === "plan" || reason === "quota";
    return true;
  };
  if (known !== undefined && known !== "invalid-argument" && known !== "exhausted") {
    return compatible(known) ? known : code ?? null;
  }
  const fallback = foreign.some((pattern) => pattern.test(line)) ? null : wording(engine, line, failure, code ?? undefined);
  if (fallback && compatible(fallback)) {
    report(engine, version, line);
    return fallback;
  }
  return known === "exhausted" ? "rate_limited" : code ?? null;
}
