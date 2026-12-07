import type { EffortLevel } from "../server/contracts.ts";

const DEFAULTS = new Map<string, EffortLevel>([
  ["claudeAgent:claude-fable-5-2", "high"],
  ["claudeAgent:claude-fable-5-1", "high"],
  ["claudeAgent:claude-fable-5", "high"],
  ["claudeAgent:claude-opus-5-5", "high"],
  ["claudeAgent:claude-sonnet-5-5", "high"],
  ["claudeAgent:claude-haiku-5-5", "high"],
  ["codex:gpt-6.2-astra", "low"],
  ["codex:gpt-6.2-sol", "low"],
  ["codex:gpt-6.1-terra", "medium"],
  ["codex:gpt-6-luna", "medium"],
  ["grokAgent:grok-4.7", "high"],
  ["grokAgent:grok-4.6", "high"],
  ["grokAgent:grok-4.5", "high"],
]);

export function defaultModelEffort(driverKind: string, model: string, levels: readonly string[] = []): EffortLevel | undefined {
  const effort = DEFAULTS.get(`${driverKind}:${model}`);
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
  if (!levels.includes(effort)) return false;
  if (effort === "xhigh" && driverKind === "grokAgent" && !grokModelTakesXhigh(model)) return false;
  return true;
}

/** What an account's catalog refuses in a selection; making it Main or routing a turn to it answers 400 on this. */
export function refusedSelection(
  driverKind: string,
  models: { default: string; options: readonly { id: string }[] },
  levels: readonly EffortLevel[],
  selection: { model: string; effort?: EffortLevel },
): "model" | "effort" | null {
  if (selection.model !== models.default && !models.options.some((option) => option.id === selection.model)) return "model";
  return selection.effort && !isEffortOffered(driverKind, selection.model, selection.effort, levels) ? "effort" : null;
}

/** The selections an account must take to become Main of profile `of`: each visible bot's active and pending one there.
 * Hidden bots never block Main: the user cannot see them, and resolve() refuses one un-hidden on a missing model. */
export function mainSelections<B extends { hidden?: boolean; modelSelection: { instanceId: string }; pendingModelSelection?: B["modelSelection"] | null }>(
  bots: readonly B[],
  of: string,
): [B, B["modelSelection"]][] {
  return bots.flatMap((bot) => bot.hidden ? [] : [bot.modelSelection, bot.pendingModelSelection]
    .flatMap((selection) => selection?.instanceId === of ? [[bot, selection] as [B, B["modelSelection"]]] : []));
}

/** Declared levels filtered to what this model actually takes. Non-Grok
 * drivers pass through untouched. */
export function offeredEffortLevels(
  driverKind: string,
  model: string,
  levels: readonly EffortLevel[] = [],
): EffortLevel[] {
  return levels.filter((effort) => isEffortOffered(driverKind, model, effort, levels));
}
