import { ASTRA_ROLLOUT_RECHECK_MS } from "../shared/codex-astra.ts";
import { providerDestination } from "../shared/local-models.ts";
import { CODEX_ASTRA, currentModel, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { steadyNow } from "../shared/steady-time.ts";
import type { ModelCatalog, ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import { PaymentRequired, PlanModelError } from "./drivers/engine-errors.ts";
import { modelLimitReached } from "../shared/usage-limits.ts";
import { alias, modelWindows, nextEngines, planIncludesModel, sameLogin, successors, type Rotation } from "./limit-rotation.ts";

type Generate = NonNullable<ProviderInstance["generateText"]>;
const sent = Symbol("handoff");
type Options = NonNullable<Parameters<Generate>[1]> & { [sent]?: boolean };
type Sources = {
  instance(id: string): ProviderInstance | null;
  snapshot(id: string): ProviderSnapshot | undefined;
  rotation(): Rotation;
  payment?(id: string, due: PaymentRequired | null): void;
};

const bare = (model: string) => model.replace(/^openai::/, "");

export function listsModel(catalog: ModelCatalog, model: string) {
  const id = bare(model);
  return id === catalog.default || catalog.options.some(option => option.id === id || option.id === model);
}

export function offeredDefault(id: string, catalog: ModelCatalog, offers?: Rotation["offers"]) {
  if (!offers || offers(id, catalog.default)) return catalog.default;
  return catalog.options.find(option => !option.custom && offers(id, option.id))?.id;
}

type PlanCatalog = { plan?: string; account?: string; ids?: ReadonlySet<string>; recheckAstraAt: number };

export class PlanModels {
  private readonly sources: Sources;
  private readonly catalogs = new WeakMap<ProviderInstance, PlanCatalog>();

  constructor(sources: Sources) { this.sources = sources; }

  private scope(instance: ProviderInstance) {
    const snapshot = this.sources.snapshot(instance.instanceId);
    const plan = this.sources.rotation().stored?.(instance.instanceId)?.planType ?? snapshot?.planType;
    const account = snapshot?.accountIdentity ?? snapshot?.account;
    const cached = this.catalogs.get(instance);
    if (cached && cached.account === account && cached.plan === plan) return cached;
    const scope: PlanCatalog = { account, plan, recheckAstraAt: steadyNow() + ASTRA_ROLLOUT_RECHECK_MS };
    this.catalogs.set(instance, scope);
    return scope;
  }

  planCatalog(id: string) {
    const instance = this.sources.instance(id);
    if (instance?.driverKind !== "codex") return;
    const scope = this.scope(instance);
    return scope.plan === "free" ? scope.ids : undefined;
  }

  includes(instance: ProviderInstance, model: string) {
    if (instance.driverKind !== "codex") return true;
    const { plan, ids } = this.scope(instance);
    return planIncludesModel(plan, model, ids);
  }

  hasModelList(id: string) {
    return this.sources.instance(id)?.subscriptionModels !== undefined;
  }

  offers(id: string, model: string) {
    const instance = this.sources.instance(id);
    if (instance?.driverKind === "codex" && model === PREVIOUS_CODEX_ASTRA.id) {
      return (instance.subscriptionModels?.has(model) === true || this.runsPrevious(id)) && this.includes(instance, model);
    }
    return !!instance && this.includes(instance, model) && listsModel(instance.models, model);
  }

  /** This account was just refused GPT-6.3 or lists only GPT-6.2. */
  runsPrevious(id: string) {
    return this.sources.instance(id)?.modelForTurn?.(CODEX_ASTRA.id) === PREVIOUS_CODEX_ASTRA.id;
  }

  private listedAstra(instance: ProviderInstance, model: string) {
    if (instance.driverKind !== "codex" || currentModel("codex", bare(model)) !== CODEX_ASTRA.id) return;
    const listed = instance.subscriptionModels;
    if (!listed?.has(PREVIOUS_CODEX_ASTRA.id) || listed.has(CODEX_ASTRA.id)) return;
    const scope = this.scope(instance);
    if (!planIncludesModel(scope.plan, PREVIOUS_CODEX_ASTRA.id, scope.ids)) return;
    if (steadyNow() >= scope.recheckAstraAt) {
      scope.recheckAstraAt = steadyNow() + ASTRA_ROLLOUT_RECHECK_MS;
      // Only a new list moves the chat to 6.3: trying it on a message would cost the session.
      void instance.refreshModels?.().catch(() => {});
    }
    return PREVIOUS_CODEX_ASTRA.id;
  }

  attach(instance: ProviderInstance) {
    const { adapter, instanceId: id, driverKind: provider } = instance;
    if (provider === "codex" && instance.refreshModels) {
      const refresh = instance.refreshModels.bind(instance);
      instance.refreshModels = async () => {
        const scope = this.scope(instance);
        const prior = instance.subscriptionModels;
        await refresh();
        if (scope === this.scope(instance) && instance.subscriptionModels !== prior) scope.ids = instance.subscriptionModels;
      };
    }
    if (provider === "codex") {
      const listed = (model: string) => {
        const slot = this.listedAstra(instance, model) === PREVIOUS_CODEX_ASTRA.id && this.sources.rotation().login(id);
        return slot && !slot.keyMode ? PREVIOUS_CODEX_ASTRA.id : model;
      };
      const send = adapter.sendTurn.bind(adapter);
      adapter.sendTurn = input => {
        const model = input.model ?? instance.models.default;
        const runs = input.exactModel ? model : listed(model);
        return send(runs === model ? input : { ...input, model: runs });
      };
      const modelForTurn = instance.modelForTurn?.bind(instance);
      // The chat stays in its session only when this names the model that the turn runs.
      if (modelForTurn) instance.modelForTurn = model => modelForTurn(listed(model));
    }

    const generate = instance.generateText?.bind(instance);
    if (generate) instance.generateText = async (prompt, opts: Options = {}) => {
      const model = opts.model ?? opts.quick?.model ?? instance.textModel ?? opts.fallbackModel ?? instance.models.default;
      const rotation = this.sources.rotation();
      const picked = !opts[sent] && this.listedAstra(instance, model) === PREVIOUS_CODEX_ASTRA.id ? PREVIOUS_CODEX_ASTRA.id : model;
      const pastDue = rotation.pastDue?.(id);
      const login = rotation.login(id, pastDue);
      if (!login || login.keyMode || providerDestination(provider, model, instance.models) || !rotation.allowed(login)) return generate(prompt, opts);
      const source = { ...login };
      const current = () => sameLogin(source, rotation.login(id, true)) && rotation.allowed(source) && this.sources.instance(id) === instance;
      let failure: unknown;
      if (opts[sent] || !pastDue) {
        try {
          const answer = await generate(prompt, picked === model ? opts : {
            ...opts, model: picked, ...(opts.quick && { quick: { ...opts.quick, model: picked } }),
          });
          if (pastDue && current()) this.sources.payment?.(id, null);
          return answer;
        } catch (error) {
          if (!(error instanceof PlanModelError || error instanceof PaymentRequired) || opts.signal?.aborted || !current()) throw error;
          if (error instanceof PaymentRequired) this.sources.payment?.(id, error);
          if (opts[sent]) throw error;
          failure = error;
        }
      }
      const slots = rotation.snapshot(id);
      const attempted = new Set([alias(source)]);
      const same = successors(slots, source, attempted);
      if (pastDue) same.push(source);
      for (const slot of slots) slot.mainId = rotation.main(slot.base);
      const others = nextEngines({ slots, attempted, visited: new Set([source.base]) }, source);
      for (const slot of [...same, ...others]) {
        const key = alias(slot);
        const original = slot === source;
        if ((!original && attempted.has(key)) || slot.keyMode || !rotation.allowed(slot) || !sameLogin(slot, rotation.login(slot.id, original))) continue;
        attempted.add(key);
        const target = this.sources.instance(slot.id);
        if (!target?.generateText) continue;
        const preferred = target.textModel ?? target.models.default;
        const astra = !original && slot.base === source.base ? this.listedAstra(target, model) : undefined;
        const chosen = original ? picked : slot.base === source.base ? astra ?? currentModel(provider, model)
          : this.includes(target, preferred) ? preferred : offeredDefault(slot.id, target.models, rotation.offers);
        if (!chosen || providerDestination(target.driverKind, chosen, target.models)) continue;
        if (!original && (!this.includes(target, chosen) || (!astra && chosen !== target.textModel && !listsModel(target.models, chosen)) ||
            modelLimitReached(modelWindows(rotation.stored?.(slot.id), chosen), chosen, Date.now()))) continue;
        if (opts.signal?.aborted || !current()) throw opts.signal?.reason ?? failure;
        const options: Options = { ...opts, model: chosen, [sent]: true,
          ...(opts.quick && { quick: slot.base === source.base ? { ...opts.quick, model: chosen } : { model: chosen } }) };
        try { return await target.generateText(prompt, options); }
        catch (error) {
          if (!(error instanceof PlanModelError || error instanceof PaymentRequired)) throw error;
          failure = error;
        }
      }
      throw failure;
    };
  }
}
