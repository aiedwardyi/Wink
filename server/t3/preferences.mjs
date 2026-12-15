import { selectModel } from "../../lab/t3/live/models.mjs";

const nativeIds = new Map([["claude", "claudeAgent"], ["grok", "grokAgent"], ["antigravity", "gemini"]]);
const sharedIds = new Map([...nativeIds].map(([shared, native]) => [native, shared]));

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
  function selection() {
    const bot = current();
    const saved = bot.pendingModelSelection ?? store.selection() ?? bot.modelSelection;
    const requested = native(saved);
    if (saved.mode !== "automatic") return requested;
    const options = instances();
    try { return selectModel(options, requested); } catch {
      const profile = options.find(p => p.instanceId === requested.instanceId) ?? options[0];
      return profile ? { instanceId: profile.instanceId, model: profile.models.default } : requested;
    }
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
