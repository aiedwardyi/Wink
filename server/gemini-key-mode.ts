import { createHash } from "node:crypto";
import { CREDENTIAL_TARGETS } from "../shared/credential-request.ts";
import type { SecretRequestCardData } from "./store.ts";

export type GeminiChatAuth = "login" | "key";

/** Gemini chat runs on the saved key only once the user picked it there: a key saved for voice never moves a sign-in onto it. */
export function geminiChatAuth(cfg: { gemini?: { chatAuth?: GeminiChatAuth } }): GeminiChatAuth {
  return cfg.gemini?.chatAuth === "key" ? "key" : "login";
}

/** A free-tier model: 3.1 Pro is not served on a free key. */
export const GEMINI_KEY_MODEL = "gemini-4-hydrogen-medium";

const GEMINI_EFFORT_SUFFIX = /-(?:xhigh|high|medium|low)$/;
const keyModelBlocked = new Map<string, Set<string>>();

function geminiModelFamily(model: string): string {
  return model.trim().toLowerCase().replace(GEMINI_EFFORT_SUFFIX, "");
}

function keyFingerprint(apiKey: string | undefined): string | null {
  const trimmed = apiKey?.trim();
  return trimmed ? createHash("sha256").update(trimmed).digest("hex") : null;
}

export function geminiModelsMatch(requested: string, reported: string): boolean {
  const req = requested.trim().toLowerCase();
  const rep = reported.trim().toLowerCase();
  const family = geminiModelFamily(req);
  return Boolean(req && rep) && (req === rep || family === rep || family.startsWith(`${rep}-`) || rep.startsWith(`${family}-`));
}

/** Remember a model Google answered free-tier limit: 0 for on this key, never blocking the key-mode fallback itself. */
export function recordGeminiKeyModelUnavailable(apiKey: string | undefined, model: string): void {
  const fp = keyFingerprint(apiKey);
  const family = geminiModelFamily(model);
  if (!fp || !family || family === geminiModelFamily(GEMINI_KEY_MODEL)) return;
  let blocked = keyModelBlocked.get(fp);
  if (!blocked) {
    blocked = new Set();
    keyModelBlocked.set(fp, blocked);
  }
  blocked.add(family);
}

/** Leaves out 3.1 Pro, non-Gemini models agy serves only to a Google login, and models Google refused with limit: 0 on this key. */
export function geminiKeyRuns(model: string, apiKey?: string): boolean {
  if (!model.startsWith("gemini-") || model.startsWith("gemini-3.1-pro")) return false;
  const fp = keyFingerprint(apiKey);
  if (!fp) return true;
  const blocked = keyModelBlocked.get(fp);
  return !blocked || (!blocked.has(model.toLowerCase()) && !blocked.has(geminiModelFamily(model)));
}

/** The one chat line when a bot moves off a model the key can't run. */
export const GEMINI_KEY_MODEL_MOVED = "This model doesn't run on a Gemini API key, so this bot moved to Gemini 4 Hydrogen (Medium)";

/** agy reads GEMINI_API_KEY only with this provider set, and --settings keeps it out of the user's own settings.json. */
export const GEMINI_KEY_SETTINGS = { modelProvider: "gemini" } as const;

export const GEMINI_KEY_ENV = "GEMINI_API_KEY";

/** The chat line when Google refuses the saved key; the chat then asks for a new one. */
export const GEMINI_KEY_REJECTED = "Google did not accept the saved Gemini API key.";

const KEY_REFUSED = /\bAPI[_ ]key[_ ](?:not[_ ]valid|invalid|expired)\b|\bAPI_KEY_(?:INVALID|EXPIRED)\b|\breported as leaked\b/i;

export function isGeminiKeyRefusal(text: string): boolean {
  return KEY_REFUSED.test(text);
}

export type GeminiFreeTierQuota = {
  kind: "model_unavailable" | "daily" | "minute";
  model: string | null;
  resetsAt: number | null;
};

