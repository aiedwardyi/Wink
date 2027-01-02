import { createHash } from "node:crypto";
import { z } from "zod";

import { providerDestination } from "../shared/local-models.ts";
import { defaultModelEffort, isEffortOffered } from "../shared/model-effort.ts";
import { needsPaidPlan } from "../shared/model-selection.ts";
import { AccountError, type AccountService } from "./accounts.ts";
import { resolveAutomaticSelection, supportsAutomaticBot, type AutomaticCandidate, type AutomaticCapability } from "./automatic-selection.ts";
import { SIGNED_OUT, SIGN_IN_UNCONFIRMED, type BotAccounts } from "./bot-accounts.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance } from "./contracts.ts";
import { grokSubscription } from "./drivers/acp/grok.ts";
import { museSubscription } from "./drivers/acp/muse.ts";
import { antigravitySubscription } from "./drivers/antigravity-auth.ts";
import { codexIdentity, codexLoginKey, codexTurnAuth } from "./drivers/codex-account.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { modelLimitReached } from "../shared/usage-limits.ts";
import { GEMINI_KEY_ENV, runsOnGeminiKey } from "./gemini-key-mode.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { isAstra, type Login } from "./limit-rotation.ts";
import type { LimitWaits } from "./limit-wait.ts";
import type { LimitWait, UsageWaitView } from "./limit-wait-store.ts";
import { automaticContinuity } from "./pending-model.ts";
import { startupTiming } from "./startup-timing.ts";
import type { BotRecord, Store } from "./store.ts";
import { usageAccountName } from "./usage-pc.ts";

const terminalEngines = new Map<string, Login["engine"]>([["grokAgent", "grok"], ["antigravityAgent", "gemini"], ["museAgent", "muse"]]);
const keyConfig = z.object({ auth: z.literal("key") });

export const accountKey = (account = "") => createHash("sha256").update(account.toLowerCase()).digest("hex");

export function subscriptionLabel(slot: Login, row: Pick<LimitWait, "origin"> | undefined, name: { number: number; nickname: string | null } | null, account?: string) {
  const known = row && !row.origin.roomLimitId && usageAccountName(name?.nickname, account);
  if (known) return known;
  const names = { claude: "Claude", codex: "Codex", grok: "Grok", gemini: "Gemini", muse: "Muse" };
  return names[slot.engine] + (slot.engine === "gemini" || slot.engine === "muse" ? "" : " " + (name?.number ?? 1));
}

// A stopped login anchors the Usage order, but must never be a destination.
export function signedOutLogin(id: string, registry: ProviderRegistry, accounts: AccountService): Login | undefined {
  const instance = registry.get(id);
  const added = accounts.get(id);
  const snapshot = registry.accountSnapshot(id);
  if (!instance?.enabled || registry.accountChecking(id) || registry.signingOutNow(id) ||
      registry.logins.state(id) === "pending" || accounts.shownDrain(id) || registry.cliMissing(id)) return;
  if (instance.canRecoverSignOut?.() === false) return;
  const free = snapshot?.state === "available" && snapshot.authChecked && snapshot.authenticated && needsPaidPlan(snapshot);
  if (added) {
    if (!added.identity || added.generation !== instance.account?.generation || registry.cliMissing(added.of)) return;
    const stopped = added.state === "stopped" && registry.accountStopped(id);
    if (!stopped && !(free && added.state === "ready" && snapshot.accountIdentity === added.identity)) return;
    if (snapshot?.authenticated && snapshot.accountIdentity && snapshot.accountIdentity !== added.identity) return;
  } else if (instance.account || !accounts.isBase(id) || (!free && !registry.accountStopped(id) &&
      !(snapshot?.state === "available" && snapshot.authenticated === false && snapshot.authChecked))) return;
  const engine = instance.driverKind === "claudeAgent" ? "claude" : instance.driverKind === "codex" ? "codex" : terminalEngines.get(instance.driverKind);
  const identity = added?.identity ?? snapshot?.accountIdentity ?? id;
  if (engine) return { id, base: added?.of ?? id, engine, generation: added?.generation ?? 0, identity, loginKey: identity, ...(free && !registry.accountStopped(id) && { free }) };
}

