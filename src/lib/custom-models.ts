// Custom picker: search the live inject list.
import type { InstanceInfo } from "@/state/store";
import { independentProvider } from "../../shared/local-models.ts";
import { pickerInstances, withPickerEffort } from "./cross-model-picker";

export function providerModelChoices(instances: InstanceInfo[]) {
  return pickerInstances(instances).flatMap((instance) => {
    if (instance.snapshot.state !== "available") return [];
    return instance.models.options.flatMap((option) => {
      const provider = option.custom && independentProvider(instance.driverKind, option.id, instance.models.providerLoopback);
      if (!provider) return [];
      const label = provider.kind === "configured" ? `${provider.host} · ${option.label}` : option.label;
      return [{
        kind: provider.kind,
        label: `${label} · ${instance.displayName}`,
        selection: withPickerEffort(instance, { instanceId: instance.instanceId, model: option.id, mode: "pinned" }),
      }];
    });
  });
}

export function filterCustomModels<T extends { id: string; label: string }>(
  options: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter(
    (option) => option.label.toLowerCase().includes(needle) || option.id.toLowerCase().includes(needle),
  );
}
