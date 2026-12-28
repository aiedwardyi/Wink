import { RETIRED_GEMINI_FLASH_IDS, RETIRED_MUSE_MODELS } from "./model-selection.ts";

export interface ReplacedModel {
  engine: "claudeAgent" | "codex" | "antigravityAgent" | "grokAgent" | "museAgent" | "boxAgent";
  from: string;
  to: string;
  /** Picker names, for the one chat line when an old id still turns up. */
  fromLabel: string;
  toLabel: string;
  /** The new model cannot continue the old one's native session. */
  resetSession?: true;
  /** Save the replacement only after the engine completes a turn with it. */
  confirm?: true;
  /** Also move an explicit off-list pin before the saved selection reloads. */
  replacePin?: true;
}

export const CODEX_ASTRA = { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" } as const;
export const PREVIOUS_CODEX_ASTRA = { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" } as const;

/** Codex's own list writes "GPT-6.1-Sol" beside "GPT-6.1 Terra"; Wink shows the second spelling. */
export const spacedModelLabel = (label: string) => label.replace(/^(GPT-\d+(?:\.\d+)*)-(?=[A-Z])/, "$1 ");

function geminiTierLabel(family: string, effort: string): string {
  return `${family} (${effort[0]!.toUpperCase()}${effort.slice(1)})`;
}

function geminiFlashLabel(id: string): string {
  const [, version, , effort] = id.split("-");
  return geminiTierLabel(`Gemini ${version} Flash`, effort!);
}

const GEMINI_EFFORTS = ["high", "medium", "low"] as const;

/** Oldest first. A swap is one new row; chains (6 Sol -> 6.1 Sol -> 6.2 Sol) resolve on their own. */
export const REPLACED_MODELS: readonly ReplacedModel[] = [
  { engine: "claudeAgent", from: "claude-sonnet-5", to: "claude-sonnet-5-5", fromLabel: "Claude Sonnet 5", toLabel: "Claude Sonnet 5.5" },
  { engine: "claudeAgent", from: "claude-haiku-4-5", to: "claude-haiku-5-5", fromLabel: "Claude Haiku 4.5", toLabel: "Claude Haiku 5.5" },
  { engine: "claudeAgent", from: "claude-opus-5-5", to: "claude-opus-5-6", fromLabel: "Claude Opus 5.5", toLabel: "Claude Opus 5.6", replacePin: true },
  { engine: "claudeAgent", from: "claude-sonnet-5-5", to: "claude-sonnet-5-6", fromLabel: "Claude Sonnet 5.5", toLabel: "Claude Sonnet 5.6", replacePin: true },
  { engine: "codex", from: "gpt-5.4", to: "gpt-6-sol", fromLabel: "GPT-5.4", toLabel: "GPT-6 Sol", resetSession: true },
  { engine: "codex", from: "gpt-5.4-mini", to: "gpt-6-luna", fromLabel: "GPT-5.4 Mini", toLabel: "GPT-6 Luna", resetSession: true },
  // OpenAI named no successor for Spark; it goes to the engine default.
  { engine: "codex", from: "gpt-5.3-codex-spark", to: "gpt-6.2-sol", fromLabel: "GPT-5.3 Codex Spark", toLabel: "GPT-6.2 Sol", resetSession: true },
  { engine: "codex", from: "gpt-5.5", to: "gpt-6.1-sol", fromLabel: "GPT-5.5", toLabel: "GPT-6.1 Sol", resetSession: true },
  { engine: "codex", from: "gpt-6-sol", to: "gpt-6.1-sol", fromLabel: "GPT-6 Sol", toLabel: "GPT-6.1 Sol", resetSession: true },
  { engine: "codex", from: "gpt-5.6-terra", to: "gpt-6.1-terra", fromLabel: "GPT-5.6 Terra", toLabel: "GPT-6.1 Terra", resetSession: true },
  { engine: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", fromLabel: "GPT-6.1 Sol", toLabel: "GPT-6.2 Sol", resetSession: true },
  { engine: "codex", from: "gpt-6-astra", to: "gpt-6.2-astra", fromLabel: "GPT-6 Astra", toLabel: "GPT-6.2 Astra", resetSession: true },
  { engine: "codex", from: PREVIOUS_CODEX_ASTRA.id, to: CODEX_ASTRA.id, fromLabel: PREVIOUS_CODEX_ASTRA.label, toLabel: CODEX_ASTRA.label, resetSession: true, confirm: true },
  { engine: "boxAgent", from: "gpt-5.4", to: "gpt-6.2-sol", fromLabel: "GPT-5.4 (Codex)", toLabel: "GPT-6.2 Sol (Codex)" },
  { engine: "grokAgent", from: "grok-4.6", to: "grok-4.7", fromLabel: "Grok 4.6", toLabel: "Grok 4.7" },
  { engine: "museAgent", from: "muse-ember-1.0", to: "muse-ember-1.1", fromLabel: "Meta Muse Ember", toLabel: "Meta Muse Ember 1.1" },
  ...RETIRED_MUSE_MODELS.map((from) => ({
    engine: "museAgent" as const, from, to: "muse-ember-1.1",
    fromLabel: from.replace("muse-spark-", "Meta Muse ").replace("-contributor", " Contributor"), toLabel: "Meta Muse Ember 1.1",
  })),
  ...RETIRED_GEMINI_FLASH_IDS.map(([from, to]) => ({ engine: "antigravityAgent" as const, from, to, fromLabel: geminiFlashLabel(from), toLabel: geminiFlashLabel(to) })),
  ...GEMINI_EFFORTS.map((effort) => ({
    engine: "antigravityAgent" as const,
    from: `gemini-3.8-flash-${effort}`,
    to: `gemini-4-hydrogen-${effort}`,
    fromLabel: geminiTierLabel("Gemini 3.8 Flash", effort),
    toLabel: geminiTierLabel("Gemini 4 Hydrogen", effort),
  })),
  ...GEMINI_EFFORTS.map((effort) => ({
    engine: "antigravityAgent" as const,
    from: `gemini-4-argon-${effort}`,
    to: `gemini-4-neon-${effort}`,
    fromLabel: geminiTierLabel("Gemini 4 Argon", effort),
    toLabel: geminiTierLabel("Gemini 4 Neon", effort),
  })),
  ...(["high", "low"] as const).map((effort) => ({
    engine: "antigravityAgent" as const,
    from: `gemini-3.1-pro-${effort}`,
    to: `gemini-4-carbon-${effort}`,
    fromLabel: geminiTierLabel("Gemini 3.1 Pro", effort),
    toLabel: geminiTierLabel("Gemini 4 Carbon", effort),
  })),
  { engine: "antigravityAgent", from: "claude-opus-4-6-thinking", to: "gemini-4-neon-high", fromLabel: "Claude Opus 4.6 (Thinking)", toLabel: "Gemini 4 Neon (High)" },
  { engine: "antigravityAgent", from: "claude-sonnet-4-6", to: "gemini-4-neon-high", fromLabel: "Claude Sonnet 4.6 (Thinking)", toLabel: "Gemini 4 Neon (High)" },
  { engine: "antigravityAgent", from: "gpt-oss-120b-medium", to: "gemini-4-neon-high", fromLabel: "GPT-OSS 120B (Medium)", toLabel: "Gemini 4 Neon (High)" },
];

const OPENAI_PREFIX = "openai::";
const unqualified = (engine: string, model: string) => engine === "codex" && model.startsWith(OPENAI_PREFIX) ? model.slice(OPENAI_PREFIX.length) : model;
const rowOf = (engine: string, model: string) => REPLACED_MODELS.find((row) => row.engine === engine && row.from === model);

/** The model a saved id stands for today; an id nothing replaced comes back unchanged. */
export function currentModel(engine: string, model: string): string {
  return resolveModel(engine, model, true);
}

export function currentPinnedModel(engine: string, model: string): string {
  return engine === "museAgent" || rowOf(engine, model)?.replacePin ? currentModel(engine, model) : model;
}

/** The model safe to persist before trying a replacement with the selected account. */
export function savedModel(engine: string, model: string): string {
  return resolveModel(engine, model, false);
}

function resolveModel(engine: string, model: string, includeUnconfirmed: boolean): string {
  let id = model;
  for (let row = rowOf(engine, unqualified(engine, id)); row; row = rowOf(engine, id)) {
    if (row.confirm && !includeUnconfirmed) break;
    id = row.to;
  }
  return id;
}

/** The model a saved id runs as on this catalog: a Gemini replacement an older agy doesn't list yet runs as the default, the saved pick kept for after the update. */
export function offeredModel(engine: string, catalog: { default: string; options: readonly { id: string }[] }, model: string): string {
  const id = currentModel(engine, model);
  const listed = id === catalog.default || catalog.options.some((option) => option.id === id);
  return engine !== "antigravityAgent" || listed || !catalog.default || !REPLACED_MODELS.some((row) => row.engine === engine && row.to === id) ? id : catalog.default;
}

/** Older ids of a model, nearest first: the names an older catalog may still list it under. */
export function earlierModels(engine: string, model: string): string[] {
  // Walk the oldest-first table backwards so intermediate replacements can
  // also borrow metadata from their predecessors.
  const ids = new Set([model]);
  for (const row of REPLACED_MODELS.toReversed()) {
    if (row.engine === engine && ids.has(row.to)) ids.add(row.from);
  }
  ids.delete(model);
  return [...ids];
}

/** Same-engine rows to apply at start: each old id straight to its final model. */
export function replacedModelMoves(engine: ReplacedModel["engine"]): Array<{ from: string; to: string; resetSession: boolean }> {
  return REPLACED_MODELS.filter((row) => row.engine === engine && !row.confirm).flatMap((row) => {
    const move = { from: row.from, to: savedModel(engine, row.from), resetSession: row.resetSession === true };
    return engine === "codex" ? [move, { ...move, from: `${OPENAI_PREFIX}${row.from}` }] : [move];
  });
}

/** Picker name of a model a row knows, current or replaced. */
export function replacedModelLabel(engine: string, model: string): string | undefined {
  model = unqualified(engine, model);
  return REPLACED_MODELS.find((row) => row.engine === engine && row.to === model)?.toLabel ?? rowOf(engine, model)?.fromLabel;
}

/** The one chat line for a turn that still carried an old id, or null when the id was never replaced. */
export function replacedModelLine(engine: string, model: string): string | null {
  const first = rowOf(engine, unqualified(engine, model));
  if (!first) return null;
  let last = first;
  for (let next = rowOf(engine, last.to); next; next = rowOf(engine, last.to)) last = next;
  return `${first.fromLabel} was replaced by ${last.toLabel}`;
}
