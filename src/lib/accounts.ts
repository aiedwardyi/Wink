import type { Bot, InstanceInfo } from "@/state/store";
import { providerDestination } from "../../shared/local-models";
import { hasEngineAccess, needsPaidPlan } from "../../shared/model-selection";

export type UsageAccount = InstanceInfo;

export { usageAccount } from "../../shared/usage-identity.ts";

export function needsChatSignIn(engine: UsageAccount, selection: Bot["modelSelection"], needsConnection = false): boolean {
  if (providerDestination(engine.driverKind, selection.model, engine.models)?.kind) return false;
  const unverified = selection.mode === "automatic" && engine.snapshot.state === "available" &&
    !hasEngineAccess({ ...engine, authenticated: engine.snapshot.authenticated });
  return needsConnection || unverified || engine.snapshot.authenticated === false || needsPaidPlan(engine.snapshot);
}

export function accountReady(account: UsageAccount): boolean {
  return account.snapshot.state === "available" && account.snapshot.authenticated === true && !needsPaidPlan(account.snapshot)
    && (!account.accountState || account.accountState === "ready") && !account.drain;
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
