import type { ModelSelection } from "../server/contracts.ts";

// Explicit, never an allowlist: unknown kinds keep their old behavior.
const RETIRED_ENGINE_KINDS = new Map([
  ["grok", "Grok (API)"], ["geminiAgent", "Gemini API"], ["kimiAgent", "Kimi"], ["droidAgent", "Droid"],
  ["cursorAgent", "Cursor"], ["qwenAgent", "Qwen"], ["hermesAgent", "Hermes"],
  ["openai-compat", "OpenAI-compatible (OpenRouter / Groq)"], ["piAgent", "pi"],
  ["minimax", "MiniMax (API)"], ["opencodeGo", "OpenCode"],
]);

export const RETIRED_MUSE_MODELS = ["muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor"] as const;

/** Never offered in pickers or the Model Index; bots saved on them still run or fall back. */
export const RETIRED_PICKER_MODEL_IDS: readonly string[] = ["claude-fable-5", "gpt-6.1-sol", "gpt-6-astra", "gemini-4-argon", "gemini-3.8-flash", ...RETIRED_MUSE_MODELS];

/** Gemini Flash ids dropped from the catalog; saved bots move to 3.8 Flash at the same effort. */
export const RETIRED_GEMINI_FLASH_IDS: readonly (readonly [from: string, to: string])[] = ["3.7", "3.6", "3.5"].flatMap((version) =>
  ["high", "medium", "low"].map((effort) => [`gemini-${version}-flash-${effort}`, `gemini-3.8-flash-${effort}`] as const),
);

export function isRetiredEngineKind(kind?: string): boolean {
  return kind !== undefined && RETIRED_ENGINE_KINDS.has(kind);
}

/** Runs only where a person picks it: an automatic or first choice never lands here. */
export function isHandPickedEngineKind(kind?: string): boolean {
  return kind === "glimmerAgent";
}

const SIGN_IN_ENGINES = new Set(["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"]);

export function hasEngineAccess(engine: { driverKind?: string; access?: string; authenticated?: boolean }): boolean {
  if (engine.access === "custom") return true;
  return SIGN_IN_ENGINES.has(engine.driverKind ?? "") ? engine.authenticated === true : engine.authenticated !== false;
}

export function retiredEngineLabel(kind: string): string | undefined {
  return RETIRED_ENGINE_KINDS.get(kind);
}

export function sameModelSelection(a: ModelSelection, b: ModelSelection): boolean {
  return (
    a.instanceId === b.instanceId &&
    a.model === b.model &&
    (a.mode ?? "pinned") === (b.mode ?? "pinned") &&
    a.effort === b.effort
  );
}
