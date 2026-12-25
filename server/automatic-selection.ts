import { alias, modelWindows, successors, type Rotation } from "./limit-rotation.ts";
import { hasCapacity } from "./limit-wait.ts";
import type { EffortLevel, ModelSelection, RateLimitWindow } from "./contracts.ts";
import { defaultModelEffort, isEffortOffered } from "../shared/model-effort.ts";
import { providerDestination, type ModelDestinations } from "../shared/local-models.ts";
import { hasEngineAccess, isHandPickedEngineKind, isRetiredEngineKind } from "../shared/model-selection.ts";

export type AutomaticCapability =
  | "agentsMcp"
  | "approvalReview"
  | "browserMcp"
  | "composioMcp"
  | "computerMcp"
  | "localComputerMcp";

export interface AutomaticCandidate extends ModelDestinations {
  instanceId: string;
  driverKind?: string;
  accountOf?: string;
  defaultModel: string;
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
const AUTO_FIRST = { driverKind: "claudeAgent", model: "claude-opus-5-6", effort: "medium" } as const;

/** A provider-qualified choice may be local even if its config has gone
 * missing. Don't send its first question to a different engine. */
export function hasExplicitProvider(selection: ModelSelection, candidates: readonly AutomaticCandidate[]): boolean {
  const entry = candidates.find((candidate) => candidate.instanceId === selection.instanceId);
  return !!providerDestination(entry?.driverKind, selection.model, entry);
}

export function supportsAutomaticBot(candidate: AutomaticCandidate, required: readonly AutomaticCapability[]): boolean {
  return candidate.available && !candidate.accountOf && !!candidate.defaultModel &&
    !isRetiredEngineKind(candidate.driverKind) && !isHandPickedEngineKind(candidate.driverKind) &&
    required.every((capability) => candidate.capabilities[capability] === true);
}

function exhausted(windows: readonly RateLimitWindow[] | undefined, model: string, now: number) {
  return windows?.some(window =>
    (!window.id.startsWith("seven_day_") || model.includes(window.id.slice(10))) &&
    Number.isFinite(window.usedPercent) && window.usedPercent >= 100 &&
    !(window.resetsAt !== null && Number.isFinite(window.resetsAt) && window.resetsAt <= now));
}

export type AutomaticRotation = Pick<Rotation, "snapshot" | "stored" | "allowed">;

export function automaticSiblings(id: string, model: string, rotation: AutomaticRotation) {
  const now = Date.now();
  if (!exhausted(modelWindows(rotation.stored?.(id), model), model, now)) return [];
  const slots = rotation.snapshot();
  const source = slots.find(slot => slot.id === id);
  if (!source) return [];
  return successors(slots, source, new Set([alias(source)])).filter(slot =>
    rotation.allowed(slot) && hasCapacity({ report: rotation.stored?.(slot.id), retryAt: 0 }, model, now));
}

export function resolveAutomaticSelection(input: {
  candidates: readonly AutomaticCandidate[];
  current?: ModelSelection;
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
  const providerInstance = input.current && hasExplicitProvider(input.current, input.candidates)
    ? input.current.instanceId : undefined;
  const eligible = input.candidates.filter(
    (candidate) =>
      (!providerInstance || candidate.instanceId === providerInstance) &&
      supportsAutomaticBot(candidate, required) &&
      (!input.requireAccess || connected(candidate) || providerDestination(candidate.driverKind, model(candidate), candidate)?.kind),
  );
  const preferredIds = [input.continuity?.instanceId, input.current?.instanceId];
  const signedIn = eligible.filter((candidate) => input.requireAccess ? connected(candidate) : candidate.authenticated !== false);
  const pool = signedIn.length ? signedIn : eligible;
  const now = Date.now();
  const open = (entry: AutomaticCandidate) => !exhausted(entry.rateLimits, model(entry), now);
  const candidate =
    preferredIds.flatMap((id) => (id ? eligible.filter((entry) => entry.instanceId === id) : []))[0] ??
    pool.find((entry) => entry.driverKind === AUTO_FIRST.driverKind && open(entry)) ??
    pool.find(open) ??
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
