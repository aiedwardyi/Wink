import { catalogModelLabel, chipEffortLabel } from "../../../src/lib/model-chip.ts";
import type { Translate } from "../../../src/lib/i18n.ts";
import type { InstanceInfo, Message, ModelSelection } from "../../../src/state/store-types.ts";

type TrialMessage = Message & { trialSelection?: ModelSelection };
export type HandoffEndpoint = { driverKind: string; label: string };

export function modelChanges(transcript: readonly TrialMessage[], engine: InstanceInfo | undefined, t: Translate, instances?: InstanceInfo[]) {
  const changes = new Map<string, string | { from: HandoffEndpoint; to: HandoffEndpoint }>();
  const endpoint = (pick: ModelSelection) => {
    const provider = instances?.find(item => item.instanceId === pick.instanceId)
      ?? (engine?.instanceId === pick.instanceId ? engine : undefined);
    return { driverKind: provider?.driverKind ?? pick.instanceId, label: catalogModelLabel(provider, pick.model) };
  };
  let previous: ModelSelection | undefined;
  for (const row of transcript) {
    if (row.role !== "user" || row.kind !== "text" || row.placeholder || row.steered) continue;
    const from = previous;
    const to = row.trialSelection;
    previous = to;
    if (!from || !to) continue;
    if (from.instanceId !== to.instanceId) {
      if (instances) changes.set(row.id, { from: endpoint(from), to: endpoint(to) });
      continue;
    }
    const modelChanged = from.model !== to.model;
    const effortChanged = from.effort && to.effort && from.effort !== to.effort;
    if (!modelChanged && !effortChanged) continue;
    const label = (pick: ModelSelection) => [
      modelChanged && endpoint(pick).label,
      effortChanged && pick.effort && chipEffortLabel(pick.effort, t),
    ].filter(Boolean).join(" ");
    changes.set(row.id, label(from) + " → " + label(to));
  }
  return changes;
}
