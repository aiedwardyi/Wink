import { alias, astraBackups, isAstra, modelWindows, planIncludesModel, successors, waitChoice, type Rotation } from "./limit-rotation.ts";
import { hasCapacity } from "./limit-wait.ts";
import type { EffortLevel, ModelSelection, RateLimitWindow } from "./contracts.ts";
import { defaultModelEffort, isEffortOffered } from "../shared/model-effort.ts";
import { providerDestination, type ModelDestinations } from "../shared/local-models.ts";
import { AUTO_FIRST, hasEngineAccess, isHandPickedEngineKind, isRetiredEngineKind } from "../shared/model-selection.ts";
import { modelLimitReached } from "../shared/usage-limits.ts";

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

export type AutomaticRotation = Pick<Rotation, "snapshot" | "signedOut" | "login" | "stored" | "allowed" | "offers" | "hasModelList" | "runsPrevious" | "planCatalog" | "pastDue">;

export function automaticSiblings(id: string, model: string, rotation: AutomaticRotation, tried?: ReadonlySet<string>) {
  const now = Date.now();
  const runs = (instanceId: string) => waitChoice(rotation, instanceId, { instanceId, model }).selection.model;
  const main = runs(id);
  const signedOut = rotation.signedOut?.(id);
  if (!signedOut && !rotation.pastDue?.(id) && !modelLimitReached(modelWindows(rotation.stored?.(id), main), main, now)) return [];
  const slots = rotation.snapshot(undefined, signedOut);
  const source = signedOut ?? slots.find(slot => slot.id === id);
  if (!source) return [];
  const backups = successors(slots, source, new Set([alias(source)])).filter(slot => {
    if (!rotation.allowed(slot) || !((slot.engine === "codex" && isAstra(model)) || rotation.offers?.(slot.id, model) !== false)) return false;
    const [report, own, plan] = [rotation.stored?.(slot.id), runs(slot.id), rotation.planCatalog?.(slot.id)];
    if (!tried) return signedOut && !report ? planIncludesModel(undefined, own, plan) : hasCapacity({ report, retryAt: 0 }, own, now, plan);
    if (tried.has(slot.id) || Date.parse(report?.observedAt ?? "") >= now - 60 * 60_000 || !planIncludesModel(report?.planType, own, plan)) return false;
    // A stale full reading without a known reset time may have reset days ago; ask once before pausing.
    return !modelLimitReached(modelWindows(report, own)?.filter(window => window.resetsAt !== null), own, now);
  });
  return astraBackups(backups, model, rotation);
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
  const preferred = (id?: string) => id ? eligible.find(entry => entry.instanceId === id) : undefined;
  const signedIn = eligible.filter((candidate) => input.requireAccess ? connected(candidate) : candidate.authenticated !== false);
  const pool = signedIn.length ? signedIn : eligible;
  const now = Date.now();
  const open = (entry: AutomaticCandidate) => !modelLimitReached(entry.rateLimits, model(entry), now);
  const candidate =
    preferred(input.continuity?.instanceId) ?? preferred(input.current?.instanceId) ??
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
