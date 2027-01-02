import { SIGNED_OUT, SIGN_IN_UNCONFIRMED } from "../shared/chat-error.ts";
import { providerDestination } from "../shared/local-models.ts";
import { currentModelEffort, isEffortOffered, isGrok5 } from "../shared/model-effort.ts";
import { modelRequirements } from "../shared/model-selection.ts";
import { currentModel, offeredModel, PREVIOUS_CODEX_ASTRA, savedModel } from "../shared/replaced-models.ts";
import { AccountError, type AccountService } from "./accounts.ts";
import { automaticSiblings, type AutomaticCandidate, type AutomaticCapability, type AutomaticRotation } from "./automatic-selection.ts";
import type { ModelCatalog, ModelSelection, ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { isAstra } from "./limit-rotation.ts";
import { listsModel, offeredDefault } from "./plan-models.ts";
import { noteGenerator, type NoteLimits } from "./memory-pass.ts";
import type { RetryAccount } from "./steer-queue.ts";
import type { BotRecord, Store } from "./store.ts";
import { summaryInstance } from "./summary-instance.ts";
import { ENGINE_NAMES } from "./turn-context.ts";

export { SIGNED_OUT, SIGN_IN_UNCONFIRMED };
const cliMissing = (engine: string) => `${engine} isn't installed or isn't answering on this PC.`;

export class BotAccounts {
  private readonly accounts: AccountService;
  private readonly registry: ProviderRegistry;
  private readonly store: Store;
  private readonly rotation?: () => AutomaticRotation | undefined;
  private readonly geminiKeyMode?: () => boolean;
  private readonly captured: (threadId: string) => ProviderInstance | null;

  constructor(accounts: AccountService, registry: ProviderRegistry, store: Store, hooks: {
    rotation?(): AutomaticRotation | undefined;
    geminiKeyMode?(): boolean;
    captured(threadId: string): ProviderInstance | null;
  }) {
    this.accounts = accounts;
    this.registry = registry;
    this.store = store;
    this.captured = hooks.captured;
    this.rotation = hooks.rotation;
    this.geminiKeyMode = hooks.geminiKeyMode;
  }

  resolve(bot: Pick<BotRecord, "modelSelection">, required: readonly AutomaticCapability[] = [], fresh = false, tried?: ReadonlySet<string>): ModelSelection {
    const saved = this.normalizeEffort(bot.modelSelection);
    const selection = this.offered(this.catalogInstanceId(saved), this.current(saved));
    const accountId = this.routedAccount(selection.instanceId);
    const supports = (instance: ProviderInstance) => required.every(capability =>
      capability === "approvalReview" ? !!instance.reviewPermission : instance.adapter.capabilities[capability] === true);
    const rotation = fresh && this.rotation?.();
    if (rotation) {
      const id = accountId ?? selection.instanceId;
      const main = this.registry.get(id);
      const local = providerDestination(main?.driverKind, selection.model, main?.models);
      for (const slot of local ? [] : automaticSiblings(id, selection.model, rotation, tried)) {
        try {
          if (supports(this.validate(slot.id, selection))) return { ...selection, instanceId: slot.id };
        } catch (error) { if (!(error instanceof AccountError)) throw error; }
      }
    }
    if (!accountId) {
      if (this.accounts.drains[selection.instanceId]) throw new AccountError("This account is draining. Use Set as Main on the Usage page");
      if (this.accounts.get(selection.instanceId)) throw new AccountError("Use Set as Main on the Usage page before starting this engine");
      if (this.registry.accountBlocked(selection.instanceId)) throw new AccountError(this.blocked(selection.instanceId));
      return selection;
    }
    const instance = this.validate(accountId, selection, undefined, true);
    if (!supports(instance)) {
      throw new AccountError("This account cannot run this bot's tools. Use Set as Main on the Usage page to choose another account");
    }
    return { ...selection, instanceId: accountId };
  }

  forWake(bot: BotRecord, modelSelection: ModelSelection, tried?: ReadonlySet<string>): ModelSelection {
    return this.resolve({ modelSelection }, modelRequirements(bot), true, tried);
  }

  forRetry(selection: ModelSelection, { id, generation }: RetryAccount): ModelSelection {
    if (isGrok5(selection.model)) selection = this.offered(id, selection);
    const instance = this.validate(id, selection);
    if ((this.accounts.get(id)?.of ?? id) !== selection.instanceId || (instance.account?.generation ?? 0) !== generation) {
      throw new AccountError(SIGN_IN_UNCONFIRMED);
    }
    return { ...selection, instanceId: id };
  }

  instance(bot: BotRecord, threadId = bot.activeThreadId ?? bot.threadId): ProviderInstance | null {
    const captured = this.captured(threadId);
    if (captured) return captured;
    try { return this.registry.get(this.resolve(bot).instanceId); } catch { return null; }
  }

  catalogInstanceId(selection: ModelSelection) {
    return this.routedAccount(selection.instanceId) ?? selection.instanceId;
  }

  /** A message names the engine: an account id means nothing on another PC, and a new Main is no model switch. */
  messageModel(selection: ModelSelection): ModelSelection {
    return { ...selection, instanceId: this.accounts.get(selection.instanceId)?.of ?? selection.instanceId };
  }

  normalizeEffort(selection: ModelSelection): ModelSelection {
    const kind = this.registry.get(this.catalogInstanceId(selection))?.driverKind;
    const effort = currentModelEffort(kind, selection.effort);
    return effort === selection.effort ? selection : { ...selection, effort };
  }

  pickerInstances<T extends { instanceId: string; snapshot: ProviderSnapshot; models?: ModelCatalog }>(instances: T[]): Array<T & { pickerSnapshot?: ProviderSnapshot; pickerModels?: ModelCatalog }> {
    const rotation = this.rotation?.();
    const logins = rotation?.offers && rotation.snapshot();
    return instances.map((instance) => {
      if (this.accounts.get(instance.instanceId)) return instance;
      const base = instance.instanceId;
      const id = this.routedAccount(base);
      const main = instances.find(row => row.instanceId === (id ?? base));
      const catalog = main?.models ?? instance.models;
      const siblings = logins?.filter(slot => slot.base === base);
      const blocked = siblings && !siblings.length && rotation?.login(id ?? base, true);
      if (blocked && !blocked.keyMode && rotation?.pastDue?.(blocked.id)) siblings?.push(blocked);
      let pickerModels = id ? main?.models : undefined;
      if (catalog && siblings && rotation?.offers && (siblings.length || (blocked && !blocked.keyMode))) {
        const options = new Map<string, ModelCatalog["options"][number]>();
        const ordered = [...siblings.filter(slot => slot.id === main?.instanceId), ...siblings.filter(slot => slot.id !== main?.instanceId)];
        for (const slot of ordered) {
          if (!rotation.allowed(slot)) continue;
          const models = instances.find(row => row.instanceId === slot.id)?.models;
          for (const option of models?.options ?? []) {
            if (slot.engine === "grok" && slot.id !== main?.instanceId && isGrok5(option.id)) continue;
            if (option.custom || options.has(option.id) || !rotation.offers(slot.id, option.id)) continue;
            options.set(option.id, option);
          }
        }
        for (const option of catalog.options) if (option.custom) options.set(option.id, option);
        pickerModels = { ...catalog, options: [...options.values()], default: options.has(catalog.default) ? catalog.default : options.keys().next().value ?? "" };
      }
      if (!id && !this.accounts.drains[base]) return pickerModels ? { ...instance, pickerSnapshot: instance.snapshot, pickerModels } : instance;
      return { ...instance, pickerSnapshot: id && this.registry.accountChecking(id) ? { state: "checking" }
        : id && this.available(id) && main ? main.snapshot
          : { state: "unavailable", cliMissing: main?.snapshot.cliMissing ?? instance.snapshot.cliMissing, reason: main?.snapshot.reason },
        ...(pickerModels && { pickerModels }),
      };
    });
  }

  accountInstances<T extends { instanceId: string }>(instances: T[]): Array<T & {
    accountOf?: string; accountMain?: boolean; accountState?: "pending" | "ready" | "stopped"; drain?: AccountService["drains"][string];
  }> {
    const accounts = this.accounts.list();
    return instances.map((instance) => {
      const account = accounts.find((row) => row.id === instance.instanceId);
      if (!account) return instance;
      return { ...instance, accountOf: account.of, accountMain: !account.error && this.accounts.isDefault(account.id),
        accountState: account.existing && this.registry.accountStopped(account.id) ? "stopped" as const : account.state,
        ...(this.accounts.shownDrain(account.id) ? { drain: this.accounts.shownDrain(account.id) } : {}),
      };
    });
  }

  /** A saved id Wink replaced runs as its replacement, whichever path carried it in. */
  private current(selection: ModelSelection): ModelSelection {
    const instance = this.registry.get(this.catalogInstanceId(selection));
    if (!instance) return selection;
    const model = currentModel(instance.driverKind, selection.model);
    if (selection.model === PREVIOUS_CODEX_ASTRA.id && instance.modelForTurn?.(model) === selection.model) return selection;
    return model === selection.model ? selection : { ...selection, model };
  }

  private offered(id: string, selection: ModelSelection): ModelSelection {
    const instance = this.registry.get(id);
    if (instance?.driverKind === "grokAgent" && isGrok5(selection.model)) {
      const model = instance.models.options.find(option => isGrok5(option.id))?.id;
      return model && model !== selection.model ? { ...selection, model } : selection;
    }
    if (instance?.driverKind !== "antigravityAgent" && instance?.driverKind !== "codex") return selection;
    const listed = listsModel(instance.models, selection.model);
    if (listed && instance.driverKind === "codex" && selection.model === PREVIOUS_CODEX_ASTRA.id) return selection;
    if (!listed && this.canHandOff(instance, selection.model)) return selection;
    const model = offeredModel(instance.driverKind, instance.models, selection.model);
    return model === selection.model ? selection : { ...selection, model };
  }

  checkSelection(selection: ModelSelection): ModelSelection {
    if (/^acct_[0-9a-f-]{36}$/.test(selection.instanceId)) throw new AccountError("Use Set as Main on the Usage page to choose this engine's account", 400);
    selection = this.normalizeEffort(selection);
    const accountId = this.routedAccount(selection.instanceId);
    if (isGrok5(selection.model)) selection = this.offered(accountId ?? selection.instanceId, selection);
    if (accountId) this.validate(accountId, this.current(selection));
    const kind = this.registry.get(accountId ?? selection.instanceId)?.driverKind;
    const model = kind ? savedModel(kind, selection.model) : selection.model;
    return model === selection.model ? selection : { ...selection, model };
  }

  async automaticRoute(selection: ModelSelection) {
    const instance = this.registry.get(this.catalogInstanceId(selection));
    if (providerDestination(instance?.driverKind, selection.model, instance?.models)) return selection;
    const model = await instance?.resolveLocalModel?.(selection.model);
    if (model === null) throw new AccountError("model is unavailable");
    return model ? { ...selection, model } : selection;
  }

  defaultModel(instance: ProviderInstance) {
    return offeredDefault(instance.instanceId, instance.models, this.rotation?.()?.offers);
  }

  automaticCandidate(candidate: AutomaticCandidate, lookup: (id: string) => AutomaticCandidate | undefined): AutomaticCandidate {
    const accountId = this.routedAccount(candidate.instanceId);
    if (!accountId) return this.accounts.drains[candidate.instanceId] ? { ...candidate, available: false } : candidate;
    const selected = accountId === candidate.instanceId ? candidate : lookup(accountId);
    return { ...(selected ?? candidate), instanceId: candidate.instanceId, accountOf: candidate.accountOf,
      available: Boolean(selected?.available && this.available(accountId)),
    };
  }

  private validateMain(id: string) {
    const account = this.accounts.list().find((row) => row.id === id);
    if (!account) throw new AccountError("Unknown account", 404);
    if (!this.available(id)) throw new AccountError("This account is unavailable or draining. Sign in again in Settings > Connections", 409, "main-unavailable");
    for (const bot of this.visibleBots()) {
      for (const selection of this.selections(bot)) if (selection.instanceId === account.of) this.validate(id, this.offered(id, selection), bot);
    }
    return account.of;
  }

  useForBots(id: string, guard?: () => boolean) {
    return this.accounts.setDefault(this.validateMain(id), id, guard);
  }

  canRotate(id: string, selection: ModelSelection, requirements: (bot: BotRecord) => AutomaticCapability[], requester: BotRecord) {
    try {
      const base = this.validateMain(id);
      const instance = this.validate(id, selection);
      if (!listsModel(instance.models, selection.model) && !(instance.driverKind === "codex" && isAstra(selection.model))) return false;
      const supports = (bot: BotRecord) => requirements(bot).every(capability =>
        capability === "approvalReview" ? Boolean(instance.reviewPermission) : instance.adapter.capabilities[capability] === true);
      if (!supports(requester) || this.offered(id, selection).model !== selection.model) return false;
      return this.visibleBots().every(bot => !this.selections(bot).some(choice => choice.instanceId === base) || supports(bot));
    } catch { return false; }
  }

  // undefined: no Main configured. null: Main configured but unavailable.
  mainAccount(of: string) {
    const id = this.routedAccount(of);
    return id ? (this.available(id) ? this.accounts.get(id) : null) : undefined;
  }

  noteAccount() {
    const claude = this.registry.instances().find((instance) => instance.driverKind === "claudeAgent" && !instance.account && instance.enabled && instance.generateText);
    const id = claude && this.routedAccount(claude.instanceId);
    return id ? { instanceId: id, available: this.available(id) } : undefined;
  }

  notes(bot: Pick<BotRecord, "modelSelection">, usage?: NoteLimits) {
    if (this.registry.get(bot.modelSelection.instanceId)?.driverKind === "claudeAgent") {
      return noteGenerator(this.registry.instances(), this.noteAccount(), undefined, usage);
    }
    try {
      const selection = this.resolve(bot);
      if (!this.registry.accountAvailable(selection.instanceId, true)) return null;
      const instance = this.registry.get(selection.instanceId);
      return instance ? noteGenerator([], undefined, summaryInstance(instance, selection.model), usage) : null;
    } catch {
      return null;
    }
  }

  references(bot: BotRecord, id: string): boolean {
    return this.selections(bot).some((selection) => (this.accounts.defaultFor(selection.instanceId) ?? selection.instanceId) === id);
  }

  hasReferences(id: string) {
    return this.accounts.list().some((row) => row.id === id && this.accounts.isDefault(id)) || this.store.bots.some((bot) => this.references(bot, id));
  }

  destination(id: string, destinationId: string) {
    const source = this.accounts.list().find((row) => row.id === id);
    const destination = this.accounts.list().find((row) => row.id === destinationId);
    if (!source || !destination || id === destinationId || source.of !== destination.of) throw new AccountError("Choose a different account of this profile by id", 400);
    if (!this.available(destinationId)) throw new AccountError("The destination account is unavailable or draining");
    for (const bot of this.visibleBots()) {
      for (const selection of this.selections(bot)) {
        if ((this.accounts.defaultFor(selection.instanceId) ?? selection.instanceId) === id) this.validate(destinationId, this.offered(destinationId, selection));
      }
    }
    return { of: destination.of, accountId: destinationId };
  }

  // Hidden bots never block Main: the user cannot see them, and resolve() refuses one un-hidden on a missing model.
  private visibleBots() {
    return this.store.bots.filter((bot) => !bot.hidden);
  }

  private selections(bot: BotRecord) {
    return bot.pendingModelSelection ? [bot.modelSelection, bot.pendingModelSelection] : [bot.modelSelection];
  }

  routedAccount(of: string) {
    const base = this.registry.get?.(of);
    if (base?.driverKind === "antigravityAgent" && !base.account && (this.geminiKeyMode?.() ?? base.adapter?.capabilities?.rateLimits === false)) return undefined;
    const id = this.accounts.defaultFor(of) ?? of;
    const drain = this.accounts.drains[id];
    return drain && drain.phase !== "failed" ? drain.destinationId : id !== of ? id : undefined;
  }

  private available(id: string) {
    const account = this.accounts.get(id);
    return !this.accounts.drains[id] && (!account || account.state === "ready") && this.registry.accountAvailable(id);
  }

  // Same order as the Usage board: a blocked account is only signed out once its CLI answers and its sign-in was checked.
  private blocked(id: string) {
    const account = this.accounts.get(id);
    const of = account?.of ?? id;
    if (this.registry.cliMissing(id) || this.registry.cliMissing(of)) return cliMissing(ENGINE_NAMES.get(this.registry.get(of)?.driverKind ?? "") ?? "This engine");
    return account?.state === "ready" ? SIGN_IN_UNCONFIRMED : SIGNED_OUT;
  }

  private canHandOff(instance: ProviderInstance, model: string) {
    if (instance.driverKind === "grokAgent" && isGrok5(model)) return false;
    const rotation = this.rotation?.();
    if (!rotation?.offers || providerDestination(instance.driverKind, model, instance.models)) return false;
    const base = instance.account?.of ?? instance.instanceId;
    const known = instance.driverKind === "codex" ? /^(?:openai::)?gpt-6(?:\.\d+)?-(?:astra|luna|sol|terra)$/.test(model)
      : instance.driverKind === "antigravityAgent" && /^gemini-4-[\w-]+-(?:low|medium|high|xhigh)$/.test(model);
    return rotation.snapshot().some(slot => slot.base === base && rotation.allowed(slot) && (known || rotation.offers!(slot.id, model)));
  }

  private validate(id: string, selection: ModelSelection, bot?: BotRecord, forTurn = false) {
    const instance = this.registry.get(id);
    if (!instance || !this.available(id)) {
      throw new AccountError(!this.accounts.drains[id] && this.registry.accountBlocked(id) ? this.blocked(id) : "This account is unavailable or draining. Sign in again in Settings > Connections");
    }
    if (instance.matchesLogin) {
      const matches = instance.matchesLogin();
      if (matches === false) throw new AccountError(SIGNED_OUT);
      if (matches === undefined && !(forTurn && this.registry.canWaitForLogin(id))) throw new AccountError(SIGN_IN_UNCONFIRMED);
    }
    if (!listsModel(instance.models, selection.model) && !this.canHandOff(instance, selection.model)) {
      throw new AccountError("This account does not offer the selected model; choose a model first", 400, bot && "main-model", bot?.name);
    }
    const effort = currentModelEffort(instance.driverKind, selection.effort);
    if (effort && !isEffortOffered(instance.driverKind, selection.model, effort, instance.adapter.capabilities.effortLevels ?? [])) {
      throw new AccountError("This account does not offer the selected effort; choose an effort first", 400, bot && "main-effort", bot?.name);
    }
    return instance;
  }
}
