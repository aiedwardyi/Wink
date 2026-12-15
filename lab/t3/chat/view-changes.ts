import { catalogModelLabel, chipEffortLabel } from "../../../src/lib/model-chip.ts";
import type { Translate } from "../../../src/lib/i18n.ts";
import type { InstanceInfo, Message, ModelSelection } from "../../../src/state/store-types.ts";

type TrialMessage = Message & { trialSelection?: ModelSelection };

export function modelChanges(transcript: readonly TrialMessage[], engine: InstanceInfo | undefined, t: Translate, instances?: InstanceInfo[]) {
  const changes = new Map<string, string>();
  let previous: ModelSelection | undefined;
  for (const row of transcript) {
    if (row.role !== "user" || row.kind !== "text" || row.placeholder || row.steered) continue;
    const from = previous;
    const to = row.trialSelection;
    previous = to;
    if (!from || !to || (!instances && from.instanceId !== to.instanceId)) continue;
    const modelChanged = from.model !== to.model || from.instanceId !== to.instanceId;
    const effortChanged = from.effort && to.effort && from.effort !== to.effort;
    if (!modelChanged && !effortChanged) continue;
    const catalog = engine?.instanceId === to.instanceId ? engine : undefined;
    const label = (pick: ModelSelection) => [
      modelChanged && catalogModelLabel(instances?.find(item => item.instanceId === pick.instanceId) ?? catalog, pick.model),
      effortChanged && pick.effort && chipEffortLabel(pick.effort, t),
    ].filter(Boolean).join(" ");
    changes.set(row.id, label(from) + " → " + label(to));
  }
  return changes;
}
