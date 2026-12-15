import type { InstanceInfo, ModelSelection } from "../../../src/state/store-types.ts";

type Profile = Omit<InstanceInfo, "models"> & {
  models: Omit<InstanceInfo["models"], "options"> & {
    options: Array<InstanceInfo["models"]["options"][number] & { effortOptionId?: string }>;
  };
};
type NativeSelection = Pick<ModelSelection, "instanceId" | "model"> & {
  options?: { id: string; value: string }[];
};
type Provider = { instanceId: string; models: readonly { slug: string }[] };
type Snapshot<T extends Provider> = { providers: readonly T[]; modelCapabilityProfiles?: Record<string, { id: string }[]> };
export function catalog<T extends Provider>(snapshot: T | readonly T[] | Snapshot<T>): readonly Profile[];
export function selectModel(instances: readonly Profile[], input: ModelSelection): ModelSelection;
export function toT3Selection(selection: ModelSelection): NativeSelection;
export function modelSelector(instances: readonly Profile[]): (input: ModelSelection) => NativeSelection;
