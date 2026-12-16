import { catalogModelLabel, chipEffortLabel } from "./model-chip.ts";
import type { Translate } from "./i18n.ts";
import type { InstanceInfo, Message } from "../state/store-types.ts";

type TurnModel = NonNullable<Message["turnModel"]>;
export type HandoffEndpoint = { driverKind: string; label: string };

export function modelChanges(transcript: readonly Message[], t: Translate, instances: InstanceInfo[]) {
  const changes = new Map<string, string | { from: HandoffEndpoint; to: HandoffEndpoint }>();
  const endpoint = (pick: TurnModel) => {
    const provider = instances.find(item => item.instanceId === pick.instanceId);
    return { driverKind: provider?.driverKind ?? pick.instanceId, label: catalogModelLabel(provider, pick.model) };
  };
  let previous: Message["turnModel"];
  let unknown = false;
  for (const row of transcript) {
    const handoff = row.tool?.usageWait && row.turnModel;
    if ((!handoff && row.kind !== "text") || row.placeholder || row.steered || row.quick || row.summarized) continue;
    if (!handoff && row.role === "bot") {
      if (unknown) previous = undefined;
      continue;
    }
    const to = row.turnModel;
    unknown = !to;
    if (!to) continue;
    const from = previous;
    previous = to;
    if (!from) continue;
    if (from.instanceId !== to.instanceId) {
      changes.set(row.id, { from: endpoint(from), to: endpoint(to) });
      continue;
    }
    const modelChanged = from.model !== to.model;
    const effortChanged = from.effort && to.effort && from.effort !== to.effort;
    if (!modelChanged && !effortChanged) continue;
    const label = (pick: TurnModel) => [
      modelChanged && endpoint(pick).label,
      effortChanged && pick.effort && chipEffortLabel(pick.effort, t),
    ].filter(Boolean).join(" ");
    changes.set(row.id, label(from) + " → " + label(to));
  }
  return changes;
}
