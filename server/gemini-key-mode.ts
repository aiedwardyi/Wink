import { CREDENTIAL_TARGETS } from "../shared/credential-request.ts";
import type { SecretRequestCardData } from "./store.ts";

export type GeminiChatAuth = "login" | "key";

/** Gemini chat runs on the saved key only once the user picked it there: a key saved for voice never moves a sign-in onto it. */
export function geminiChatAuth(cfg: { gemini?: { chatAuth?: GeminiChatAuth } }): GeminiChatAuth {
  return cfg.gemini?.chatAuth === "key" ? "key" : "login";
}

/** A free-tier model: 3.1 Pro is not served on a free key. */
export const GEMINI_KEY_MODEL = "gemini-4-hydrogen-medium";

/** Leaves out 3.1 Pro and the non-Gemini models agy serves only to a Google login. */
export function geminiKeyRuns(model: string): boolean {
  return model.startsWith("gemini-") && !model.startsWith("gemini-3.1-pro");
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

const GEMINI_API = process.env.OMB_GEMINI_API || "https://generativelanguage.googleapis.com";

/** False only when Google refuses the key, so a pasted typo never replaces a working one; an outage leaves the save to go ahead. */
export async function geminiKeyAccepted(key: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${GEMINI_API}/v1beta/models?pageSize=1`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(20_000) });
    return ![400, 401, 403].includes(res.status);
  } catch {
    return true;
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
