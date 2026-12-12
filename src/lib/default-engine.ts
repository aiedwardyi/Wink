// Default engine for new-bot creation, resolved from the available-engine
// snapshot the client already holds (GET /api/instances).
import type { ModelSelection, RateLimitWindow } from "../../server/contracts.ts";
import { hasEngineAccess, isRetiredEngineKind } from "../../shared/model-selection.ts";

type EngineStatus = { state: string; authenticated?: boolean };
type DefaultEngineCandidate = {
  instanceId: string;
  driverKind: string;
  accountOf?: string;
  loginState?: string;
  access?: string;
  snapshot: EngineStatus;
  pickerSnapshot?: EngineStatus;
  models: { default: string };
  pickerModels?: { default: string };
  rateLimits?: { windows: readonly RateLimitWindow[] };
};

export function defaultModelSelection(
  instances: readonly DefaultEngineCandidate[] | undefined,
): ModelSelection | null {
  if (!instances) return null;
  const now = Date.now();
  const eligible = instances.filter(
    (instance) => (!instance.accountOf || instance.accountOf === instance.instanceId) &&
      instance.loginState !== "pending" && !isRetiredEngineKind(instance.driverKind) &&
      Boolean((instance.pickerModels ?? instance.models).default) &&
      (instance.pickerSnapshot ?? instance.snapshot).state === "available",
  );
  const exhausted = (instance: DefaultEngineCandidate): boolean =>
    instance.rateLimits?.windows.some(
      (window) =>
        // A model-only window (seven_day_opus) counts only for that model
        (!window.id.startsWith("seven_day_") || (instance.pickerModels ?? instance.models).default.includes(window.id.slice(10))) &&
        Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 100 &&
        !(window.resetsAt !== null && Number.isFinite(window.resetsAt) && window.resetsAt <= now),
    ) === true;
  const pool = eligible.filter((instance) => {
    const snapshot = instance.pickerSnapshot ?? instance.snapshot;
    return hasEngineAccess({ ...instance, authenticated: snapshot.authenticated });
  });
  const pick = pool.find((instance) => !exhausted(instance)) ?? pool[0];
  if (!pick) return null;
  return { mode: "automatic", instanceId: pick.instanceId, model: (pick.pickerModels ?? pick.models).default };
}
