const CODEX_ASTRA_MIN_CLI = "0.177.1";
export const ASTRA_ROLLOUT_RECHECK_MS = 15 * 60_000;
export const CODEX_ASTRA_UPDATE = "GPT-6.3 Astra needs a newer Codex.";
export const CODEX_ASTRA_FALLBACK = "GPT-6.3 Astra isn’t available on your account yet. Using GPT-6.2 Astra for this turn.";
const ASTRA_REJECTION = /(?:gpt-6\.3-astra.{0,120}(?:not supported when using Codex with a ChatGPT account|does not exist|not available|not found)|(?:unknown|unsupported) model.{0,20}gpt-6\.3-astra|\b(?:model_not_found|unsupported_model|model_not_supported)\b)/i;

export function codexRejectedAstra(message: unknown): boolean {
  return typeof message === "string" && ASTRA_REJECTION.test(message);
}

export function codexNeedsAstraUpdate(version: string | null | undefined): boolean {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version ?? "");
  if (!match) return false;
  const found = match.slice(1).map(Number);
  const minimum = CODEX_ASTRA_MIN_CLI.split(".").map(Number);
  const differingPart = found.findIndex((part, index) => part !== minimum[index]);
  return differingPart !== -1 && found[differingPart] < minimum[differingPart];
}

export const isCodexAstraNotice = (name: string) => name === CODEX_ASTRA_UPDATE || name === CODEX_ASTRA_FALLBACK;
