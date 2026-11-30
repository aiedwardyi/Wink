import { CREDENTIAL_TARGETS } from "../shared/credential-request.ts";
import type { SecretRequestCardData } from "./store.ts";

export type GeminiChatAuth = "login" | "key";

/** Gemini chat runs on the saved key only once the user picked it there: a key saved for voice never moves a sign-in onto it. */
export function geminiChatAuth(cfg: { gemini?: { chatAuth?: GeminiChatAuth } }): GeminiChatAuth {
  return cfg.gemini?.chatAuth === "key" ? "key" : "login";
}

/** A free-tier model: 3.1 Pro is not served on a free key. */
export const GEMINI_KEY_MODEL = "gemini-4-hydrogen-medium";

/** agy reads GEMINI_API_KEY only with this provider set, and --settings keeps it out of the user's own settings.json. */
export const GEMINI_KEY_SETTINGS = { modelProvider: "gemini" } as const;

export const GEMINI_KEY_ENV = "GEMINI_API_KEY";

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
