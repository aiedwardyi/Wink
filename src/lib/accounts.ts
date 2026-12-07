import type { InstanceInfo, ModelSelection } from "@/state/store";
import { refusedSelection } from "../../shared/model-effort.ts";
import type { Translate } from "./i18n";
import { engineName } from "./no-reply";

export type UsageAccount = InstanceInfo;

/** The account each engine signs in with, as the sign-in screen names it. */
export const SIGN_IN_ACCOUNTS = { codex: "engineConnect.chatgpt", antigravityAgent: "engineConnect.google", grokAgent: "engineConnect.grok", museAgent: "engineConnect.meta" } as const;

/** The account the user signed in with (ChatGPT, not Codex); an unknown kind keeps its own name. */
export function accountName(driverKind: string, t: Translate): string {
  // SAFETY: a kind with no sign-in account reads undefined and falls through to the engine name.
  const key = SIGN_IN_ACCOUNTS[driverKind as keyof typeof SIGN_IN_ACCOUNTS];
  return key ? t(key) : t("chat.usageEngineAccount", { engine: engineName(driverKind) ?? driverKind });
}

export function usageAccount(instances: InstanceInfo[], instanceId: string): UsageAccount | undefined {
  const selected = instances.find((instance) => instance.instanceId === instanceId);
  const account = selected?.accountOf && selected.accountOf !== instanceId ? selected
    : instances.find((instance) => instance.accountOf === instanceId && instance.accountMain) ?? selected;
  const drain = account?.drain;
  return drain && drain.phase !== "failed"
    ? instances.find((instance) => instance.instanceId === drain.destinationId) : account;
}

export function accountReady(account: UsageAccount): boolean {
  return account.snapshot.state === "available" && account.snapshot.authenticated === true
    && (!account.accountState || account.accountState === "ready") && !account.drain;
}

/** Whether the account can run the selection as Main, by the check the server refuses a Main move with. */
export function accountTakes(account: UsageAccount, selection: ModelSelection): boolean {
  return !refusedSelection(account.driverKind, account.models, account.capabilities?.effortLevels ?? [], selection);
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
