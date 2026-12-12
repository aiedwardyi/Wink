// Custom picker: search the live inject list.
import type { InstanceInfo } from "@/state/store";
import { isLocalModel } from "../../shared/local-models.ts";
import { pickerInstances, withPickerEffort } from "./cross-model-picker";

export function localModelChoices(instances: InstanceInfo[]) {
  return pickerInstances(instances).flatMap((instance) => instance.snapshot.state === "available"
    ? instance.models.options.filter((option) => option.custom && isLocalModel(instance.driverKind, option.id, instance.models.providerLoopback)).map((option) => ({
      label: `${option.label} · ${instance.displayName}`,
      selection: withPickerEffort(instance, { instanceId: instance.instanceId, model: option.id, mode: "pinned" }),
    }))
    : []);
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
