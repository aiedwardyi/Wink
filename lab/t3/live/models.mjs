import { EFFORT_LEVELS } from "../../../server/contracts.ts";

// T3 0.1.16 client-runtime modelTraits and threadExecution, including ACP's explicit role.
const reasoningIds = new Set([
  "reasoningEffort", "effort", "reasoning", "variant", "reasoning_effort", "thinking_level", "thought_level", "thinking",
]);
const catalogs = new WeakSet();
const validated = new WeakMap();
const slug = value => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value);
const nonempty = value => typeof value === "string" && value.length > 0 && value.trim() === value;

function unique(list, key) {
  const ids = new Set();
  if (!Array.isArray(list)) throw new TypeError("Expected a full T3 catalog list");
  for (const item of list) {
    const id = item?.[key];
    if (!nonempty(id) || ids.has(id)) throw new TypeError("Invalid or duplicate T3 " + key);
    ids.add(id);
  }
  return list;
}

function reasoning(capabilities, profiles) {
  if (capabilities === null) return;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    throw new TypeError("Invalid T3 model capabilities");
  }
  let { optionDescriptors, optionProfileId } = capabilities;
  if (optionProfileId !== undefined) {
    if (!nonempty(optionProfileId) || optionDescriptors !== undefined || !Object.hasOwn(profiles, optionProfileId)) {
      throw new TypeError("Invalid T3 option profile");
    }
    optionDescriptors = profiles[optionProfileId];
  }
  if (optionDescriptors === undefined) return;
  const selects = unique(optionDescriptors, "id").filter(option => option.type === "select" &&
    (option.role === "reasoning" || (option.role === undefined && reasoningIds.has(option.id))));
  if (selects.length !== 1) return;
  const { id, options, promptInjectedValues = [] } = selects[0];
  if (!Array.isArray(promptInjectedValues) || !promptInjectedValues.every(nonempty)) {
    throw new TypeError("Invalid T3 prompt choices");
  }
  const choices = unique(options, "id").map(choice => choice.id);
  const levels = EFFORT_LEVELS.filter(level => choices.includes(level) && !promptInjectedValues.includes(level));
  if (levels.length) return { effortOptionId: id, effortLevels: Object.freeze(levels) };
}

function profile(provider, profiles) {
  const { instanceId, driver, displayName = instanceId, auth, status, availability, supportedRuntimeModes } = provider;
  if (!slug(instanceId) || !slug(driver) || !nonempty(displayName)) throw new TypeError("Invalid T3 provider");
  if (provider.enabled !== true || provider.installed !== true || provider.modelsRetained ||
      (availability !== undefined && availability !== "available") || provider.unavailableReason !== undefined ||
      (status !== "ready" && status !== "warning") ||
      (auth?.status !== "authenticated" && auth?.status !== "unknown")) return;
  if (supportedRuntimeModes !== undefined &&
      (!Array.isArray(supportedRuntimeModes) || !supportedRuntimeModes.includes("approval-required"))) return;

  const backends = unique(provider.subProviders ?? [], "name");
  const blocked = new Set(unique(provider.updateRequiredModels ?? [], "slug").map(model => model.slug));
  const models = unique(provider.models, "slug").filter(model => {
    if (blocked.has(model.slug)) return false;
    if (model.subProvider === undefined) return status === "ready";
    return backends.some(entry => entry.name === model.subProvider && entry.unavailableReason === undefined);
  });
  if (!models.length) return;
  const options = models.map(model => {
    if (!nonempty(model.name) || typeof model.isCustom !== "boolean") throw new TypeError("Invalid T3 model");
    return Object.freeze({
      id: model.slug, label: model.name, custom: model.isCustom, ...reasoning(model.capabilities, profiles),
    });
  });
  const builtIn = models.filter(model => !model.isCustom);
  const preferred = builtIn.find(model => model.isDefault === true) ?? builtIn[0] ?? models[0];
  const effortLevels = EFFORT_LEVELS.filter(level => options.some(option => option.effortLevels?.includes(level)));
  return Object.freeze({
    instanceId, driverKind: driver, displayName,
    snapshot: Object.freeze({ state: "available", ...(auth.status === "authenticated" && { authenticated: true }) }),
    capabilities: Object.freeze({ queueing: true, ...(effortLevels.length && { effortLevels: Object.freeze(effortLevels) }) }),
    models: Object.freeze({ default: preferred.slug, options: Object.freeze(options) }),
  });
}

// Pass server.getConfig's decoded value or a full provider snapshot, never a status delta.
export function catalog(snapshot) {
  const providers = Array.isArray(snapshot) ? snapshot : snapshot?.providers ?? [snapshot];
  const profiles = snapshot?.modelCapabilityProfiles ?? {};
  const instances = unique(providers, "instanceId").map(provider => profile(provider, profiles)).filter(Boolean);
  catalogs.add(instances);
  return Object.freeze(instances);
}

export function selectModel(instances, input) {
  if (!catalogs.has(instances) || !input || typeof input !== "object" || Array.isArray(input) ||
      !Object.hasOwn(input, "instanceId") || !Object.hasOwn(input, "model") ||
      Object.keys(input).some(key => !["instanceId", "model", "effort", "mode"].includes(key)) ||
      (input.mode !== undefined && input.mode !== "pinned")) throw new TypeError("Invalid model selection");
  const { instanceId, model, effort } = input;
  const instance = instances.find(row => row.instanceId === instanceId);
  const option = instance?.models.options.find(item => item.id === model);
  if (!option) throw new Error("Unavailable T3 model");
  if (effort !== undefined && !option.effortLevels?.includes(effort)) throw new Error("Unsupported T3 effort");
  const selection = Object.freeze({ instanceId, model, ...(effort !== undefined && { effort }) });
  validated.set(selection, option.effortOptionId);
  return selection;
}

export function toT3Selection(selection) {
  if (!validated.has(selection)) throw new TypeError("Expected a validated selection");
  const { instanceId, model, effort } = selection;
  if (effort === undefined) return { instanceId, model };
  return { instanceId, model, options: [{ id: validated.get(selection), value: effort }] };
}

export function modelSelector(instances) {
  if (!catalogs.has(instances) || !instances.length) throw new TypeError("Expected a nonempty T3 catalog");
  return input => toT3Selection(selectModel(instances, input));
}
