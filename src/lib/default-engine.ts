// Default engine for new-bot creation, resolved from the available-engine
// snapshot the client already holds (GET /api/instances). Mirrors the
// server's resolveAutomaticSelection for the no-requirements case: first
// available engine with a default model that is not rate-limited out,
// falling back to the first eligible one; a signed-out engine only when
// no other is eligible. Sending this explicitly lets
// POST /api/bots skip full provider discovery (checkedModelSelection does
// no catalog/health I/O); when nothing is usable the caller omits
// modelSelection and the server path is unchanged.
import type { InstanceInfo, ModelSelection } from "@/state/store";
import { isRetiredEngineKind } from "../../shared/model-selection.ts";
import { modelLimitReached } from "./usage";

export function defaultModelSelection(
  instances: readonly InstanceInfo[] | undefined,
): ModelSelection | null {
  if (!instances) return null;
  const now = Date.now();
  const eligible = instances.filter(
    (instance) => instance.snapshot.state === "available" && Boolean(instance.models.default) && !isRetiredEngineKind(instance.driverKind),
  );
  const exhausted = (instance: InstanceInfo): boolean =>
    modelLimitReached(instance.rateLimits?.windows, instance.models.default, now);
  const signedIn = eligible.filter((instance) => instance.snapshot.authenticated !== false);
  const pool = signedIn.length ? signedIn : eligible;
  const pick = pool.find((instance) => !exhausted(instance)) ?? pool[0];
  if (!pick) return null;
  return { mode: "automatic", instanceId: pick.instanceId, model: pick.models.default };
}
