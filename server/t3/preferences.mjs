import { selectModel } from "../../lab/t3/live/models.mjs";

const nativeIds = new Map([["claude", "claudeAgent"], ["grok", "grokAgent"], ["antigravity", "gemini"]]);
const sharedIds = new Map([...nativeIds].map(([shared, native]) => [native, shared]));

export function chatPreferences(instances, current, store, pick) {
  function selection() {
    const bot = current();
    const saved = bot.pendingModelSelection ?? store.selection() ?? bot.modelSelection;
    const { instanceId, model, effort } = saved;
    const id = nativeIds.get(instanceId) ?? instanceId;
    const requested = { instanceId: id, model, ...(effort && { effort }) };
    if (saved.mode !== "automatic") return requested;
    const options = instances();
    try { return selectModel(options, requested); } catch {
      const profile = options.find(p => p.instanceId === id) ?? options[0];
      return profile ? { instanceId: profile.instanceId, model: profile.models.default } : requested;
    }
  }
  return {
    instances, selection,
    pick(value) {
      const bot = current();
      if (!pick) return store.select(value);
      pick(bot.id, { ...value, instanceId: sharedIds.get(value.instanceId) ?? value.instanceId, mode: "pinned" });
      store.select(null);
    },
  };
}