export function recoverySelection(bot: BotRecord, threadId: string, registry: ProviderRegistry): ModelSelection {
  const saved = bot.modelSelection;
  if (saved.mode !== "automatic") return saved;
  const task = bot.tasks?.find(task => task.threadId === threadId);
  if (!task?.lastInstanceId) return saved;
  const base = registry.get(task.lastInstanceId)?.account?.of ?? task.lastInstanceId;
  const last = automaticContinuity(bot, threadId, base, task.lastModel);
  if (!last.instanceId || (last.instanceId === saved.instanceId && (!last.model || last.model === saved.model))) return saved;
  return { mode: "automatic", instanceId: last.instanceId, model: last.model || registry.get(last.instanceId)?.models.default || saved.model };
}

export function recoverAccount(waits: LimitWaits, bots: BotAccounts, registry: ProviderRegistry, bot: BotRecord, threadId: string,
  valid: () => boolean, expected?: string) {
  const saved = bot.modelSelection;
  const choice = recoverySelection(bot, threadId, registry);
  const instanceId = bots.catalogInstanceId(choice);
  const instance = registry.get(instanceId);
  if (!instance || (expected && instanceId !== expected) || bot.pendingModelSelection ||
      providerDestination(instance.driverKind, choice.model, instance.models)) return;
  const login = expected ? undefined : registry.waitForLogin(instanceId);
  const signedOut = () => waits.deps.rotation?.signedOut?.(instanceId);
  if (!login && !signedOut()) return;
  const recover = async () => {
    if (login) {
      await login;
      if (!signedOut()) return false;
    }
    if (instance.resolveLocalModel && (await bots.automaticRoute(choice)).model !== choice.model) return false;
    // Saved probes omit the identity needed to include this PC's own Claude.
    if (instance.driverKind === "claudeAgent" && instance.account && !registry.accountSnapshot(instance.account.of)?.accountIdentity) {
      await startupTiming.waitFor("probes");
    }
    if (!valid() || bot.modelSelection !== saved) return false;
    // Opening a chat sends nothing, so a free account never costs it a hand-picked model.
    const switched = await waits.recover(bot.id, threadId, { ...choice, instanceId }, valid, undefined, false, !!expected && choice.mode !== "automatic");
    if (!expected && !switched && valid() && bot.modelSelection === saved && waits.deps.rotation?.signedOut?.(bots.catalogInstanceId(choice))) {
      if (needsPaidPlan(registry.accountSnapshot(instanceId) ?? {})) return false;
      const fresh = choice.mode === "automatic" && !bot.tasks?.some(task => task.lastInstanceId);
      throw new AccountError(fresh && !registry.accountStopped(instanceId) ? SIGN_IN_UNCONFIRMED : SIGNED_OUT);
    }
    // A Main change alone still needs Auto to resolve this chat's own model.
    return switched && (!!expected || choice === saved || bot.modelSelection !== saved);
  };
  return recover();
}

export function showSignOutSwitch(store: Store, bots: BotAccounts, row: LimitWait, usageWait: UsageWaitView) {
  const turnModel = bots.messageModel(row.selection);
  const tool = { name: "error: Signed out", engineId: turnModel.instanceId, usageWait };
  if (row.messageId) store.patchRow(row.threadId, row.messageId, { tool, turnModel });
  else store.appendMessage(row.threadId, { role: "bot", kind: "activity", tool, turnModel });
}

