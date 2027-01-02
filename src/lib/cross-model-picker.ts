import type { InstanceInfo, ModelSelection } from "@/state/store";
import { accountReady, needsSignIn, signInAs, usageAccount } from "./accounts";
import { currentModelEffort, defaultModelEffort, isEffortOffered, isGrok5, offeredEffortLevels } from "../../shared/model-effort.ts";
import { isRetiredEngineKind, needsPaidPlan, RETIRED_PICKER_MODEL_IDS } from "../../shared/model-selection.ts";
import { CODEX_ASTRA, currentModel, currentPinnedModel, PREVIOUS_CODEX_ASTRA } from "../../shared/replaced-models.ts";

type ModelOption = InstanceInfo["models"]["options"][number];
export type PickerCell = { label: string; options: ModelOption[]; offList?: boolean };
/** `signIn` is what Sign In on this row signs in. */
export type PickerRow = { instance: InstanceInfo; signIn: InstanceInfo; label: string; cells: PickerCell[] };

const ENGINES = [
  ["claudeAgent", "Anthropic"],
  ["codex", "OpenAI"],
  ["grokAgent", "Grok"],
  ["antigravityAgent", "Antigravity"],
  ["museAgent", "Meta Muse"],
  ["glimmerAgent", "Jennova"],
] as const;

