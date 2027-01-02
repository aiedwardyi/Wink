// Default engine for new-bot creation, resolved from the available-engine
// snapshot the client already holds (GET /api/instances).
import type { ModelCatalog, ModelSelection, RateLimitWindow } from "../../server/contracts.ts";
import { providerDestination } from "../../shared/local-models.ts";
import { defaultModelEffort } from "../../shared/model-effort.ts";
import { AUTO_FIRST, hasEngineAccess, isHandPickedEngineKind, isRetiredEngineKind, needsPaidPlan } from "../../shared/model-selection.ts";
import { usageAccount } from "../../shared/usage-identity.ts";
import { modelLimitReached, modelWindows } from "../../shared/usage-limits.ts";

type EngineStatus = { state: string; authenticated?: boolean; reason?: string; cliMissing?: boolean };
type DefaultEngineCandidate = {
  instanceId: string;
  driverKind: string;
  accountOf?: string;
  accountMain?: boolean;
  drain?: { destinationId: string; phase: string };
  loginState?: string;
  access?: string;
  capabilities?: { effortLevels?: readonly string[] };
  snapshot: EngineStatus;
  pickerSnapshot?: EngineStatus;
  models: Omit<ModelCatalog, "options">;
  pickerModels?: Omit<ModelCatalog, "options">;
  rateLimits?: { windows: RateLimitWindow[]; poolWindows?: RateLimitWindow[] };
};

export function defaultModelSelection(
  instances: readonly DefaultEngineCandidate[] | undefined,
  { connectedOnly = false, freshAuto = false, unready = false } = {},
): ModelSelection | null {
  if (!instances) return null;
  const now = Date.now();
  const eligible = instances.filter((instance) => {
    const status = instance.pickerSnapshot ?? instance.snapshot;
    return (!instance.accountOf || instance.accountOf === instance.instanceId) &&
      !isRetiredEngineKind(instance.driverKind) && !isHandPickedEngineKind(instance.driverKind) &&
      Boolean((instance.pickerModels ?? instance.models).default) &&
      (status.state === "available" || (unready && (status.state === "checking" || (status.state === "unavailable" && !status.cliMissing))));
  });
  const first = (instance: DefaultEngineCandidate) => freshAuto && instance.driverKind === AUTO_FIRST.driverKind;
  const modelOf = (instance: DefaultEngineCandidate) => first(instance) ? AUTO_FIRST.model : (instance.pickerModels ?? instance.models).default;
  const exhausted = (instance: DefaultEngineCandidate): boolean => {
    const model = modelOf(instance);
    const main = usageAccount(instances, instance.instanceId);
    return modelLimitReached(modelWindows(main?.rateLimits, model), model, now);
  };
  const connected = eligible.filter((instance) => {
    const snapshot = instance.pickerSnapshot ?? instance.snapshot;
    const main = usageAccount(instances, instance.instanceId);
    return main && main.loginState !== "pending" && !needsPaidPlan(snapshot) &&
      hasEngineAccess({ driverKind: instance.driverKind, access: instance.access, authenticated: snapshot.authenticated });
  });
  const pool = connected.length || connectedOnly ? connected : eligible.filter((instance) => {
    const catalog = instance.pickerModels ?? instance.models;
    return unready || providerDestination(instance.driverKind, catalog.default, catalog)?.kind;
  });
  const pick = pool.find(instance => first(instance) && !exhausted(instance)) ?? pool.find(instance => !exhausted(instance)) ?? pool[0];
  if (!pick) return null;
  const model = modelOf(pick);
  const levels = pick.capabilities?.effortLevels;
  const effort = freshAuto && (first(pick) && levels?.includes(AUTO_FIRST.effort) ? AUTO_FIRST.effort : defaultModelEffort(pick.driverKind, model, levels));
  return { mode: "automatic", instanceId: pick.instanceId, model, ...(effort && { effort }) };
}
