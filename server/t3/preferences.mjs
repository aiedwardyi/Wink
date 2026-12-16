import { nativeIds, sharedIds } from "./instance-ids.ts";

// Wink saves a Gemini model with its effort in the name. The engine lists the model and its efforts apart.
const tier = /^(gemini-.+)-(low|medium|high|xhigh)$/;

function native({ instanceId, model, effort }) {
  const id = nativeIds.get(instanceId) ?? instanceId;
  const [, family, level] = (id === "gemini" && tier.exec(model)) || [];
  const choice = family ? { model: family, effort: level } : { model, effort };
  return { instanceId: id, model: choice.model, ...(choice.effort && { effort: choice.effort }) };
}

function shared({ instanceId, model, effort, ...rest }) {
  const id = sharedIds.get(instanceId) ?? instanceId;
  if (instanceId === "gemini" && model.startsWith("gemini-") && !tier.test(model)) {
    return { ...rest, instanceId: id, model: model + "-" + (effort ?? "high") };
  }
  return { ...rest, instanceId: id, model, ...(effort && { effort }) };
}

export function chatPreferences(instances, current, store, pick) {
  function selection(header) {
    const bot = current();
    const saved = header ?? bot.pendingModelSelection ?? store.selection() ?? bot.modelSelection;
    const requested = native(saved);
    const profile = instances().find(p => p.instanceId === requested.instanceId);
    const option = profile?.models.options.find(row => row.id === requested.model);
    // Another engine never answers for this bot unless the person picks it.
    if (!option) return saved.mode === "automatic" && profile ? { instanceId: profile.instanceId, model: profile.models.default } : requested;
    const { effort, ...choice } = requested;
    return option.effortLevels?.includes(effort) ? requested : choice;
  }
  return {
    instances, selection,
    pick(value) {
      const bot = current();
      if (!pick) return store.select(value);
      pick(bot.id, { ...shared(value), mode: "pinned" });
      store.select(null);
    },
  };
}