const FREE_TIER_MARK = /free[_ ]?tier/i;
const FREE_TIER_QUOTA_MARK = /generate_content_free_tier|quotaFailure|quota exceeded|exceeded your current quota/i;
const FREE_TIER_LIMIT_ZERO = /\b(?:limit|quotaValue)["']?\s*[:=]\s*["']?0(?![.\d])/i;
const FREE_TIER_DAILY = /\bper[ _-]?day\b|PerDay|\bdaily\b/i;
const FREE_TIER_MINUTE = /\bper[ _-]?minute\b|PerMinute/i;
const FREE_TIER_MODEL = /\bmodel["']?\s*[:=]\s*["']?(?:models\/)?(gemini-[a-z0-9._-]+)/i;
const RETRY_DELAY_STR = /\bretryDelay["']?\s*[:=]\s*["']?((?:\d+d)?(?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s|\d+d(?:\d+h)?(?:\d+m)?|\d+h(?:\d+m)?|\d+m)/i;
const RETRY_DELAY_OBJ = /\bretryDelay["']?\s*[:=]\s*\{[^}]*["']?seconds["']?\s*[:=]\s*["']?(\d+)/i;
const RETRY_IN_PROSE = /\bplease retry in\s+((?:\d+d)?(?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s|\d+d(?:\d+h)?(?:\d+m)?|\d+h(?:\d+m)?|\d+m)/i;
const DURATION_PARTS = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i;

function parseDurationMs(raw: string): number | null {
  const m = DURATION_PARTS.exec(raw.trim());
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return null;
  const ms =
    (Number(m[1] || 0) * 86_400 + Number(m[2] || 0) * 3_600 + Number(m[3] || 0) * 60 + Number(m[4] || 0)) * 1_000;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

function retryDelayMs(text: string): number | null {
  const fromRetryInfo = RETRY_DELAY_STR.exec(text)?.[1];
  if (fromRetryInfo) {
    const ms = parseDurationMs(fromRetryInfo);
    if (ms !== null) return ms;
  }
  const fromRetryObj = RETRY_DELAY_OBJ.exec(text)?.[1];
  if (fromRetryObj) {
    const seconds = Number(fromRetryObj);
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1_000);
  }
  const fromProse = RETRY_IN_PROSE.exec(text)?.[1];
  return fromProse ? parseDurationMs(fromProse) : null;
}

export function geminiFreeTierQuota(text: string, now = Date.now()): GeminiFreeTierQuota | null {
  if (!FREE_TIER_MARK.test(text) || !FREE_TIER_QUOTA_MARK.test(text)) return null;
  const model = FREE_TIER_MODEL.exec(text)?.[1] ?? null;
  const delay = retryDelayMs(text);
  const resetsAt = delay !== null ? now + delay : null;
  if (FREE_TIER_LIMIT_ZERO.test(text)) return { kind: "model_unavailable", model, resetsAt };
  if (FREE_TIER_DAILY.test(text)) return { kind: "daily", model, resetsAt };
  if (FREE_TIER_MINUTE.test(text)) return { kind: "minute", model, resetsAt };
  if (delay !== null && delay <= 5 * 60_000) return { kind: "minute", model, resetsAt };
  return { kind: "daily", model, resetsAt };
}

const GEMINI_API = process.env.OMB_GEMINI_API || "https://generativelanguage.googleapis.com";

/** True only when Google answers the key, so neither a typo nor an outage replaces a working one. */
export async function geminiKeyAccepted(key: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${GEMINI_API}/v1beta/models?pageSize=1`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(20_000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** A key saved with no Google sign-in on this PC runs chat on the key; a sign-in, or one that can't be confirmed, keeps its login. */
export async function savedKeyChatAuth(
  gemini: { apiKey?: string; chatAuth?: GeminiChatAuth } | undefined,
  signedIn: () => Promise<boolean | undefined>,
): Promise<"key" | undefined> {
  if (!gemini?.apiKey?.trim() || gemini.chatAuth) return undefined;
  return await signedIn() === false ? "key" : undefined;
}

/** The agy instance's driver config and env in key mode; login mode is left exactly as configured. */
export function geminiKeyInstance(
  cfg: { gemini?: { apiKey?: string; chatAuth?: GeminiChatAuth } },
  entry: { config?: unknown; environment?: Record<string, string> },
): { config?: unknown; environment?: Record<string, string> } {
  if (geminiChatAuth(cfg) !== "key") return entry;
  const key = cfg.gemini?.apiKey?.trim();
  const environment = { ...entry.environment };
  if (key) environment[GEMINI_KEY_ENV] = key;
  else delete environment[GEMINI_KEY_ENV];
  const config = entry.config && typeof entry.config === "object" ? entry.config : {};
  return { config: { ...config, auth: "key" }, environment };
}

/** The usage read has no account quota to show on a key: an instance env holds the key only in key mode. */
export function runsOnGeminiKey(environment: Record<string, string | undefined> | undefined): boolean {
  return Boolean(environment?.[GEMINI_KEY_ENV]);
}

export function geminiKeyCard(requestKey: string): SecretRequestCardData {
  const target = CREDENTIAL_TARGETS.geminiApiKey;
  return { target: "geminiApiKey", label: target.label, description: "", placeholder: target.placeholder, helpUrl: target.helpUrl, requestKey };
}
