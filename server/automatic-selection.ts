import type { EffortLevel, ModelSelection, RateLimitWindow } from "./contracts.ts";
import { defaultModelEffort, isEffortOffered } from "../shared/model-effort.ts";
import { isLocalModel } from "../shared/local-models.ts";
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

export function resolveAutomaticSelection(input: {
  candidates: readonly AutomaticCandidate[];
  current?: ModelSelection;
  continuity?: { instanceId?: string; model?: string };
  required?: readonly AutomaticCapability[];
  requireAccess?: boolean;
}): ModelSelection | null {
  const required = input.required ?? [];
  // A saved local route uses the CLI without its cloud account. Only the
  // selected model gets this exception, never a cloud default on that CLI.
  const savedModel = (id: string) =>
    (input.continuity?.instanceId === id && input.continuity.model) ||
    (input.current?.instanceId === id && input.current.model) || "";
  const hasAccess = (candidate: AutomaticCandidate) =>
    isLocalModel(candidate.driverKind, savedModel(candidate.instanceId)) ||
    (!candidate.pendingSignIn && hasEngineAccess(candidate));
  const eligible = input.candidates.filter(
    (candidate) =>
      candidate.available &&
      !candidate.accountOf &&
      candidate.defaultModel &&
      !isRetiredEngineKind(candidate.driverKind) &&
      (!input.requireAccess || hasAccess(candidate)) &&
      required.every((capability) => candidate.capabilities[capability] === true),
  );
  const preferredIds = [input.continuity?.instanceId, input.current?.instanceId];
  const signedIn = eligible.filter((candidate) => candidate.authenticated !== false);
  const pool = signedIn.length ? signedIn : eligible;
  const now = Date.now();
  const model = (entry: AutomaticCandidate) => entry.driverKind === AUTO_FIRST.driverKind ? AUTO_FIRST.model : entry.defaultModel;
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
    model: saved || (autoFirst ? AUTO_FIRST.model : candidate.defaultModel),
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
