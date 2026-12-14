import type { InstanceInfo, ModelSelection } from "../../../src/state/store-types.ts";
import * as wink from "../../../src/lib/cross-model-picker.ts";
import { isEffortOffered } from "../../../shared/model-effort.ts";

export * from "../../../src/lib/cross-model-picker.ts";

type Option = InstanceInfo["models"]["options"][number] & {
  effortLevels?: readonly NonNullable<ModelSelection["effort"]>[];
  defaultEffort?: ModelSelection["effort"];
};

function modelInstance(instance: InstanceInfo, model: string) {
  const option: Option | undefined = instance.models.options.find(item => item.id === model);
  return { ...instance, capabilities: { ...instance.capabilities, effortLevels: option?.effortLevels } };
}

// The native catalog includes models outside the Wink release grid.
export function pickerRows(instances: InstanceInfo[], current: ModelSelection, preview = current) {
  return wink.pickerRows(instances, current, preview).map(row => ({
    ...row,
    cells: row.instance.models.options.map(option => ({ label: option.label, options: [option] })),
  }));
}

export function pickerEfforts(row: wink.PickerRow, cell: wink.PickerCell) {
  const instance = modelInstance(row.instance, cell.options[0].id);
  return wink.pickerEfforts({ ...row, instance }, cell);
}

export function withPickerEffort(instance: InstanceInfo | undefined, selection: ModelSelection): ModelSelection {
  const option: Option | undefined = instance?.models.options.find(item => item.id === selection.model);
  if (!instance || !option) return selection;
  const { effort, ...base } = selection;
  if (effort && isEffortOffered(instance.driverKind, selection.model, effort, option.effortLevels)) return selection;
  return option.defaultEffort ? { ...base, effort: option.defaultEffort } : base;
}

export function selectPickerModel(instance: InstanceInfo, model: string, previous: ModelSelection) {
  // A new model inherits a supported effort, then uses T3's own default.
  const { instanceId } = instance;
  return withPickerEffort(instance, previous.instanceId === instanceId && previous.model === model
    ? previous : { instanceId, model, mode: "pinned", effort: previous.effort });
}

export function movePicker(rows: wink.PickerRow[], current: ModelSelection, key: string) {
  const scoped = rows.map(row => ({ ...row, instance: modelInstance(row.instance, current.model) }));
  const next = wink.movePicker(scoped, current, key);
  const instance = rows.find(row => row.instance.instanceId === next.instanceId)?.instance;
  return instance && next.model !== current.model
    ? selectPickerModel(instance, next.model, current) : withPickerEffort(instance, next);
}
