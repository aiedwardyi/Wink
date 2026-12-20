import { createHash } from "node:crypto";
import { z } from "zod";

import { providerDestination } from "../shared/local-models.ts";
import { defaultModelEffort, isEffortOffered } from "../shared/model-effort.ts";
import type { AccountService } from "./accounts.ts";
import { resolveAutomaticSelection, supportsAutomaticBot, type AutomaticCandidate, type AutomaticCapability } from "./automatic-selection.ts";
import type { BotAccounts } from "./bot-accounts.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance } from "./contracts.ts";
import { grokSubscription } from "./drivers/acp/grok.ts";
import { museSubscription } from "./drivers/acp/muse.ts";
import { antigravitySubscription } from "./drivers/antigravity-auth.ts";
import { codexIdentity, codexLoginKey, codexTurnAuth } from "./drivers/codex-account.ts";
import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "./drivers/codex-catalog.ts";
import { exhaustedWindow } from "./drivers/rate-limits.ts";
import { GEMINI_KEY_ENV, runsOnGeminiKey } from "./gemini-key-mode.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import type { Login } from "./limit-rotation.ts";
import type { LimitWait } from "./limit-wait-store.ts";
import type { BotRecord } from "./store.ts";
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

export function subscriptionLogin(id: string, config: InstanceConfigMap[string], registry: ProviderRegistry, accounts: AccountService,
  blocked: (id: string, generation: number) => boolean, refused = false): Login | undefined {
  const instance = registry.get(id);
  const snapshot = registry.accountSnapshot(id);
  if (!config || !instance?.enabled || snapshot?.state !== "available" || snapshot.authenticated !== true ||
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
    const candidate = { ...routing.candidate(instance), instanceId: slot.base, accountOf: undefined };
    if (candidate.authenticated !== true || candidate.pendingSignIn || !supportsAutomaticBot(candidate, required)) continue;
    const choice = row.selection.mode === "automatic"
      ? resolveAutomaticSelection({ candidates: [candidate], required })
      : defaultPick(candidate, row.selection);
    if (!choice || providerDestination(instance.driverKind, choice.model, candidate)) continue;
    if (slot.engine === "codex" && decodeCodexSelection(choice.model).modelProvider !== OFFICIAL_CODEX_PROVIDER) continue;
    // Gemini's summary combines two pools. The scan checks the chosen model's pool.
    if (slot.engine !== "gemini" && exhaustedWindow(candidate.rateLimits?.filter(w => !w.id.startsWith("seven_day_") || choice.model.includes(w.id.slice(10))))) continue;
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