export function subscriptionLogin(id: string, config: InstanceConfigMap[string], registry: ProviderRegistry, accounts: AccountService,
  blocked: (id: string, generation: number) => boolean, refused = false): Login | undefined {
  const instance = registry.get(id);
  const snapshot = registry.accountSnapshot(id);
  if (!config || !instance?.enabled || snapshot?.state !== "available" || snapshot.authenticated !== true || needsPaidPlan(snapshot) ||
      registry.accountBlocked(id) || registry.accountChecking(id) || registry.signingOutNow(id) ||
      accounts.shownDrain(id) || registry.logins.state(id) === "pending") return;
  const base = instance.account?.of ?? id;
  const generation = instance.account?.generation ?? 0;
  if (registry.cliMissing(id) || registry.cliMissing(base) || blocked(id, generation) || snapshot.billing === "metered") return;
  const added = accounts.get(id);
  if (added && (added.state !== "ready" || added.generation !== generation || !added.identity || added.identity !== snapshot.accountIdentity)) return;
  if (instance.driverKind === "claudeAgent" && snapshot.accountIdentity) {
    return { id, base, generation, engine: "claude", identity: snapshot.accountIdentity, loginKey: snapshot.accountIdentity };
  }
  if (instance.driverKind !== "codex") {
    const engine = terminalEngines.get(instance.driverKind);
    // A spent Gemini API key may hand off to the next sign-in, never receive one from another engine.
    if (refused && engine === "gemini" && keyConfig.safeParse(config.config).success && runsOnGeminiKey(config.environment)) {
      const identity = accountKey(config.environment![GEMINI_KEY_ENV]!);
      return { id, base, engine, generation, identity, loginKey: identity, keyMode: true };
    }
    const env = instance.loginConfig?.().env;
    if (!engine || !env || !snapshot.account || !/^[^@\s:]+@[^@\s:]+$/.test(snapshot.account)) return;
    const consumer = added && snapshot.billing === "subscription" && added.identity === accountKey(snapshot.account);
    const label = engine === "gemini" ? (consumer ? snapshot.account : antigravitySubscription(env))
      : engine === "muse" ? museSubscription(env) : grokSubscription(env);
    if (label !== snapshot.account || (engine === "gemini" && keyConfig.safeParse(config.config).success)) return;
    const identity = accountKey(label);
    return { id, base, engine, generation, identity, loginKey: identity };
  }
  if (added?.identity) return { id, base, generation, engine: "codex", identity: added.identity, loginKey: added.identity };
  const auth = codexTurnAuth({ ...process.env, ...config.environment });
  const identity = codexIdentity(auth);
  const loginKey = codexLoginKey(auth);
  if (!identity || !loginKey) return;
  return { id, base, generation, engine: "codex", identity, loginKey };
}

interface Routing {
  accounts: AccountService;
  botAccounts: BotAccounts;
  registry: ProviderRegistry;
  automaticRequirements(bot: BotRecord): AutomaticCapability[];
  candidate(instance: ProviderInstance): AutomaticCandidate;
  control(slot: Login, choice: ModelSelection): string;
  activate(choice: ModelSelection): void;
}

function defaultPick(candidate: AutomaticCandidate, previous: ModelSelection): ModelSelection {
  const { driverKind = "", defaultModel: model, effortLevels = [] } = candidate;
  const effort = previous.effort && isEffortOffered(driverKind, model, previous.effort, effortLevels)
    ? previous.effort : defaultModelEffort(driverKind, model, effortLevels);
  return { instanceId: candidate.instanceId, model, mode: "pinned", ...(effort && { effort }) };
}

export function chooseHandoff(row: LimitWait, slots: Login[], bot: BotRecord, routing: Routing) {
  const { accounts, botAccounts, registry, automaticRequirements } = routing;
  const required = automaticRequirements(bot);
  for (const slot of slots) {
    const instance = registry.get(slot.id);
    if (!instance || (accounts.defaultFor(slot.base) ?? slot.base) !== slot.mainId) continue;
    let defaultModel = botAccounts.defaultModel(instance);
    if (!defaultModel) continue;
    if (slot.engine === "codex" && isAstra(defaultModel)) defaultModel = instance.modelForTurn?.(defaultModel) ?? defaultModel;
    const candidate = { ...routing.candidate(instance), defaultModel, instanceId: slot.base, accountOf: undefined };
    if (candidate.authenticated !== true || candidate.pendingSignIn || !supportsAutomaticBot(candidate, required)) continue;
    const choice = row.selection.mode === "automatic"
      ? resolveAutomaticSelection({ candidates: [candidate], required })
      : defaultPick(candidate, row.selection);
    if (!choice || providerDestination(instance.driverKind, choice.model, candidate)) continue;
    if (slot.engine === "codex" && decodeCodexSelection(choice.model).modelProvider !== OFFICIAL_CODEX_PROVIDER) continue;
    // Gemini's summary combines two pools. The scan checks the chosen model's pool.
    if (slot.engine !== "gemini" && modelLimitReached(candidate.rateLimits, choice.model, Date.now())) continue;
    let selection: ModelSelection;
    if (slot.mainId !== slot.id) {
      selection = { ...choice, instanceId: slot.id };
      if (!botAccounts.canRotate(slot.id, selection, automaticRequirements, bot)) continue;
    } else {
      try { selection = botAccounts.resolve({ modelSelection: choice }, required); }
      catch { continue; }
      if (selection.instanceId !== slot.id) continue;
    }
    return { selection, loginKey: slot.loginKey, controlKey: routing.control(slot, choice), activate: () => routing.activate(choice) };
  }
}
