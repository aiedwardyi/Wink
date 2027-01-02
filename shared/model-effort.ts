import type { EffortLevel } from "../server/contracts.ts";
import { CODEX_ASTRA } from "./replaced-models.ts";

export const CODEX_ASTRA_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly EffortLevel[];

export const isGrok5 = (id: string) => id === "grok-5" || id === "grok-5-beta";
export const GROK_5_EFFORTS = ["low", "medium", "high", "max"] as const;

export function currentModelEffort<T extends string | undefined>(driverKind: string | undefined, effort: T): T | "max" {
  return driverKind === "codex" && (effort === "ultra" || effort === "persistent") ? "max" : effort;
}

const DEFAULTS = new Map<string, EffortLevel>([
  ["claudeAgent:claude-fable-5-2", "high"],
  ["claudeAgent:claude-fable-5-1", "high"],
  ["claudeAgent:claude-fable-5", "high"],
  ["claudeAgent:claude-opus-5-6", "high"],
  ["claudeAgent:claude-sonnet-5-6", "high"],
  ["claudeAgent:claude-haiku-5-5", "high"],
  ["codex:gpt-6.2-astra", "low"],
  [`codex:${CODEX_ASTRA.id}`, "low"],
  ["codex:gpt-6.2-sol", "low"],
  ["codex:gpt-6.1-terra", "medium"],
  ["codex:gpt-6-luna", "medium"],
  ["grokAgent:grok-4.7", "high"],
  ["grokAgent:grok-4.6", "high"],
  ["grokAgent:grok-4.5", "high"],
]);

export function defaultModelEffort(driverKind: string, model: string, levels: readonly string[] = []): EffortLevel | undefined {
  const effort = driverKind === "grokAgent" && isGrok5(model) ? "medium" : DEFAULTS.get(`${driverKind}:${model}`);
  return effort && levels.includes(effort) ? effort : undefined;
}

/** Grok xhigh is model-gated (LIVE-verified CLI 1.0.41): the 4.6 and 4.7
 * families take low–xhigh; 4.5 takes low–high and rejects xhigh/max. Anything
 * else (custom slugs included) never gets xhigh. */
export function grokModelTakesXhigh(model: string): boolean {
  const id = model.toLowerCase();
  return id.startsWith("grok-4.6") || id.startsWith("grok-4.7");
}

/** Model-aware effort gate. Instance capability lists are per-engine, but
 * Grok's xhigh is per-model, so an engine-level include is not enough. */
export function isEffortOffered(
  driverKind: string,
  model: string,
  effort: EffortLevel,
  levels: readonly EffortLevel[] = [],
): boolean {
  if (driverKind === "grokAgent" && isGrok5(model)) {
    return GROK_5_EFFORTS.some(level => level === effort) && (levels.includes(effort) || (effort === "max" && levels.includes("xhigh")));
  }
  if (!levels.includes(effort)) return false;
  if (currentModelEffort(driverKind, effort) !== effort) return false;
  if (effort === "xhigh" && driverKind === "grokAgent" && !grokModelTakesXhigh(model)) return false;
  return true;
}

/** Declared levels filtered to what this model offers. */
export function offeredEffortLevels(
  driverKind: string,
  model: string,
  levels: readonly EffortLevel[] = [],
): EffortLevel[] {
  const choices = driverKind === "grokAgent" && isGrok5(model) ? GROK_5_EFFORTS : levels;
  return choices.filter((effort) => isEffortOffered(driverKind, model, effort, levels));
}
