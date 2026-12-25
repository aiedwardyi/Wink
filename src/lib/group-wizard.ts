// Pure step logic for the New group wizard: engine suggestions, local bot
// naming, and the create payloads. No React, no I/O — unit-tested below.
import type { InstanceInfo } from "@/state/store";
import { isHandPickedEngineKind, isRetiredEngineKind, RETIRED_PICKER_MODEL_IDS } from "../../shared/model-selection.ts";
import { currentModel } from "../../shared/replaced-models.ts";
import { pickerInstances } from "./cross-model-picker";

/** An engine row the host can actually run a turn on. */
export function isEngineConnected(instance: InstanceInfo): boolean {
  return instance.snapshot.state === "available" && instance.snapshot.authenticated !== false;
}

/** Keep disconnected current engines selectable, excluding account copies. */
export function wizardEngineOptions(
  instances: InstanceInfo[],
  current: InstanceInfo | null,
): InstanceInfo[] {
  const connected = pickerInstances(instances)
    .filter(isEngineConnected)
    .filter((i) => !isRetiredEngineKind(i.driverKind));
  current = current ? pickerInstances([current])[0] ?? null : null;
  if (current && !isRetiredEngineKind(current.driverKind) && !connected.some((i) => i.instanceId === current.instanceId)) {
    return [current, ...connected];
  }
  return connected;
}

/** Antigravity offers live tiered Gemini models, mirroring the main picker
 * cells (drops retired/replaced models and legacy customs). */
const ANTIGRAVITY_MODEL_PATTERN = /^(gemini-.+)-(xhigh|high|medium|low)$/;

export interface WizardModelOption {
  id: string;
  label: string;
}

/** Model options offered for a wizard row; other engines are unchanged. */
export function wizardModelOptions(instance: InstanceInfo): WizardModelOption[] {
  const options = instance.models.options.filter((option) => !RETIRED_PICKER_MODEL_IDS.includes(option.id));
  if (instance.driverKind !== "antigravityAgent") return options;
  const curated = options.filter((option) => {
    if (option.custom) return false;
    const match = option.id.match(ANTIGRAVITY_MODEL_PATTERN);
    if (!match) return false;
    return !RETIRED_PICKER_MODEL_IDS.includes(match[1]!) && currentModel("antigravityAgent", option.id) === option.id;
  });
  return curated.length ? curated : options;
}

/** Resolve the row model against the offered options so the select never
 * goes blank: a requested model outside the offered set falls back to
 * Hydrogen High, then Medium, for a Gemini engine, else the first offered option. */
export function resolveWizardModel(instance: InstanceInfo, model: string | null): string {
  const offered = wizardModelOptions(instance);
  const requested = model ?? instance.models.default;
  if (offered.some((option) => option.id === requested)) return requested;
  if (instance.driverKind === "antigravityAgent") {
    const hydrogen = offered.find((option) => option.id === "gemini-4-hydrogen-high")
      ?? offered.find((option) => option.id === "gemini-4-hydrogen-medium")
      ?? offered.find((option) => option.id.startsWith("gemini-4-hydrogen-"));
    if (hydrogen) return hydrogen.id;
  }
  return offered[0]?.id ?? requested;
}

export interface EnginePick {
  instance: InstanceInfo;
  /** True when the pick is not one of the preferred kinds. */
  substituted: boolean;
}

/** First connected instance in prefer-kind order, else first connected. */
export function suggestEngine(
  instances: InstanceInfo[],
  preferKinds: readonly string[],
  excludeInstanceIds?: ReadonlySet<string>,
): EnginePick | null {
  const open = pickerInstances(instances).filter((i) => isEngineConnected(i) && !isRetiredEngineKind(i.driverKind) && !isHandPickedEngineKind(i.driverKind) && !excludeInstanceIds?.has(i.instanceId));
  for (const kind of preferKinds) {
    const hit = open.find((i) => i.driverKind === kind);
    if (hit) return { instance: hit, substituted: false };
  }
  const fallback = open[0];
  return fallback ? { instance: fallback, substituted: true } : null;
}

export interface WizardBotSelection {
  instanceId: string;
  model: string;
}

export interface WizardBotPayload {
  name: string;
  modelSelection: WizardBotSelection;
}

export function newBotPayload(name: string, selection: WizardBotSelection): WizardBotPayload {
  return { name: name.trim(), modelSelection: selection };
}

export interface WizardGroupPayload {
  name: string;
  memberIds: string[];
  setup: { bulletin: ""; defaultResponder: { kind: "everyone" } };
}

/** Payload for POST /api/groups from the wizard: everyone replies, no
 * shared folder, empty instructions, no section, setup already complete so
 * the old setup screen never appears. */
export function groupCreatePayload(name: string, memberIds: string[]): WizardGroupPayload {
  return { name, memberIds, setup: { bulletin: "", defaultResponder: { kind: "everyone" } } };
}