const MODELS = new Map<string, string[]>(Object.entries({
  claudeAgent: ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
  codex: [CODEX_ASTRA.id, "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
  grokAgent: ["grok-4.7", "grok-5"],
  museAgent: ["muse-ember-1.1"],
  glimmerAgent: ["glimmer-1.5"],
}));
/** Shown in the newer one's place while no sign-in lists that one. */
const STAND_INS = new Map<string, string>([[CODEX_ASTRA.id, PREVIOUS_CODEX_ASTRA.id], ["grok-5", "grok-5-beta"]]);
const GEMINI_4 = [["gemini-4-carbon", "Gemini 4 Carbon"], ["gemini-4-neon", "Gemini 4 Neon"], ["gemini-helium", "Gemini Helium"], ["gemini-4-hydrogen", "Gemini 4 Hydrogen"]] as const;

/** Every model the picker grid offers; Gemini ids drop their -high/-medium/-low suffix. */
export const PICKER_MODEL_IDS: readonly string[] = [
  ...[...MODELS.values()].flat(),
  ...GEMINI_4.map(([id]) => id),
];

export function baseInstances(instances: InstanceInfo[]): InstanceInfo[] {
  return instances.filter((instance) => !instance.accountOf || instance.accountOf === instance.instanceId);
}

export function pickerInstances(instances: InstanceInfo[]): InstanceInfo[] {
  return baseInstances(instances)
    .map((instance) => instance.pickerSnapshot ? { ...instance, snapshot: instance.pickerSnapshot, models: instance.pickerModels ?? instance.models, accountState: usageAccount(instances, instance.instanceId)?.accountState } : instance);
}

/** The server calls a Main account it can't use unavailable, also when it is only signed out. */
const signedOutMain = (accounts: InstanceInfo[], { instanceId, snapshot, models }: InstanceInfo, model: string) => snapshot.state === "unavailable" &&
  !models.options.some((option) => option.custom && option.id === model) &&
  needsSignIn(usageAccount(accounts, instanceId), accounts.find((row) => row.instanceId === instanceId));

export function pickerRows(instances: InstanceInfo[], current: ModelSelection, preview = current): PickerRow[] {
  const accounts = instances;
  instances = pickerInstances(accounts).map(instance => needsPaidPlan(instance.snapshot) &&
    accounts.some(row => row.accountOf === instance.instanceId && row.loginState !== "pending" && accountReady(row))
    ? { ...instance, snapshot: { ...instance.snapshot, reason: undefined } } : signedOutMain(accounts, instance, preview.model) ? { ...instance, snapshot: { state: "available", authenticated: false } } : instance);
  const ordered: Array<{ instance: InstanceInfo; label: string }> = ENGINES.flatMap(([kind, label]) => instances
    .filter((instance) => instance.driverKind === kind)
    .map((instance) => ({ instance, label })));
  // Distinct engine profiles stay separate; duplicate ids use the first row.
  const seen = new Set<string>();
  const rows = ordered.filter((row) => {
    if (seen.has(row.instance.instanceId)) return false;
    seen.add(row.instance.instanceId);
    return true;
  });
  // Retired providers stay saved through the active chip, never as choices.
  const other = instances.find((instance) => instance.instanceId === current.instanceId && !isRetiredEngineKind(instance.driverKind));
  if (other && !seen.has(other.instanceId)) {
    seen.add(other.instanceId);
    rows.push({ instance: other, label: other.displayName });
  }
  return rows.map(({ instance, label }) => {
    // Roster dedup: a repeated catalog id must not fan out into repeated
    // picker cells (3x Meta Muse + 2x Contributor from one engine). First
    // row wins so the card labels stay stable.
    const seen = new Set<string>();
    const catalog = instance.models.options.filter((option) => {
      if (option.custom || seen.has(option.id)) return false;
      seen.add(option.id);
      return true;
    });
    let cells: PickerCell[];
    if (instance.driverKind === "antigravityAgent") {
      const grouped = new Map<string, { label: string; options: ModelOption[] }>();
      for (const [id, familyLabel] of GEMINI_4) grouped.set(id, { label: familyLabel, options: [] });
      for (const option of catalog) {
        const match = option.id.match(/^(gemini-.+)-(xhigh|high|medium|low)$/);
        if (!match) continue;
        const family = match[1]!;
        if (RETIRED_PICKER_MODEL_IDS.includes(family) || currentModel("antigravityAgent", option.id) !== option.id) continue;
        let bucket = grouped.get(family);
        if (!bucket) {
          bucket = { label: option.label.replace(/\s*\((?:XHigh|High|Medium|Low)\)$/i, ""), options: [] };
          grouped.set(family, bucket);
        }
        bucket.options.push(option);
      }
      cells = [...grouped.values()].filter((cell) => cell.options.length > 0);
    } else {
      const options = (MODELS.get(instance.driverKind) ?? []).flatMap((id) =>
        catalog.find((option) => option.id === id) ?? catalog.find((option) => option.id === STAND_INS.get(id)) ?? []);
      cells = options.map((option) => ({ label: option.label.replace(/^Claude /, ""), options: [option] }));
    }
    for (const selection of [current, preview]) {
      if (instance.instanceId !== selection.instanceId || !selection.model || cells.some((cell) => cell.options.some((option) => option.id === selection.model))) continue;
      if (currentPinnedModel(instance.driverKind, selection.model) !== selection.model) continue;
      const listed = instance.models.options.find((option) => option.id === selection.model);
      if (!listed && instance.driverKind === "grokAgent" && isGrok5(selection.model)) continue;
      if (!listed && instance.pickerModels && [...PICKER_MODEL_IDS, ...STAND_INS.values()].includes(selection.model.replace(/-(xhigh|high|medium|low)$/, ""))) continue;
      const option = listed ?? { id: selection.model, label: selection.model };
      const family = instance.driverKind === "antigravityAgent" ? option.id.match(/^(gemini-.+)-(xhigh|high|medium|low)$/)?.[1] : undefined;
      const variants = family ? catalog.filter((model) => model.id.replace(/-(xhigh|high|medium|low)$/, "") === family) : [];
      const options = variants.some((model) => model.id === selection.model) ? variants : [option];
      cells.push({ label: option.label, options, offList: true });
    }
    return { instance, signIn: signInAs(accounts, instance), label, cells };
  });
}

export function pickerColumn(row: PickerRow, model: string): number {
  return Math.max(0, row.cells.findIndex((cell) => cell.options.some((option) => option.id === model)));
}

export function pickerModels(rows: PickerRow[]) {
  return rows.flatMap((row) => row.cells.map((cell) => ({ ...row, cell })));
}

export type PickerEffort = { id: string; label: string; model?: string; effort?: ModelSelection["effort"] };

export function pickerEfforts(row: PickerRow, cell: PickerCell): PickerEffort[] {
  if (row.instance.driverKind === "antigravityAgent") {
    if (cell.options.length < 2) return [];
    return ["low", "medium", "high", "xhigh"].flatMap((tier) => cell.options
      .filter((option) => option.id.endsWith(`-${tier}`))
      .map((option) => ({ id: option.id, label: tier, model: option.id })));
  }
  const levels = cell.options[0]?.effortLevels ?? row.instance.capabilities?.effortLevels ?? [];
  const model = cell.options[0]?.id ?? "";
  return offeredEffortLevels(row.instance.driverKind, model, levels).map((effort) => ({ id: effort, label: effort, effort }));
}

export function withPickerEffort(instance: InstanceInfo | undefined, selection: ModelSelection): ModelSelection {
  if (!instance) return selection;
  const model = currentPinnedModel(instance.driverKind, selection.model);
  const levels = instance.models.options.find(option => option.id === model)?.effortLevels ?? instance.capabilities?.effortLevels;
  const effort = currentModelEffort(instance.driverKind, selection.effort)
    ?? defaultModelEffort(instance.driverKind, model, levels);
  return model === selection.model && effort === selection.effort ? selection : { ...selection, model, effort };
}

export function selectPickerEffort(current: ModelSelection, option: PickerEffort): ModelSelection {
  const { effort: _, ...next } = current;
  if (option.model) return { ...next, model: option.model, mode: "pinned" };
  return option.effort ? { ...next, effort: option.effort } : next;
}

export function selectPickerModel(instance: InstanceInfo, model: string, previous: ModelSelection): ModelSelection {
  if (previous.instanceId === instance.instanceId && previous.model === model) return withPickerEffort(instance, previous);
  const next: ModelSelection = { instanceId: instance.instanceId, model, mode: "pinned" };
  if (instance.driverKind === "grokAgent" && isGrok5(model)) return withPickerEffort(instance, next);
  // Keep the effort when the target engine supports it, even across engines:
  // changing effort keeps the model list, so jumping models must keep the
  // effort instead of snapping the plane back to the edge. The check is
  // model-aware: switching 4.6 → 4.5 drops xhigh instead of retaining it.
  if (previous.effort && isEffortOffered(instance.driverKind, model, previous.effort, instance.capabilities?.effortLevels ?? [])) {
    next.effort = previous.effort;
  }
  return withPickerEffort(instance, next);
}

export function pickerDraft(rows: PickerRow[], current: ModelSelection): ModelSelection {
  const row = rows.find(item => item.instance.instanceId === current.instanceId);
  if (!row?.instance.pickerModels || !current.model) return current;
  const cell = row.cells[pickerColumn(row, current.model)];
  return cell && !cell.options.some(option => option.id === current.model)
    ? selectPickerModel(row.instance, cell.options[0]!.id, current) : current;
}

export function movePicker(rows: PickerRow[], current: ModelSelection, key: string): ModelSelection {
  current = pickerDraft(rows, current);
  const models = pickerModels(rows);
  const index = models.findIndex((item) => item.instance.instanceId === current.instanceId && item.cell.options.some((option) => option.id === current.model));
  const row = models[index];
  if (!row) return current;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const options = pickerEfforts(row, row.cell);
    const selected = options.findIndex((option) => option.model ? option.model === current.model : option.effort === current.effort);
    const start = selected < 0 ? (key === "ArrowRight" ? -1 : 0) : selected;
    const target = options[(start + (key === "ArrowLeft" ? -1 : 1) + options.length) % options.length];
    return target ? selectPickerEffort(current, target) : current;
  }
  if (key === "ArrowUp" || key === "ArrowDown") {
    const direction = key === "ArrowUp" ? -1 : 1;
    const target = models[(index + direction + models.length) % models.length]!;
    const tier = row.instance.driverKind === "antigravityAgent" ? current.model.match(/-(low|medium|high|xhigh)$/)?.[0] : undefined;
    const option = (tier && target.cell.options.find((option) => option.id.endsWith(tier))) || target.cell.options[0]!;
    // Antigravity encodes effort in the model id with no selection.effort, so
    // a bare jump would lose it: carry the tier across when the target speaks
    // effort. Antigravity targets keep their id-encoded tiers effort-free.
    const encoded = tier?.slice(1) as ModelSelection["effort"];
    const previous = !current.effort && encoded && target.instance.driverKind !== "antigravityAgent"
      ? { ...current, effort: encoded }
      : current;
    return selectPickerModel(target.instance, option.id, previous);
  }
  return current;
}
