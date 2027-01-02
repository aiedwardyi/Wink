import type { Bot, InstanceInfo } from "@/state/store";
import { providerDestination } from "../../shared/local-models";
import { hasEngineAccess, needsPaidPlan } from "../../shared/model-selection";

export type UsageAccount = InstanceInfo;

import { usageAccount } from "../../shared/usage-identity.ts";
export { usageAccount };

/** Its program is missing or did not answer. A stopped account is never asked, so only a named fault counts there. */
const programDown = ({ snapshot, accountState }: UsageAccount) => snapshot.state === "unavailable" && (snapshot.cliMissing !== undefined || accountState !== "stopped");
const onGeminiKey = ({ driverKind, capabilities }: UsageAccount) => driverKind === "antigravityAgent" && capabilities?.rateLimits === false;

/** Whether Sign In is what `account` needs. `base` is its AI's own row, which knows of the program when the account's does not. */
export function needsSignIn(account: UsageAccount | undefined, base = account): boolean {
  if (!account || !base || [account, base].some((row) => row.snapshot.state === "checking" || programDown(row))) return false;
  return (account.accountState === "stopped" && !onGeminiKey(base)) || account.snapshot.authenticated === false || needsPaidPlan(account.snapshot);
}

export function needsChatSignIn(engine: UsageAccount, selection: Bot["modelSelection"], needsConnection = false, base = engine): boolean {
  if (providerDestination(engine.driverKind, selection.model, engine.models)?.kind) return false;
  const unverified = selection.mode === "automatic" && engine.snapshot.state === "available" &&
    !hasEngineAccess({ ...engine, authenticated: engine.snapshot.authenticated });
  return needsConnection || unverified || needsSignIn(engine, base);
}

export function accountReady(account: UsageAccount): boolean {
  return account.snapshot.state === "available" && account.snapshot.authenticated === true && !needsPaidPlan(account.snapshot)
    && (!account.accountState || account.accountState === "ready") && !account.drain;
}

/** Account copies are hidden in a list of AIs, so a base row signs in its Main account. */
export function signInAs(instances: InstanceInfo[], instance: InstanceInfo): InstanceInfo {
  const main = usageAccount(instances, instance.instanceId);
  return main && main.instanceId !== instance.instanceId
    ? { ...instance, instanceId: main.instanceId, loginState: main.loginState, loginGeneration: main.loginGeneration, loginOpensBrowser: main.loginOpensBrowser, loginError: main.loginError } : instance;
}

export function groupAccounts(instances: InstanceInfo[]): UsageAccount[][] {
  const rows = new Map<string, UsageAccount[]>();
  for (const instance of instances) {
    const of = instance.accountOf ?? instance.instanceId;
    const group = rows.get(of) ?? [];
    group.push(instance);
    rows.set(of, group);
  }
  return [...rows.values()];
}
