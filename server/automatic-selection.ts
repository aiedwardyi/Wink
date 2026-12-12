import type { EffortLevel, ModelSelection, RateLimitWindow } from "./contracts.ts";
import { defaultModelEffort, isEffortOffered } from "../shared/model-effort.ts";
import { decodeProviderModel, independentProvider } from "../shared/local-models.ts";
import { hasEngineAccess, isRetiredEngineKind } from "../shared/model-selection.ts";

export type AutomaticCapability =
  | "agentsMcp"
  | "approvalReview"
  | "browserMcp"
  | "composioMcp"
  | "computerMcp"
  | "localComputerMcp";

export interface AutomaticCandidate {
  instanceId: string;
  driverKind?: string;
  accountOf?: string;
  defaultModel: string;
  providerLoopback?: Record<string, boolean>;
  available: boolean;
  authenticated?: boolean;
  access?: string;
  pendingSignIn?: boolean;
  capabilities: Partial<Record<AutomaticCapability, boolean>>;
  effortLevels?: readonly EffortLevel[];
  rateLimits?: readonly RateLimitWindow[];
}

// A fresh Auto pick starts here when Claude is signed in; bots already on
// another engine stay put.
const AUTO_FIRST = { driverKind: "claudeAgent", model: "claude-opus-5-5", effort: "medium" } as const;

/** A provider-qualified choice may be local even if its config has gone
 * missing. Don't send its first question to a different engine. */
export function hasExplicitProvider(selection: ModelSelection, localModel?: string): boolean {
  if (selection.model === localModel) return true;
  const route = decodeProviderModel(selection.model);
  return !!route && route.host !== "openai";
}

export function supportsAutomaticBot(candidate: AutomaticCandidate, required: readonly AutomaticCapability[]): boolean {
  return candidate.available && !candidate.accountOf && !!candidate.defaultModel &&
    !isRetiredEngineKind(candidate.driverKind) &&
    required.every((capability) => candidate.capabilities[capability] === true);
}

export function resolveAutomaticSelection(input: {
  candidates: readonly AutomaticCandidate[];
  current?: ModelSelection;
  localModel?: string;
  continuity?: { instanceId?: string; model?: string };
  required?: readonly AutomaticCapability[];
  requireAccess?: boolean;
}): ModelSelection | null {
  const required = input.required ?? [];
  const savedModel = (id: string) =>
    (input.continuity?.instanceId === id && input.continuity.model) ||
    (input.current?.instanceId === id && input.current.model) || "";
  // Check the exact model that would run. A provider default must never
  // authorize a saved cloud model (or vice versa).
  const model = (entry: AutomaticCandidate) => savedModel(entry.instanceId) ||
    (entry.driverKind === AUTO_FIRST.driverKind ? AUTO_FIRST.model : entry.defaultModel);
  const connected = (entry: AutomaticCandidate) => !entry.pendingSignIn && hasEngineAccess(entry);
  const providerInstance = input.requireAccess && input.current && hasExplicitProvider(input.current, input.localModel)
    ? input.current.instanceId : undefined;
  const eligible = input.candidates.filter(
    (candidate) =>
      (!providerInstance || candidate.instanceId === providerInstance) &&
      supportsAutomaticBot(candidate, required) &&
      (!input.requireAccess || connected(candidate) || (candidate.instanceId === providerInstance && input.localModel === model(candidate)) ||
        independentProvider(candidate.driverKind, model(candidate), candidate.providerLoopback)),
  );
  const preferredIds = [input.continuity?.instanceId, input.current?.instanceId];
  const signedIn = eligible.filter((candidate) => input.requireAccess ? connected(candidate) : candidate.authenticated !== false);
  const pool = signedIn.length ? signedIn : eligible;
  const now = Date.now();
  const exhausted = (entry: AutomaticCandidate) => entry.rateLimits?.some(
    // A model-only window (seven_day_opus) counts only for that model
    (window) => (!window.id.startsWith("seven_day_") || model(entry).includes(window.id.slice(10))) &&
      Number.isFinite(window.usedPercent) && window.usedPercent >= 100 &&
      !(window.resetsAt !== null && Number.isFinite(window.resetsAt) && window.resetsAt <= now),
  );
  const candidate =
    preferredIds.flatMap((id) => (id ? eligible.filter((entry) => entry.instanceId === id) : []))[0] ??
    pool.find((entry) => entry.driverKind === AUTO_FIRST.driverKind && !exhausted(entry)) ??
    pool.find((entry) => !exhausted(entry)) ??
    pool[0];
  if (!candidate) return null;

  const saved = savedModel(candidate.instanceId);
  const autoFirst = candidate.driverKind === AUTO_FIRST.driverKind && !saved;
  const selection: ModelSelection = {
    mode: "automatic",
    instanceId: candidate.instanceId,
    model: model(candidate),
  };
  if (autoFirst && candidate.effortLevels?.includes(AUTO_FIRST.effort)) selection.effort = AUTO_FIRST.effort;
  // Model-aware carry-over: a 4.6 xhigh resolving onto 4.5 is dropped,
  // never retained — the CLI would reject it.
  if (
    input.current?.instanceId === candidate.instanceId &&
    input.current.effort &&
    isEffortOffered(candidate.driverKind ?? "", selection.model, input.current.effort, candidate.effortLevels ?? [])
  ) {
    selection.effort = input.current.effort;
  }
  const effort = defaultModelEffort(candidate.driverKind ?? "", selection.model, candidate.effortLevels);
  if (!selection.effort && effort) selection.effort = effort;
  return selection;
}
